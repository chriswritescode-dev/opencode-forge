import { describe, test, expect, beforeEach, afterEach, vi } from 'vitest'
import { createLoopsRepo } from '../../src/storage/repos/loops-repo'
import { createPlansRepo } from '../../src/storage/repos/plans-repo'
import { createReviewFindingsRepo } from '../../src/storage/repos/review-findings-repo'
import { createSectionPlansRepo } from '../../src/storage/repos/section-plans-repo'
import { createPlanAmendmentsRepo } from '../../src/storage/repos/plan-amendments-repo'
import { createLoopTransitionsRepo } from '../../src/storage/repos/loop-transitions-repo'
import { createLoopAttemptsRepo } from '../../src/storage/repos/loop-attempts-repo'
import { createLoopService, type LoopService } from '../../src/loop/service'
import { createLoop, type Loop } from '../../src/loop/runtime'
import { LOOP_COMPLETE_TOOL_NAME, LOOP_HANDOFF_TOOL_NAME } from '../../src/constants/loop'
import { __resetIdleGate } from '../../src/loop/idle-gate'
import { __resetInFlightGuard } from '../../src/loop/in-flight-guard'
import type { PluginConfig } from '../../src/types'
import { createFakeForgeClient, type RecordedCall } from '../helpers/fake-client'
import { createTestDb } from '../helpers/test-db'
import { makeLoopState } from '../helpers/loop-fixtures'
import { createMockLogger } from '../helpers/logger'
import { recordAuditorHandoff, recordCoderHandoff, recordPostActionComplete } from '../helpers/loop-handoff'
import { captureAuditSnapshot, compareAuditSnapshots, deleteAuditSnapshot } from '../../src/utils/audit-snapshot'

vi.mock('../../src/utils/audit-snapshot', () => ({
  captureAuditSnapshot: vi.fn(),
  compareAuditSnapshots: vi.fn(),
  deleteAuditSnapshot: vi.fn(),
}))

const PROJECT_ID = 'test-project'
const COMMIT_A = 'a'.repeat(40)
const COMMIT_B = 'b'.repeat(40)
const COMMIT_C = 'c'.repeat(40)
const DELTA_SUMMARY = ' src/ledger.ts | 12 ++++++-----\n1 file changed, 8 insertions, 4 deletions'
const FIRST_AUDIT_FALLBACK = 'First audit in this scope; review the full scope.'

const mockConfig: PluginConfig = {
  executionModel: 'test/model',
  auditorModel: 'test/auditor',
  loop: {
    enabled: true,
    defaultMaxIterations: 5,
  },
}

const silentLogger = createMockLogger()

interface FakeMessage {
  info: { id?: string; role: string; finish?: string; error?: { name?: string; data?: { message?: string; statusCode?: number } } }
  parts: Array<{ type: string; text?: string }>
}

function assistantMessage(id: string, text: string): FakeMessage {
  return { info: { id, role: 'assistant', finish: 'stop' }, parts: [{ type: 'text', text }] }
}

const STATE_DEFAULTS = {
  worktreeDir: '/tmp/attempt-handoff-worktree',
  projectDir: '/tmp/attempt-handoff-project',
  prompt: 'Test plan v1',
  worktree: false,
} as const

function queueSnapshotCommits(commits: string[]): void {
  const queue = [...commits]
  vi.mocked(captureAuditSnapshot).mockImplementation(async (_cwd: string, ref: string) => {
    const commit = queue.shift()
    if (!commit) throw new Error('snapshot queue exhausted')
    return { commit, ref }
  })
}

async function idleTick(loop: Loop, sessionId: string): Promise<void> {
  await loop.tick({ type: 'session.status', properties: { status: { type: 'idle' }, sessionID: sessionId } })
}

async function busyTick(loop: Loop, sessionId: string): Promise<void> {
  await loop.tick({ type: 'session.status', properties: { status: { type: 'busy' }, sessionID: sessionId } })
}

function promptsTo(calls: RecordedCall[], sessionId: string, agent?: 'code-loop' | 'auditor-loop'): string[] {
  return calls
    .filter(c => c.method === 'session.promptAsync'
      && (c.params as { sessionID?: string })?.sessionID === sessionId
      && (agent === undefined || (c.params as { agent?: string })?.agent === agent))
    .map(c => ((c.params as { parts?: Array<{ text?: string }> })?.parts?.[0]?.text ?? ''))
}

function auditorPrompts(calls: RecordedCall[]): string[] {
  return calls
    .filter(c => c.method === 'session.promptAsync' && (c.params as { agent?: string })?.agent === 'auditor-loop')
    .map(c => (c.params as { parts?: Array<{ text?: string }> })?.parts?.[0]?.text ?? '')
}

