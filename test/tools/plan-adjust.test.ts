import { describe, test, expect, beforeEach, afterEach } from 'vitest'
import { Database } from 'bun:sqlite'
import { mkdtempSync, rmSync } from 'fs'
import { join } from 'path'
import { tmpdir } from 'os'
import { createLoopsRepo } from '../../src/storage/repos/loops-repo'
import { createPlansRepo } from '../../src/storage/repos/plans-repo'
import { createReviewFindingsRepo } from '../../src/storage/repos/review-findings-repo'
import { createSectionPlansRepo } from '../../src/storage/repos/section-plans-repo'
import { createPlanAmendmentsRepo, summarizeAmendmentChanges } from '../../src/storage/repos/plan-amendments-repo'
import { createLoopService } from '../../src/loop/service'
import { createPlanAdjustTool } from '../../src/tools/plan-adjust'
import { createMockLogger } from '../helpers/logger'
import { createTestDb } from '../helpers/test-db'

const mockLogger = createMockLogger()

describe('plan-adjust tool', () => {
  let db: Database
  let testDb: ReturnType<typeof createTestDb>
  let loopService: ReturnType<typeof createLoopService>
  let loopsRepo: ReturnType<typeof createLoopsRepo>
  let plansRepo: ReturnType<typeof createPlansRepo>
  let reviewFindingsRepo: ReturnType<typeof createReviewFindingsRepo>
  let sectionPlansRepo: ReturnType<typeof createSectionPlansRepo>
  let planAmendmentsRepo: ReturnType<typeof createPlanAmendmentsRepo>
  let tempDir: string
  const projectId = 'test-project'

  beforeEach(() => {
    tempDir = mkdtempSync(join(tmpdir(), 'plan-adjust-test-'))
    testDb = createTestDb()
    db = testDb.db

    loopsRepo = createLoopsRepo(db)
    plansRepo = createPlansRepo(db)
    reviewFindingsRepo = createReviewFindingsRepo(db)
    sectionPlansRepo = createSectionPlansRepo(db)
    planAmendmentsRepo = createPlanAmendmentsRepo(db)
    loopService = createLoopService(loopsRepo, plansRepo, reviewFindingsRepo, projectId, mockLogger, undefined, undefined, sectionPlansRepo, undefined, planAmendmentsRepo)
  })

  afterEach(() => {
    testDb.cleanup()
    try { rmSync(tempDir, { recursive: true, force: true }) } catch { /* ignore */ }
  })

  function insertLoop(loopName: string, opts?: {
    currentSectionIndex?: number
    totalSections?: number
    currentSessionId?: string
    phase?: 'auditing' | 'coding' | 'post_action'
  }) {
    loopsRepo.insert({
      projectId,
      loopName,
      status: 'running',
      currentSessionId: opts?.currentSessionId ?? `${loopName}-session`,
      worktree: false,
      worktreeDir: tempDir,
      worktreeBranch: null,
      projectDir: tempDir,
      maxIterations: 10,
      iteration: 1,
      auditCount: 0,
      errorCount: 0,
      phase: opts?.phase ?? 'coding',
      executionModel: null,
      auditorModel: null,
      modelFailed: false,
      sandbox: false,
      sandboxContainer: null,
      startedAt: Date.now(),
      completedAt: null,
      terminationReason: null,
      completionSummary: null,
      workspaceId: null,
      hostSessionId: null,
      currentSectionIndex: opts?.currentSectionIndex ?? 0,
      totalSections: opts?.totalSections ?? 0,
      executionVariant: null,
      auditorVariant: null,
      baseCommit: null,
      standbySessionId: null,
    }, { lastAuditResult: null })
  }

  function makeToolContext(sessionID: string) {
    return { sessionID } as any
  }

  async function executePlanAdjust(
    args: {
      sections?: Array<{ title: string; content: string; id?: string; after?: string[] }>
      patchSections?: Array<{ id: string; title?: string; content: string }>
      confirmRemoveIds?: string[]
      currentSection?: { title: string; content: string }
      rationale: string
    },
    sessionID?: string,
  ): Promise<string> {
    const tool = createPlanAdjustTool({ loop: { service: loopService } } as any)
    const result = await tool.execute(args, makeToolContext(sessionID ?? ''))
    return typeof result === 'string' ? result : JSON.stringify((result as unknown as { output: string }).output)
  }

  function seedSections(loopName: string, sections: Array<{ title: string; content: string }>) {
    sectionPlansRepo.bulkInsert({
      projectId,
      loopName,
      sections: sections.map((s, index) => ({ index, title: s.title, content: s.content })),
    })
  }

  function seedGraph(loopName: string, rows: Array<{ index: number; id: string; after: string[]; title: string }>) {
    sectionPlansRepo.bulkInsert({
      projectId,
      loopName,
      sections: rows.map((row) => ({
        index: row.index,
        id: row.id,
        after: row.after,
        title: row.title,
        content: `${row.title} content`,
      })),
    })
    loopsRepo.setTotalSections(projectId, loopName, rows.length)
  }

  function graphRows(loopName: string) {
    return sectionPlansRepo.list(projectId, loopName)
      .map((row) => ({ index: row.sectionIndex, id: row.sectionId, after: row.dependsOn }))
  }

  /** a (completed) / b (current) / x / c / d, with c and d depending on earlier milestones. */
  function seedDiamondSuffix(loopName: string) {
    seedGraph(loopName, [
      { index: 0, id: 'a', after: [], title: 'A' },
      { index: 1, id: 'b', after: ['a'], title: 'B' },
      { index: 2, id: 'x', after: ['b'], title: 'X' },
      { index: 3, id: 'c', after: ['b', 'x'], title: 'C' },
      { index: 4, id: 'd', after: ['b', 'c'], title: 'D' },
    ])
    loopService.completeSection(loopName, 0, { done: 'a done', deviations: null, followUps: null })
    loopService.startSection(loopName, 1)
  }

  function parseJson(result: string) {
    return JSON.parse(result)
  }

  describe('error cases', () => {
    test('returns error when not in a loop session', async () => {
      const result = parseJson(await executePlanAdjust(
        { sections: [], rationale: 'removing dead sections' },
        'non-loop-session',
      ))
      expect(result.error).toContain('Not in a loop session')
    })

    test('returns error when phase is not coding', async () => {
      insertLoop('test-loop', {
        currentSessionId: 'test-loop-session',
        totalSections: 3,
        phase: 'auditing',
      })
      const result = parseJson(await executePlanAdjust(
        { sections: [], rationale: 'removing dead sections' },
        'test-loop-session',
      ))
      expect(result.error).toContain('only allowed while a lead is working on a section')
      expect(result.error).toContain('auditing')
    })

    test('forwards sections, rationale, and sessionId to adjustRemainingSections via stub', async () => {
      const forwarded: { name: string; args: { sections: unknown[]; rationale: string; sessionId: string } }[] = []
      const stubService = {
        ...loopService,
        resolveLoopName: (sessionId: string) => (sessionId === 'lead-sess-1' ? 'test-loop' : null),
        adjustRemainingSections: (name: string, args: { sections: unknown[]; rationale: string; sessionId: string }) => {
          forwarded.push({ name, args })
          return Promise.resolve({ ok: true, totalSections: 2 })
        },
      }

      const tool = createPlanAdjustTool({ loop: { service: stubService } } as any)
      const result = await tool.execute(
        {
          sections: [{ title: 'New A', content: 'X' }],
          rationale: 'revised plan while coding',
        },
        makeToolContext('lead-sess-1'),
      )
      const parsed = typeof result === 'string' ? JSON.parse(result) : JSON.parse((result as unknown as { output: string }).output)

      expect(parsed.ok).toBe(true)
      expect(parsed.total_sections).toBe(2)
      expect(forwarded).toHaveLength(1)
      expect(forwarded[0].name).toBe('test-loop')
      expect(forwarded[0].args.sections).toEqual([{ title: 'New A', content: 'X' }])
      expect(forwarded[0].args.rationale).toBe('revised plan while coding')
      expect(forwarded[0].args.sessionId).toBe('lead-sess-1')
    })

    test('passes service error rejection through verbatim', async () => {
      const stubService = {
        ...loopService,
        resolveLoopName: (sessionId: string) => (sessionId === 'lead-sess-2' ? 'test-loop' : null),
        adjustRemainingSections: (_name: string, _args: { sections: unknown[]; rationale: string; sessionId: string }) =>
          Promise.resolve({ ok: false, error: 'plan objective is immutable; cannot remove verification step' }),
      }

      const tool = createPlanAdjustTool({ loop: { service: stubService } } as any)
      const result = await tool.execute(
        { sections: [{ title: 'Trimmed', content: 'Y' }], rationale: 'trim section' },
        makeToolContext('lead-sess-2'),
      )
      const parsed = typeof result === 'string' ? JSON.parse(result) : JSON.parse((result as unknown as { output: string }).output)

      expect(parsed.error).toBe('plan objective is immutable; cannot remove verification step')
    })

    test('rejects when caller session != current lead session', async () => {
      insertLoop('test-loop', {
        currentSessionId: 'correct-lead-session',
        totalSections: 3,
      })

      const stubService = {
        ...loopService,
        resolveLoopName: (sessionId: string) =>
          (sessionId === 'wrong-lead-session' ? 'test-loop' : null),
      }

      const tool = createPlanAdjustTool({ loop: { service: stubService } } as any)
      const resultStr = await tool.execute(
        { sections: [{ title: 'Revised', content: 'Z' }], rationale: 'should be blocked' },
        makeToolContext('wrong-lead-session'),
      )
      const result = typeof resultStr === 'string'
        ? JSON.parse(resultStr)
        : JSON.parse((resultStr as unknown as { output: string }).output)

      expect(result.error).toContain('session mismatch')
      expect(result.error).toContain('test-loop')
    })

    test('handles empty session ID gracefully', async () => {
      const result = parseJson(await executePlanAdjust(
        { sections: [], rationale: 'test' },
        '',
      ))
      expect(result.error).toContain('Not in a loop session')
    })

    test('returns error when neither sections nor currentSection is provided', async () => {
      insertLoop('test-loop', { currentSessionId: 'test-loop-session', totalSections: 3, currentSectionIndex: 1 })
      const result = parseJson(await executePlanAdjust(
        { rationale: 'nothing to change' },
        'test-loop-session',
      ))
      expect(result.error).toContain('no changes specified')
    })

    test('rejects a fix round once the current section is already completed', async () => {
      insertLoop('test-loop', { currentSessionId: 'test-loop-session', totalSections: 3, currentSectionIndex: 1 })
      seedSections('test-loop', [
        { title: 'S0', content: 'c0' },
        { title: 'S1', content: 'c1' },
        { title: 'S2', content: 'c2' },
      ])
      loopService.startSection('test-loop', 1)
      loopService.completeSection('test-loop', 1, { done: 'x', deviations: null, followUps: null })
      const result = parseJson(await executePlanAdjust(
        { currentSection: { title: 'S1-new', content: 'c1-new' }, rationale: 'edit completed section' },
        'test-loop-session',
      ))
      expect(result.error).toContain('every section is complete; the plan can no longer be adjusted')
      expect(sectionPlansRepo.get(projectId, 'test-loop', 1)!.content).toBe('c1')
    })

    test('rejects editing a pending current section (status must be exactly in_progress)', async () => {
      insertLoop('test-loop', { currentSessionId: 'test-loop-session', totalSections: 3, currentSectionIndex: 1 })
      seedSections('test-loop', [
        { title: 'S0', content: 'c0' },
        { title: 'S1', content: 'c1' },
        { title: 'S2', content: 'c2' },
      ])
      const result = parseJson(await executePlanAdjust(
        { currentSection: { title: 'S1-new', content: 'c1-new' }, rationale: 'edit pending section' },
        'test-loop-session',
      ))
      expect(result.error).toContain('in_progress')
      expect(result.error).toContain('pending')
    })

    test('rejects blank or whitespace-only currentSection and sections fields via the service boundary', async () => {
      insertLoop('test-loop', { currentSessionId: 'test-loop-session', totalSections: 3, currentSectionIndex: 1 })
      seedSections('test-loop', [
        { title: 'S0', content: 'c0' },
        { title: 'S1', content: 'c1' },
        { title: 'S2', content: 'c2' },
      ])
      loopService.startSection('test-loop', 1)

      const blankTitle = parseJson(await executePlanAdjust(
        { currentSection: { title: '   ', content: 'c1-new' }, rationale: 'blank title' },
        'test-loop-session',
      ))
      expect(blankTitle.error).toContain('currentSection title must not be empty')

      const blankContent = parseJson(await executePlanAdjust(
        { sections: [{ title: 'S2-new', content: '  \n\t ' }], rationale: 'blank content' },
        'test-loop-session',
      ))
      expect(blankContent.error).toContain('sections[0] content must not be empty')

      expect(sectionPlansRepo.get(projectId, 'test-loop', 1)!.content).toBe('c1')
      expect(sectionPlansRepo.get(projectId, 'test-loop', 2)!.title).toBe('S2')
    })

    test('schema rejects blank title and content in currentSection', () => {
      const toolDef = createPlanAdjustTool({ loop: { service: loopService } } as any)
      const schema = (toolDef.args as any).currentSection
      expect(schema.safeParse({ title: 'S1', content: 'c1' }).success).toBe(true)
      expect(schema.safeParse({ title: '   ', content: 'c1' }).success).toBe(false)
      expect(schema.safeParse({ title: 'S1', content: '' }).success).toBe(false)
      expect(schema.safeParse({ title: 'S1', content: '  \n\t ' }).success).toBe(false)
    })

    test('schema rejects blank title and content in sections entries', () => {
      const toolDef = createPlanAdjustTool({ loop: { service: loopService } } as any)
      const schema = (toolDef.args as any).sections
      expect(schema.safeParse([{ title: 'A', content: 'x' }]).success).toBe(true)
      expect(schema.safeParse([{ title: '   ', content: 'x' }]).success).toBe(false)
      expect(schema.safeParse([{ title: 'A', content: ' ' }]).success).toBe(false)
      expect(schema.safeParse([]).success).toBe(true)
    })
  })

  describe('success cases', () => {
    test('returns { ok: true, total_sections } and forwards sections+rationale to service', async () => {
      insertLoop('test-loop', {
        currentSessionId: 'test-loop-session',
        totalSections: 3,
      })
      seedSections('test-loop', [
        { title: 'S0', content: 'c0' },
        { title: 'S1', content: 'c1' },
        { title: 'S2', content: 'c2' },
      ])
      loopService.startSection('test-loop', 0)

      const resultStr = await executePlanAdjust(
        {
          sections: [
            { title: 'Section A', content: 'Content A' },
            { title: 'Section B', content: 'Content B' },
          ],
          confirmRemoveIds: ['section-2', 'section-3'],
          rationale: 'Removed redundant sections while preserving the master objective.',
        },
        'test-loop-session',
      )
      const result = parseJson(resultStr)
      expect(result.ok).toBe(true)
      expect(result).toHaveProperty('total_sections')
      expect(result.total_sections).toBe(3)
      expect(sectionPlansRepo.list(projectId, 'test-loop')).toHaveLength(3)
    })

    test('empty sections array succeeds (removes entire pending suffix)', async () => {
      insertLoop('test-loop', {
        currentSessionId: 'test-loop-session',
        totalSections: 3,
      })
      seedSections('test-loop', [
        { title: 'S0', content: 'c0' },
        { title: 'S1', content: 'c1' },
        { title: 'S2', content: 'c2' },
      ])
      loopService.startSection('test-loop', 0)
      const resultStr = await executePlanAdjust(
        { sections: [], confirmRemoveIds: ['section-2', 'section-3'], rationale: 'removing all remaining sections' },
        'test-loop-session',
      )
      const result = parseJson(resultStr)
      expect(result.ok).toBe(true)
      expect(result.total_sections).toBe(1)
      expect(sectionPlansRepo.list(projectId, 'test-loop')).toHaveLength(1)
    })

    test('edits the current section in place, preserving its progress and total', async () => {
      insertLoop('test-loop', { currentSessionId: 'test-loop-session', totalSections: 3, currentSectionIndex: 1 })
      seedSections('test-loop', [
        { title: 'S0', content: 'c0' },
        { title: 'S1', content: 'c1-old' },
        { title: 'S2', content: 'c2' },
      ])
      loopService.startSection('test-loop', 1)
      const startedAt = sectionPlansRepo.get(projectId, 'test-loop', 1)!.startedAt

      const result = parseJson(await executePlanAdjust(
        { currentSection: { title: 'S1-new', content: 'c1-new' }, rationale: 'unforeseen outcome: current section must be rescoped' },
        'test-loop-session',
      ))
      expect(result.ok).toBe(true)
      expect(result.total_sections).toBe(3)

      const cur = sectionPlansRepo.get(projectId, 'test-loop', 1)!
      expect(cur.title).toBe('S1-new')
      expect(cur.content).toBe('c1-new')
      expect(cur.status).toBe('in_progress')
      expect(cur.startedAt).toBe(startedAt)

      expect(sectionPlansRepo.get(projectId, 'test-loop', 0)!.content).toBe('c0')
      expect(sectionPlansRepo.get(projectId, 'test-loop', 2)!.content).toBe('c2')
    })

    test('omitting sections leaves future sections unchanged while editing current', async () => {
      insertLoop('test-loop', { currentSessionId: 'test-loop-session', totalSections: 3, currentSectionIndex: 1 })
      seedSections('test-loop', [
        { title: 'S0', content: 'c0' },
        { title: 'S1', content: 'c1-old' },
        { title: 'S2', content: 'c2' },
      ])
      loopService.startSection('test-loop', 1)

      const result = parseJson(await executePlanAdjust(
        { currentSection: { title: 'S1-new', content: 'c1-new' }, rationale: 'edit current only' },
        'test-loop-session',
      ))
      expect(result.ok).toBe(true)
      expect(result.total_sections).toBe(3)
      expect(sectionPlansRepo.get(projectId, 'test-loop', 2)!.title).toBe('S2')
    })

    test('edits current section and replaces the pending suffix together', async () => {
      insertLoop('test-loop', { currentSessionId: 'test-loop-session', totalSections: 3, currentSectionIndex: 1 })
      seedSections('test-loop', [
        { title: 'S0', content: 'c0' },
        { title: 'S1', content: 'c1-old' },
        { title: 'S2', content: 'c2' },
      ])
      loopService.startSection('test-loop', 1)

      const result = parseJson(await executePlanAdjust(
        {
          currentSection: { title: 'S1-new', content: 'c1-new' },
          sections: [{ title: 'S2-new', content: 'c2-new' }],
          confirmRemoveIds: ['section-3'],
          rationale: 'rescope current and remaining',
        },
        'test-loop-session',
      ))
      expect(result.ok).toBe(true)
      expect(result.total_sections).toBe(3)
      expect(sectionPlansRepo.get(projectId, 'test-loop', 1)!.content).toBe('c1-new')
      expect(sectionPlansRepo.get(projectId, 'test-loop', 2)!.title).toBe('S2-new')
      expect(sectionPlansRepo.get(projectId, 'test-loop', 2)!.status).toBe('pending')
    })

    test('editing current section with empty sections removes the pending suffix', async () => {
      insertLoop('test-loop', { currentSessionId: 'test-loop-session', totalSections: 3, currentSectionIndex: 1 })
      seedSections('test-loop', [
        { title: 'S0', content: 'c0' },
        { title: 'S1', content: 'c1-old' },
        { title: 'S2', content: 'c2' },
      ])
      loopService.startSection('test-loop', 1)

      const result = parseJson(await executePlanAdjust(
        { currentSection: { title: 'S1-new', content: 'c1-new' }, sections: [], confirmRemoveIds: ['section-3'], rationale: 'drop remaining, rescope current' },
        'test-loop-session',
      ))
      expect(result.ok).toBe(true)
      expect(result.total_sections).toBe(2)
      expect(sectionPlansRepo.get(projectId, 'test-loop', 1)!.content).toBe('c1-new')
      expect(sectionPlansRepo.get(projectId, 'test-loop', 2)).toBeNull()
    })
  })

  describe('section graph edges', () => {
    test('preserves retained ids and dependency edges across renumbering', async () => {
      insertLoop('test-loop', { currentSessionId: 'test-loop-session', totalSections: 5, currentSectionIndex: 1 })
      seedDiamondSuffix('test-loop')

      const result = parseJson(await executePlanAdjust(
        {
          sections: [
            { id: 'c', after: ['b'], title: 'C', content: 'C content' },
            { id: 'd', after: ['b', 'c'], title: 'D', content: 'D content' },
          ],
          confirmRemoveIds: ['x'],
          rationale: 'drop x and keep c/d identities',
        },
        'test-loop-session',
      ))

      expect(result.ok).toBe(true)
      expect(result.total_sections).toBe(4)
      expect(graphRows('test-loop')).toEqual([
        { index: 0, id: 'a', after: [] },
        { index: 1, id: 'b', after: ['a'] },
        { index: 2, id: 'c', after: ['b'] },
        { index: 3, id: 'd', after: ['b', 'c'] },
      ])
    })

    test('omitting id/after keeps the generated chain to the previous section', async () => {
      insertLoop('test-loop', { currentSessionId: 'test-loop-session', totalSections: 3, currentSectionIndex: 1 })
      seedGraph('test-loop', [
        { index: 0, id: 'a', after: [], title: 'A' },
        { index: 1, id: 'b', after: ['a'], title: 'B' },
        { index: 2, id: 'x', after: ['b'], title: 'X' },
      ])
      loopService.startSection('test-loop', 1)

      const result = parseJson(await executePlanAdjust(
        {
          sections: [
            { title: 'New C', content: 'c' },
            { title: 'New D', content: 'd' },
          ],
          confirmRemoveIds: ['x'],
          rationale: 'regenerate the suffix',
        },
        'test-loop-session',
      ))

      expect(result.ok).toBe(true)
      expect(graphRows('test-loop')).toEqual([
        { index: 0, id: 'a', after: [] },
        { index: 1, id: 'b', after: ['a'] },
        { index: 2, id: 'section-3', after: ['b'] },
        { index: 3, id: 'section-4', after: ['section-3'] },
      ])
    })

    test('generates an unused id when the index-derived id is already taken by an earlier section', async () => {
      insertLoop('test-loop', { currentSessionId: 'test-loop-session', totalSections: 3, currentSectionIndex: 1 })
      seedGraph('test-loop', [
        { index: 0, id: 'a', after: [], title: 'A' },
        { index: 1, id: 'section-3', after: ['a'], title: 'B' },
        { index: 2, id: 'x', after: ['section-3'], title: 'X' },
      ])
      loopService.startSection('test-loop', 1)

      const result = parseJson(await executePlanAdjust(
        {
          sections: [{ title: 'New C', content: 'c' }],
          confirmRemoveIds: ['x'],
          rationale: 'replace the suffix without colliding with an earlier explicit id',
        },
        'test-loop-session',
      ))

      expect(result.ok).toBe(true)
      expect(graphRows('test-loop')).toEqual([
        { index: 0, id: 'a', after: [] },
        { index: 1, id: 'section-3', after: ['a'] },
        { index: 2, id: 'section-4', after: ['section-3'] },
      ])
    })

    test('skips an index-derived id taken by an explicit id in the same replacement list', async () => {
      insertLoop('test-loop', { currentSessionId: 'test-loop-session', totalSections: 5, currentSectionIndex: 1 })
      seedDiamondSuffix('test-loop')

      const result = parseJson(await executePlanAdjust(
        {
          sections: [
            { id: 'section-4', title: 'New C', content: 'c' },
            { title: 'New D', content: 'd' },
          ],
          confirmRemoveIds: ['x', 'c', 'd'],
          rationale: 'keep an explicit id that collides with the next generated id',
        },
        'test-loop-session',
      ))

      expect(result.ok).toBe(true)
      expect(graphRows('test-loop')).toEqual([
        { index: 0, id: 'a', after: [] },
        { index: 1, id: 'b', after: ['a'] },
        { index: 2, id: 'section-4', after: ['b'] },
        { index: 3, id: 'section-5', after: ['section-4'] },
      ])
    })

    test('rejects an invalid replacement graph and writes nothing', async () => {
      const cases: Array<{
        label: string
        sections: Array<{ id?: string; after?: string[] }>
        expected: string
      }> = [
        {
          label: 'duplicate id',
          sections: [{ id: 'a' }],
          expected: 'reuses id "a"',
        },
        {
          label: 'unknown after id',
          sections: [{ id: 'n', after: ['ghost'] }],
          expected: 'depends on unknown id "ghost"',
        },
        {
          label: 'after a replaced pending section',
          sections: [{ id: 'n', after: ['x'] }],
          expected: 'depends on unknown id "x"',
        },
        {
          label: 'forward dependency',
          sections: [{ id: 'p', after: ['q'] }, { id: 'q' }],
          expected: 'may only depend on sections above it',
        },
        {
          label: 'self dependency',
          sections: [{ id: 'p', after: ['p'] }],
          expected: 'may only depend on sections above it',
        },
      ]

      for (const [i, testCase] of cases.entries()) {
        const loopName = `graph-case-${i}`
        insertLoop(loopName, {
          currentSessionId: `${loopName}-session`,
          totalSections: 5,
          currentSectionIndex: 1,
        })
        seedDiamondSuffix(loopName)

        const beforeRows = graphRows(loopName)
        const beforeTotal = loopsRepo.get(projectId, loopName)!.totalSections
        const beforeAmendments = planAmendmentsRepo.listForLoop(projectId, loopName).length

        const result = parseJson(await executePlanAdjust(
          {
            sections: testCase.sections.map((section, index) => ({
              ...section,
              title: `Replacement ${index}`,
              content: `Content ${index}`,
            })),
            rationale: testCase.label,
          },
          `${loopName}-session`,
        ))

        expect(result.error).toContain('invalid section graph')
        expect(result.error).toContain(testCase.expected)
        expect(graphRows(loopName)).toEqual(beforeRows)
        expect(loopsRepo.get(projectId, loopName)!.totalSections).toBe(beforeTotal)
        expect(planAmendmentsRepo.listForLoop(projectId, loopName)).toHaveLength(beforeAmendments)
      }
    })
  })

  describe('pending section removal confirmation', () => {
    test('rejects an unconfirmed pending section deletion and leaves the database untouched', async () => {
      insertLoop('test-loop', { currentSessionId: 'test-loop-session', totalSections: 5, currentSectionIndex: 1 })
      seedDiamondSuffix('test-loop')

      const beforeRows = graphRows('test-loop')
      const beforeTotal = loopsRepo.get(projectId, 'test-loop')!.totalSections

      const result = parseJson(await executePlanAdjust(
        {
          sections: [
            { id: 'c', after: ['b'], title: 'C', content: 'C content' },
            { id: 'd', after: ['b', 'c'], title: 'D', content: 'D content' },
          ],
          rationale: 'drop x without confirming',
        },
        'test-loop-session',
      ))

      expect(result.error).toContain('pending section removal requires confirmRemoveIds')
      expect(result.error).toContain('x')
      expect(graphRows('test-loop')).toEqual(beforeRows)
      expect(loopsRepo.get(projectId, 'test-loop')!.totalSections).toBe(beforeTotal)
      expect(planAmendmentsRepo.listForLoop(projectId, 'test-loop')).toHaveLength(0)
    })

    test('confirmed pending section deletion succeeds and records one amendment', async () => {
      insertLoop('test-loop', { currentSessionId: 'test-loop-session', totalSections: 5, currentSectionIndex: 1 })
      seedDiamondSuffix('test-loop')

      const result = parseJson(await executePlanAdjust(
        {
          sections: [
            { id: 'c', after: ['b'], title: 'C', content: 'C content' },
            { id: 'd', after: ['b', 'c'], title: 'D', content: 'D content' },
          ],
          confirmRemoveIds: ['x'],
          rationale: 'drop x deliberately',
        },
        'test-loop-session',
      ))

      expect(result.ok).toBe(true)
      expect(result.total_sections).toBe(4)
      expect(graphRows('test-loop')).toEqual([
        { index: 0, id: 'a', after: [] },
        { index: 1, id: 'b', after: ['a'] },
        { index: 2, id: 'c', after: ['b'] },
        { index: 3, id: 'd', after: ['b', 'c'] },
      ])
      expect(planAmendmentsRepo.listForLoop(projectId, 'test-loop')).toHaveLength(1)
    })

    test('attribute-free replacements cannot retain generated ids without confirming their removal', async () => {
      insertLoop('test-loop', { currentSessionId: 'test-loop-session', totalSections: 3, currentSectionIndex: 0 })
      seedSections('test-loop', [
        { title: 'S0', content: 'c0' },
        { title: 'S1', content: 'c1' },
        { title: 'S2', content: 'c2' },
      ])
      loopService.startSection('test-loop', 0)

      const beforeRows = graphRows('test-loop')

      const rejected = parseJson(await executePlanAdjust(
        {
          sections: [
            { title: 'New B', content: 'nb' },
            { title: 'New C', content: 'nc' },
          ],
          rationale: 'replace generated pending sections without ids',
        },
        'test-loop-session',
      ))
      expect(rejected.error).toContain('pending section removal requires confirmRemoveIds')
      expect(rejected.error).toContain('section-2')
      expect(rejected.error).toContain('section-3')
      expect(graphRows('test-loop')).toEqual(beforeRows)
      expect(planAmendmentsRepo.listForLoop(projectId, 'test-loop')).toHaveLength(0)

      const confirmed = parseJson(await executePlanAdjust(
        {
          sections: [
            { title: 'New B', content: 'nb' },
            { title: 'New C', content: 'nc' },
          ],
          confirmRemoveIds: ['section-2', 'section-3'],
          rationale: 'replace generated pending sections after confirming removal',
        },
        'test-loop-session',
      ))
      expect(confirmed.ok).toBe(true)
      expect(confirmed.total_sections).toBe(3)

      insertLoop('retained-loop', { currentSessionId: 'retained-loop-session', totalSections: 3, currentSectionIndex: 0 })
      seedSections('retained-loop', [
        { title: 'S0', content: 'c0' },
        { title: 'S1', content: 'c1' },
        { title: 'S2', content: 'c2' },
      ])
      loopService.startSection('retained-loop', 0)

      const retained = parseJson(await executePlanAdjust(
        {
          sections: [
            { id: 'section-2', title: 'New B', content: 'nb' },
            { id: 'section-3', title: 'New C', content: 'nc' },
          ],
          rationale: 'retain the generated pending section ids',
        },
        'retained-loop-session',
      ))
      expect(retained.ok).toBe(true)
      expect(retained.total_sections).toBe(3)
    })
  })

  describe('replacement id allocation', () => {
    test('does not reuse a removed pending id for a new section', async () => {
      insertLoop('test-loop', { currentSessionId: 'test-loop-session', totalSections: 3, currentSectionIndex: 1 })
      seedSections('test-loop', [
        { title: 'S0', content: 'c0' },
        { title: 'S1', content: 'c1' },
        { title: 'S2', content: 'c2' },
      ])
      loopService.startSection('test-loop', 1)

      const result = parseJson(await executePlanAdjust(
        {
          sections: [{ title: 'New S2', content: 'new c2' }],
          confirmRemoveIds: ['section-3'],
          rationale: 'replace the remaining section with a new one',
        },
        'test-loop-session',
      ))

      expect(result.ok).toBe(true)
      expect(graphRows('test-loop')).toEqual([
        { index: 0, id: 'section-1', after: [] },
        { index: 1, id: 'section-2', after: [] },
        { index: 2, id: 'section-4', after: ['section-2'] },
      ])
      const amendment = planAmendmentsRepo.listForLoop(projectId, 'test-loop')[0]
      expect(summarizeAmendmentChanges(amendment)).toBe('removed section 3 (section-3); added section 3 (section-4)')
    })

    test('rejects a suffix containing a completed section without asking for removal confirmation', async () => {
      insertLoop('test-loop', { currentSessionId: 'test-loop-session', totalSections: 4, currentSectionIndex: 1 })
      seedSections('test-loop', [
        { title: 'S0', content: 'c0' },
        { title: 'S1', content: 'c1' },
        { title: 'S2', content: 'c2' },
        { title: 'S3', content: 'c3' },
      ])
      db.run(
        `UPDATE section_plans SET status = 'completed' WHERE project_id = ? AND loop_name = ? AND section_index = ?`,
        [projectId, 'test-loop', 3],
      )

      const beforeRows = graphRows('test-loop')

      const result = parseJson(await executePlanAdjust(
        {
          sections: [{ title: 'New S2', content: 'new c2' }],
          rationale: 'attempt to replace a suffix with completed work',
        },
        'test-loop-session',
      ))

      expect(result.error).toContain('section 3 is not pending (status=completed)')
      expect(result.error).not.toContain('confirmRemoveIds')
      expect(graphRows('test-loop')).toEqual(beforeRows)
      expect(planAmendmentsRepo.listForLoop(projectId, 'test-loop')).toHaveLength(0)
    })
  })

  describe('patchSections', () => {
    test('updates target pending sections in place without touching siblings or graph edges', async () => {
      insertLoop('test-loop', { currentSessionId: 'test-loop-session', totalSections: 5, currentSectionIndex: 1 })
      seedDiamondSuffix('test-loop')
      const beforeRows = graphRows('test-loop')

      const result = parseJson(await executePlanAdjust(
        {
          patchSections: [
            { id: 'x', content: 'X revised content' },
            { id: 'c', title: 'C revised', content: 'C revised content' },
          ],
          rationale: 'tighten two pending sections in place',
        },
        'test-loop-session',
      ))

      expect(result.ok).toBe(true)
      expect(result.total_sections).toBe(5)
      expect(graphRows('test-loop')).toEqual(beforeRows)
      expect(sectionPlansRepo.get(projectId, 'test-loop', 2)).toMatchObject({ sectionId: 'x', title: 'X', content: 'X revised content', status: 'pending' })
      expect(sectionPlansRepo.get(projectId, 'test-loop', 3)).toMatchObject({ sectionId: 'c', title: 'C revised', content: 'C revised content', status: 'pending' })
      expect(sectionPlansRepo.get(projectId, 'test-loop', 4)).toMatchObject({ sectionId: 'd', title: 'D', content: 'D content', status: 'pending' })
      expect(planAmendmentsRepo.listForLoop(projectId, 'test-loop')).toHaveLength(1)
      const amendment = planAmendmentsRepo.listForLoop(projectId, 'test-loop')[0]
      expect(JSON.parse(amendment.sectionsBefore)).toEqual([
        { index: 2, id: 'x', title: 'X', content: 'X content' },
        { index: 3, id: 'c', title: 'C', content: 'C content' },
        { index: 4, id: 'd', title: 'D', content: 'D content' },
      ])
      expect(JSON.parse(amendment.sectionsAfter)).toEqual([
        { index: 2, id: 'x', title: 'X', content: 'X revised content' },
        { index: 3, id: 'c', title: 'C revised', content: 'C revised content' },
        { index: 4, id: 'd', title: 'D', content: 'D content' },
      ])
    })

    test('rejects unknown, current, non-pending, and duplicate ids plus combining with sections', async () => {
      insertLoop('test-loop', { currentSessionId: 'test-loop-session', totalSections: 5, currentSectionIndex: 1 })
      seedDiamondSuffix('test-loop')

      const cases: Array<{ args: Parameters<typeof executePlanAdjust>[0]; expected: string }> = [
        { args: { patchSections: [{ id: 'ghost', content: 'nope' }], rationale: 'unknown id' }, expected: 'must be a pending section after the current section' },
        { args: { patchSections: [{ id: 'b', content: 'nope' }], rationale: 'current id' }, expected: 'must be a pending section after the current section' },
        { args: { patchSections: [{ id: 'a', content: 'nope' }], rationale: 'earlier completed id' }, expected: 'must be a pending section after the current section' },
        { args: { patchSections: [{ id: 'x', content: 'ok' }, { id: 'x', content: 'dup' }], rationale: 'duplicate id' }, expected: 'duplicate patchSections id: x' },
        { args: { sections: [{ title: 'S', content: 's' }], patchSections: [{ id: 'x', content: 'ok' }], rationale: 'combined modes' }, expected: 'cannot combine sections and patchSections in the same call' },
      ]

      for (const testCase of cases) {
        const result = parseJson(await executePlanAdjust(testCase.args, 'test-loop-session'))
        expect(result.error).toContain(testCase.expected)
      }

      expect(sectionPlansRepo.get(projectId, 'test-loop', 2)).toMatchObject({ sectionId: 'x', title: 'X', content: 'X content' })
      expect(planAmendmentsRepo.listForLoop(projectId, 'test-loop')).toHaveLength(0)
    })

    test('rejects a non-pending section after the current section', async () => {
      insertLoop('test-loop', { currentSessionId: 'test-loop-session', totalSections: 3, currentSectionIndex: 0 })
      seedGraph('test-loop', [
        { index: 0, id: 'a', after: [], title: 'A' },
        { index: 1, id: 'b', after: ['a'], title: 'B' },
        { index: 2, id: 'c', after: ['b'], title: 'C' },
      ])
      loopService.startSection('test-loop', 0)
      loopService.startSection('test-loop', 1)
      loopService.completeSection('test-loop', 1, { done: 'done', deviations: null, followUps: null })

      const result = parseJson(await executePlanAdjust(
        { patchSections: [{ id: 'b', content: 'nope' }], rationale: 'completed later section' },
        'test-loop-session',
      ))
      expect(result.error).toContain('must be a pending section after the current section')
      expect(sectionPlansRepo.get(projectId, 'test-loop', 1)!.content).toBe('B content')
    })
  })
})
