import { describe, test, expect, beforeEach, afterEach } from 'vitest'
import {
  auditorHandoffSchema,
  coderHandoffSchema,
  formatCoderHandoff,
  formatPostActionReport,
  formatPostActionSummary,
  formatReviewResult,
  formatSectionSummary,
  handoffCompletionKey,
  handoffRoleForPhase,
  postActionCompleteSchema,
  type PostActionCompletePayload,
} from '../../src/loop/handoff'
import { createLoopService } from '../../src/loop/service'
import { createLoopsRepo, type LoopRow } from '../../src/storage/repos/loops-repo'
import { createPlansRepo } from '../../src/storage/repos/plans-repo'
import { createReviewFindingsRepo } from '../../src/storage/repos/review-findings-repo'
import { coderPayload, postActionPayload } from '../helpers/loop-handoff'
import { createMockLogger } from '../helpers/logger'
import { createTestDb } from '../helpers/test-db'

const silentLogger = createMockLogger()

const mixedOutcomePayload: PostActionCompletePayload = {
  outcome: 'completed_with_issues',
  steps: [
    { name: 'open-pr', status: 'done', detail: 'PR #12' },
    { name: 'merge', status: 'skipped' },
    { name: 'notify', status: 'failed', detail: 'webhook missing' },
  ],
  followUps: [],
}

describe('handoff schemas', () => {
  test('coder schema requires at least one change and one verification check', () => {
    expect(coderHandoffSchema.safeParse(coderPayload()).success).toBe(true)
    expect(coderHandoffSchema.safeParse(coderPayload({ changes: [] })).success).toBe(false)
    expect(coderHandoffSchema.safeParse(coderPayload({ verification: [] })).success).toBe(false)
    expect(coderHandoffSchema.safeParse(coderPayload({
      changes: [{ summary: '   ', reason: 'because' }],
    })).success).toBe(false)
  })

  test('coder schema defaults deviations and followUps to empty lists', () => {
    const parsed = coderHandoffSchema.parse({
      changes: [{ summary: 'did a thing', reason: 'needed' }],
      verification: [{ command: 'true', cwd: '.', outcome: 'not-run' }],
    })
    expect(parsed.deviations).toEqual([])
    expect(parsed.followUps).toEqual([])
  })

  test('coder schema strips changedAfter from verification entries', () => {
    const parsed = coderHandoffSchema.parse({
      ...coderPayload(),
      verification: [{ command: 'true', cwd: '.', outcome: 'pass', changedAfter: false }],
    })
    expect(parsed.verification[0]).toEqual({ command: 'true', cwd: '.', outcome: 'pass' })
    expect(parsed.verification[0]).not.toHaveProperty('changedAfter')
  })

  test('auditor schema allows empty notes and rejects a summary', () => {
    expect(auditorHandoffSchema.safeParse({}).success).toBe(true)
    expect(auditorHandoffSchema.safeParse({ notes: 'looks clear' }).success).toBe(true)
    expect(auditorHandoffSchema.safeParse({ summary: { done: ['shipped it'] } }).success).toBe(false)
  })

  test('post-action schema rejects a payload without steps', () => {
    expect(postActionCompleteSchema.safeParse(postActionPayload()).success).toBe(true)
    expect(postActionCompleteSchema.safeParse({
      outcome: 'completed',
      followUps: [],
    }).success).toBe(false)
    expect(postActionCompleteSchema.safeParse({ ...postActionPayload(), steps: [] }).success).toBe(false)
  })

  test('handoffRoleForPhase maps every loop phase and rejects unknown phases', () => {
    expect(handoffRoleForPhase('coding')).toBe('coder')
    expect(handoffRoleForPhase('auditing')).toBe('auditor')
    expect(handoffRoleForPhase('post_action')).toBe('post_action')
    expect(handoffRoleForPhase('decomposing')).toBeNull()
  })
})

