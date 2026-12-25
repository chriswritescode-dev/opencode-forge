import { describe, test, expect, beforeEach, afterEach } from 'vitest'
import { createLoopsRepo } from '../../src/storage/repos/loops-repo'
import { createPlansRepo } from '../../src/storage/repos/plans-repo'
import { createReviewFindingsRepo } from '../../src/storage/repos/review-findings-repo'
import { createSectionPlansRepo } from '../../src/storage/repos/section-plans-repo'
import { createLoopService } from '../../src/loop/service'
import { formatReviewResult } from '../../src/loop/handoff'
import type { PluginConfig } from '../../src/types'
import { createLoopEventHandler } from '../../src/hooks/loop'
import { createFakeForgeClient } from '../helpers/fake-client'
import { createTestDb } from '../helpers/test-db'
import { createCapturingLogger, createMockLogger } from '../helpers/logger'
import { makeLoopState } from '../helpers/loop-fixtures'
import { recordAuditorHandoff, recordCoderHandoff } from '../helpers/loop-handoff'

const mockLogger = createMockLogger()

const PROJECT_ID = 'test-project'

describe('Loop Section Audit Retry', () => {
  let db: ReturnType<typeof createTestDb>['db']
  let testDb: ReturnType<typeof createTestDb>
  let loopsRepo: ReturnType<typeof createLoopsRepo>
  let plansRepo: ReturnType<typeof createPlansRepo>
  let reviewFindingsRepo: ReturnType<typeof createReviewFindingsRepo>
  let loopService: ReturnType<typeof createLoopService>
  let sectionPlansRepo: ReturnType<typeof createSectionPlansRepo>

  beforeEach(() => {
    testDb = createTestDb()
    db = testDb.db

    loopsRepo = createLoopsRepo(db)
    plansRepo = createPlansRepo(db)
    reviewFindingsRepo = createReviewFindingsRepo(db)
    sectionPlansRepo = createSectionPlansRepo(db)

    loopService = createLoopService(
      loopsRepo,
      plansRepo,
      reviewFindingsRepo,
      PROJECT_ID,
      mockLogger,
      undefined,
      undefined,
      sectionPlansRepo,
    )
  })

  afterEach(() => {
    testDb.cleanup()
  })

  const SECTION_AUDIT_RETRY_STATE_DEFAULTS = {
    totalSections: 2,
  }

  const mockConfig: PluginConfig = {
    executionModel: 'test/model',
    auditorModel: 'test/auditor',
    loop: {
      enabled: true,
      defaultMaxIterations: 5,
    },
  }

  function seedCompletedSections(loopName: string) {
    sectionPlansRepo.bulkInsert({
      projectId: PROJECT_ID,
      loopName,
      sections: [
        { index: 0, title: 'Section A', content: 'Content A' },
        { index: 1, title: 'Section B', content: 'Content B' },
      ],
    })
    sectionPlansRepo.setStatus(PROJECT_ID, loopName, 0, 'completed')
    sectionPlansRepo.setStatus(PROJECT_ID, loopName, 1, 'completed')
  }

  async function settle(handler: ReturnType<typeof createLoopEventHandler>, sessionId: string) {
    await handler.onEvent({
      event: {
        type: 'session.status',
        properties: { sessionID: sessionId, status: { type: 'busy' } },
      },
    })
    await handler.onEvent({
      event: {
        type: 'session.status',
        properties: { sessionID: sessionId, status: { type: 'idle' } },
      },
    })
  }

  describe('dirty audit behavior', () => {
    test('dirty review via idle event records the rendered result, increments iteration and audit count, and starts a fresh lead fix session on the finding', async () => {
      const state = makeLoopState({ ...SECTION_AUDIT_RETRY_STATE_DEFAULTS, currentSectionIndex: 0, totalSections: 2, phase: 'auditing' })
      loopService.setState(state.loopName, state)
      seedCompletedSections(state.loopName)
      reviewFindingsRepo.write({
        projectId: PROJECT_ID,
        file: 'src/broken.ts',
        line: 5,
        severity: 'bug',
        description: 'Found an issue',
        loopName: state.loopName,
        sectionIndex: 0,
      })

      const { logger } = createCapturingLogger()
      const { client: forgeClient } = createFakeForgeClient({
        session: {
          messages: async () => [{ info: { role: 'assistant' }, parts: [{ type: 'text' as const, text: 'dirty audit: found issues' }] }],
        },
      })
      const getConfig = () => mockConfig as PluginConfig

      const handler = createLoopEventHandler(loopsRepo, plansRepo, reviewFindingsRepo, PROJECT_ID, forgeClient, logger, getConfig, undefined, undefined, undefined, sectionPlansRepo)
      await recordAuditorHandoff(handler.loop, state.sessionId)
      await settle(handler, state.sessionId)

      expect(loopService.getSectionPlan(state, 0)!.attempts).toBe(0)

      const after = loopService.getActiveState(state.loopName)!
      expect(after.phase).toBe('coding')
      expect(after.iteration).toBe(2)
      expect(after.auditCount).toBe(1)
      expect(after.currentSectionIndex).toBe(0)
      expect(after.sessionId).not.toBe(state.sessionId)
      expect(after.lastAuditResult).toBe(formatReviewResult({}, {
        clean: false,
        blockingBugs: 1,
        warnings: 0,
      }))

      const leadPrompts = (forgeClient.session.promptAsync as any).mock.calls.filter(
        (call: any) => call[0]?.agent === 'lead-loop',
      )
      expect(leadPrompts).toHaveLength(1)
      expect(leadPrompts[0][0].sessionID).toBe(after.sessionId)
      const leadPromptText = leadPrompts[0][0].parts.map((part: any) => part.text ?? '').join('\n')
      expect(leadPromptText).toContain('[Loop fix round | iteration 2/5]')
      expect(leadPromptText).toContain('Found an issue')
    })

    test('two dirty reviews each increment the iteration and start a fresh lead fix session', async () => {
      const state = makeLoopState({ ...SECTION_AUDIT_RETRY_STATE_DEFAULTS, loopName: 'double-dirty', currentSectionIndex: 0, totalSections: 2, phase: 'auditing' })
      loopService.setState(state.loopName, state)
      seedCompletedSections(state.loopName)
      reviewFindingsRepo.write({
        projectId: PROJECT_ID,
        file: 'src/broken.ts',
        line: 5,
        severity: 'bug',
        description: 'Found an issue',
        loopName: state.loopName,
        sectionIndex: 0,
      })

      const { logger } = createCapturingLogger()
      const { client: forgeClient } = createFakeForgeClient({
        session: {
          messages: async () => [{ info: { role: 'assistant' }, parts: [{ type: 'text' as const, text: 'dirty audit' }] }],
        },
      })
      const getConfig = () => mockConfig as PluginConfig

      const handler = createLoopEventHandler(loopsRepo, plansRepo, reviewFindingsRepo, PROJECT_ID, forgeClient, logger, getConfig, undefined, undefined, undefined, sectionPlansRepo)
      await recordAuditorHandoff(handler.loop, state.sessionId)
      await settle(handler, state.sessionId)

      const afterFirst = loopService.getActiveState(state.loopName)!
      expect(afterFirst.phase).toBe('coding')
      expect(afterFirst.iteration).toBe(2)
      expect(afterFirst.auditCount).toBe(1)
      expect(afterFirst.sessionId).not.toBe(state.sessionId)

      await recordCoderHandoff(handler.loop, afterFirst.sessionId)
      await settle(handler, afterFirst.sessionId)

      const secondReview = loopService.getActiveState(state.loopName)!
      expect(secondReview.phase).toBe('auditing')
      expect(secondReview.iteration).toBe(2)
      expect(secondReview.sessionId).not.toBe(afterFirst.sessionId)

      await recordAuditorHandoff(handler.loop, secondReview.sessionId)
      await settle(handler, secondReview.sessionId)

      const afterSecond = loopService.getActiveState(state.loopName)!
      expect(afterSecond.phase).toBe('coding')
      expect(afterSecond.iteration).toBe(3)
      expect(afterSecond.auditCount).toBe(2)
      expect(afterSecond.sessionId).not.toBe(secondReview.sessionId)
      expect(afterSecond.sessionId).not.toBe(afterFirst.sessionId)
      expect(afterSecond.currentSectionIndex).toBe(0)
    })
  })

  describe('auditor handoff turn end', () => {
    test('an audit idle without a handoff nudges the same session and keeps the phase auditing', async () => {
      const state = makeLoopState({ ...SECTION_AUDIT_RETRY_STATE_DEFAULTS, loopName: 'audit-nudge-loop', sessionId: 'audit-nudge-session', currentSectionIndex: 0, totalSections: 2, phase: 'auditing' })
      loopService.setState(state.loopName, state)

      sectionPlansRepo.bulkInsert({
        projectId: PROJECT_ID,
        loopName: state.loopName,
        sections: [
          { index: 0, title: 'Section A', content: 'Content A' },
          { index: 1, title: 'Section B', content: 'Content B' },
        ],
      })
      loopService.startSection(state.loopName, 0)

      const { logger } = createCapturingLogger()
      const { client: forgeClient } = createFakeForgeClient({
        session: {
          messages: async () => [{ info: { role: 'assistant' }, parts: [{ type: 'text' as const, text: 'Everything looks fine.' }] }],
        },
      })
      const getConfig = () => mockConfig as PluginConfig

      const handler = createLoopEventHandler(loopsRepo, plansRepo, reviewFindingsRepo, PROJECT_ID, forgeClient, logger, getConfig, undefined, undefined, undefined, sectionPlansRepo)

      await handler.onEvent({
        event: {
          type: 'session.status',
          properties: { sessionID: state.sessionId, status: { type: 'idle' } },
        },
      })

      const nudgeCall = (forgeClient.session.promptAsync as any).mock.calls.find(
        (call: any) => call[0]?.parts?.some((p: any) => typeof p.text === 'string' && p.text.includes('You ended your turn without calling `loop-handoff`.'))
      )
      expect(nudgeCall).toBeDefined()
      expect(nudgeCall[0].sessionID).toBe(state.sessionId)

      const plan = loopService.getSectionPlan(state, 0)!
      expect(plan.attempts).toBe(0)
      expect(plan.status).toBe('in_progress')
      const after = loopService.getActiveState(state.loopName)!
      expect(after.phase).toBe('auditing')
      expect(after.sessionId).toBe(state.sessionId)
      expect(after.currentSectionIndex).toBe(0)
      expect(after.iteration).toBe(1)
    })

    test('three audit handoff nudges then a fourth idle terminate with handoff_missing', async () => {
      const state = makeLoopState({ ...SECTION_AUDIT_RETRY_STATE_DEFAULTS, loopName: 'audit-nudge-exhausted', sessionId: 'audit-exhausted-session', currentSectionIndex: 0, totalSections: 2, phase: 'auditing' })
      loopService.setState(state.loopName, state)

      sectionPlansRepo.bulkInsert({
        projectId: PROJECT_ID,
        loopName: state.loopName,
        sections: [
          { index: 0, title: 'Section A', content: 'Content A' },
          { index: 1, title: 'Section B', content: 'Content B' },
        ],
      })
      loopService.startSection(state.loopName, 0)

      const { logger } = createCapturingLogger()
      const { client: forgeClient } = createFakeForgeClient({
        session: {
          messages: async () => [{ info: { role: 'assistant' }, parts: [{ type: 'text' as const, text: 'Still no handoff.' }] }],
        },
      })
      const getConfig = () => mockConfig as PluginConfig

      const handler = createLoopEventHandler(loopsRepo, plansRepo, reviewFindingsRepo, PROJECT_ID, forgeClient, logger, getConfig, undefined, undefined, undefined, sectionPlansRepo)

      const idleEvent = {
        event: {
          type: 'session.status',
          properties: { sessionID: state.sessionId, status: { type: 'idle' } },
        },
      }
      const busyEvent = {
        event: {
          type: 'session.status',
          properties: { sessionID: state.sessionId, status: { type: 'busy' } },
        },
      }

      for (let attempt = 1; attempt <= 3; attempt++) {
        await handler.onEvent(idleEvent)
        expect(forgeClient.session.promptAsync).toHaveBeenCalledTimes(attempt)
        await handler.onEvent(busyEvent)
      }

      await handler.onEvent(idleEvent)

      const finished = loopService.getAnyState(state.loopName)!
      expect(finished.active).toBe(false)
      expect(finished.status).toBe('errored')
      expect(finished.terminationReason).toBe('handoff_missing')
      expect(forgeClient.session.promptAsync).toHaveBeenCalledTimes(3)
    })
  })

  describe('clean audit after dirty', () => {
    test('a lead handoff with a summary completes section 0, advances to section 1, and the completed summary appears in the next lead prompt', async () => {
      const state = makeLoopState({ ...SECTION_AUDIT_RETRY_STATE_DEFAULTS, currentSectionIndex: 0, totalSections: 2, phase: 'coding' })
      loopService.setState(state.loopName, state)

      sectionPlansRepo.bulkInsert({
        projectId: PROJECT_ID,
        loopName: state.loopName,
        sections: [
          { index: 0, title: 'Section A', content: 'Content A' },
          { index: 1, title: 'Section B', content: 'Content B' },
        ],
      })
      loopService.startSection(state.loopName, 0)

      const { logger } = createCapturingLogger()
      const { client: forgeClient } = createFakeForgeClient({
        session: {
          messages: async () => [{ info: { role: 'assistant' }, parts: [{ type: 'text' as const, text: 'work done' }] }],
        },
      })
      const getConfig = () => mockConfig as PluginConfig

      const handler = createLoopEventHandler(loopsRepo, plansRepo, reviewFindingsRepo, PROJECT_ID, forgeClient, logger, getConfig, undefined, undefined, undefined, sectionPlansRepo)
      await recordCoderHandoff(handler.loop, state.sessionId, {
        changes: [{ summary: 'Implemented feature X', reason: 'Satisfies the section acceptance criteria' }],
        followUps: ['Handled in section 2'],
      })
      await settle(handler, state.sessionId)

      const plan = loopService.getSectionPlan(state, 0)!
      expect(plan.status).toBe('completed')
      expect(plan.summaryDone).toContain('Implemented feature X')
      expect(plan.summaryFollowUps).toContain('Handled in section 2')

      const after = loopService.getActiveState(state.loopName)!
      expect(after.phase).toBe('coding')
      expect(after.currentSectionIndex).toBe(1)
      expect(after.sessionId).not.toBe(state.sessionId)

      const leadPrompts = (forgeClient.session.promptAsync as any).mock.calls.filter(
        (call: any) => call[0]?.agent === 'lead-loop',
      )
      const nextPromptText = leadPrompts[leadPrompts.length - 1][0].parts.map((part: any) => part.text ?? '').join('\n')
      expect(nextPromptText).toContain('## Finished sections')
      expect(nextPromptText).toContain('Implemented feature X')
      expect(nextPromptText).toContain('Handled in section 2')
      expect(nextPromptText).toContain('Content B')
    })

    test('lead handoff rotation title reflects the new section index and iteration', async () => {
      const state = makeLoopState({
        ...SECTION_AUDIT_RETRY_STATE_DEFAULTS,
        currentSectionIndex: 3,
        totalSections: 12,
        phase: 'coding',
        iteration: 12,
        maxIterations: 50,
      })
      loopService.setState(state.loopName, state)

      sectionPlansRepo.bulkInsert({
        projectId: PROJECT_ID,
        loopName: state.loopName,
        sections: Array.from({ length: 12 }, (_, i) => ({
          index: i,
          title: `Section ${i + 1}`,
          content: `Content for section ${i + 1}`,
        })),
      })
      for (const index of [0, 1, 2]) {
        sectionPlansRepo.setStatus(PROJECT_ID, state.loopName, index, 'completed')
      }
      loopService.startSection(state.loopName, 3)

      const { logger } = createCapturingLogger()
      const createTitleCalls: string[] = []
      const { client: forgeClient } = createFakeForgeClient({
        session: {
          messages: async () => [{ info: { role: 'assistant' }, parts: [{ type: 'text' as const, text: 'work done' }] }],
          create: async (opts: any) => {
            if (opts?.title) createTitleCalls.push(opts.title)
            return { id: `rotated-sess-${createTitleCalls.length}` }
          },
        },
      })
      const getConfig = () => mockConfig as PluginConfig

      const handler = createLoopEventHandler(loopsRepo, plansRepo, reviewFindingsRepo, PROJECT_ID, forgeClient, logger, getConfig, undefined, undefined, undefined, sectionPlansRepo)
      await recordCoderHandoff(handler.loop, state.sessionId)
      await settle(handler, state.sessionId)

      const after = loopService.getActiveState(state.loopName)!
      expect(after.currentSectionIndex).toBe(4)
      expect(after.iteration).toBe(13)

      const rotationTitle = createTitleCalls.find(t => t.startsWith('Loop: '))
      expect(rotationTitle).toBeDefined()
      expect(rotationTitle).toContain('5/12')
      expect(rotationTitle).toContain('#13')
      expect(rotationTitle).not.toContain('4/12')
      expect(rotationTitle).not.toContain('#12')
    })
  })

  describe('retry prompt iteration reporting', () => {
    test('dirty review fix prompt reports the next persisted iteration (N+1)', async () => {
      const state = makeLoopState({ ...SECTION_AUDIT_RETRY_STATE_DEFAULTS, loopName: 'retry-iteration-loop', sessionId: 'retry-iteration-session', currentSectionIndex: 0, totalSections: 2, phase: 'auditing', iteration: 39, maxIterations: 50 })
      loopService.setState(state.loopName, state)
      seedCompletedSections(state.loopName)
      reviewFindingsRepo.write({
        projectId: PROJECT_ID,
        file: 'src/broken.ts',
        line: 5,
        severity: 'bug',
        description: 'Found an issue',
        loopName: state.loopName,
        sectionIndex: 0,
      })

      const { logger } = createCapturingLogger()
      const { client: forgeClient, calls } = createFakeForgeClient({
        session: {
          messages: async () => [{ info: { role: 'assistant' }, parts: [{ type: 'text' as const, text: 'dirty audit: found issues' }] }],
        },
      })
      const getConfig = () => mockConfig as PluginConfig

      const handler = createLoopEventHandler(loopsRepo, plansRepo, reviewFindingsRepo, PROJECT_ID, forgeClient, logger, getConfig, undefined, undefined, undefined, sectionPlansRepo)
      await recordAuditorHandoff(handler.loop, state.sessionId)
      await settle(handler, state.sessionId)

      const after = loopService.getActiveState(state.loopName)!
      expect(after.phase).toBe('coding')
      expect(after.iteration).toBe(40)

      const fixPrompts = calls.filter(
        (c) => c.method === 'session.promptAsync' && (c.params as any)?.agent === 'lead-loop',
      )
      expect(fixPrompts.length).toBeGreaterThan(0)
      const fixPrompt = fixPrompts[fixPrompts.length - 1].params as any
      expect(fixPrompt.sessionID).toBe(after.sessionId)
      const fixPromptText = fixPrompt.parts.map((part: any) => part.text ?? '').join('\n')
      const headerMatch = /^\[Loop fix round \| iteration (\d+)\/(\d+)\]/m.exec(fixPromptText)
      expect(headerMatch).not.toBeNull()
      expect(Number(headerMatch![1])).toBe(40)
      expect(Number(headerMatch![1])).toBe(after.iteration)
      expect(Number(headerMatch![2])).toBe(50)
    })

    test('dirty review fix prompt at N=max-1 sends the final permitted iteration', async () => {
      const state = makeLoopState({ ...SECTION_AUDIT_RETRY_STATE_DEFAULTS, loopName: 'retry-cap-edge-loop', sessionId: 'retry-cap-edge-session', currentSectionIndex: 0, totalSections: 2, phase: 'auditing', iteration: 4, maxIterations: 5 })
      loopService.setState(state.loopName, state)
      seedCompletedSections(state.loopName)
      reviewFindingsRepo.write({
        projectId: PROJECT_ID,
        file: 'src/broken.ts',
        line: 5,
        severity: 'bug',
        description: 'Found an issue',
        loopName: state.loopName,
        sectionIndex: 0,
      })

      const { logger } = createCapturingLogger()
      const { client: forgeClient, calls } = createFakeForgeClient({
        session: {
          messages: async () => [{ info: { role: 'assistant' }, parts: [{ type: 'text' as const, text: 'dirty audit: found issues' }] }],
        },
      })
      const getConfig = () => mockConfig as PluginConfig

      const handler = createLoopEventHandler(loopsRepo, plansRepo, reviewFindingsRepo, PROJECT_ID, forgeClient, logger, getConfig, undefined, undefined, undefined, sectionPlansRepo)
      await recordAuditorHandoff(handler.loop, state.sessionId)
      await settle(handler, state.sessionId)

      const after = loopService.getActiveState(state.loopName)!
      expect(after.active).toBe(true)
      expect(after.phase).toBe('coding')
      expect(after.iteration).toBe(5)

      const fixPrompts = calls.filter(
        (c) => c.method === 'session.promptAsync' && (c.params as any)?.agent === 'lead-loop',
      )
      expect(fixPrompts.length).toBeGreaterThan(0)
      const fixPrompt = fixPrompts[fixPrompts.length - 1].params as any
      const fixPromptText = fixPrompt.parts.map((part: any) => part.text ?? '').join('\n')
      expect(fixPromptText).toContain('[Loop fix round | iteration 5/5]')
    })
  })
})
