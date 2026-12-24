import { execSync } from 'child_process'
import { mkdtempSync, rmSync, writeFileSync } from 'fs'
import { join } from 'path'
import { tmpdir } from 'os'
import { afterEach, beforeEach, describe, expect, test } from 'vitest'
import { createLoop, type Loop } from '../../src/loop/runtime'
import { createLoopService } from '../../src/loop/service'
import { makeLoopState } from '../helpers/loop-fixtures'
import { createFakeForgeClient, type RecordedCall } from '../helpers/fake-client'
import { createTestDb, type TestDb } from '../helpers/test-db'
import { createCapturingLogger, createMockLogger } from '../helpers/logger'
import { recordAuditorHandoff, recordCoderHandoff } from '../helpers/loop-handoff'
import { createLoopsRepo } from '../../src/storage/repos/loops-repo'
import { createPlansRepo } from '../../src/storage/repos/plans-repo'
import { createReviewFindingsRepo } from '../../src/storage/repos/review-findings-repo'
import { createSectionPlansRepo } from '../../src/storage/repos/section-plans-repo'
import { createPlanAmendmentsRepo } from '../../src/storage/repos/plan-amendments-repo'
import { createLoopTransitionsRepo } from '../../src/storage/repos/loop-transitions-repo'
import { createLoopChecksRepo } from '../../src/storage/repos/loop-checks-repo'
import { __resetIdleGate } from '../../src/loop/idle-gate'
import { __resetInFlightGuard } from '../../src/loop/in-flight-guard'
import { __resetLoopRuntimeSharedState } from '../../src/loop/runtime'
import { computeWorktreeState } from '../../src/utils/audit-snapshot'
import { defaultGitService } from '../../src/utils/git-service'
import { LOOP_HANDOFF_TOOL_NAME } from '../../src/constants/loop'
import { coderPayload } from '../helpers/loop-handoff'
import type { PluginConfig } from '../../src/types'
import { loopStateToRow, type LoopState } from '../../src/loop/state'

const PROJECT_ID = 'test-project'

const CONFIG: PluginConfig = {
  executionModel: 'exec/model',
  auditorModel: 'audit/model',
  auditorVariant: 'aud-var',
  loop: { enabled: true, defaultMaxIterations: 30 },
}

function git(cwd: string, args: string): string {
  return execSync(`git ${args}`, { cwd, encoding: 'utf-8' }).trim()
}

function createRepos(db: TestDb['db']) {
  return {
    loopsRepo: createLoopsRepo(db),
    plansRepo: createPlansRepo(db),
    reviewFindingsRepo: createReviewFindingsRepo(db),
    sectionPlansRepo: createSectionPlansRepo(db),
    planAmendmentsRepo: createPlanAmendmentsRepo(db),
    loopTransitionsRepo: createLoopTransitionsRepo(db),
    loopChecksRepo: createLoopChecksRepo(db),
  }
}

function promptsMatching(calls: RecordedCall[], agent?: string): Array<{ sessionID?: string; agent?: string; model?: { providerID: string; modelID: string }; variant?: string; text: string }> {
  return calls
    .filter((call) => call.method === 'session.promptAsync')
    .map((call) => call.params as { sessionID?: string; agent?: string; model?: { providerID: string; modelID: string }; variant?: string; parts?: Array<{ text?: string }> })
    .filter((params) => agent === undefined || params.agent === agent)
    .map((params) => ({
      sessionID: params.sessionID,
      agent: params.agent,
      model: params.model,
      variant: params.variant,
      text: params.parts?.[0]?.text ?? '',
    }))
}

async function busyTick(loop: Loop, sessionId: string): Promise<void> {
  await loop.tick({ type: 'session.status', properties: { status: { type: 'busy' }, sessionID: sessionId } })
}

async function idleTick(loop: Loop, sessionId: string): Promise<void> {
  await loop.tick({ type: 'session.status', properties: { status: { type: 'idle' }, sessionID: sessionId } })
}

async function settle(loop: Loop, sessionId: string): Promise<void> {
  await busyTick(loop, sessionId)
  await idleTick(loop, sessionId)
}