describe('handoff renderers', () => {
  test('formatCoderHandoff renders changes, deviations, verification, follow-ups, and notes', () => {
    const text = formatCoderHandoff(coderPayload({
      deviations: [{ planItem: 'use a queue', actual: 'used a lock', reason: 'one process only' }],
      verification: [
        { command: 'pnpm typecheck', cwd: 'repo', outcome: 'pass' },
        { command: 'pnpm test', cwd: 'repo', outcome: 'not-run' },
      ],
      followUps: ['add a stress test'],
      notes: 'Reviewer should re-read the repo layer.',
    }))

    expect(text).toContain('### Changes')
    expect(text).toContain('- Implemented the requested change — Satisfies the section acceptance criteria')
    expect(text).toContain('### Deviations')
    expect(text).toContain('- use a queue — used a lock (one process only)')
    expect(text).toContain('### Verification')
    expect(text).toContain('- `pnpm typecheck` in `repo` — pass')
    expect(text).toContain('- `pnpm test` in `repo` — not-run')
    expect(text).not.toContain('code changed afterwards')
    expect(text).toContain('### Follow-ups\n- add a stress test')
    expect(text).toContain('### Notes')
    expect(text).toContain('Reviewer should re-read the repo layer.')
  })

  test('formatCoderHandoff renders none for empty deviations, follow-ups, and absent notes', () => {
    const text = formatCoderHandoff(coderPayload())
    const deviationSection = text.split('### Deviations\n')[1].split('\n### Verification')[0]
    const followUpSection = text.split('### Follow-ups\n')[1].split('\n### Notes')[0]
    expect(deviationSection).toBe('none')
    expect(followUpSection).toBe('none')
    expect(text.endsWith('### Notes\nnone')).toBe(true)
  })

  test('formatSectionSummary renders coder changes, deviations, and follow-ups as bullets', () => {
    expect(formatSectionSummary(coderPayload({
      changes: [
        { summary: 'built it', reason: 'plan said so' },
        { summary: 'tested it', reason: 'acceptance criteria' },
      ],
      deviations: [{ planItem: 'use a queue', actual: 'used a lock', reason: 'one process only' }],
      followUps: ['document later'],
    }))).toEqual({
      done: '- built it — plan said so\n- tested it — acceptance criteria',
      deviations: '- use a queue — used a lock (one process only)',
      followUps: '- document later',
    })
  })

  test('formatSectionSummary renders none for empty deviations and follow-ups', () => {
    expect(formatSectionSummary(coderPayload())).toEqual({
      done: '- Implemented the requested change — Satisfies the section acceptance criteria',
      deviations: 'none',
      followUps: 'none',
    })
  })

  test('formatReviewResult renders the verdict, counts, and notes', () => {
    const text = formatReviewResult(
      { notes: 'Second review of this branch.' },
      { clean: false, blockingBugs: 2, warnings: 1 },
    )

    expect(text).toContain('Verdict: dirty')
    expect(text).toContain('Blocking bugs: 2')
    expect(text).toContain('Warnings: 1')
    expect(text).toContain('### Notes\nSecond review of this branch.')
  })

  test('formatReviewResult renders none for absent notes', () => {
    const text = formatReviewResult({}, { clean: true, blockingBugs: 0, warnings: 0 })
    expect(text).toContain('Verdict: clean')
    expect(text).toContain('Blocking bugs: 0')
    expect(text).toContain('Warnings: 0')
    expect(text.endsWith('### Notes\nnone')).toBe(true)
  })

  test('formatPostActionReport renders the outcome, steps table, and follow-ups', () => {
    const text = formatPostActionReport(postActionPayload({ ...mixedOutcomePayload, followUps: ['rerun the release job'] }))

    expect(text).toContain('Outcome: completed_with_issues')
    expect(text).toContain('| Step | Status | Detail |')
    expect(text).toContain('| open-pr | done | PR #12 |')
    expect(text).toContain('| merge | skipped |  |')
    expect(text).toContain('### Follow-ups\n- rerun the release job')
    expect(text).toContain('### Notes\nnone')
  })

  test('formatPostActionSummary reports outcome and step counts on one line', () => {
    expect(formatPostActionSummary(postActionPayload(mixedOutcomePayload))).toBe(
      'completed_with_issues — 1/3 steps done, 1 skipped, 1 failed',
    )
  })

  test('handoffCompletionKey is derived from the persisted id', () => {
    expect(handoffCompletionKey({ id: 7 })).toBe('handoff:7')
  })
})

