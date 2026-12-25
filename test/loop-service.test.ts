import { describe, test, expect, beforeEach, afterEach, vi } from 'vitest'
import { Database } from 'bun:sqlite'
import { mkdtempSync, rmSync, symlinkSync } from 'fs'
import { join } from 'path'
import { tmpdir } from 'os'
import { createLoopsRepo } from '../src/storage/repos/loops-repo'
import { createPlansRepo } from '../src/storage/repos/plans-repo'
import { createReviewFindingsRepo } from '../src/storage/repos/review-findings-repo'
import { createSectionPlansRepo } from '../src/storage/repos/section-plans-repo'
import { createPlanAmendmentsRepo } from '../src/storage/repos/plan-amendments-repo'
import { createLoopService } from '../src/loop/service'
import { createLoop } from '../src/loop/runtime'
import { createTestDb } from './helpers/test-db'
import { createMockLogger } from './helpers/logger'
import { makeLoopState } from './helpers/loop-fixtures'

describe('Loop', () => {
  let db: Database
  let testDb: ReturnType<typeof createTestDb>
  let loop: ReturnType<typeof createLoop>
  let tempDir: string
  const projectId = 'test-project'

  const mockLogger = createMockLogger()

  beforeEach(() => {
    tempDir = mkdtempSync(join(tmpdir(), 'loop-service-test-'))
    testDb = createTestDb()
    db = testDb.db

    const loopsRepo = createLoopsRepo(db)
    const plansRepo = createPlansRepo(db)
    const reviewFindingsRepo = createReviewFindingsRepo(db)

    loop = createLoop({
      loopsRepo,
      plansRepo,
      reviewFindingsRepo,
      projectId,
      logger: mockLogger,
      client: {} as any,
      getConfig: () => ({} as any),
    })
  })

  afterEach(() => {
    testDb.cleanup()
    try {
      rmSync(tempDir, { recursive: true, force: true })
    } catch {
      // ignore cleanup errors
    }
  })

  describe('hasOutstandingFindings', () => {
    test('returns true when only warning findings exist (no severity filter)', () => {
      const reviewFindingsRepo = createReviewFindingsRepo(db)
      reviewFindingsRepo.write({
        projectId,
        file: 'test.ts',
        line: 1,
        severity: 'warning',
        description: 'Test warning',
        scenario: 'test',
        loopName: 'b1',
      })

      expect(loop.hasOutstandingFindings('b1')).toBe(true)
    })

    test('returns false when only warning findings exist and severity=bug filter is applied', () => {
      const reviewFindingsRepo = createReviewFindingsRepo(db)
      reviewFindingsRepo.write({
        projectId,
        file: 'test.ts',
        line: 1,
        severity: 'warning',
        description: 'Test warning',
        scenario: 'test',
        loopName: 'b1',
      })

      expect(loop.hasOutstandingFindings('b1', 'bug')).toBe(false)
      expect(loop.hasOutstandingFindings('b1', 'warning')).toBe(true)
    })

    test('returns true when bug findings exist with severity=bug filter', () => {
      const reviewFindingsRepo = createReviewFindingsRepo(db)
      reviewFindingsRepo.write({
        projectId,
        file: 'test.ts',
        line: 1,
        severity: 'bug',
        description: 'Test bug',
        scenario: 'test',
        loopName: 'b2',
      })
      reviewFindingsRepo.write({
        projectId,
        file: 'test.ts',
        line: 2,
        severity: 'warning',
        description: 'Test warning',
        scenario: 'test',
        loopName: 'b2',
      })

      expect(loop.hasOutstandingFindings('b2', 'bug')).toBe(true)
      const bugFindings = loop.service.getOutstandingFindings('b2', 'bug')
      expect(bugFindings.length).toBe(1)
      expect(bugFindings[0].severity).toBe('bug')
    })
  })

  describe('getOutstandingFindings', () => {
    test('returns all findings when no severity filter is provided', () => {
      const reviewFindingsRepo = createReviewFindingsRepo(db)
      reviewFindingsRepo.write({
        projectId,
        file: 'test.ts',
        line: 1,
        severity: 'bug',
        description: 'Test bug',
        scenario: 'test',
        loopName: 'b2',
      })
      reviewFindingsRepo.write({
        projectId,
        file: 'test.ts',
        line: 2,
        severity: 'warning',
        description: 'Test warning',
        scenario: 'test',
        loopName: 'b2',
      })

      const allFindings = loop.service.getOutstandingFindings('b2')
      expect(allFindings.length).toBe(2)

      const warningFindings = loop.service.getOutstandingFindings('b2', 'warning')
      expect(warningFindings.length).toBe(1)
      expect(warningFindings[0].severity).toBe('warning')
    })
  })

  describe('findActiveByWorktreeDir', () => {
    function insertLoop(loopName: string, overrides: Record<string, any> = {}) {
      const defaults = {
        project_id: projectId,
        loop_name: loopName,
        status: 'running',
        current_session_id: `sess-${loopName}`,
        worktree: 1,
        worktree_dir: '/tmp/wt',
        project_dir: '/tmp/proj',
        max_iterations: 10,
        iteration: 1,
        audit_count: 0,
        error_count: 0,
        phase: 'coding',
        started_at: Date.now(),
        current_section_index: 0,
        total_sections: 0,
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

    test('matches a worktree dir through a symlink', () => {
      const realDir = mkdtempSync(join(tempDir, 'real-'))
      const linkParent = mkdtempSync(join(tempDir, 'link-'))
      const linkDir = join(linkParent, 'linked')
      symlinkSync(realDir, linkDir)

      insertLoop('loop-sym', { worktree_dir: realDir })

      expect(loop.service.findActiveByWorktreeDir(linkDir)?.loopName).toBe('loop-sym')
    })

    test('worktreeOnly skips loops without a worktree', () => {
      insertLoop('loop-no-worktree', { worktree: 0, worktree_dir: '/tmp/wt-a' })
      insertLoop('loop-worktree', { worktree: 1, worktree_dir: '/tmp/wt-b' })

      expect(loop.service.findActiveByWorktreeDir('/tmp/wt-a')?.loopName).toBe('loop-no-worktree')
      expect(loop.service.findActiveByWorktreeDir('/tmp/wt-a', { worktreeOnly: true })).toBeNull()
      expect(loop.service.findActiveByWorktreeDir('/tmp/wt-b', { worktreeOnly: true })?.loopName).toBe('loop-worktree')
    })

    test('returns null when no active loop matches', () => {
      insertLoop('loop-other', { worktree_dir: '/tmp/wt-other' })

      expect(loop.service.findActiveByWorktreeDir('/tmp/no-such-dir')).toBeNull()
    })
  })

  describe('buildReviewPrompt', () => {
    test('renders the whole-branch review criteria and loop-handoff instruction', () => {
      const state = makeLoopState({
        sessionId: 'test-session',
        loopName: 'test-loop',
        worktreeDir: '/tmp/test',
        worktreeBranch: 'test-branch',
        iteration: 1,
        maxIterations: 10,
      })

      const prompt = loop.service.buildReviewPrompt(state)

      expect(prompt).toContain('[Loop review of the whole branch | iteration 1/10] (branch: test-branch)')
      expect(prompt).toContain("Review scope: every commit since this branch's merge-base with its base branch, plus all uncommitted and untracked changes.")
      expect(prompt).toContain('## Plan\nPlan not found in plan store.')
      expect(prompt).toContain('## What to decide')
      expect(prompt).toContain('- Is every acceptance criterion met in the code as it stands now?')
      expect(prompt).toContain('Write a `severity: "bug"` finding for each defect or unmet criterion.')
      expect(prompt).toContain('Bug findings send the branch back to a lead; no bug findings completes the loop. Warnings never block.')
      expect(prompt).toContain('When every finding is stored, call `loop-handoff` with only optional `notes`, then end your turn.')
    })
  })

  describe('getMinAudits removal', () => {
    test('getMinAudits is not exposed on the service', () => {
      expect((loop as any).getMinAudits).toBeUndefined()
    })
  })

  describe('buildLeadPrompt findings and notice', () => {
    test('includes outstanding findings in the fix-round lead prompt', () => {
      const reviewFindingsRepo = createReviewFindingsRepo(db)
      reviewFindingsRepo.write({
        projectId,
        file: 'test.ts',
        line: 1,
        severity: 'bug',
        description: 'Test bug',
        scenario: 'test',
        loopName: 'test-loop',
      })

      const state = makeLoopState({
        sessionId: 'test-session',
        loopName: 'test-loop',
        worktreeDir: '/tmp/test',
        worktreeBranch: 'test-branch',
        iteration: 1,
        maxIterations: 10,
      })

      const prompt = loop.service.buildLeadPrompt(state)

      expect(prompt).toContain('[Loop fix round | iteration 1/10]')
      expect(prompt).toContain('## Open review findings (1)')
      expect(prompt).toContain('- `test.ts:1` (bug)')
      expect(prompt).toContain('  - Description: Test bug')
      expect(prompt).toContain('  - Scenario: test')
    })

    test('renders the notice and iteration label under the lead prompt header', () => {
      const state = makeLoopState({
        sessionId: 'test-session',
        loopName: 'test-loop',
        worktreeDir: '/tmp/test',
        worktreeBranch: 'no-findings-branch',
        iteration: 2,
        maxIterations: 10,
        auditCount: 1,
      })

      const notice = 'Auditor session could not run this iteration.'
      const prompt = loop.service.buildLeadPrompt(state, notice)

      expect(prompt).toContain('[Loop plan | iteration 2/10]')
      expect(prompt).toContain('## Loop notice')
      expect(prompt).toContain(notice)
    })
  })

  describe('bumpFindingRecurrence', () => {
    test('escalates recurrence in the lead and review prompts after the threshold', () => {
      const reviewFindingsRepo = createReviewFindingsRepo(db)
      reviewFindingsRepo.write({
        projectId, file: 'src/bug.ts', line: 10, severity: 'bug', description: 'Bug', scenario: 'test', loopName: 'test-loop',
      })

      const findings = loop.service.getOutstandingFindings('test-loop', 'bug')
      expect(findings.length).toBe(1)

      const state = makeLoopState({
        sessionId: 's1', worktreeDir: '/tmp/test', projectDir: '/tmp/test', iteration: 3, auditCount: 2,
      })

      loop.service.bumpFindingRecurrence('test-loop', findings)
      const leadPrompt1 = loop.service.buildLeadPrompt({ ...state, iteration: 1 })
      expect(leadPrompt1).not.toContain('## Findings that keep coming back')
      expect(leadPrompt1).toContain('- `src/bug.ts:10` (bug)')
      const reviewPrompt1 = loop.service.buildReviewPrompt({ ...state, iteration: 1, phase: 'auditing' })
      expect(reviewPrompt1).not.toContain('## Findings that keep coming back')
      expect(reviewPrompt1).not.toContain('src/bug.ts:10')

      loop.service.bumpFindingRecurrence('test-loop', findings)
      const leadPrompt2 = loop.service.buildLeadPrompt({ ...state, iteration: 2 })
      expect(leadPrompt2).not.toContain('## Findings that keep coming back')

      loop.service.bumpFindingRecurrence('test-loop', findings)
      const leadPrompt3 = loop.service.buildLeadPrompt(state)
      expect(leadPrompt3).toContain('## Findings that keep coming back')
      expect(leadPrompt3).toContain('- `src/bug.ts:10` (3×)')
      expect(leadPrompt3).toContain('Do not repeat the same fix.')
      const reviewPrompt3 = loop.service.buildReviewPrompt({ ...state, phase: 'auditing' })
      expect(reviewPrompt3).toContain('## Findings that keep coming back')
      expect(reviewPrompt3).toContain('Re-evaluate each one under the "Recurring findings" rules of your instructions.')
      expect(reviewPrompt3).toContain('- `src/bug.ts:10` (3×)')
    })

    test('resets recurrence count when finding disappears', () => {
      const reviewFindingsRepo = createReviewFindingsRepo(db)

      reviewFindingsRepo.write({
        projectId, file: 'src/bug.ts', line: 10, severity: 'bug', description: 'Bug', scenario: 'test', loopName: 'test-loop-2',
      })

      const findings1 = loop.service.getOutstandingFindings('test-loop-2', 'bug')
      loop.service.bumpFindingRecurrence('test-loop-2', findings1)
      loop.service.bumpFindingRecurrence('test-loop-2', findings1)

      reviewFindingsRepo.delete(projectId, 'src/bug.ts', 10, { loopName: 'test-loop-2' })

      const findings2 = loop.service.getOutstandingFindings('test-loop-2', 'bug')
      expect(findings2.length).toBe(0)

      loop.service.bumpFindingRecurrence('test-loop-2', findings2)

      reviewFindingsRepo.write({
        projectId, file: 'src/bug.ts', line: 10, severity: 'bug', description: 'Bug', scenario: 'test', loopName: 'test-loop-2',
      })

      const findings3 = loop.service.getOutstandingFindings('test-loop-2', 'bug')
      loop.service.bumpFindingRecurrence('test-loop-2', findings3)

      const state = makeLoopState({
        sessionId: 's1', loopName: 'test-loop-2', worktreeDir: '/tmp/test', projectDir: '/tmp/test',
        iteration: 4, maxIterations: 5,
      })
      const prompt = loop.service.buildLeadPrompt(state)
      expect(prompt).toContain('## Open review findings (1)')
      expect(prompt).not.toContain('## Findings that keep coming back')
    })
  })

  describe('setCoderDecisions', () => {
    test('set and clear the last lead report shown by the review prompt', () => {
      const loopsRepo = createLoopsRepo(db)
      const plansRepo = createPlansRepo(db)
      const reviewFindingsRepo = createReviewFindingsRepo(db)
      const service = createLoopService(
        loopsRepo, plansRepo, reviewFindingsRepo, 'test-project-2', mockLogger,
      )

      const state = makeLoopState({
        sessionId: 's1',
        loopName: 'test-loop-cd',
        worktreeDir: '/tmp/test',
        projectDir: '/tmp/test',
      })

      service.setCoderDecisions('test-loop-cd', '### Decisions\n- Chose X')
      const promptWith = service.buildReviewPrompt(state)
      expect(promptWith).toContain('## Report of the last lead session')
      expect(promptWith).toContain('Chose X')

      service.setCoderDecisions('test-loop-cd', null)
      const promptWithout = service.buildReviewPrompt(state)
      expect(promptWithout).not.toContain('## Report of the last lead session')
    })

    test('empty string clears coder decisions', () => {
      const loopsRepo = createLoopsRepo(db)
      const plansRepo = createPlansRepo(db)
      const reviewFindingsRepo = createReviewFindingsRepo(db)
      const service = createLoopService(
        loopsRepo, plansRepo, reviewFindingsRepo, 'test-project-3', mockLogger,
      )

      service.setCoderDecisions('test-loop-cd2', 'some decisions')
      service.setCoderDecisions('test-loop-cd2', '')

      const state = makeLoopState({
        sessionId: 's2',
        loopName: 'test-loop-cd2',
        worktreeDir: '/tmp/test',
        projectDir: '/tmp/test',
      })

      const prompt = service.buildReviewPrompt(state)
      expect(prompt).not.toContain('## Report of the last lead session')
    })
  })

  describe('adjustRemainingSections', () => {
    function insertLoop(overrides: Record<string, any> = {}) {
      const defaults = {
        project_id: 'test-project',
        loop_name: 'adj-loop',
        status: 'running',
        current_session_id: 'sess-adj',
        worktree: 1,
        worktree_dir: '/tmp/wt',
        project_dir: '/tmp/proj',
        max_iterations: 10,
        iteration: 1,
        audit_count: 0,
        error_count: 0,
        phase: 'coding',
        started_at: Date.now(),
        current_section_index: 1,
        total_sections: 4,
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
        ['test-project', 'adj-loop', index, `section-${index + 1}`, title, content, status, 0, Date.now()]
      )
    }

    function buildService() {
      const loopsRepo = createLoopsRepo(db)
      const plansRepo = createPlansRepo(db)
      const reviewFindingsRepo = createReviewFindingsRepo(db)
      const sectionPlansRepo = createSectionPlansRepo(db)
      const planAmendmentsRepo = createPlanAmendmentsRepo(db)
      return {
        service: createLoopService(
          loopsRepo, plansRepo, reviewFindingsRepo, 'test-project', mockLogger,
          undefined, undefined, sectionPlansRepo, undefined, planAmendmentsRepo,
        ),
        sectionPlansRepo,
        planAmendmentsRepo,
        loopsRepo,
      }
    }

    test('happy path: replaces pending sections, updates total_sections, inserts one amendment row', async () => {
      insertLoop()
      insertSectionPlan(0, 'Phase 0', 'c0', 'completed')
      insertSectionPlan(1, 'Phase 1', 'c1', 'in_progress')
      insertSectionPlan(2, 'Phase 2', 'c2', 'pending')
      insertSectionPlan(3, 'Phase 3', 'c3', 'pending')

      const { service, sectionPlansRepo, planAmendmentsRepo, loopsRepo } = buildService()

      const result = await service.adjustRemainingSections('adj-loop', {
        sections: [
          { title: 'New Phase 2', content: 'new c2' },
          { title: 'New Phase 3', content: 'new c3' },
        ],
        confirmRemoveIds: ['section-3', 'section-4'],
        rationale: 'auditor revised remaining work after dirty audit',
        sessionId: 'sess-adj',
      })

      expect(result).toEqual({ ok: true, totalSections: 4 })

      // total_sections unchanged on the loop row (1 + 2 = 3? No: fromIndex = current+1 = 2; newTotal = 2 + 2 = 4).
      const row = loopsRepo.get('test-project', 'adj-loop')
      expect(row?.totalSections).toBe(4)

      // Section rows: 0/1 untouched, 2/3 replaced.
      const rows = sectionPlansRepo.list('test-project', 'adj-loop')
      expect(rows).toHaveLength(4)
      expect(rows[0]).toMatchObject({ sectionIndex: 0, title: 'Phase 0', status: 'completed' })
      expect(rows[1]).toMatchObject({ sectionIndex: 1, title: 'Phase 1', status: 'in_progress' })
      expect(rows[2]).toMatchObject({ sectionIndex: 2, title: 'New Phase 2', status: 'pending' })
      expect(rows[3]).toMatchObject({ sectionIndex: 3, title: 'New Phase 3', status: 'pending' })

      // Exactly one amendment row with before/after JSON.
      const amendments = planAmendmentsRepo.listForLoop('test-project', 'adj-loop')
      expect(amendments).toHaveLength(1)
      const amend = amendments[0]
      expect(amend.source).toBe('auditor')
      expect(amend.rationale).toBe('auditor revised remaining work after dirty audit')
      expect(amend.appliedAtSection).toBe(1)
      const before = JSON.parse(amend.sectionsBefore)
      const after = JSON.parse(amend.sectionsAfter)
      expect(before).toEqual([
        { index: 2, id: 'section-3', title: 'Phase 2', content: 'c2' },
        { index: 3, id: 'section-4', title: 'Phase 3', content: 'c3' },
      ])
      expect(after).toEqual([
        { index: 2, id: 'section-5', title: 'New Phase 2', content: 'new c2' },
        { index: 3, id: 'section-6', title: 'New Phase 3', content: 'new c3' },
      ])
    })

    test('rejects when totalSections === 0', async () => {
      insertLoop({ total_sections: 0, current_section_index: 0 })

      const { service, planAmendmentsRepo } = buildService()

      const result = await service.adjustRemainingSections('adj-loop', {
        sections: [{ title: 'X', content: 'x' }],
        rationale: 'should be rejected',
        sessionId: 'sess-adj',
      })

      expect(result.ok).toBe(false)
      if (!result.ok) {
        expect(result.error).toMatch(/no sectioned plan|totalSections|total sections/i)
      }
      expect(planAmendmentsRepo.listForLoop('test-project', 'adj-loop')).toHaveLength(0)
    })

    test('rejects when phase is not coding', async () => {
      insertLoop({ phase: 'auditing' })
      insertSectionPlan(0, 'Phase 0', 'c0', 'completed')
      insertSectionPlan(1, 'Phase 1', 'c1', 'in_progress')
      insertSectionPlan(2, 'Phase 2', 'c2', 'pending')

      const { service, planAmendmentsRepo } = buildService()

      const result = await service.adjustRemainingSections('adj-loop', {
        sections: [{ title: 'X', content: 'x' }],
        rationale: 'should be rejected',
        sessionId: 'sess-adj',
      })

      expect(result.ok).toBe(false)
      if (!result.ok) {
        expect(result.error).toMatch(/lead is working on a section/)
        expect(result.error).toMatch(/current phase: auditing/)
      }
      expect(planAmendmentsRepo.listForLoop('test-project', 'adj-loop')).toHaveLength(0)
    })

    test('rejects when resulting total would exceed 24', async () => {
      insertLoop({ current_section_index: 1, total_sections: 4 })
      insertSectionPlan(1, 'Phase 1', 'c1', 'in_progress')
      // 23 pending rows from index 2..24 inclusive → fromIndex=2, with 23 new sections → newTotal=25 > 24.
      for (let i = 2; i <= 24; i++) insertSectionPlan(i, `Old ${i}`, `c${i}`, 'pending')

      const { service, planAmendmentsRepo } = buildService()

      // Replacing with 23 sections would make total = 2 + 23 = 25 > 24.
      const newSections = Array.from({ length: 23 }, (_, i) => ({ title: `N${i}`, content: `n${i}` }))
      const result = await service.adjustRemainingSections('adj-loop', {
        sections: newSections,
        rationale: 'should be rejected',
        sessionId: 'sess-adj',
      })

      expect(result.ok).toBe(false)
      if (!result.ok) {
        expect(result.error).toMatch(/24/)
      }
      expect(planAmendmentsRepo.listForLoop('test-project', 'adj-loop')).toHaveLength(0)
    })

    test('rejects when rationale is empty', async () => {
      insertLoop()
      insertSectionPlan(0, 'Phase 0', 'c0', 'completed')
      insertSectionPlan(1, 'Phase 1', 'c1', 'in_progress')
      insertSectionPlan(2, 'Phase 2', 'c2', 'pending')

      const { service, planAmendmentsRepo } = buildService()

      const result = await service.adjustRemainingSections('adj-loop', {
        sections: [{ title: 'X', content: 'x' }],
        rationale: '',
        sessionId: 'sess-adj',
      })

      expect(result.ok).toBe(false)
      if (!result.ok) {
        expect(result.error).toMatch(/rationale/i)
      }
      expect(planAmendmentsRepo.listForLoop('test-project', 'adj-loop')).toHaveLength(0)
    })

    test('rejects when sessionId is missing or blank', async () => {
      insertLoop()
      insertSectionPlan(0, 'Phase 0', 'c0', 'completed')
      insertSectionPlan(1, 'Phase 1', 'c1', 'in_progress')
      insertSectionPlan(2, 'Phase 2', 'c2', 'pending')

      const { service, sectionPlansRepo, planAmendmentsRepo, loopsRepo } = buildService()

      for (const sessionId of [undefined, '', '   ']) {
        const result = await service.adjustRemainingSections('adj-loop', {
          sections: [{ title: 'X', content: 'x' }],
          rationale: 'should be rejected',
          sessionId,
        } as any)
        expect(result.ok).toBe(false)
        if (!result.ok) {
          expect(result.error).toMatch(/sessionId/i)
        }
      }

      expect(sectionPlansRepo.list('test-project', 'adj-loop')[2]).toMatchObject({ sectionIndex: 2, title: 'Phase 2', status: 'pending' })
      expect(loopsRepo.get('test-project', 'adj-loop')?.totalSections).toBe(4)
      expect(planAmendmentsRepo.listForLoop('test-project', 'adj-loop')).toHaveLength(0)
    })

    test('rejects when sessionId does not match the loop session', async () => {
      insertLoop()
      insertSectionPlan(0, 'Phase 0', 'c0', 'completed')
      insertSectionPlan(1, 'Phase 1', 'c1', 'in_progress')
      insertSectionPlan(2, 'Phase 2', 'c2', 'pending')

      const { service, planAmendmentsRepo } = buildService()

      const result = await service.adjustRemainingSections('adj-loop', {
        sections: [{ title: 'X', content: 'x' }],
        rationale: 'should be rejected',
        sessionId: 'stale-session',
      })

      expect(result.ok).toBe(false)
      if (!result.ok) {
        expect(result.error).toMatch(/session mismatch/)
      }
      expect(planAmendmentsRepo.listForLoop('test-project', 'adj-loop')).toHaveLength(0)
    })

    test('rejects blank title or content in currentSection and sections entries', async () => {
      insertLoop()
      insertSectionPlan(0, 'Phase 0', 'c0', 'completed')
      insertSectionPlan(1, 'Phase 1', 'c1', 'in_progress')
      insertSectionPlan(2, 'Phase 2', 'c2', 'pending')

      const { service, sectionPlansRepo, planAmendmentsRepo } = buildService()

      const blankCases: Parameters<typeof service.adjustRemainingSections>[1][] = [
        { sections: [{ title: '   ', content: 'x' }], rationale: 'blank section title', sessionId: 'sess-adj' },
        { sections: [{ title: 'X', content: '' }], rationale: 'blank section content', sessionId: 'sess-adj' },
        { sections: [{ title: 'X', content: 'x' }, { title: 'Y', content: '   ' }], rationale: 'blank second entry content', sessionId: 'sess-adj' },
        { currentSection: { title: '', content: 'x' }, rationale: 'blank current title', sessionId: 'sess-adj' },
        { currentSection: { title: 'T', content: '   ' }, rationale: 'blank current content', sessionId: 'sess-adj' },
      ]
      for (const args of blankCases) {
        const result = await service.adjustRemainingSections('adj-loop', args)
        expect(result.ok).toBe(false)
        if (!result.ok) {
          expect(result.error).toMatch(/must not be empty/)
        }
      }

      expect(sectionPlansRepo.list('test-project', 'adj-loop')[1]).toMatchObject({ sectionIndex: 1, title: 'Phase 1', content: 'c1', status: 'in_progress' })
      expect(planAmendmentsRepo.listForLoop('test-project', 'adj-loop')).toHaveLength(0)
    })

    test('rejects currentSection edit when the row status is not exactly in_progress', async () => {
      insertLoop()
      insertSectionPlan(0, 'Phase 0', 'c0', 'completed')
      insertSectionPlan(1, 'Phase 1', 'c1', 'pending')
      insertSectionPlan(2, 'Phase 2', 'c2', 'pending')

      const { service, sectionPlansRepo, planAmendmentsRepo } = buildService()

      const result = await service.adjustRemainingSections('adj-loop', {
        currentSection: { title: 'Phase 1 v2', content: 'c1 v2' },
        rationale: 'should be rejected',
        sessionId: 'sess-adj',
      })

      expect(result.ok).toBe(false)
      if (!result.ok) {
        expect(result.error).toMatch(/in_progress/)
      }
      expect(sectionPlansRepo.get('test-project', 'adj-loop', 1)).toMatchObject({ title: 'Phase 1', content: 'c1', status: 'pending' })
      expect(planAmendmentsRepo.listForLoop('test-project', 'adj-loop')).toHaveLength(0)
    })

    test('mixed currentSection+sections rejection is atomic: current edit, total, and amendment are all skipped', async () => {
      insertLoop()
      insertSectionPlan(0, 'Phase 0', 'c0', 'completed')
      insertSectionPlan(1, 'Phase 1', 'c1', 'in_progress')
      insertSectionPlan(2, 'Phase 2', 'c2', 'pending')
      insertSectionPlan(3, 'Phase 3', 'c3', 'pending')
      db.run(
        `UPDATE section_plans SET status = 'completed' WHERE project_id = 'test-project' AND loop_name = 'adj-loop' AND section_index = 2`
      )

      const { service, sectionPlansRepo, planAmendmentsRepo, loopsRepo } = buildService()

      const result = await service.adjustRemainingSections('adj-loop', {
        currentSection: { title: 'Phase 1 v2', content: 'c1 v2' },
        sections: [{ title: 'New Phase 3', content: 'new c3' }],
        confirmRemoveIds: ['section-3', 'section-4'],
        rationale: 'mixed rejection should leave no partial writes',
        sessionId: 'sess-adj',
      })

      expect(result.ok).toBe(false)
      if (!result.ok) {
        expect(result.error).toMatch(/not pending/)
      }
      expect(sectionPlansRepo.get('test-project', 'adj-loop', 1)).toMatchObject({ title: 'Phase 1', content: 'c1', status: 'in_progress' })
      expect(sectionPlansRepo.get('test-project', 'adj-loop', 2)).toMatchObject({ title: 'Phase 2', content: 'c2', status: 'completed' })
      expect(loopsRepo.get('test-project', 'adj-loop')?.totalSections).toBe(4)
      expect(planAmendmentsRepo.listForLoop('test-project', 'adj-loop')).toHaveLength(0)
    })

    test("does not touch the plan text in the plans table", async () => {
      insertLoop()
      insertSectionPlan(0, 'Phase 0', 'c0', 'completed')
      insertSectionPlan(1, 'Phase 1', 'c1', 'in_progress')
      insertSectionPlan(2, 'Phase 2', 'c2', 'pending')
      db.run(
        `INSERT INTO plans (project_id, loop_name, content, updated_at) VALUES (?, ?, ?, ?)`,
        ['test-project', 'adj-loop', 'ORIGINAL_PLAN_OBJECTIVE', Date.now()]
      )

      const { service } = buildService()

      const result = await service.adjustRemainingSections('adj-loop', {
        sections: [{ title: 'New 2', content: 'new c2' }],
        confirmRemoveIds: ['section-3'],
        rationale: 'amend',
        sessionId: 'sess-adj',
      })

      expect(result.ok).toBe(true)
      const plan = db.prepare('SELECT content FROM plans WHERE project_id = ? AND loop_name = ?').get('test-project', 'adj-loop') as { content: string }
      expect(plan.content).toBe('ORIGINAL_PLAN_OBJECTIVE')
    })

    test('rejects when planAmendmentsRepo is not configured', async () => {
      insertLoop()
      insertSectionPlan(0, 'Phase 0', 'c0', 'completed')
      insertSectionPlan(1, 'Phase 1', 'c1', 'in_progress')
      insertSectionPlan(2, 'Phase 2', 'c2', 'pending')

      const loopsRepo = createLoopsRepo(db)
      const plansRepo = createPlansRepo(db)
      const reviewFindingsRepo = createReviewFindingsRepo(db)
      const sectionPlansRepo = createSectionPlansRepo(db)
      const service = createLoopService(
        loopsRepo, plansRepo, reviewFindingsRepo, 'test-project', mockLogger,
        undefined, undefined, sectionPlansRepo, undefined, undefined,
      )

      const result = await service.adjustRemainingSections('adj-loop', {
        sections: [{ title: 'New 2', content: 'new c2' }],
        rationale: 'amend',
        sessionId: 'sess-adj',
      })

      expect(result.ok).toBe(false)
      if (!result.ok) {
        expect(result.error).toMatch(/amendments/i)
      }
      // Nothing changed.
      const rows = sectionPlansRepo.list('test-project', 'adj-loop')
      expect(rows[2]).toMatchObject({ sectionIndex: 2, title: 'Phase 2', status: 'pending' })
      expect(loopsRepo.get('test-project', 'adj-loop')?.totalSections).toBe(4)
    })

    test('failure injection: setTotalSections throws rolls back sections, total, and amendment', async () => {
      insertLoop()
      insertSectionPlan(0, 'Phase 0', 'c0', 'completed')
      insertSectionPlan(1, 'Phase 1', 'c1', 'in_progress')
      insertSectionPlan(2, 'Phase 2', 'c2', 'pending')
      insertSectionPlan(3, 'Phase 3', 'c3', 'pending')

      const { service, sectionPlansRepo, planAmendmentsRepo, loopsRepo } = buildService()
      // Snapshot prior state for assertion.
      const sectionsBefore = sectionPlansRepo.list('test-project', 'adj-loop')
      const totalBefore = loopsRepo.get('test-project', 'adj-loop')?.totalSections
      // Inject failure into the second write (the loop-row update).
      vi.spyOn(loopsRepo, 'setTotalSections').mockImplementation(() => {
        throw new Error('injected setTotalSections failure')
      })

      const result = await service.adjustRemainingSections('adj-loop', {
        sections: [
          { title: 'New Phase 2', content: 'new c2' },
          { title: 'New Phase 3', content: 'new c3' },
        ],
        confirmRemoveIds: ['section-3', 'section-4'],
        rationale: 'amend with injected failure',
        sessionId: 'sess-adj',
      })

      expect(result.ok).toBe(false)
      if (!result.ok) {
        expect(result.error).toMatch(/injected setTotalSections failure/)
      }
      // Sections unchanged: replacement rolled back.
      expect(sectionPlansRepo.list('test-project', 'adj-loop')).toEqual(sectionsBefore)
      // total_sections unchanged.
      expect(loopsRepo.get('test-project', 'adj-loop')?.totalSections).toBe(totalBefore)
      // No amendment row landed.
      expect(planAmendmentsRepo.listForLoop('test-project', 'adj-loop')).toHaveLength(0)
    })

    test('failure injection: planAmendmentsRepo.insert throws rolls back sections and total', async () => {
      insertLoop()
      insertSectionPlan(0, 'Phase 0', 'c0', 'completed')
      insertSectionPlan(1, 'Phase 1', 'c1', 'in_progress')
      insertSectionPlan(2, 'Phase 2', 'c2', 'pending')
      insertSectionPlan(3, 'Phase 3', 'c3', 'pending')

      const { service, sectionPlansRepo, planAmendmentsRepo, loopsRepo } = buildService()
      const sectionsBefore = sectionPlansRepo.list('test-project', 'adj-loop')
      const totalBefore = loopsRepo.get('test-project', 'adj-loop')?.totalSections
      // Inject failure into the third write (the amendment audit-row insert).
      vi.spyOn(planAmendmentsRepo, 'insert').mockImplementation(() => {
        throw new Error('injected amendment insert failure')
      })

      const result = await service.adjustRemainingSections('adj-loop', {
        sections: [
          { title: 'New Phase 2', content: 'new c2' },
          { title: 'New Phase 3', content: 'new c3' },
        ],
        confirmRemoveIds: ['section-3', 'section-4'],
        rationale: 'amend with injected amendment failure',
        sessionId: 'sess-adj',
      })

      expect(result.ok).toBe(false)
      if (!result.ok) {
        expect(result.error).toMatch(/injected amendment insert failure/)
      }
      // Sections unchanged.
      expect(sectionPlansRepo.list('test-project', 'adj-loop')).toEqual(sectionsBefore)
      // total_sections unchanged.
      expect(loopsRepo.get('test-project', 'adj-loop')?.totalSections).toBe(totalBefore)
      // No amendment row landed (the spy threw before any row was inserted).
      expect(planAmendmentsRepo.listForLoop('test-project', 'adj-loop')).toHaveLength(0)
    })

    test('every successful adjustment creates exactly one amendment row across repeated calls', async () => {
      insertLoop()
      insertSectionPlan(0, 'Phase 0', 'c0', 'completed')
      insertSectionPlan(1, 'Phase 1', 'c1', 'in_progress')
      insertSectionPlan(2, 'Phase 2', 'c2', 'pending')
      insertSectionPlan(3, 'Phase 3', 'c3', 'pending')

      const { service, sectionPlansRepo, planAmendmentsRepo, loopsRepo } = buildService()

      // First successful adjustment: replace 2 pending sections.
      const r1 = await service.adjustRemainingSections('adj-loop', {
        sections: [
          { title: 'R1 P2', content: 'r1 c2' },
          { title: 'R1 P3', content: 'r1 c3' },
        ],
        confirmRemoveIds: ['section-3', 'section-4'],
        rationale: 'first amendment',
        sessionId: 'sess-adj',
      })
      expect(r1).toEqual({ ok: true, totalSections: 4 })
      expect(planAmendmentsRepo.listForLoop('test-project', 'adj-loop')).toHaveLength(1)

      // Second successful adjustment: replace the same pending range with one section.
      // total_sections becomes 3 (fromIndex=2, 1 new section).
      const r2 = await service.adjustRemainingSections('adj-loop', {
        sections: [{ title: 'R2 Only', content: 'r2 c2' }],
        confirmRemoveIds: ['section-5', 'section-6'],
        rationale: 'second amendment',
        sessionId: 'sess-adj',
      })
      expect(r2).toEqual({ ok: true, totalSections: 3 })
      expect(loopsRepo.get('test-project', 'adj-loop')?.totalSections).toBe(3)
      expect(planAmendmentsRepo.listForLoop('test-project', 'adj-loop')).toHaveLength(2)

      // Verify the second replacement's before/after JSON reflects the actual state.
      const a2 = planAmendmentsRepo.listForLoop('test-project', 'adj-loop')[1]
      expect(JSON.parse(a2.sectionsBefore)).toEqual([
        { index: 2, id: 'section-5', title: 'R1 P2', content: 'r1 c2' },
        { index: 3, id: 'section-6', title: 'R1 P3', content: 'r1 c3' },
      ])
      expect(JSON.parse(a2.sectionsAfter)).toEqual([
        { index: 2, id: 'section-3', title: 'R2 Only', content: 'r2 c2' },
      ])
      // Section 3 row is gone after the second replacement.
      const rows = sectionPlansRepo.list('test-project', 'adj-loop')
      expect(rows).toHaveLength(3)
      expect(rows[2]).toMatchObject({ sectionIndex: 2, title: 'R2 Only', status: 'pending' })
    })

    test('empty sections array removes the pending suffix, updates total_sections, and inserts one amendment', async () => {
      insertLoop({ total_sections: 4 })
      insertSectionPlan(0, 'Phase 0', 'c0', 'completed')
      insertSectionPlan(1, 'Phase 1', 'c1', 'in_progress')
      insertSectionPlan(2, 'Phase 2', 'c2', 'pending')
      insertSectionPlan(3, 'Phase 3', 'c3', 'pending')

      const { service, sectionPlansRepo, planAmendmentsRepo, loopsRepo } = buildService()

      const result = await service.adjustRemainingSections('adj-loop', {
        sections: [],
        confirmRemoveIds: ['section-3', 'section-4'],
        rationale: 'auditor cancelled remaining work',
        sessionId: 'sess-adj',
      })

      expect(result).toEqual({ ok: true, totalSections: 2 })

      // total_sections lowered from 4 to fromIndex (2).
      expect(loopsRepo.get('test-project', 'adj-loop')?.totalSections).toBe(2)

      // Pending suffix removed; 0/1 untouched.
      const rows = sectionPlansRepo.list('test-project', 'adj-loop')
      expect(rows).toHaveLength(2)
      expect(rows[0]).toMatchObject({ sectionIndex: 0, status: 'completed' })
      expect(rows[1]).toMatchObject({ sectionIndex: 1, status: 'in_progress' })

      // Exactly one amendment row recording the deleted suffix.
      const amendments = planAmendmentsRepo.listForLoop('test-project', 'adj-loop')
      expect(amendments).toHaveLength(1)
      const amend = amendments[0]
      expect(amend.rationale).toBe('auditor cancelled remaining work')
      expect(JSON.parse(amend.sectionsBefore)).toEqual([
        { index: 2, id: 'section-3', title: 'Phase 2', content: 'c2' },
        { index: 3, id: 'section-4', title: 'Phase 3', content: 'c3' },
      ])
      expect(JSON.parse(amend.sectionsAfter)).toEqual([])
    })

    test('appends new sections after the current final section when no pending rows remain', async () => {
      // current_section_index=3, total_sections=4 → fromIndex=4, no rows at >=4.
      insertLoop({ current_section_index: 3, total_sections: 4 })
      insertSectionPlan(0, 'Phase 0', 'c0', 'completed')
      insertSectionPlan(1, 'Phase 1', 'c1', 'completed')
      insertSectionPlan(2, 'Phase 2', 'c2', 'completed')
      insertSectionPlan(3, 'Phase 3', 'c3', 'in_progress')

      const { service, sectionPlansRepo, planAmendmentsRepo, loopsRepo } = buildService()

      const result = await service.adjustRemainingSections('adj-loop', {
        sections: [
          { title: 'Appended A', content: 'a content' },
          { title: 'Appended B', content: 'b content' },
        ],
        rationale: 'auditor discovered additional work after the final section',
        sessionId: 'sess-adj',
      })

      expect(result).toEqual({ ok: true, totalSections: 6 })
      expect(loopsRepo.get('test-project', 'adj-loop')?.totalSections).toBe(6)

      const rows = sectionPlansRepo.list('test-project', 'adj-loop')
      expect(rows).toHaveLength(6)
      // Existing rows untouched.
      expect(rows[0]).toMatchObject({ sectionIndex: 0, status: 'completed' })
      expect(rows[3]).toMatchObject({ sectionIndex: 3, status: 'in_progress' })
      // Two appended pending rows.
      expect(rows[4]).toMatchObject({ sectionIndex: 4, title: 'Appended A', status: 'pending', attempts: 0 })
      expect(rows[5]).toMatchObject({ sectionIndex: 5, title: 'Appended B', status: 'pending', attempts: 0 })

      // Exactly one amendment row with empty before-snapshot and the new rows as after.
      const amendments = planAmendmentsRepo.listForLoop('test-project', 'adj-loop')
      expect(amendments).toHaveLength(1)
      const amend = amendments[0]
      expect(JSON.parse(amend.sectionsBefore)).toEqual([])
      expect(JSON.parse(amend.sectionsAfter)).toEqual([
        { index: 4, id: 'section-5', title: 'Appended A', content: 'a content' },
        { index: 5, id: 'section-6', title: 'Appended B', content: 'b content' },
      ])
    })

    test('sectionsBefore snapshot is captured inside the transaction and matches the rows actually replaced', async () => {
      // Two pending sections; the amendment's before-snapshot must reflect
      // exactly the pre-replacement state, not any concurrent mutation.
      insertLoop()
      insertSectionPlan(0, 'Phase 0', 'c0', 'completed')
      insertSectionPlan(1, 'Phase 1', 'c1', 'in_progress')
      insertSectionPlan(2, 'Phase 2', 'c2', 'pending')
      insertSectionPlan(3, 'Phase 3', 'c3', 'pending')

      const { service, planAmendmentsRepo } = buildService()

      const result = await service.adjustRemainingSections('adj-loop', {
        sections: [
          { title: 'New Phase 2', content: 'new c2' },
          { title: 'New Phase 3', content: 'new c3' },
        ],
        confirmRemoveIds: ['section-3', 'section-4'],
        rationale: 'concurrent-safe snapshot',
        sessionId: 'sess-adj',
      })

      expect(result.ok).toBe(true)
      const amend = planAmendmentsRepo.listForLoop('test-project', 'adj-loop')[0]
      // Snapshot reflects the actual rows that were replaced, captured under
      // the same transaction that performed the delete/insert.
      expect(JSON.parse(amend.sectionsBefore)).toEqual([
        { index: 2, id: 'section-3', title: 'Phase 2', content: 'c2' },
        { index: 3, id: 'section-4', title: 'Phase 3', content: 'c3' },
      ])
      expect(JSON.parse(amend.sectionsAfter)).toEqual([
        { index: 2, id: 'section-5', title: 'New Phase 2', content: 'new c2' },
        { index: 3, id: 'section-6', title: 'New Phase 3', content: 'new c3' },
      ])
    })

    test('rejects pending suffix deletion unless every removed id is confirmed', async () => {
      insertLoop()
      insertSectionPlan(0, 'Phase 0', 'c0', 'completed')
      insertSectionPlan(1, 'Phase 1', 'c1', 'in_progress')
      insertSectionPlan(2, 'Phase 2', 'c2', 'pending')
      insertSectionPlan(3, 'Phase 3', 'c3', 'pending')

      const { service, sectionPlansRepo, planAmendmentsRepo, loopsRepo } = buildService()
      const beforeRows = sectionPlansRepo.list('test-project', 'adj-loop')

      const rejected = await service.adjustRemainingSections('adj-loop', {
        sections: [{ title: 'Only', content: 'only' }],
        rationale: 'drop without confirmation',
        sessionId: 'sess-adj',
      })

      expect(rejected.ok).toBe(false)
      if (!rejected.ok) {
        expect(rejected.error).toContain('pending section removal requires confirmRemoveIds')
        expect(rejected.error).toContain('section-3')
        expect(rejected.error).toContain('section-4')
      }
      expect(sectionPlansRepo.list('test-project', 'adj-loop')).toEqual(beforeRows)
      expect(loopsRepo.get('test-project', 'adj-loop')?.totalSections).toBe(4)
      expect(planAmendmentsRepo.listForLoop('test-project', 'adj-loop')).toHaveLength(0)

      const confirmed = await service.adjustRemainingSections('adj-loop', {
        sections: [{ title: 'Only', content: 'only' }],
        confirmRemoveIds: ['section-3', 'section-4'],
        rationale: 'drop with confirmation',
        sessionId: 'sess-adj',
      })
      expect(confirmed).toEqual({ ok: true, totalSections: 3 })
      expect(planAmendmentsRepo.listForLoop('test-project', 'adj-loop')).toHaveLength(1)
    })

    test('patchSections updates pending rows in place and preserves sibling rows and dependency edges', async () => {
      insertLoop()
      insertSectionPlan(0, 'Phase 0', 'c0', 'completed')
      insertSectionPlan(1, 'Phase 1', 'c1', 'in_progress')
      insertSectionPlan(2, 'Phase 2', 'c2', 'pending')
      insertSectionPlan(3, 'Phase 3', 'c3', 'pending')
      db.run(
        `INSERT INTO section_dependencies (project_id, loop_name, section_id, depends_on_section_id) VALUES (?, ?, ?, ?)`,
        ['test-project', 'adj-loop', 'section-4', 'section-3'],
      )

      const { service, sectionPlansRepo, planAmendmentsRepo, loopsRepo } = buildService()

      const result = await service.adjustRemainingSections('adj-loop', {
        patchSections: [{ id: 'section-3', title: 'Phase 2 revised', content: 'c2 revised' }],
        rationale: 'tighten the pending section in place',
        sessionId: 'sess-adj',
      })

      expect(result).toEqual({ ok: true, totalSections: 4 })
      const patched = sectionPlansRepo.get('test-project', 'adj-loop', 2)!
      expect(patched).toMatchObject({ sectionId: 'section-3', title: 'Phase 2 revised', content: 'c2 revised', status: 'pending', dependsOn: [] })
      expect(sectionPlansRepo.get('test-project', 'adj-loop', 3)).toMatchObject({ sectionId: 'section-4', title: 'Phase 3', content: 'c3', status: 'pending', dependsOn: ['section-3'] })
      expect(loopsRepo.get('test-project', 'adj-loop')?.totalSections).toBe(4)

      const amendment = planAmendmentsRepo.listForLoop('test-project', 'adj-loop')[0]
      expect(JSON.parse(amendment.sectionsBefore)).toEqual([
        { index: 2, id: 'section-3', title: 'Phase 2', content: 'c2' },
        { index: 3, id: 'section-4', title: 'Phase 3', content: 'c3' },
      ])
      expect(JSON.parse(amendment.sectionsAfter)).toEqual([
        { index: 2, id: 'section-3', title: 'Phase 2 revised', content: 'c2 revised' },
        { index: 3, id: 'section-4', title: 'Phase 3', content: 'c3' },
      ])
    })

    test('concurrency: suffix-deletion clamps setCurrentSectionIndex when index exceeds totalSections', () => {
      const testDb = createTestDb()
      const db = testDb.db
      const loopsRepo = createLoopsRepo(db)
      const plansRepo = createPlansRepo(db)
      const rfr = createReviewFindingsRepo(db)
      const sectionPlansRepo = createSectionPlansRepo(db)
      const amendmentsRepo = createPlanAmendmentsRepo(db)
      const service = createLoopService(
        loopsRepo, plansRepo, rfr, 'p', mockLogger,
        undefined, undefined, sectionPlansRepo, undefined, amendmentsRepo,
      )

      loopsRepo.insert({
        projectId: 'p', loopName: 'adj', status: 'running', currentSessionId: 's1',
        worktreeDir: '/w', worktree: false, worktreeBranch: null, projectDir: '/p',
        maxIterations: 10, iteration: 1, auditCount: 0, errorCount: 0,
        phase: 'auditing', executionModel: null, auditorModel: null,
        modelFailed: false, sandbox: false, sandboxContainer: null,
        startedAt: Date.now(), completedAt: null, terminationReason: null,
        completionSummary: null, workspaceId: null, hostSessionId: null,
        currentSectionIndex: 1, totalSections: 2,
        executionVariant: null, auditorVariant: null,
      } as any, { lastAuditResult: null, postActionReport: null })

      service.setCurrentSectionIndex('adj', 2)
      expect(loopsRepo.get('p', 'adj')?.currentSectionIndex).toBe(1)
      testDb.cleanup()
    })

    test('concurrency: setTotalSections clamps currentSectionIndex when total is reduced', () => {
      const testDb = createTestDb()
      const db = testDb.db
      const loopsRepo = createLoopsRepo(db)
      const plansRepo = createPlansRepo(db)
      const rfr = createReviewFindingsRepo(db)
      const service = createLoopService(
        loopsRepo, plansRepo, rfr, 'p', mockLogger,
      )

      loopsRepo.insert({
        projectId: 'p', loopName: 'adj', status: 'running', currentSessionId: 's1',
        worktreeDir: '/w', worktree: false, worktreeBranch: null, projectDir: '/p',
        maxIterations: 10, iteration: 1, auditCount: 0, errorCount: 0,
        phase: 'auditing', executionModel: null, auditorModel: null,
        modelFailed: false, sandbox: false, sandboxContainer: null,
        startedAt: Date.now(), completedAt: null, terminationReason: null,
        completionSummary: null, workspaceId: null, hostSessionId: null,
        currentSectionIndex: 4, totalSections: 5,
        executionVariant: null, auditorVariant: null,
      } as any, { lastAuditResult: null, postActionReport: null })

      service.setTotalSections('adj', 3)
      expect(loopsRepo.get('p', 'adj')?.currentSectionIndex).toBe(2)
      testDb.cleanup()
    })

    test('adjacent runExclusive calls serialise: two concurrent adjustRemainingSections never interleave', async () => {
      // When runExclusive is wired, two concurrent adjustRemainingSections calls
      // must be serialised — the second must see the updated state (after the first
      // committed) rather than the stale pre-first-snapshot state.
      const testDb = createTestDb()
      const dbLocal = testDb.db
      const loopsRepo = createLoopsRepo(dbLocal)
      const plansRepo = createPlansRepo(dbLocal)
      const rfr = createReviewFindingsRepo(dbLocal)
      const sectionPlansRepo = createSectionPlansRepo(dbLocal)
      const amendmentsRepo = createPlanAmendmentsRepo(dbLocal)

      // A simple promise-chain lock simulating runExclusive.
      let pendingPromise: Promise<unknown> = Promise.resolve()
      const mockRunExclusive = async <T>(_loopName: string, fn: () => Promise<T>) => {
        const prev = pendingPromise
        pendingPromise = prev.catch(() => undefined).then(() => fn())
        return await pendingPromise as T
      }

      const service = createLoopService(
        loopsRepo, plansRepo, rfr, 'p', mockLogger,
        undefined, undefined, sectionPlansRepo, undefined, amendmentsRepo,
        mockRunExclusive,
      )

      // Loop: currentSectionIndex = 0, totalSections = 2
      // Sections: [0=pending, 1=pending]. fromIndex = 1.
      loopsRepo.insert({
        projectId: 'p', loopName: 'adj', status: 'running', currentSessionId: 's1',
        worktreeDir: '/w', worktree: false, worktreeBranch: null, projectDir: '/p',
        maxIterations: 10, iteration: 1, auditCount: 0, errorCount: 0,
        phase: 'coding', executionModel: null, auditorModel: null,
        modelFailed: false, sandbox: false, sandboxContainer: null,
        startedAt: Date.now(), completedAt: null, terminationReason: null,
        completionSummary: null, workspaceId: null, hostSessionId: null,
        currentSectionIndex: 0, totalSections: 2,
        executionVariant: null, auditorVariant: null,
      } as any, { lastAuditResult: null, postActionReport: null })

      dbLocal.run(`INSERT INTO section_plans (project_id, loop_name, section_index, section_id, title, content, status, attempts, created_at) VALUES ('p', 'adj', 0, 'section-1', 'S0', 'c0', 'pending', 0, ?)`, [Date.now()])
      dbLocal.run(`INSERT INTO section_plans (project_id, loop_name, section_index, section_id, title, content, status, attempts, created_at) VALUES ('p', 'adj', 1, 'section-2', 'S1', 'c1', 'pending', 0, ?)`, [Date.now()])

      // Launch two adjustments concurrently but serialised by runExclusive.
      // Caller A replaces section 1 with 'A' (fromIndex = 1, newTotal = 2 → ok)
      // Caller B replaces section 1 with 'B' (fromIndex = 1, but after A commits, fromIndex still 1 since currentSectionIndex unchanged)
      const p1 = service.adjustRemainingSections('adj', {
        sections: [{ title: 'A', content: 'a' }],
        confirmRemoveIds: ['section-2'],
        rationale: 'caller A',
        sessionId: 's1',
      })
      const p2 = service.adjustRemainingSections('adj', {
        sections: [{ title: 'B', content: 'b' }],
        confirmRemoveIds: ['section-3'],
        rationale: 'caller B',
        sessionId: 's1',
      })
      const [r1, r2] = await Promise.all([p1, p2])

      // Both must succeed (each with fromIndex=1, one section). The second will
      // snapshot A's replacement as before-snapshot.
      expect(r1.ok).toBe(true)
      if (r1.ok) expect(r1.totalSections).toBe(2)
      expect(r2.ok).toBe(true)
      if (r2.ok) expect(r2.totalSections).toBe(2)

      // Exactly two amendment rows landed.
      const amendments = amendmentsRepo.listForLoop('p', 'adj')
      expect(amendments).toHaveLength(2)
      // Section 1 title is whatever the second caller set.
      const rows = sectionPlansRepo.list('p', 'adj')
      expect(rows).toHaveLength(2)
      expect(rows[1].title).toBe('B') // B was second

      testDb.cleanup()
    })

    test('adjacent: adjustRemainingSections rejects when loop falls out of coding phase', async () => {
      // A subsequent adjustment validates against the now-authoritative phase
      // after the loop has moved on to review.
      const testDb = createTestDb()
      const dbLocal = testDb.db
      const loopsRepo = createLoopsRepo(dbLocal)
      const plansRepo = createPlansRepo(dbLocal)
      const rfr = createReviewFindingsRepo(dbLocal)
      const sectionPlansRepo = createSectionPlansRepo(dbLocal)
      const amendmentsRepo = createPlanAmendmentsRepo(dbLocal)

      const service = createLoopService(
        loopsRepo, plansRepo, rfr, 'p', mockLogger,
        undefined, undefined, sectionPlansRepo, undefined, amendmentsRepo,
      )

      // Loop: currentSectionIndex = 0, totalSections = 3
      // Sections: [0=pending, 1=pending, 2=pending]. fromIndex = 1.
      loopsRepo.insert({
        projectId: 'p', loopName: 'adj2', status: 'running', currentSessionId: 's1',
        worktreeDir: '/w', worktree: false, worktreeBranch: null, projectDir: '/p',
        maxIterations: 10, iteration: 1, auditCount: 0, errorCount: 0,
        phase: 'coding', executionModel: null, auditorModel: null,
        modelFailed: false, sandbox: false, sandboxContainer: null,
        startedAt: Date.now(), completedAt: null, terminationReason: null,
        completionSummary: null, workspaceId: null, hostSessionId: null,
        currentSectionIndex: 0, totalSections: 3,
        executionVariant: null, auditorVariant: null,
      } as any, { lastAuditResult: null, postActionReport: null })

      dbLocal.run(`INSERT INTO section_plans (project_id, loop_name, section_index, section_id, title, content, status, attempts, created_at) VALUES ('p', 'adj2', 0, 'section-1', 'S0', 'c0', 'pending', 0, ?)`, [Date.now()])
      dbLocal.run(`INSERT INTO section_plans (project_id, loop_name, section_index, section_id, title, content, status, attempts, created_at) VALUES ('p', 'adj2', 1, 'section-2', 'S1', 'c1', 'pending', 0, ?)`, [Date.now()])
      dbLocal.run(`INSERT INTO section_plans (project_id, loop_name, section_index, section_id, title, content, status, attempts, created_at) VALUES ('p', 'adj2', 2, 'section-3', 'S2', 'c2', 'pending', 0, ?)`, [Date.now()])

      let result = await service.adjustRemainingSections('adj2', {
        sections: [{ title: 'N1', content: 'n1' }],
        confirmRemoveIds: ['section-2', 'section-3'],
        rationale: 'replace',
        sessionId: 's1',
      })
      expect(result.ok).toBe(true)

      // Now advance the loop to 'auditing' (simulates the ticker moving on).
      loopsRepo.updatePhase('p', 'adj2', 'auditing')

      result = await service.adjustRemainingSections('adj2', {
        sections: [{ title: 'N1', content: 'n1' }],
        rationale: 'should fail',
        sessionId: 's1',
      })
      expect(result.ok).toBe(false)
      if (!result.ok) {
        expect(result.error).toMatch(/current phase: auditing/)
      }

      testDb.cleanup()
    })
  })
})
