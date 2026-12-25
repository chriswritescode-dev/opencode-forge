import { describe, test, expect, beforeEach, afterEach, vi } from 'vitest'
import { mkdtempSync, rmSync } from 'fs'
import { join } from 'path'
import { tmpdir } from 'os'
import { createLoopsRepo } from '../../src/storage/repos/loops-repo'
import { createPlansRepo } from '../../src/storage/repos/plans-repo'
import { createReviewFindingsRepo } from '../../src/storage/repos/review-findings-repo'
import { createSectionPlansRepo } from '../../src/storage/repos/section-plans-repo'
import { createLoopTransitionsRepo } from '../../src/storage/repos/loop-transitions-repo'
import { createLoopSessionUsageRepo } from '../../src/storage/repos/loop-session-usage-repo'
import { createLoopService } from '../../src/loop/service'
import { createLoopEventHandler } from '../../src/hooks/loop'
import { formatReviewResult } from '../../src/loop/handoff'
import type { PluginConfig } from '../../src/types'
import { createFakeForgeClient } from '../helpers/fake-client'
import { createTestDb } from '../helpers/test-db'
import { createMockLogger } from '../helpers/logger'
import { recordAuditorHandoff, recordCoderHandoff } from '../helpers/loop-handoff'

const mockLogger = createMockLogger()

const mockConfig: PluginConfig = {
  executionModel: 'test/model',
  auditorModel: 'test/auditor',
  loop: {
    enabled: true,
    defaultMaxIterations: 5,
  },
}

const assistantMessage = (text: string) => [
  {
    info: { role: 'assistant', finish: 'stop' },
    parts: [{ type: 'text' as const, text }],
  },
]

const assistantMessageWithTokens = (input: number) => [
  {
    info: {
      role: 'assistant',
      finish: 'stop',
      tokens: { input, output: 1, reasoning: 0, cache: { read: 0, write: 0 } },
    },
    parts: [{ type: 'text' as const, text: 'done' }],
  },
]