describe('lead-directed loop flow', () => {
  let testDb: TestDb
  let tempDirs: string[] = []
  let currentLoop: Loop | null = null

  function createWorktree(): string {
    const dir = mkdtempSync(join(tmpdir(), 'forge-lead-flow-'))
    tempDirs.push(dir)
    git(dir, 'init')
    git(dir, 'config user.email test@example.com')
    git(dir, 'config user.name Test')
    git(dir, 'config core.excludesFile /dev/null')
    writeFileSync(join(dir, 'README.md'), 'base\n', 'utf-8')
    git(dir, 'add -A')
    git(dir, 'commit -m init')
    return dir
  }

  function buildHarness(options: {
    withChecksRepo?: boolean
    worktree?: string
    config?: Partial<PluginConfig>
    status?: () => Promise<Record<string, unknown>>
    abort?: (params: { sessionID: string; directory?: string }) => Promise<void>
    getParentSessionId?: (sessionId: string) => Promise<string | null>
  } = {}) {
    const worktreeDir = options.worktree ?? createWorktree()
    const repos = createRepos(testDb.db)
    const { logger, logs } = createCapturingLogger()
    let sessionCounter = 0
    const { client, calls } = createFakeForgeClient({
      session: {
        create: (async () => ({ id: `lead-ses-${++sessionCounter}` })) as any,
        messages: (async () => []) as any,
        status: (options.status ?? (async () => ({}))) as any,
        abort: options.abort as any,
      },
    })
    const config = { ...CONFIG, ...(options.config ?? {}) }
    const loop = createLoop({
      loopsRepo: repos.loopsRepo,
      plansRepo: repos.plansRepo,
      reviewFindingsRepo: repos.reviewFindingsRepo,
      sectionPlansRepo: repos.sectionPlansRepo,
      planAmendmentsRepo: repos.planAmendmentsRepo,
      loopTransitionsRepo: repos.loopTransitionsRepo,
      loopChecksRepo: options.withChecksRepo ? repos.loopChecksRepo : undefined,
      projectId: PROJECT_ID,
      client,
      logger,
      getConfig: () => config,
      gitService: defaultGitService,
      getParentSessionId: options.getParentSessionId,
    })
    currentLoop = loop
    return { loop, calls, logger, logs, worktreeDir, ...repos, service: loop.service }
  }

  function startLoop(
    harness: ReturnType<typeof buildHarness>,
    loopName: string,
    sections: string[] = [],
  ): void {
    const initial = makeLoopState({
      loopName,
      sessionId: 'initial-lead',
      worktreeDir: harness.worktreeDir,
      projectDir: harness.worktreeDir,
      worktree: true,
      phase: 'coding',
      iteration: 1,
      maxIterations: 30,
      prompt: '# Plan\n\nImplement the feature.',
      totalSections: 0,
      currentSectionIndex: 0,
      executionModel: CONFIG.executionModel,
      auditorModel: CONFIG.auditorModel,
      auditorVariant: CONFIG.auditorVariant,
    })
    harness.loop.start({ state: initial })
    if (sections.length > 0) {
      harness.sectionPlansRepo.bulkInsert({
        projectId: PROJECT_ID,
        loopName,
        sections: sections.map((title, index) => ({ index, title, content: `## ${title}\nImplement ${title}` })),
      })
      harness.service.setTotalSections(loopName, sections.length)
      harness.service.startSection(loopName, 0)
    }
  }

  beforeEach(() => {
    testDb = createTestDb()
    __resetIdleGate()
    __resetInFlightGuard()
    __resetLoopRuntimeSharedState()
  })

  afterEach(() => {
    if (currentLoop) {
      currentLoop.clearAllRetryTimeouts()
      currentLoop = null
    }
    testDb.cleanup()
    for (const dir of tempDirs.splice(0)) {
      try {
        rmSync(dir, { recursive: true, force: true })
      } catch {
      }
    }
    __resetIdleGate()
    __resetInFlightGuard()
    __resetLoopRuntimeSharedState()
  })

  test('each lead handoff completes and commits its section, starts a fresh lead session on the auditor model, and starts no review until the last section', async () => {
    const harness = buildHarness()
    const loopName = 'lead-sections'
    startLoop(harness, loopName, ['One', 'Two', 'Three'])
    const initialCommits = Number(git(harness.worktreeDir, 'rev-list --count HEAD'))

    const sessions: string[] = ['initial-lead']
    for (let index = 0; index < 3; index++) {
      const state = harness.service.getActiveState(loopName)!
      expect(state.phase).toBe('coding')
      expect(state.currentSectionIndex).toBe(index)
      const sessionId = state.sessionId
      expect(sessions).toContain(sessionId)
      expect(promptsMatching(harness.calls, 'auditor-loop')).toHaveLength(0)

      writeFileSync(join(harness.worktreeDir, `section-${index}.txt`), `done ${index}\n`, 'utf-8')
      await recordCoderHandoff(harness.loop, sessionId)
      await settle(harness.loop, sessionId)

      const sectionRow = harness.sectionPlansRepo.get(PROJECT_ID, loopName, index)!
      expect(sectionRow.status).toBe('completed')
      expect(sectionRow.checkpointCommit).toBeTruthy()
      expect(Number(git(harness.worktreeDir, 'rev-list --count HEAD'))).toBe(initialCommits + index + 1)

      const after = harness.service.getActiveState(loopName)!
      if (index < 2) {
        expect(after.phase).toBe('coding')
        expect(after.currentSectionIndex).toBe(index + 1)
        expect(after.sessionId).not.toBe(sessionId)
        expect(sessions).not.toContain(after.sessionId)
        sessions.push(after.sessionId)
        const leadPrompt = promptsMatching(harness.calls, 'lead-loop').at(-1)!
        expect(leadPrompt.sessionID).toBe(after.sessionId)
        expect(leadPrompt.model).toEqual({ providerID: 'audit', modelID: 'model' })
        expect(leadPrompt.variant).toBe('aud-var')
      } else {
        expect(after.phase).toBe('auditing')
        expect(after.sessionId).not.toBe(sessionId)
        const reviewPrompts = promptsMatching(harness.calls, 'auditor-loop')
        expect(reviewPrompts).toHaveLength(1)
        expect(reviewPrompts[0].sessionID).toBe(after.sessionId)
        expect(reviewPrompts[0].model).toEqual({ providerID: 'audit', modelID: 'model' })
        expect(reviewPrompts[0].variant).toBe('aud-var')
      }
    }
  })

  test('a clean whole-branch review completes the loop', async () => {
    const harness = buildHarness()
    const loopName = 'lead-clean'
    startLoop(harness, loopName, ['Only'])
    await recordCoderHandoff(harness.loop, 'initial-lead')
    await settle(harness.loop, 'initial-lead')

    const reviewState = harness.service.getActiveState(loopName)!
    expect(reviewState.phase).toBe('auditing')
    expect(reviewState.sessionId).not.toBe('initial-lead')

    await recordAuditorHandoff(harness.loop, reviewState.sessionId)
    await settle(harness.loop, reviewState.sessionId)

    const finalState = harness.service.getAnyState(loopName)!
    expect(finalState.status).toBe('completed')
    expect(finalState.auditCount).toBe(1)
  })

  test('a bug finding sends the branch to one fresh lead fix session, then a fresh review, and clean completes', async () => {
    const harness = buildHarness()
    const loopName = 'lead-fix'
    startLoop(harness, loopName, ['Only'])
    await recordCoderHandoff(harness.loop, 'initial-lead')
    await settle(harness.loop, 'initial-lead')
    const firstReview = harness.service.getActiveState(loopName)!
    expect(firstReview.phase).toBe('auditing')

    harness.reviewFindingsRepo.write({
      projectId: PROJECT_ID,
      loopName,
      file: 'src/app.ts',
      line: 12,
      severity: 'bug',
      description: 'Fix the dropped second event',
    })
    await recordAuditorHandoff(harness.loop, firstReview.sessionId)
    await settle(harness.loop, firstReview.sessionId)

    const fixState = harness.service.getActiveState(loopName)!
    expect(fixState.phase).toBe('coding')
    expect(fixState.sessionId).not.toBe(firstReview.sessionId)
    expect(fixState.sessionId).not.toBe('initial-lead')
    const fixPrompt = promptsMatching(harness.calls, 'lead-loop').at(-1)!
    expect(fixPrompt.sessionID).toBe(fixState.sessionId)
    expect(fixPrompt.model).toEqual({ providerID: 'audit', modelID: 'model' })
    expect(fixPrompt.text).toContain('Fix the dropped second event')

    await recordCoderHandoff(harness.loop, fixState.sessionId)
    await settle(harness.loop, fixState.sessionId)

    const secondReview = harness.service.getActiveState(loopName)!
    expect(secondReview.phase).toBe('auditing')
    expect(secondReview.sessionId).not.toBe(firstReview.sessionId)
    expect(secondReview.sessionId).not.toBe(fixState.sessionId)
    const reviewPrompts = promptsMatching(harness.calls, 'auditor-loop')
    expect(reviewPrompts).toHaveLength(2)
    expect(reviewPrompts[1].sessionID).toBe(secondReview.sessionId)

    harness.reviewFindingsRepo.delete(PROJECT_ID, 'src/app.ts', 12, { loopName })
    await recordAuditorHandoff(harness.loop, secondReview.sessionId)
    await settle(harness.loop, secondReview.sessionId)

    const finalState = harness.service.getAnyState(loopName)!
    expect(finalState.status).toBe('completed')
    expect(finalState.auditCount).toBe(2)
  })

  test('terminating a loop with a busy child aborts the child before the lead', async () => {
    let childBusy = true
    const harness = buildHarness({
      status: async () => ({
        'initial-lead': { type: 'busy' },
        'busy-child': { type: childBusy ? 'busy' : 'idle' },
      }),
      abort: async (params) => {
        if (params.sessionID === 'busy-child') childBusy = false
      },
      getParentSessionId: async (sessionId) => (sessionId === 'busy-child' ? 'initial-lead' : null),
    })
    const loopName = 'lead-terminate-child'
    startLoop(harness, loopName)

    await harness.loop.terminate(loopName, { kind: 'user_aborted' })

    const aborted = harness.calls
      .filter((call) => call.method === 'session.abort')
      .map((call) => (call.params as { sessionID: string }).sessionID)
    expect(aborted).toEqual(['busy-child', 'initial-lead'])
    expect(harness.service.getAnyState(loopName)!.status).toBe('cancelled')
  })

  test('pausing a loop with a busy child aborts the child before the lead', async () => {
    let childBusy = true
    const harness = buildHarness({
      status: async () => ({
        'busy-child': { type: childBusy ? 'busy' : 'idle' },
      }),
      abort: async (params) => {
        if (params.sessionID === 'busy-child') childBusy = false
      },
      getParentSessionId: async (sessionId) => (sessionId === 'busy-child' ? 'initial-lead' : null),
    })
    const loopName = 'lead-pause-child'
    startLoop(harness, loopName)

    await expect(harness.loop.pause(loopName)).resolves.toEqual({ kind: 'paused' })

    const aborted = harness.calls
      .filter((call) => call.method === 'session.abort')
      .map((call) => (call.params as { sessionID: string }).sessionID)
    expect(aborted).toEqual(['busy-child', 'initial-lead'])
    expect(harness.service.getAnyState(loopName)!.status).toBe('paused')
  })

  test('with no child sessions only the lead is aborted', async () => {
    const harness = buildHarness()
    const pauseLoop = 'lead-pause-no-child'
    startLoop(harness, pauseLoop)
    await expect(harness.loop.pause(pauseLoop)).resolves.toEqual({ kind: 'paused' })

    const terminateLoopName = 'lead-terminate-no-child'
    startLoop(harness, terminateLoopName)
    await harness.loop.terminate(terminateLoopName, { kind: 'user_aborted' })

    const aborted = harness.calls
      .filter((call) => call.method === 'session.abort')
      .map((call) => (call.params as { sessionID: string }).sessionID)
    expect(aborted).toEqual(['initial-lead', 'initial-lead'])
  })

  test('warnings never block completion', async () => {
    const harness = buildHarness()
    const loopName = 'lead-warnings'
    startLoop(harness, loopName)
    await recordCoderHandoff(harness.loop, 'initial-lead')
    await settle(harness.loop, 'initial-lead')
    const reviewState = harness.service.getActiveState(loopName)!
    expect(reviewState.phase).toBe('auditing')

    harness.reviewFindingsRepo.write({
      projectId: PROJECT_ID,
      loopName,
      file: 'src/app.ts',
      line: 3,
      severity: 'warning',
      description: 'Consider renaming this helper',
    })
    await recordAuditorHandoff(harness.loop, reviewState.sessionId)
    await settle(harness.loop, reviewState.sessionId)

    const finalState = harness.service.getAnyState(loopName)!
    expect(finalState.status).toBe('completed')
  })

  test('a pass claim without a loop-check record is rejected, and accepted once a matching pass is recorded', async () => {
    const harness = buildHarness({ withChecksRepo: true })
    const loopName = 'lead-checks'
    startLoop(harness, loopName)
    const rejected = await harness.loop.recordHandoff({
      sessionId: 'initial-lead',
      tool: LOOP_HANDOFF_TOOL_NAME,
      args: coderPayload({
        verification: [{ command: 'echo ok', cwd: '.', outcome: 'pass' }],
      }),
    })
    expect(rejected.ok).toBe(false)
    if (!rejected.ok) {
      expect(rejected.error).toContain('Handoff rejected:')
      expect(rejected.error).toContain('no loop-check run recorded')
    }

    const stateHash = await computeWorktreeState(harness.worktreeDir, harness.logger)
    harness.loopChecksRepo.record({
      projectId: PROJECT_ID,
      loopName,
      sessionId: 'initial-lead',
      sectionIndex: null,
      command: 'echo ok',
      cwd: '.',
      exitCode: 0,
      durationMs: 5,
      stateBefore: stateHash,
      stateAfter: stateHash,
      reportPath: null,
    })
    const accepted = await harness.loop.recordHandoff({
      sessionId: 'initial-lead',
      tool: LOOP_HANDOFF_TOOL_NAME,
      args: coderPayload({
        verification: [{ command: 'echo ok', cwd: '.', outcome: 'pass' }],
      }),
    })
    expect(accepted.ok).toBe(true)
  })

  test('a lead provider limit moves to the next auditor fallback model instead of ending the loop', async () => {
    const harness = buildHarness({
      config: { auditorFallbackModels: [{ model: 'backup/model', variant: 'backup-var' }] },
    })
    const loopName = 'lead-fallback'
    startLoop(harness, loopName)

    await harness.loop.tick({
      type: 'session.error',
      properties: {
        sessionID: 'initial-lead',
        error: { data: { message: 'forbidden', statusCode: 403 } },
      },
    })

    const state = harness.service.getActiveState(loopName)!
    expect(state.active).toBe(true)
    expect(state.auditorFallbackIndex).toBe(1)
    const prompts = promptsMatching(harness.calls, 'lead-loop')
    expect(prompts).toHaveLength(1)
    expect(prompts[0].sessionID).toBe('initial-lead')
    expect(prompts[0].model).toEqual({ providerID: 'backup', modelID: 'model' })
    expect(prompts[0].variant).toBe('backup-var')
    expect(prompts[0].text).toContain('provider limit')
  })

  test('audit session errors start fresh review sessions and stop immediate retries after three errors without ending the loop', async () => {
    const harness = buildHarness()
    const loopName = 'lead-review-errors'
    startLoop(harness, loopName)
    await recordCoderHandoff(harness.loop, 'initial-lead')
    await settle(harness.loop, 'initial-lead')

    const reviewSessionIds: string[] = []
    const first = harness.service.getActiveState(loopName)!
    expect(first.phase).toBe('auditing')
    reviewSessionIds.push(first.sessionId)

    for (let attempt = 1; attempt <= 2; attempt++) {
      const current = harness.service.getActiveState(loopName)!
      await harness.loop.tick({
        type: 'session.error',
        properties: {
          sessionID: current.sessionId,
          error: { name: 'Error', data: { message: 'boom' } },
        },
      })
      const next = harness.service.getActiveState(loopName)!
      expect(next.phase).toBe('auditing')
      expect(next.errorCount).toBe(attempt)
      expect(next.sessionId).not.toBe(current.sessionId)
      reviewSessionIds.push(next.sessionId)
    }

    const third = harness.service.getActiveState(loopName)!
    await harness.loop.tick({
      type: 'session.error',
      properties: {
        sessionID: third.sessionId,
        error: { name: 'Error', data: { message: 'boom' } },
      },
    })

    const afterThird = harness.service.getActiveState(loopName)!
    expect(afterThird).not.toBeNull()
    expect(afterThird.active).toBe(true)
    expect(afterThird.status).toBe('running')
    expect(afterThird.phase).toBe('auditing')
    expect(afterThird.errorCount).toBe(3)
    expect(afterThird.sessionId).toBe(third.sessionId)
    expect(afterThird.terminationReason).toBeUndefined()
    expect(reviewSessionIds).toHaveLength(3)
    expect(new Set(reviewSessionIds).size).toBe(3)
  })

  test('resolveResumePoint table', () => {
    const db = testDb.db
    const repos = createRepos(db)
    const service = createLoopService(
      repos.loopsRepo,
      repos.plansRepo,
      repos.reviewFindingsRepo,
      PROJECT_ID,
      createMockLogger(),
      undefined,
      undefined,
      repos.sectionPlansRepo,
    )

    const setupSections = (loopName: string, statuses: Array<'pending' | 'in_progress' | 'completed'>) => {
      repos.sectionPlansRepo.bulkInsert({
        projectId: PROJECT_ID,
        loopName,
        sections: statuses.map((_, index) => ({ index, title: `S${index + 1}`, content: `content ${index}` })),
      })
      statuses.forEach((status, index) => {
        if (status !== 'pending') repos.sectionPlansRepo.setStatus(PROJECT_ID, loopName, index, status)
      })
    }

    const register = (state: LoopState) => repos.loopsRepo.insert(loopStateToRow({ ...state, sessionId: `${state.loopName}-session` }, PROJECT_ID), { lastAuditResult: null })

    const currentOpen = makeLoopState({ loopName: 'rp-current-open', phase: 'coding', totalSections: 3, currentSectionIndex: 1 })
    register(currentOpen)
    setupSections('rp-current-open', ['completed', 'in_progress', 'pending'])
    expect(service.resolveResumePoint(currentOpen)).toEqual({ phase: 'coding', sectionIndex: 1 })

    const nextReady = makeLoopState({ loopName: 'rp-next-ready', phase: 'coding', totalSections: 3, currentSectionIndex: 0 })
    register(nextReady)
    setupSections('rp-next-ready', ['completed', 'pending', 'pending'])
    expect(service.resolveResumePoint(nextReady)).toEqual({ phase: 'coding', sectionIndex: 1 })

    const allDoneAuditing = makeLoopState({ loopName: 'rp-done-auditing', phase: 'auditing', totalSections: 2, currentSectionIndex: 1 })
    register(allDoneAuditing)
    setupSections('rp-done-auditing', ['completed', 'completed'])
    expect(service.resolveResumePoint(allDoneAuditing)).toEqual({ phase: 'auditing', sectionIndex: 1 })

    const allDoneCodingNoBugs = makeLoopState({ loopName: 'rp-done-coding-clean', phase: 'coding', totalSections: 2, currentSectionIndex: 1 })
    register(allDoneCodingNoBugs)
    setupSections('rp-done-coding-clean', ['completed', 'completed'])
    expect(service.resolveResumePoint(allDoneCodingNoBugs)).toEqual({ phase: 'auditing', sectionIndex: 1 })

    const allDoneCodingWithBug = makeLoopState({ loopName: 'rp-done-coding-bug', phase: 'coding', totalSections: 2, currentSectionIndex: 1 })
    register(allDoneCodingWithBug)
    setupSections('rp-done-coding-bug', ['completed', 'completed'])
    repos.reviewFindingsRepo.write({
      projectId: PROJECT_ID,
      loopName: 'rp-done-coding-bug',
      file: 'a.ts',
      line: 1,
      severity: 'bug',
      description: 'open bug',
    })
    expect(service.resolveResumePoint(allDoneCodingWithBug)).toEqual({ phase: 'coding', sectionIndex: 1 })

    const plainAuditing = makeLoopState({ loopName: 'rp-plain-auditing', phase: 'auditing', totalSections: 0, currentSectionIndex: 0 })
    expect(service.resolveResumePoint(plainAuditing)).toEqual({ phase: 'auditing', sectionIndex: 0 })

    const plainCoding = makeLoopState({ loopName: 'rp-plain-coding', phase: 'coding', totalSections: 0, currentSectionIndex: 0 })
    expect(service.resolveResumePoint(plainCoding)).toEqual({ phase: 'coding', sectionIndex: 0 })

    const plainPostAction = makeLoopState({ loopName: 'rp-plain-post', phase: 'post_action', totalSections: 0, currentSectionIndex: 0 })
    expect(service.resolveResumePoint(plainPostAction)).toEqual({ phase: 'coding', sectionIndex: 0 })
  })
})