describe('LoopService handoff store', () => {
  let testDb: ReturnType<typeof createTestDb>
  let db: ReturnType<typeof createTestDb>['db']
  let loopsRepo: ReturnType<typeof createLoopsRepo>
  let service: ReturnType<typeof createLoopService>

  const loopRow: LoopRow = {
    projectId: 'handoff-project',
    loopName: 'handoff-loop',
    status: 'running',
    currentSessionId: 'coder-session',
    worktree: false,
    worktreeDir: '/tmp/handoff-wt',
    worktreeBranch: null,
    projectDir: '/tmp/handoff-proj',
    maxIterations: 5,
    iteration: 1,
    auditCount: 0,
    errorCount: 0,
    phase: 'coding',
    executionModel: null,
    auditorModel: null,
    modelFailed: false,
    sandbox: false,
    sandboxContainer: null,
    startedAt: 1,
    completedAt: null,
    terminationReason: null,
    completionSummary: null,
    workspaceId: null,
    hostSessionId: null,
    currentSectionIndex: 0,
    totalSections: 1,
    executionVariant: null,
    auditorVariant: null,
    baseCommit: null,
    standbySessionId: null,
  }

  beforeEach(() => {
    testDb = createTestDb()
    db = testDb.db
    loopsRepo = createLoopsRepo(db)
    loopsRepo.insert(loopRow, { lastAuditResult: null })
    service = createLoopService(
      loopsRepo,
      createPlansRepo(db),
      createReviewFindingsRepo(db),
      loopRow.projectId,
      silentLogger,
    )
  })

  afterEach(() => {
    testDb.cleanup()
  })

  test('injects the loop project and stores, applies, discards, and lists handoffs', () => {
    const first = service.recordPendingHandoff({
      loopName: loopRow.loopName,
      sessionId: 'coder-session',
      role: 'coder',
      phase: 'coding',
      sectionIndex: 0,
      iteration: 1,
      payload: coderPayload(),
    })
    expect(first.replaced).toBe(false)
    expect(first.record.projectId).toBe(loopRow.projectId)

    expect(service.getPendingHandoff(loopRow.loopName)?.id).toBe(first.record.id)
    expect(service.applyPendingHandoff(loopRow.loopName, 'other-session', 'coder')).toBeNull()
    expect(service.applyPendingHandoff(loopRow.loopName, 'coder-session', 'coder')?.status).toBe('applied')

    const second = service.recordPendingHandoff({
      loopName: loopRow.loopName,
      sessionId: 'auditor-session',
      role: 'auditor',
      phase: 'auditing',
      sectionIndex: 0,
      iteration: 1,
      payload: { notes: 'looks clear' },
    })
    expect(second.replaced).toBe(false)
    service.discardPendingHandoff(loopRow.loopName)

    expect(service.getPendingHandoff(loopRow.loopName)).toBeNull()
    expect(service.listHandoffs(loopRow.loopName).map((record) => record.status)).toEqual(['applied', 'discarded'])
  })

  test('lists handoffs stored by earlier versions with legacy fields', () => {
    const now = Date.now()
    db.prepare(`
      INSERT INTO loop_handoffs (
        project_id, loop_name, session_id, role, phase, section_index, iteration, payload, status, created_at, resolved_at
      ) VALUES (?, ?, ?, 'coder', 'coding', 0, 1, ?, 'pending', ?, NULL)
    `).run(loopRow.projectId, loopRow.loopName, 'legacy-coder', JSON.stringify({
      changes: [{ summary: 'old change', reason: 'old reason' }],
      deviations: [],
      verification: [{ command: 'pnpm test', cwd: '.', outcome: 'pass', changedAfter: false }],
    }), now)
    db.prepare("UPDATE loop_handoffs SET status = 'applied', resolved_at = ? WHERE project_id = ? AND loop_name = ?").run(now, loopRow.projectId, loopRow.loopName)
    db.prepare(`
      INSERT INTO loop_handoffs (
        project_id, loop_name, session_id, role, phase, section_index, iteration, payload, status, created_at, resolved_at
      ) VALUES (?, ?, ?, 'auditor', 'auditing', 0, 1, ?, 'pending', ?, NULL)
    `).run(loopRow.projectId, loopRow.loopName, 'legacy-auditor', JSON.stringify({
      summary: { done: ['old done'], deviations: [], followUps: [] },
      notes: 'old notes',
    }), now + 1)

    const records = service.listHandoffs(loopRow.loopName)
    expect(records).toHaveLength(2)
    const coder = records.find((record) => record.role === 'coder')
    const auditor = records.find((record) => record.role === 'auditor')
    if (coder?.role !== 'coder' || auditor?.role !== 'auditor') throw new Error('expected both roles')
    expect(coder.payload.followUps).toEqual([])
    expect(coder.payload.verification[0]).toEqual({ command: 'pnpm test', cwd: '.', outcome: 'pass' })
    expect(coder.payload.verification[0]).not.toHaveProperty('changedAfter')
    expect(auditor.payload).toEqual({ notes: 'old notes' })
    expect(auditor.payload).not.toHaveProperty('summary')
  })
})