describe('Loop Section Advancement', () => {
  let db: ReturnType<typeof createTestDb>['db']
  let testDb: ReturnType<typeof createTestDb>
  let loopService: ReturnType<typeof createLoopService>
  let loopsRepo: ReturnType<typeof createLoopsRepo>
  let plansRepo: ReturnType<typeof createPlansRepo>
  let reviewFindingsRepo: ReturnType<typeof createReviewFindingsRepo>
  let sectionPlansRepo: ReturnType<typeof createSectionPlansRepo>
  let loopTransitionsRepo: ReturnType<typeof createLoopTransitionsRepo>
  let loopSessionUsageRepo: ReturnType<typeof createLoopSessionUsageRepo>
  let tempDir: string
  const projectId = 'test-project'

  beforeEach(() => {
    tempDir = mkdtempSync(join(tmpdir(), 'loop-section-advancement-test-'))
    testDb = createTestDb()
    db = testDb.db

    loopsRepo = createLoopsRepo(db)
    plansRepo = createPlansRepo(db)
    reviewFindingsRepo = createReviewFindingsRepo(db)
    sectionPlansRepo = createSectionPlansRepo(db)
    loopTransitionsRepo = createLoopTransitionsRepo(db)
    loopSessionUsageRepo = createLoopSessionUsageRepo(db)
    loopService = createLoopService(loopsRepo, plansRepo, reviewFindingsRepo, projectId, mockLogger, undefined, undefined, sectionPlansRepo, loopTransitionsRepo)
  })

  afterEach(() => {
    testDb.cleanup()
    try { rmSync(tempDir, { recursive: true, force: true }) } catch { /* ignore */ }
  })

  function insertLoop(overrides: Record<string, any> = {}) {
    const defaults = {
      project_id: projectId,
      loop_name: 'test-loop',
      status: 'running',
      current_session_id: 'sess-1',
      worktree: 1,
      worktree_dir: '/tmp/wt',
      project_dir: '/tmp/proj',
      max_iterations: 5,
      iteration: 1,
      audit_count: 0,
      error_count: 0,
      phase: 'coding',
      started_at: Date.now(),
      current_section_index: 0,
      total_sections: 3,
    }
    const values = { ...defaults, ...overrides }
    db.run(
      `INSERT INTO loops (${Object.keys(values).join(',')}) VALUES (${Object.keys(values).map(() => '?').join(',')})`,
      Object.values(values)
    )
    db.run(
      `INSERT INTO loop_large_fields (project_id, loop_name, last_audit_result) VALUES (?, ?, ?)`,
      [values.project_id, values.loop_name, null]
    )
  }

  function insertSectionPlan(index: number, title: string, content: string, status: string = 'pending') {
    db.run(
      `INSERT INTO section_plans (project_id, loop_name, section_index, section_id, title, content, status, attempts, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [projectId, 'test-loop', index, `section-${index + 1}`, title, content, status, 0, Date.now()]
    )
  }

  describe('Section checkpoint commits', () => {
    const CHECKPOINT_SHA = 'a'.repeat(40)

    function createFakeGitService(overrides: { statusStdout?: string; commitFails?: boolean } = {}) {
      const commits: Array<{ cwd: string; message: string }> = []
      const ok = { ok: true, status: 0, stdout: '', stderr: '' }
      const git = {
        addAll: () => ({ ...ok }),
        statusPorcelain: () => ({ ...ok, stdout: overrides.statusStdout ?? ' M src/file.ts' }),
        commit: (cwd: string, message: string) => {
          commits.push({ cwd, message })
          return overrides.commitFails ? { ok: false, status: 1, stdout: '', stderr: 'index.lock exists' } : { ...ok }
        },
        isPathTracked: () => false,
        revParseHead: () => ({ ...ok, stdout: `${CHECKPOINT_SHA}\n` }),
      } as unknown as import('../../src/utils/git-service').GitService
      return { git, commits }
    }

    function createHandler(
      gitService: import('../../src/utils/git-service').GitService,
      options: {
        loopSessionUsageRepo?: ReturnType<typeof createLoopSessionUsageRepo>
        messages?: (params: { sessionID?: string }) => Promise<unknown[]>
      } = {},
    ) {
      const { client: forgeClient, calls } = createFakeForgeClient({
        session: {
          messages: options.messages ?? (async () => assistantMessage('audit complete')),
        },
      })
      const handler = createLoopEventHandler(
        loopsRepo,
        plansRepo,
        reviewFindingsRepo,
        projectId,
        forgeClient,
        mockLogger,
        () => mockConfig,
        undefined,
        tempDir,
        undefined,
        sectionPlansRepo,
        undefined,
        undefined,
        options.loopSessionUsageRepo,
        loopTransitionsRepo,
        undefined,
        undefined,
        gitService,
      )
      return { handler, calls }
    }

    function buildHandler(gitService: import('../../src/utils/git-service').GitService) {
      return createHandler(gitService).handler
    }

    async function advance(handler: ReturnType<typeof buildHandler>, sessionId = 'sess-1'): Promise<void> {
      await handler.onEvent({
        event: {
          type: 'session.status',
          properties: { status: { type: 'idle' }, sessionID: sessionId },
        },
      })
    }

    test('a section lead handoff commits a short-title checkpoint and stores its commit sha on the section row', async () => {
      insertLoop({ phase: 'coding', current_section_index: 0, total_sections: 2, worktree_dir: tempDir })
      insertSectionPlan(0, 'Section 1', 'Content 1', 'in_progress')
      insertSectionPlan(1, 'Section 2', 'Content 2', 'pending')

      const { git, commits } = createFakeGitService()
      const handler = buildHandler(git)
      await recordCoderHandoff(handler.loop, 'sess-1')
      await advance(handler)

      expect(commits).toHaveLength(1)
      expect(commits[0].cwd).toBe(tempDir)
      expect(commits[0].message).toBe('Section 1')
      expect(sectionPlansRepo.get(projectId, 'test-loop', 0)?.checkpointCommit).toBe(CHECKPOINT_SHA)

      handler.clearAllRetryTimeouts()
    })

    test('a plan-derived section title lands in the checkpoint subject', async () => {
      insertLoop({ phase: 'coding', current_section_index: 0, total_sections: 2, worktree_dir: tempDir })
      insertSectionPlan(0, 'Remove the goal tools', 'Content 1', 'in_progress')
      insertSectionPlan(1, 'Section 2', 'Content 2', 'pending')

      const { git, commits } = createFakeGitService()
      const handler = buildHandler(git)
      await recordCoderHandoff(handler.loop, 'sess-1')
      await advance(handler)

      expect(commits).toHaveLength(1)
      expect(commits[0].message).toBe('Remove the goal tools')

      handler.clearAllRetryTimeouts()
    })

    test('a checkpoint subject longer than 72 characters caps at a word boundary', async () => {
      insertLoop({ phase: 'coding', current_section_index: 0, total_sections: 2, worktree_dir: tempDir })
      insertSectionPlan(0, 'Update every module and document with a very long descriptive human readable title that keeps going', 'Content 1', 'in_progress')
      insertSectionPlan(1, 'Section 2', 'Content 2', 'pending')

      const { git, commits } = createFakeGitService()
      const handler = buildHandler(git)
      await recordCoderHandoff(handler.loop, 'sess-1')
      await advance(handler)

      expect(commits).toHaveLength(1)
      expect(commits[0].message.length).toBeLessThanOrEqual(72)
      expect(commits[0].message).toBe('Update every module and document with a very long descriptive human')

      handler.clearAllRetryTimeouts()
    })

    test('no checkpoint commit when the worktree has no pending changes, but the section sha is still stored', async () => {
      insertLoop({ phase: 'coding', current_section_index: 0, total_sections: 2, worktree_dir: tempDir })
      insertSectionPlan(0, 'Section 1', 'Content 1', 'in_progress')
      insertSectionPlan(1, 'Section 2', 'Content 2', 'pending')

      const { git, commits } = createFakeGitService({ statusStdout: '' })
      const handler = buildHandler(git)
      await recordCoderHandoff(handler.loop, 'sess-1')
      await advance(handler)

      expect(commits).toHaveLength(0)
      expect(sectionPlansRepo.get(projectId, 'test-loop', 0)?.checkpointCommit).toBe(CHECKPOINT_SHA)

      const after = loopService.getActiveState('test-loop')!
      expect(after.currentSectionIndex).toBe(1)

      handler.clearAllRetryTimeouts()
    })

    test('a failed checkpoint commit replaces a sha left by an earlier run with HEAD', async () => {
      insertLoop({ phase: 'coding', current_section_index: 0, total_sections: 2, worktree_dir: tempDir })
      insertSectionPlan(0, 'Section 1', 'Content 1', 'in_progress')
      insertSectionPlan(1, 'Section 2', 'Content 2', 'pending')
      sectionPlansRepo.setCheckpointCommit(projectId, 'test-loop', 0, 'f'.repeat(40))

      const { git, commits } = createFakeGitService({ commitFails: true })
      const handler = buildHandler(git)
      await recordCoderHandoff(handler.loop, 'sess-1')
      await advance(handler)

      expect(commits).toHaveLength(1)
      expect(sectionPlansRepo.get(projectId, 'test-loop', 0)?.checkpointCommit).toBe(CHECKPOINT_SHA)
      expect(loopService.getActiveState('test-loop')!.currentSectionIndex).toBe(1)

      handler.clearAllRetryTimeouts()
    })

    test('a lead handoff completes the section with its rendered summary and a clean review records the rendered review result', async () => {
      insertLoop({ phase: 'coding', current_section_index: 0, total_sections: 1, worktree_dir: tempDir })
      insertSectionPlan(0, 'Section 1', 'Content 1', 'in_progress')

      const { git } = createFakeGitService()
      const handler = buildHandler(git)
      await recordCoderHandoff(handler.loop, 'sess-1', {
        changes: [{ summary: 'Implemented the section', reason: 'Satisfies the section acceptance criteria' }],
        deviations: [{ planItem: 'Skipped the optional flag', actual: 'Left out', reason: 'Not required' }],
        followUps: ['Add coverage in a later section'],
      })
      await advance(handler)

      const section = loopService.getSectionPlan(loopService.getActiveState('test-loop')!, 0)!
      expect(section.status).toBe('completed')
      expect(section.summaryDone).toBe('- Implemented the section — Satisfies the section acceptance criteria')
      expect(section.summaryDeviations).toBe('- Skipped the optional flag — Left out (Not required)')
      expect(section.summaryFollowUps).toBe('- Add coverage in a later section')

      const reviewState = loopService.getActiveState('test-loop')!
      expect(reviewState.phase).toBe('auditing')
      expect(reviewState.sessionId).not.toBe('sess-1')

      const payload = { notes: 'Checked the section acceptance criteria.' }
      await recordAuditorHandoff(handler.loop, reviewState.sessionId, payload)
      await handler.onEvent({
        event: {
          type: 'session.status',
          properties: { status: { type: 'busy' }, sessionID: reviewState.sessionId },
        },
      })
      await advance(handler, reviewState.sessionId)

      const after = loopService.getAnyState('test-loop')!
      expect(after.lastAuditResult).toBe(formatReviewResult(payload, {
        clean: true,
        blockingBugs: 0,
        warnings: 0,
      }))

      handler.clearAllRetryTimeouts()
    })

    test('a section advance deletes the previous lead session after rotation and captures its usage as lead', async () => {
      insertLoop({ phase: 'coding', current_session_id: 'lead-1', current_section_index: 0, total_sections: 2, worktree_dir: tempDir })
      insertSectionPlan(0, 'Section 1', 'Content 1', 'in_progress')
      insertSectionPlan(1, 'Section 2', 'Content 2', 'pending')

      const { git } = createFakeGitService()
      const { handler, calls } = createHandler(git, {
        loopSessionUsageRepo,
        messages: async (params) => params.sessionID === 'lead-1'
          ? assistantMessageWithTokens(100)
          : assistantMessage('audit complete'),
      })
      await recordCoderHandoff(handler.loop, 'lead-1')
      await advance(handler, 'lead-1')

      const after = loopService.getActiveState('test-loop')!
      expect(after.currentSectionIndex).toBe(1)
      expect(after.sessionId).not.toBe('lead-1')

      await vi.waitFor(() => {
        const deleted = calls
          .filter((call) => call.method === 'session.delete')
          .map((call) => (call.params as { sessionID?: string }).sessionID)
        expect(deleted).toContain('lead-1')
        expect(deleted).not.toContain(after.sessionId)
        expect(loopSessionUsageRepo.hasSession(projectId, 'test-loop', 'lead-1')).toBe(true)
      })
      const usageRow = loopSessionUsageRepo.listSessionUsage(projectId, 'test-loop').find((row) => row.sessionId === 'lead-1')
      expect(usageRow?.role).toBe('lead')
      expect(usageRow?.inputTokens).toBe(100)

      handler.clearAllRetryTimeouts()
    })
  })

  describe('Cross-cutting: persisted transition log', () => {
    test('a lead handoff section advance via the runtime records a coder-handoff/advance-section row', async () => {
      insertLoop({ phase: 'coding', current_section_index: 0, total_sections: 2, iteration: 1, max_iterations: 5, worktree_dir: tempDir })
      insertSectionPlan(0, 'Section 1', 'Content 1', 'in_progress')
      insertSectionPlan(1, 'Section 2', 'Content 2', 'pending')

      const { client: forgeClient } = createFakeForgeClient({
        session: { messages: async () => assistantMessage('audit complete') },
      })
      const handler = createLoopEventHandler(
        loopsRepo,
        plansRepo,
        reviewFindingsRepo,
        projectId,
        forgeClient,
        mockLogger,
        () => mockConfig,
        undefined,
        tempDir,
        undefined,
        sectionPlansRepo,
        undefined,
        undefined,
        undefined,
        loopTransitionsRepo,
      )

      await recordCoderHandoff(handler.loop, 'sess-1')
      await handler.onEvent({
        event: {
          type: 'session.status',
          properties: { status: { type: 'idle' }, sessionID: 'sess-1' },
        },
      })

      const rows = loopTransitionsRepo.listForLoop(projectId, 'test-loop')
      expect(rows).toHaveLength(1)
      expect(rows[0].eventType).toBe('coder-handoff')
      expect(rows[0].transitionKind).toBe('advance-section')
      expect(rows[0].fromPhase).toBe('coding')
      expect(rows[0].toPhase).toBe('coding')
      expect(rows[0].iteration).toBe(2)
      expect(rows[0].sectionIndex).toBe(1)

      const after = loopService.getActiveState('test-loop')!
      expect(after.currentSectionIndex).toBe(1)
      expect(after.phase).toBe('coding')

      handler.clearAllRetryTimeouts()
    })

    test('a runtime max-iterations termination records exactly one terminate row', async () => {
      insertLoop({ phase: 'auditing', current_section_index: 1, total_sections: 2, iteration: 1, max_iterations: 1 })
      insertSectionPlan(0, 'Section 1', 'Content 1', 'completed')
      insertSectionPlan(1, 'Section 2', 'Content 2', 'in_progress')
      reviewFindingsRepo.write({
        projectId,
        file: 'src/broken.ts',
        line: 5,
        severity: 'bug',
        description: 'Found an issue',
        loopName: 'test-loop',
        sectionIndex: 1,
      })

      const { client: forgeClient, calls } = createFakeForgeClient({
        session: { messages: async () => assistantMessage('dirty audit: found issues') },
      })
      const handler = createLoopEventHandler(
        loopsRepo,
        plansRepo,
        reviewFindingsRepo,
        projectId,
        forgeClient,
        mockLogger,
        () => mockConfig,
        undefined,
        tempDir,
        undefined,
        sectionPlansRepo,
        undefined,
        undefined,
        undefined,
        loopTransitionsRepo,
      )

      await recordAuditorHandoff(handler.loop, 'sess-1')

      await handler.onEvent({
        event: {
          type: 'session.status',
          properties: { status: { type: 'idle' }, sessionID: 'sess-1' },
        },
      })

      const rows = loopTransitionsRepo.listForLoop(projectId, 'test-loop')
      expect(rows).toHaveLength(1)
      expect(rows[0].transitionKind).toBe('terminate')
      expect(rows[0].eventType).toBe('max_iterations')
      expect(rows[0].fromPhase).toBe('auditing')
      expect(rows[0].toPhase).toBeNull()
      expect(rows[0].status).toBe('errored')
      expect(rows[0].reason).toBe('max_iterations')
      expect(rows[0].iteration).toBe(1)
      expect(rows[0].sectionIndex).toBe(1)

      const after = loopService.getAnyState('test-loop')!
      expect(after.active).toBe(false)
      expect(after.terminationReason).toBe('max_iterations')

      const retryPrompts = calls.filter(
        (c) => c.method === 'session.promptAsync' && (c.params as any)?.agent === 'lead-loop',
      )
      expect(retryPrompts.length).toBe(0)
      const retained = reviewFindingsRepo.listByLoopName(projectId, 'test-loop')
      expect(retained.some((f) => f.severity === 'bug')).toBe(true)

      handler.clearAllRetryTimeouts()
    })
  })
})