describe('durable attempt handoff', () => {
  let db: ReturnType<typeof createTestDb>['db']
  let testDb: ReturnType<typeof createTestDb>
  let loopsRepo: ReturnType<typeof createLoopsRepo>
  let plansRepo: ReturnType<typeof createPlansRepo>
  let reviewFindingsRepo: ReturnType<typeof createReviewFindingsRepo>
  let sectionPlansRepo: ReturnType<typeof createSectionPlansRepo>
  let planAmendmentsRepo: ReturnType<typeof createPlanAmendmentsRepo>
  let loopTransitionsRepo: ReturnType<typeof createLoopTransitionsRepo>
  let attemptsRepo: ReturnType<typeof createLoopAttemptsRepo>
  let currentLoop: Loop | null = null

  const harnessLogger = createMockLogger()

  interface RuntimeHarness {
    loop: Loop
    calls: RecordedCall[]
    statuses: Record<string, { type?: string }>
    messagesBySession: Map<string, FakeMessage[]>
    service: LoopService
  }

  function createRuntimeHarness(deps: {
    statuses?: Record<string, { type?: string }>
    statusImpl?: () => Promise<unknown>
    getParentSessionId?: (sessionId: string) => Promise<string | null>
    withAttemptsRepo?: boolean
  }): RuntimeHarness {
    const statuses: Record<string, { type?: string }> = deps.statuses ?? {}
    const messagesBySession = new Map<string, FakeMessage[]>()
    let sessionCounter = 0
    const { client, calls } = createFakeForgeClient({
      session: {
        create: (async () => ({ id: `h-ses-${++sessionCounter}` })) as any,
        messages: (async (params: { sessionID?: string }) => messagesBySession.get(params?.sessionID ?? '') ?? []) as any,
        status: (deps.statusImpl ?? (async () => statuses)) as any,
      },
    })
    const loop = createLoop({
      loopsRepo,
      plansRepo,
      reviewFindingsRepo,
      sectionPlansRepo,
      planAmendmentsRepo,
      loopTransitionsRepo,
      ...(deps.withAttemptsRepo === false ? {} : { loopAttemptsRepo: attemptsRepo }),
      projectId: PROJECT_ID,
      client,
      logger: harnessLogger,
      getConfig: () => mockConfig,
      ...(deps.getParentSessionId ? { getParentSessionId: deps.getParentSessionId } : {}),
    })
    currentLoop = loop
    return { loop, calls, statuses, messagesBySession, service: loop.service }
  }

  function createDurableService(): LoopService {
    return createLoopService(
      loopsRepo,
      plansRepo,
      reviewFindingsRepo,
      PROJECT_ID,
      silentLogger,
      undefined,
      undefined,
      sectionPlansRepo,
      loopTransitionsRepo,
      undefined,
      undefined,
      attemptsRepo,
    )
  }

  async function drivePlanLoopThroughDirtyAudit(harness: RuntimeHarness, loopName: string): Promise<{ auditSessionId: string; coderBId: string }> {
    const state = makeLoopState({ ...STATE_DEFAULTS, loopName, sessionId: 'coder-a' })
    harness.service.setState(loopName, state)
    harness.messagesBySession.set('coder-a', [
      assistantMessage('msg-a1', 'Implemented the ledger.'),
    ])
    await recordCoderHandoff(harness.loop, 'coder-a', {
      changes: [{ summary: 'chose the append-only ledger approach', reason: 'keeps the audit trail append-only' }],
    })
    await idleTick(harness.loop, 'coder-a')

    const auditSessionId = harness.service.getActiveState(loopName)!.sessionId
    expect(auditSessionId).not.toBe('coder-a')
    harness.messagesBySession.set(auditSessionId, [
      assistantMessage('msg-audit1', 'The retry handler still drops the second event; the idempotent-replay acceptance criterion is unmet.'),
    ])
    reviewFindingsRepo.write({
      projectId: PROJECT_ID,
      loopName,
      file: 'src/ledger.ts',
      line: 7,
      severity: 'bug',
      description: 'Retry handler drops the second event',
    })
    await recordAuditorHandoff(harness.loop, auditSessionId)
    await busyTick(harness.loop, auditSessionId)
    await idleTick(harness.loop, auditSessionId)

    const afterAudit = harness.service.getActiveState(loopName)!
    expect(afterAudit.phase).toBe('coding')
    return { auditSessionId, coderBId: afterAudit.sessionId }
  }

  beforeEach(() => {
    testDb = createTestDb()
    db = testDb.db
    loopsRepo = createLoopsRepo(db)
    plansRepo = createPlansRepo(db)
    reviewFindingsRepo = createReviewFindingsRepo(db)
    sectionPlansRepo = createSectionPlansRepo(db)
    planAmendmentsRepo = createPlanAmendmentsRepo(db)
    loopTransitionsRepo = createLoopTransitionsRepo(db)
    attemptsRepo = createLoopAttemptsRepo(db, silentLogger)
    __resetIdleGate()
    __resetInFlightGuard()
    vi.mocked(captureAuditSnapshot).mockReset()
    vi.mocked(compareAuditSnapshots).mockReset()
    vi.mocked(deleteAuditSnapshot).mockReset()
    vi.mocked(captureAuditSnapshot).mockRejectedValue(new Error('no snapshot queued'))
    vi.mocked(deleteAuditSnapshot).mockResolvedValue(undefined)
  })

  afterEach(() => {
    if (currentLoop) {
      currentLoop.clearAllRetryTimeouts()
      currentLoop = null
    }
    testDb.cleanup()
    __resetIdleGate()
    __resetInFlightGuard()
    vi.useRealTimers()
  })

  describe('runtime flow', () => {
    test('idle coding captures decisions and snapshot, binds the audit, and a dirty audit finalizes before the next coder pass', async () => {
      const loopName = 'handoff-plan-loop'
      queueSnapshotCommits([COMMIT_A])
      vi.mocked(compareAuditSnapshots).mockResolvedValue(DELTA_SUMMARY)
      const harness = createRuntimeHarness({})

      const state = makeLoopState({ ...STATE_DEFAULTS, loopName, sessionId: 'coder-a' })
      harness.service.setState(loopName, state)
      harness.messagesBySession.set('coder-a', [
        assistantMessage('msg-a1', 'Implemented the ledger.'),
      ])
      await recordCoderHandoff(harness.loop, 'coder-a', {
        changes: [{ summary: 'chose the append-only ledger approach', reason: 'keeps the audit trail append-only' }],
      })
      await idleTick(harness.loop, 'coder-a')

      const rows = harness.service.getAttemptHistory(loopName, 'plan')
      expect(rows.length).toBe(1)
      const row1 = rows[0]
      expect(row1.completionKey).toMatch(/^handoff:\d+$/)
      expect(row1.sourceSessionId).toBe('coder-a')
      expect(row1.scope).toBe('plan')
      expect(row1.attemptNumber).toBe(1)
      expect(row1.coderDecisions).toContain('chose the append-only ledger approach')
      expect(row1.snapshotCommit).toBe(COMMIT_A)

      expect(row1.snapshotRef).toMatch(/^refs\/forge\/audits\//)
      expect(row1.fallbackReason).toBe(FIRST_AUDIT_FALLBACK)
      expect(row1.outcome).toBeNull()
      expect(row1.worktreeDir).toBe(state.worktreeDir)

      const auditState = harness.service.getActiveState(loopName)!
      expect(auditState.phase).toBe('auditing')
      const auditSessionId = auditState.sessionId
      expect(auditSessionId).not.toBe('coder-a')
      expect(row1.auditorSessionId).toBe(auditSessionId)

      const firstAuditPrompt = auditorPrompts(harness.calls).at(-1)!
      expect(firstAuditPrompt).toContain('chose the append-only ledger approach')
      expect(firstAuditPrompt).toContain('Audit attempt history (scope: plan)')
      expect(firstAuditPrompt).toContain('No usable snapshot delta on the latest attempt')
      expect(firstAuditPrompt).toContain(FIRST_AUDIT_FALLBACK)

      harness.messagesBySession.set(auditSessionId, [
        assistantMessage('msg-audit1', 'The retry handler still drops the second event; the idempotent-replay acceptance criterion is unmet.'),
      ])
      reviewFindingsRepo.write({
        projectId: PROJECT_ID,
        loopName,
        file: 'src/ledger.ts',
        line: 7,
        severity: 'bug',
        description: 'Retry handler drops the second event',
      })
      await recordAuditorHandoff(harness.loop, auditSessionId)
      await busyTick(harness.loop, auditSessionId)
      await idleTick(harness.loop, auditSessionId)

      const finalized = harness.service.getAttemptHistory(loopName, 'plan')
      expect(finalized.length).toBe(1)
      expect(finalized[0].outcome).toBe('dirty')
      expect(finalized[0].auditedAt).not.toBeNull()
      expect(finalized[0].findingsAfter!.map(f => f.file)).toEqual(['src/ledger.ts'])

      const afterAudit = harness.service.getActiveState(loopName)!
      expect(afterAudit.phase).toBe('coding')
      // The dirty audit resumes the coder session kept as standby for this section.
      const coderBId = afterAudit.sessionId
      expect(coderBId).toBe('coder-a')
      expect(afterAudit.standbySessionId).toBe(auditSessionId)

      const continuationPrompt = promptsTo(harness.calls, coderBId, 'code-loop').at(-1)!
      expect(continuationPrompt).toContain('(follow-up)')
      expect(continuationPrompt).toContain('Retry handler drops the second event')
      expect(continuationPrompt).not.toContain('Coder decisions from latest attempt 1')
    })

    test('subsequent code pass records the exact snapshot delta and the audit prompt carries latest notes and prior hypotheses', async () => {
      const loopName = 'handoff-plan-delta'
      queueSnapshotCommits([COMMIT_A, COMMIT_B])
      vi.mocked(compareAuditSnapshots).mockResolvedValue(DELTA_SUMMARY)
      const harness = createRuntimeHarness({})

      const { coderBId, auditSessionId } = await drivePlanLoopThroughDirtyAudit(harness, loopName)

      harness.messagesBySession.set(coderBId, [
        assistantMessage('msg-b1', 'Patched the retry handler.'),
      ])
      await recordCoderHandoff(harness.loop, coderBId, {
        changes: [{ summary: 'second pass guards replay idempotency', reason: 'prevents duplicate replays' }],
      })
      await busyTick(harness.loop, coderBId)
      await idleTick(harness.loop, coderBId)

      const rows = harness.service.getAttemptHistory(loopName, 'plan')
      expect(rows.length).toBe(2)
      const row2 = rows[1]
      expect(row2.attemptNumber).toBe(2)
      expect(row2.previousCommit).toBe(COMMIT_A)
      expect(row2.diffSummary).toBe(DELTA_SUMMARY)
      expect(row2.snapshotCommit).toBe(COMMIT_B)
      expect(row2.fallbackReason).toBeNull()
      expect(row2.coderDecisions).toContain('second pass guards replay idempotency')

      const auditState = harness.service.getActiveState(loopName)!
      expect(auditState.phase).toBe('auditing')
      // The same audit session is reused across attempts, so attempt 2 carries the
      // same auditor session id as attempt 1.
      expect(auditState.sessionId).toBe(auditSessionId)
      expect(row2.auditorSessionId).toBe(auditState.sessionId)

      const secondAuditPrompt = auditorPrompts(harness.calls).at(-1)!
      expect(secondAuditPrompt).toContain('second pass guards replay idempotency')
      expect(secondAuditPrompt).toContain('Prior attempted coder decisions')
      expect(secondAuditPrompt).toContain('chose the append-only ledger approach')
      expect(secondAuditPrompt).toContain(`git diff --no-ext-diff --no-textconv ${COMMIT_A} ${COMMIT_B} --`)
    })

  })

  describe('quiescence gate', () => {
    test('proceeds immediately when the session status record is empty', async () => {
      const loopName = 'handoff-quiesce-empty'
      queueSnapshotCommits([COMMIT_A])
      const harness = createRuntimeHarness({})

      const state = makeLoopState({ ...STATE_DEFAULTS, loopName, sessionId: 'q-coder' })
      harness.service.setState(loopName, state)
      harness.messagesBySession.set('q-coder', [
        assistantMessage('msg-q1', 'work done'),
      ])
      await recordCoderHandoff(harness.loop, 'q-coder', {
        changes: [{ summary: 'quiescent capture decisions', reason: 'captures only once children settle' }],
      })
      await idleTick(harness.loop, 'q-coder')

      const rows = harness.service.getAttemptHistory(loopName, 'plan')
      expect(rows.length).toBe(1)
      expect(rows[0].completionKey).toMatch(/^handoff:\d+$/)
      expect(rows[0].coderDecisions).toContain('quiescent capture decisions')
      expect(harness.service.getActiveState(loopName)!.phase).toBe('auditing')
      expect(auditorPrompts(harness.calls).length).toBe(1)
    })

    test('waits for a busy child session resolved through parent ancestry before capturing', async () => {
      vi.useFakeTimers()
      const loopName = 'handoff-quiesce-child'
      queueSnapshotCommits([COMMIT_A])
      const harness = createRuntimeHarness({
        getParentSessionId: async (sessionId) => (sessionId === 'child-q' ? 'q-coder' : null),
      })

      const state = makeLoopState({ ...STATE_DEFAULTS, loopName, sessionId: 'q-coder' })
      harness.service.setState(loopName, state)
      harness.messagesBySession.set('q-coder', [
        assistantMessage('msg-q1', 'work done'),
      ])
      await recordCoderHandoff(harness.loop, 'q-coder', {
        changes: [{ summary: 'quiescent capture decisions', reason: 'captures only once children settle' }],
      })
      harness.statuses['child-q'] = { type: 'busy' }
      await idleTick(harness.loop, 'q-coder')

      expect(harness.service.getAttemptHistory(loopName)).toHaveLength(0)
      expect(auditorPrompts(harness.calls)).toHaveLength(0)
      const deferredState = harness.service.getActiveState(loopName)!
      expect(deferredState.phase).toBe('coding')
      expect(deferredState.active).toBe(true)

      for (const key of Object.keys(harness.statuses)) delete harness.statuses[key]
      await vi.advanceTimersByTimeAsync(1700)

      const rows = harness.service.getAttemptHistory(loopName, 'plan')
      expect(rows.length).toBe(1)
      expect(rows[0].completionKey).toMatch(/^handoff:\d+$/)
      expect(rows[0].coderDecisions).toContain('quiescent capture decisions')
      expect(harness.service.getActiveState(loopName)!.phase).toBe('auditing')
      expect(auditorPrompts(harness.calls).length).toBe(1)
    })

    test('a loop-complete record whose child session became busy is applied only after the child session is idle', async () => {
      vi.useFakeTimers()
      const loopName = 'handoff-post-action-subagent'
      const harness = createRuntimeHarness({
        getParentSessionId: async (sessionId) => (sessionId === 'reviewer-ses' ? 'pa-ses' : null),
      })

      harness.service.setState(loopName, makeLoopState({
        ...STATE_DEFAULTS,
        loopName,
        sessionId: 'pa-ses',
        phase: 'post_action',
      }))
      harness.service.registerLoopSession('pa-ses', loopName)
      await recordPostActionComplete(harness.loop, 'pa-ses')
      harness.statuses['reviewer-ses'] = { type: 'busy' }
      await idleTick(harness.loop, 'pa-ses')
      await vi.advanceTimersByTimeAsync(1700)

      expect(harness.service.getActiveState(loopName)?.active).toBe(true)
      expect(harness.service.getActiveState(loopName)?.phase).toBe('post_action')

      for (const key of Object.keys(harness.statuses)) delete harness.statuses[key]
      await vi.advanceTimersByTimeAsync(1700)

      const finalState = harness.service.getAnyState(loopName)!
      expect(finalState.active).toBe(false)
      expect(finalState.terminationReason).toBe('completed')
    })

    test('rejects loop-complete while a post-action subagent session is busy', async () => {
      const loopName = 'handoff-post-action-busy-reject'
      const harness = createRuntimeHarness({
        statuses: { 'reviewer-ses': { type: 'busy' } },
        getParentSessionId: async (sessionId) => (sessionId === 'reviewer-ses' ? 'pa-ses' : null),
      })

      harness.service.setState(loopName, makeLoopState({
        ...STATE_DEFAULTS,
        loopName,
        sessionId: 'pa-ses',
        phase: 'post_action',
      }))
      harness.service.registerLoopSession('pa-ses', loopName)

      const result = await harness.loop.recordHandoff({
        sessionId: 'pa-ses',
        tool: LOOP_COMPLETE_TOOL_NAME,
        args: { outcome: 'completed', steps: [{ name: 'merge', status: 'done' }], followUps: [] },
      })

      expect(result.ok).toBe(false)
      if (result.ok) return
      expect(result.error).toContain('Wait for these subagent sessions to finish')
      expect(result.error).toContain('reviewer-ses')
      expect(harness.service.listHandoffs(loopName)).toHaveLength(0)
    })

    test('post-action keeps deferring for a long-running busy subagent without terminating', async () => {
      vi.useFakeTimers()
      const loopName = 'handoff-post-action-subagent-long'
      const harness = createRuntimeHarness({
        getParentSessionId: async (sessionId) => (sessionId === 'reviewer-ses' ? 'pa-ses' : null),
      })

      harness.service.setState(loopName, makeLoopState({ ...STATE_DEFAULTS, loopName, sessionId: 'pa-ses', phase: 'post_action' }))
      harness.service.registerLoopSession('pa-ses', loopName)
      await recordPostActionComplete(harness.loop, 'pa-ses')
      harness.statuses['reviewer-ses'] = { type: 'busy' }
      await idleTick(harness.loop, 'pa-ses')

      // Stay below the 15-minute busy-stall ceiling: a stall nudge aborts the turn and
      // discards its handoff, which is a different scenario from this deferral check.
      await vi.advanceTimersByTimeAsync(14 * 60 * 1000)

      expect(harness.service.getActiveState(loopName)?.active).toBe(true)
      expect(harness.service.getActiveState(loopName)?.phase).toBe('post_action')

      for (const key of Object.keys(harness.statuses)) delete harness.statuses[key]
      await vi.advanceTimersByTimeAsync(1700)

      const finalState = harness.service.getAnyState(loopName)!
      expect(finalState.active).toBe(false)
      expect(finalState.terminationReason).toBe('completed')
    })

    test('defers capture when the session status query fails and keeps deferring while it keeps failing', async () => {
      vi.useFakeTimers()
      const loopName = 'handoff-quiesce-status-failure'
      let statusFails = false
      const harness = createRuntimeHarness({
        statusImpl: async () => {
          if (statusFails) throw new Error('status endpoint down')
          return {}
        },
      })

      const state = makeLoopState({ ...STATE_DEFAULTS, loopName, sessionId: 'f-coder' })
      harness.service.setState(loopName, state)
      harness.messagesBySession.set('f-coder', [
        assistantMessage('msg-f1', 'work done'),
      ])
      await recordCoderHandoff(harness.loop, 'f-coder', {
        changes: [{ summary: 'status failure decisions', reason: 'records after quiescence' }],
      })
      statusFails = true
      await idleTick(harness.loop, 'f-coder')

      expect(harness.service.getAttemptHistory(loopName)).toHaveLength(0)
      expect(auditorPrompts(harness.calls)).toHaveLength(0)
      expect(harness.service.getActiveState(loopName)!.active).toBe(true)

      await vi.advanceTimersByTimeAsync(1700)

      expect(harness.service.getAttemptHistory(loopName)).toHaveLength(0)
      expect(auditorPrompts(harness.calls)).toHaveLength(0)
      const stillActive = harness.service.getActiveState(loopName)!
      expect(stillActive.phase).toBe('coding')
      expect(stillActive.active).toBe(true)
    })

    test('defers capture when a busy session has unresolvable ancestry, then captures once ancestry is moot', async () => {
      vi.useFakeTimers()
      const loopName = 'handoff-quiesce-unknown-ancestry'
      queueSnapshotCommits([COMMIT_A])
      const harness = createRuntimeHarness({})

      const state = makeLoopState({ ...STATE_DEFAULTS, loopName, sessionId: 'u-coder' })
      harness.service.setState(loopName, state)
      harness.messagesBySession.set('u-coder', [
        assistantMessage('msg-u1', 'work done'),
      ])
      await recordCoderHandoff(harness.loop, 'u-coder', {
        changes: [{ summary: 'unknown ancestry decisions', reason: 'records after quiescence' }],
      })
      harness.statuses['stranger-ses'] = { type: 'busy' }
      await idleTick(harness.loop, 'u-coder')

      expect(harness.service.getAttemptHistory(loopName)).toHaveLength(0)
      expect(auditorPrompts(harness.calls)).toHaveLength(0)
      expect(harness.service.getActiveState(loopName)!.active).toBe(true)

      for (const key of Object.keys(harness.statuses)) delete harness.statuses[key]
      await vi.advanceTimersByTimeAsync(1700)

      const rows = harness.service.getAttemptHistory(loopName, 'plan')
      expect(rows.length).toBe(1)
      expect(rows[0].completionKey).toMatch(/^handoff:\d+$/)
      expect(harness.service.getActiveState(loopName)!.phase).toBe('auditing')
    })

    test('loops without the attempts repo still apply handoffs and consult session status', async () => {
      const loopName = 'handoff-legacy-runtime'
      const harness = createRuntimeHarness({ withAttemptsRepo: false })

      const state = makeLoopState({ ...STATE_DEFAULTS, loopName, sessionId: 'legacy-coder' })
      harness.service.setState(loopName, state)
      harness.messagesBySession.set('legacy-coder', [
        assistantMessage('msg-l1', 'done'),
      ])
      await recordCoderHandoff(harness.loop, 'legacy-coder', {
        changes: [{ summary: 'legacy path decisions', reason: 'the in-memory decisions fallback still carries them' }],
      })
      await idleTick(harness.loop, 'legacy-coder')

      expect(harness.calls.filter(c => c.method === 'session.status').length).toBeGreaterThan(0)
      const afterState = harness.service.getActiveState(loopName)!
      expect(afterState.phase).toBe('auditing')
      const auditPrompt = auditorPrompts(harness.calls).at(-1)!
      expect(auditPrompt).toContain('legacy path decisions')
    })
  })

  describe('coder handoff turn end', () => {
    test('a coding idle without a handoff nudges the same session and keeps the phase', async () => {
      const loopName = 'handoff-nudge-single'
      const harness = createRuntimeHarness({})

      harness.service.setState(loopName, makeLoopState({ ...STATE_DEFAULTS, loopName, sessionId: 'nudge-coder' }))
      harness.messagesBySession.set('nudge-coder', [
        assistantMessage('msg-n1', 'work done'),
      ])
      await idleTick(harness.loop, 'nudge-coder')

      const state = harness.service.getActiveState(loopName)!
      expect(state.active).toBe(true)
      expect(state.phase).toBe('coding')
      expect(state.sessionId).toBe('nudge-coder')
      expect(harness.service.getAttemptHistory(loopName)).toHaveLength(0)
      expect(auditorPrompts(harness.calls)).toHaveLength(0)

      const codePrompts = promptsTo(harness.calls, 'nudge-coder', 'code-loop')
      expect(codePrompts).toHaveLength(1)
      expect(codePrompts[0]).toContain('You ended your turn without calling `loop-handoff`.')
    })

    test('three handoff nudges then a fourth idle terminate with handoff_missing', async () => {
      const loopName = 'handoff-nudge-exhausted'
      const harness = createRuntimeHarness({})

      harness.service.setState(loopName, makeLoopState({ ...STATE_DEFAULTS, loopName, sessionId: 'exhausted-coder' }))
      harness.messagesBySession.set('exhausted-coder', [
        assistantMessage('msg-x1', 'work done'),
      ])

      for (let attempt = 1; attempt <= 3; attempt++) {
        await idleTick(harness.loop, 'exhausted-coder')
        expect(promptsTo(harness.calls, 'exhausted-coder', 'code-loop')).toHaveLength(attempt)
        await busyTick(harness.loop, 'exhausted-coder')
      }

      await idleTick(harness.loop, 'exhausted-coder')

      const finished = harness.service.getAnyState(loopName)!
      expect(finished.active).toBe(false)
      expect(finished.status).toBe('errored')
      expect(finished.terminationReason).toBe('handoff_missing')
      expect(promptsTo(harness.calls, 'exhausted-coder', 'code-loop')).toHaveLength(3)
    })

    test('a detected assistant error rotates to audit without a handoff nudge', async () => {
      const loopName = 'handoff-assistant-error'
      const harness = createRuntimeHarness({})

      harness.service.setState(loopName, makeLoopState({ ...STATE_DEFAULTS, loopName, sessionId: 'error-coder' }))
      harness.messagesBySession.set('error-coder', [
        {
          info: { id: 'msg-e1', role: 'assistant', finish: 'stop', error: { name: 'UnknownError', data: { message: 'harness crashed' } } },
          parts: [],
        },
      ])
      await idleTick(harness.loop, 'error-coder')

      const state = harness.service.getActiveState(loopName)!
      expect(state.active).toBe(true)
      expect(state.phase).toBe('auditing')

      const rows = harness.service.getAttemptHistory(loopName, 'plan')
      expect(rows).toHaveLength(1)
      expect(rows[0].coderDecisions).toBeNull()

      expect(promptsTo(harness.calls, 'error-coder', 'code-loop').some(prompt => prompt.includes('loop-handoff'))).toBe(false)
    })

    test('a second idle after an applied coder handoff does not run the audit again', async () => {
      const loopName = 'handoff-second-idle'
      const harness = createRuntimeHarness({})

      harness.service.setState(loopName, makeLoopState({ ...STATE_DEFAULTS, loopName, sessionId: 'repeat-coder' }))
      harness.messagesBySession.set('repeat-coder', [
        assistantMessage('msg-r1', 'work done'),
      ])
      await recordCoderHandoff(harness.loop, 'repeat-coder')
      await idleTick(harness.loop, 'repeat-coder')

      const auditPromptCount = auditorPrompts(harness.calls).length
      const attemptCount = harness.service.getAttemptHistory(loopName, 'plan').length
      expect(auditPromptCount).toBe(1)
      expect(attemptCount).toBe(1)
      expect(harness.service.getActiveState(loopName)!.phase).toBe('auditing')

      await idleTick(harness.loop, 'repeat-coder')

      expect(auditorPrompts(harness.calls).length).toBe(auditPromptCount)
      expect(harness.service.getAttemptHistory(loopName, 'plan').length).toBe(attemptCount)
    })
  })

  describe('auditor handoff turn end', () => {
    test('an audit idle without a handoff nudges the same audit session and stays auditing, then three nudges and a fourth idle terminate with handoff_missing', async () => {
      const loopName = 'handoff-audit-nudge-exhausted'
      const harness = createRuntimeHarness({})

      harness.service.setState(loopName, makeLoopState({ ...STATE_DEFAULTS, loopName, sessionId: 'audit-nudge', phase: 'auditing', auditCount: 1 }))
      harness.messagesBySession.set('audit-nudge', [
        assistantMessage('msg-an1', 'The audit is complete.'),
      ])

      await idleTick(harness.loop, 'audit-nudge')

      const nudged = harness.service.getActiveState(loopName)!
      expect(nudged.active).toBe(true)
      expect(nudged.phase).toBe('auditing')
      expect(nudged.sessionId).toBe('audit-nudge')
      const firstNudge = promptsTo(harness.calls, 'audit-nudge', 'auditor-loop')
      expect(firstNudge).toHaveLength(1)
      expect(firstNudge[0]).toContain('You ended your turn without calling `loop-handoff`.')

      for (let attempt = 2; attempt <= 3; attempt++) {
        await busyTick(harness.loop, 'audit-nudge')
        await idleTick(harness.loop, 'audit-nudge')
        expect(promptsTo(harness.calls, 'audit-nudge', 'auditor-loop')).toHaveLength(attempt)
      }

      await busyTick(harness.loop, 'audit-nudge')
      await idleTick(harness.loop, 'audit-nudge')

      const finished = harness.service.getAnyState(loopName)!
      expect(finished.active).toBe(false)
      expect(finished.status).toBe('errored')
      expect(finished.terminationReason).toBe('handoff_missing')
      expect(promptsTo(harness.calls, 'audit-nudge', 'auditor-loop')).toHaveLength(3)
    })

    test('an audit turn with a detected assistant error rotates to coding without a handoff nudge', async () => {
      const loopName = 'handoff-audit-assistant-error'
      const harness = createRuntimeHarness({})

      harness.service.setState(loopName, makeLoopState({ ...STATE_DEFAULTS, loopName, sessionId: 'audit-error', phase: 'auditing', auditCount: 1 }))
      harness.messagesBySession.set('audit-error', [
        {
          info: { id: 'msg-ae1', role: 'assistant', finish: 'stop', error: { name: 'UnknownError', data: { message: 'auditor crashed' } } },
          parts: [],
        },
      ])

      await idleTick(harness.loop, 'audit-error')

      const state = harness.service.getActiveState(loopName)!
      expect(state.active).toBe(true)
      expect(state.phase).toBe('coding')
      expect(promptsTo(harness.calls, 'audit-error', 'auditor-loop').some(prompt => prompt.includes('You ended your turn without calling `loop-handoff`.'))).toBe(false)

      const rows = loopTransitionsRepo.listForLoop(PROJECT_ID, loopName)
      expect(rows.some(row => row.eventType === 'audit-error' && row.fromPhase === 'auditing' && row.toPhase === 'coding')).toBe(true)
    })

    test('a duplicate audit idle after the applied handoff changes nothing and does not terminate the loop', async () => {
      const loopName = 'handoff-audit-duplicate-idle'
      const harness = createRuntimeHarness({})

      harness.service.setState(loopName, makeLoopState({ ...STATE_DEFAULTS, loopName, sessionId: 'audit-dup', phase: 'auditing', auditCount: 1 }))
      harness.messagesBySession.set('audit-dup', [
        assistantMessage('msg-ad1', 'Still missing phase two.'),
      ])
      reviewFindingsRepo.write({
        projectId: PROJECT_ID,
        loopName,
        file: 'src/plan.ts',
        line: 9,
        severity: 'bug',
        description: 'Plan phase two is missing',
      })

      await recordAuditorHandoff(harness.loop, 'audit-dup')
      await busyTick(harness.loop, 'audit-dup')
      await idleTick(harness.loop, 'audit-dup')

      const afterFirst = harness.service.getActiveState(loopName)!
      expect(afterFirst.phase).toBe('coding')
      const promptCount = harness.calls.filter(call => call.method === 'session.promptAsync').length
      const createCount = harness.calls.filter(call => call.method === 'session.create').length
      const transitionCount = loopTransitionsRepo.listForLoop(PROJECT_ID, loopName).length

      await idleTick(harness.loop, 'audit-dup')

      const stillActive = harness.service.getActiveState(loopName)!
      expect(stillActive.phase).toBe('coding')
      expect(stillActive.sessionId).toBe(afterFirst.sessionId)
      expect(harness.calls.filter(call => call.method === 'session.promptAsync')).toHaveLength(promptCount)
      expect(harness.calls.filter(call => call.method === 'session.create')).toHaveLength(createCount)
      expect(loopTransitionsRepo.listForLoop(PROJECT_ID, loopName)).toHaveLength(transitionCount)
    })

    test('a clean auditor handoff with a summary stays listed as applied after the section completes', async () => {
      const loopName = 'handoff-audit-clean-record'
      const harness = createRuntimeHarness({})

      harness.service.setState(loopName, makeLoopState({ ...STATE_DEFAULTS, loopName, sessionId: 'audit-clean',
        phase: 'auditing',
        auditCount: 1,
        totalSections: 1,
        currentSectionIndex: 0,
      }))
      sectionPlansRepo.bulkInsert({
        projectId: PROJECT_ID,
        loopName,
        sections: [{ index: 0, title: 'Only section', content: 'Only section content' }],
      })
      harness.service.startSection(loopName, 0)
      harness.messagesBySession.set('audit-clean', [
        assistantMessage('msg-ac1', 'Section is clean.'),
      ])

      await recordAuditorHandoff(harness.loop, 'audit-clean', {
        summary: { done: ['Implemented the section'], deviations: [], followUps: [] },
      })
      await idleTick(harness.loop, 'audit-clean')

      const handoffs = harness.service.listHandoffs(loopName)
      expect(handoffs).toHaveLength(1)
      expect(handoffs[0].role).toBe('auditor')
      expect(handoffs[0].status).toBe('applied')
      if (handoffs[0].role !== 'auditor') throw new Error('expected auditor handoff')
      expect(handoffs[0].payload.summary?.done).toEqual(['Implemented the section'])

      const section = harness.service.getSectionPlan(harness.service.getAnyState(loopName)!, 0)!
      expect(section.status).toBe('completed')
    })

    test('rejects a clean section handoff with empty deviations after the current section was amended, then accepts recorded deviations', async () => {
      const loopName = 'handoff-amended-section'
      const harness = createRuntimeHarness({})
      const sessionId = 'audit-amended'

      harness.service.setState(loopName, makeLoopState({
        ...STATE_DEFAULTS,
        loopName,
        sessionId,
        phase: 'auditing',
        auditCount: 1,
        totalSections: 2,
        currentSectionIndex: 0,
      }))
      sectionPlansRepo.bulkInsert({
        projectId: PROJECT_ID,
        loopName,
        sections: [
          { index: 0, title: 'Section one', content: 'Content one' },
          { index: 1, title: 'Section two', content: 'Content two' },
        ],
      })
      harness.service.startSection(loopName, 0)
      harness.messagesBySession.set(sessionId, [assistantMessage('msg-am1', 'Section reviewed.')])

      const amendment = await harness.service.adjustRemainingSections(loopName, {
        currentSection: { title: 'Section one', content: 'Revised content one' },
        rationale: 'tightened the current section acceptance criteria',
        auditorSessionId: sessionId,
      })
      expect(amendment.ok).toBe(true)

      const rejected = await harness.loop.recordHandoff({
        sessionId,
        tool: LOOP_HANDOFF_TOOL_NAME,
        args: { summary: { done: ['Implemented the section'], deviations: [], followUps: [] } },
      })
      expect(rejected.ok).toBe(false)
      if (!rejected.ok) {
        expect(rejected.error).toContain('This section was amended during audit')
        expect(rejected.error).toContain('summary.deviations')
      }

      const accepted = await harness.loop.recordHandoff({
        sessionId,
        tool: LOOP_HANDOFF_TOOL_NAME,
        args: { summary: { done: ['Implemented the section'], deviations: ['Amended acceptance criterion satisfied by the revised implementation'], followUps: [] } },
      })
      expect(accepted.ok).toBe(true)
    })
  })

  describe('durable attempt service', () => {
    test('duplicate completion key is idempotent and never recaptures the snapshot', async () => {
      const loopName = 'handoff-dup-key'
      queueSnapshotCommits([COMMIT_A])
      const service = createDurableService()
      const state = makeLoopState({ ...STATE_DEFAULTS, loopName, sessionId: 'dup-coder' })
      service.setState(loopName, state)

      expect(await service.captureAttempt(state, 'dup-coder:key-1', 'first decisions')).toBe(true)
      expect(await service.captureAttempt(state, 'dup-coder:key-1', 'second decisions')).toBe(true)

      const rows = service.getAttemptHistory(loopName)
      expect(rows.length).toBe(1)
      expect(rows[0].coderDecisions).toBe('first decisions')
      expect(vi.mocked(captureAuditSnapshot).mock.calls.length).toBe(1)
    })

    test('snapshot capture failure records a full-scope fallback attempt without a delta', async () => {
      const loopName = 'handoff-capture-failure'
      vi.mocked(captureAuditSnapshot).mockRejectedValue(new Error('git exploded'))
      const service = createDurableService()
      const state = makeLoopState({ ...STATE_DEFAULTS, loopName, sessionId: 'cf-coder' })
      service.setState(loopName, state)

      expect(await service.captureAttempt(state, 'cf:key-1', null)).toBe(true)

      const rows = service.getAttemptHistory(loopName)
      expect(rows.length).toBe(1)
      expect(rows[0].snapshotCommit).toBeNull()
      expect(rows[0].snapshotRef).toBeNull()
      expect(rows[0].previousCommit).toBeNull()
      expect(rows[0].diffSummary).toBeNull()
      expect(rows[0].fallbackReason).toBe('Checkpoint unavailable: git exploded. Review the full scope.')
      expect(vi.mocked(compareAuditSnapshots).mock.calls.length).toBe(0)
      expect(vi.mocked(deleteAuditSnapshot).mock.calls.length).toBe(0)
    })

    test('snapshot compare failure drops the delta and falls back to the full scope while keeping the new snapshot', async () => {
      const loopName = 'handoff-compare-failure'
      queueSnapshotCommits([COMMIT_A, COMMIT_B])
      const service = createDurableService()
      const state = makeLoopState({ ...STATE_DEFAULTS, loopName, sessionId: 'cmp-coder' })
      service.setState(loopName, state)

      expect(await service.captureAttempt(state, 'cmp:key-1', null)).toBe(true)
      service.replaceSession(loopName, { newSessionId: 'cmp-auditor', phase: 'auditing' })
      service.finishAttempt(service.getActiveState(loopName)!, 'dirty')
      service.replaceSession(loopName, { newSessionId: state.sessionId, phase: 'coding', iteration: 2 })

      vi.mocked(compareAuditSnapshots).mockRejectedValue(new Error('diff exploded'))
      expect(await service.captureAttempt({ ...state, iteration: 2 }, 'cmp:key-2', null)).toBe(true)

      const rows = service.getAttemptHistory(loopName, 'plan')
      expect(rows.length).toBe(2)
      const row2 = rows[1]
      expect(row2.snapshotCommit).toBe(COMMIT_B)
      expect(row2.snapshotRef).not.toBeNull()
      expect(row2.previousCommit).toBeNull()
      expect(row2.diffSummary).toBeNull()
      expect(row2.fallbackReason).toBe('Checkpoint unavailable: diff exploded. Review the full scope.')
      expect(vi.mocked(deleteAuditSnapshot).mock.calls.length).toBe(0)
    })

    test('a plan change makes the previous checkpoint ineligible and forces the full-scope fallback', async () => {
      const loopName = 'handoff-plan-change'
      queueSnapshotCommits([COMMIT_A, COMMIT_B])
      const service = createDurableService()
      const state = makeLoopState({ ...STATE_DEFAULTS, loopName, sessionId: 'pc-coder' })
      service.setState(loopName, state)

      expect(await service.captureAttempt(state, 'pc:key-1', null)).toBe(true)
      service.replaceSession(loopName, { newSessionId: 'pc-auditor', phase: 'auditing' })
      service.finishAttempt(service.getActiveState(loopName)!, 'dirty')
      service.replaceSession(loopName, { newSessionId: state.sessionId, phase: 'coding', iteration: 2 })

      plansRepo.writeForLoop(PROJECT_ID, loopName, 'Test plan v2 — amended')
      expect(await service.captureAttempt({ ...state, iteration: 2 }, 'pc:key-2', null)).toBe(true)

      const rows = service.getAttemptHistory(loopName, 'plan')
      expect(rows.length).toBe(2)
      const row2 = rows[1]
      expect(row2.planHash).not.toBe(rows[0].planHash)
      expect(row2.previousCommit).toBeNull()
      expect(row2.diffSummary).toBeNull()
      expect(row2.snapshotCommit).toBe(COMMIT_B)
      expect(row2.fallbackReason).toBe('The previous attempt was not audited, its checkpoint is unavailable, or the plan/workspace changed; review the full scope.')
      expect(vi.mocked(compareAuditSnapshots).mock.calls.length).toBe(0)
    })

    test('cancelling the loop during capture records nothing and deletes the orphan checkpoint', async () => {
      const loopName = 'handoff-cancel-capture'
      const service = createDurableService()
      const state = makeLoopState({ ...STATE_DEFAULTS, loopName, sessionId: 'cc-coder' })
      service.setState(loopName, state)

      let releaseCapture!: (value: { commit: string; ref: string }) => void
      vi.mocked(captureAuditSnapshot).mockImplementationOnce(() => new Promise(resolve => {
        releaseCapture = resolve
      }))
      const pending = service.captureAttempt(state, 'cc:key-1', 'in-flight decisions')
      service.terminate(loopName, { status: 'cancelled', reason: 'user aborted', completedAt: Date.now() })
      const capturedRef = (vi.mocked(captureAuditSnapshot).mock.calls[0] as unknown as [string, string])[1]
      releaseCapture({ commit: COMMIT_A, ref: capturedRef })

      expect(await pending).toBe(false)
      expect(service.getAttemptHistory(loopName)).toHaveLength(0)
      expect(vi.mocked(deleteAuditSnapshot)).toHaveBeenCalledWith(state.worktreeDir, capturedRef, silentLogger)
    })

    test('section-scoped capture stores the section scope and only that section findings as findingsBefore', async () => {
      const loopName = 'handoff-section-scope'
      queueSnapshotCommits([COMMIT_A])
      const service = createDurableService()
      const state = makeLoopState({
        ...STATE_DEFAULTS,
        loopName,
        sessionId: 'ss-coder',
        totalSections: 1,
        currentSectionIndex: 0,
      })
      service.setState(loopName, state)
      reviewFindingsRepo.write({
        projectId: PROJECT_ID,
        loopName,
        file: 'src/a.ts',
        line: 1,
        severity: 'bug',
        description: 'Section bug',
        sectionIndex: 0,
      })
      reviewFindingsRepo.write({
        projectId: PROJECT_ID,
        loopName,
        file: 'src/b.ts',
        line: 2,
        severity: 'warning',
        description: 'Other section warning',
        sectionIndex: 1,
      })

      expect(await service.captureAttempt(state, 'ss:key-1', null)).toBe(true)

      const rows = service.getAttemptHistory(loopName, 'section:0')
      expect(rows.length).toBe(1)
      expect(rows[0].scope).toBe('section:0')
      expect(rows[0].findingsBefore.map(f => f.file)).toEqual(['src/a.ts'])
      expect(rows[0].fallbackReason).toBe(FIRST_AUDIT_FALLBACK)
      expect(service.getAttemptHistory(loopName, 'section:1')).toHaveLength(0)
    })

    test('section-scoped attempts count cross-section and earlier-section bugs toward recurrence escalation', async () => {
      const loopName = 'handoff-section-recurrence'
      const service = createDurableService()
      const state = makeLoopState({
        ...STATE_DEFAULTS,
        loopName,
        sessionId: 'sr-coder',
        totalSections: 2,
        currentSectionIndex: 1,
      })
      service.setState(loopName, state)
      reviewFindingsRepo.write({
        projectId: PROJECT_ID,
        loopName,
        file: 'src/cross.ts',
        line: 3,
        severity: 'bug',
        description: 'Cross-section bug',
        sectionIndex: null,
      })
      reviewFindingsRepo.write({
        projectId: PROJECT_ID,
        loopName,
        file: 'src/earlier.ts',
        line: 4,
        severity: 'bug',
        description: 'Earlier-section bug',
        sectionIndex: 0,
      })

      for (let iteration = 1; iteration <= 3; iteration++) {
        expect(await service.captureAttempt({ ...state, iteration }, `sr:key-${iteration}`, null)).toBe(true)
        service.replaceSession(loopName, { newSessionId: `sr-auditor-${iteration}`, phase: 'auditing' })
        service.finishAttempt(service.getActiveState(loopName)!, 'dirty')
        service.replaceSession(loopName, { newSessionId: state.sessionId, phase: 'coding', iteration })
      }

      const rows = service.getAttemptHistory(loopName, 'section:1')
      expect(rows.length).toBe(3)
      for (const row of rows) {
        expect((row.findingsAfter ?? []).map(f => f.file).sort()).toEqual(['src/cross.ts', 'src/earlier.ts'])
      }
      const active = service.getActiveState(loopName)!
      expect(service.hasEscalatedBugFindings(active)).toBe(true)
      expect(service.buildCoderFollowUpPrompt(active)).toContain('recurred 3×')
    })

    test('attempt history and finding recurrence survive recreating the service over the same storage', async () => {
      const loopName = 'handoff-durable'
      queueSnapshotCommits([COMMIT_A, COMMIT_B, COMMIT_C])
      const serviceA = createDurableService()
      const state = makeLoopState({ ...STATE_DEFAULTS, loopName, sessionId: 'dur-coder' })
      serviceA.setState(loopName, state)
      reviewFindingsRepo.write({
        projectId: PROJECT_ID,
        loopName,
        file: 'src/race.ts',
        line: 9,
        severity: 'bug',
        description: 'Replay races on shutdown',
      })

      expect(await serviceA.captureAttempt(state, 'dur:key-1', 'first fix notes')).toBe(true)
      serviceA.replaceSession(loopName, { newSessionId: 'dur-auditor', phase: 'auditing' })
      serviceA.finishAttempt(serviceA.getActiveState(loopName)!, 'dirty')
      serviceA.replaceSession(loopName, { newSessionId: state.sessionId, phase: 'coding', iteration: 2 })
      expect(await serviceA.captureAttempt({ ...state, iteration: 2 }, 'dur:key-2', 'second fix notes')).toBe(true)
      serviceA.replaceSession(loopName, { newSessionId: 'dur-auditor-2', phase: 'auditing' })
      serviceA.finishAttempt(serviceA.getActiveState(loopName)!, 'dirty')
      serviceA.replaceSession(loopName, { newSessionId: state.sessionId, phase: 'coding', iteration: 3 })
      expect(await serviceA.captureAttempt({ ...state, iteration: 3 }, 'dur:key-3', 'third fix notes')).toBe(true)
      serviceA.replaceSession(loopName, { newSessionId: 'dur-auditor-3', phase: 'auditing' })
      serviceA.finishAttempt(serviceA.getActiveState(loopName)!, 'dirty')

      const serviceB = createDurableService()
      const rows = serviceB.getAttemptHistory(loopName)
      expect(rows.map(r => r.coderDecisions)).toEqual(['first fix notes', 'second fix notes', 'third fix notes'])
      expect(rows.map(r => r.outcome)).toEqual(['dirty', 'dirty', 'dirty'])
      const prompt = serviceB.buildContinuationPrompt(serviceB.getActiveState(loopName)!)
      expect(prompt).toContain('recurred 3×')
      expect(prompt).toContain('third fix notes')
    })

    test('a service without the attempts repo keeps the legacy in-memory decisions flow', async () => {
      const loopName = 'handoff-legacy-service'
      const legacy = createLoopService(loopsRepo, plansRepo, reviewFindingsRepo, PROJECT_ID, silentLogger)
      const state = makeLoopState({ ...STATE_DEFAULTS, loopName, sessionId: 'legacy-coder' })
      legacy.setState(loopName, state)

      expect(await legacy.captureAttempt(state, 'legacy:key-1', 'legacy decisions')).toBe(true)
      expect(legacy.buildAuditPrompt(state)).toContain('legacy decisions')
      expect(legacy.getAttemptHistory(loopName)).toHaveLength(0)
    })
  })
})
