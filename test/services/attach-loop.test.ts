import { describe, test, expect, beforeEach, afterEach, vi } from 'vitest'
import { buildExecutionDeps, buildLoopRuntime, makeLoopState } from '../helpers/loop-fixtures'
import { createFakeForgeClient } from '../helpers/fake-client'
import { createTestDb } from '../helpers/test-db'
import { isStartInFlight } from '../../src/loop/start-owner'

type PromptCallArgs = { agent?: string; sessionID?: string; parts: Array<{ text: string }> }

const PROJECT_ID = 'test-project'

async function waitForPrompt(promptAsyncMock: ReturnType<typeof vi.fn>): Promise<void> {
  await vi.waitFor(() => expect(promptAsyncMock).toHaveBeenCalled())
}

describe('attachLoopToSession', () => {
  let db: ReturnType<typeof createTestDb>['db']
  let testDb: ReturnType<typeof createTestDb>

  beforeEach(() => {
    testDb = createTestDb()
    db = testDb.db
  })

  afterEach(() => {
    testDb.cleanup()
  })

  function setupAttach() {
    const promptAsyncMock = vi.fn(async (_args: PromptCallArgs) => {})

    const fakeClient = createFakeForgeClient({
      session: {
        create: async () => ({ id: 'new-session' }),
        promptAsync: promptAsyncMock,
      },
    })

    const built = buildExecutionDeps(db, { client: fakeClient.client })

    return { ...built, promptAsyncMock, fakeClient }
  }

  test('disabled mode persists state and sends the lead prompt on the auditor model', async () => {
    const { deps, promptAsyncMock } = setupAttach()

    const { attachLoopToSession } = await import('../../src/services/execution')

    const result = await attachLoopToSession(
      deps as any,
      { surface: 'tui', projectId: PROJECT_ID, directory: '/tmp/test' },
      {
        sessionId: 'sess_abc',
        workspaceId: 'ws_test',
        worktreeDir: '/tmp/wt/abc',
        loopName: 'my-loop',
        displayName: 'My Loop',
        executionName: 'my-loop',
        hostSessionId: 'host-sess',
        executionModel: 'prov/exec',
        auditorModel: 'prov/aud',
        auditorVariant: 'audit-high',
        maxIterations: 50,
        sandboxEnabled: false,
        planText: '# Test Plan\n\nDo something.',
        startWatchdog: true,
      },
    )

    expect(result.ok).toBe(true)

    // Verify loop state was persisted
    const state = (deps.loop.service as any).getActiveState('my-loop')
    expect(state).not.toBeNull()
    expect(state!.sessionId).toBe('sess_abc')
    expect(state!.worktreeDir).toBe('/tmp/wt/abc')
    expect(state!.active).toBe(true)
    expect(state!.phase).toBe('coding')
    expect(state!.maxIterations).toBe(50)

    // Verify the lead prompt was sent on the auditor model and variant
    await vi.waitFor(() => expect(promptAsyncMock).toHaveBeenCalledTimes(1))
    const promptCallArgs = promptAsyncMock.mock.calls[0]![0]
    expect(promptCallArgs.agent).toBe('lead-loop')
    expect(promptCallArgs.sessionID).toBe('sess_abc')
    expect(promptCallArgs.model).toEqual({ providerID: 'prov', modelID: 'aud' })
    expect(promptCallArgs.variant).toBe('audit-high')

    // Verify watchdog was started
    await vi.waitFor(() => expect(deps.loopHandler!.startWatchdog).toHaveBeenCalledWith('my-loop'))
  })

  test('onStarted callback is invoked after state persistence', async () => {
    const { deps } = setupAttach()

    const onStartedSpy = vi.fn(() => {})

    const { attachLoopToSession } = await import('../../src/services/execution')

    const result = await attachLoopToSession(
      deps as any,
      { surface: 'tui', projectId: PROJECT_ID, directory: '/tmp/test' },
      {
        sessionId: 'sess_cb',
        workspaceId: 'ws_cb',
        worktreeDir: '/tmp/wt/cb',
        loopName: 'cb-loop',
        displayName: 'CB Loop',
        executionName: 'cb-loop',
        maxIterations: 25,
        sandboxEnabled: false,
        planText: '# CB Plan\n\nDo things.',
        startWatchdog: false,
        onStarted: onStartedSpy,
      },
    )

    expect(result.ok).toBe(true)
    expect(onStartedSpy).toHaveBeenCalledTimes(1)
    expect(onStartedSpy).toHaveBeenCalledWith({
      sessionId: 'sess_cb',
      loopName: 'cb-loop',
      displayName: 'CB Loop',
      worktreeDir: '/tmp/wt/cb',
      workspaceId: 'ws_cb',
    })
  })

  test('prompt failure after the reply terminates the loop with first_prompt_failed', async () => {
    const { deps, promptAsyncMock } = setupAttach()

    // Make promptAsync throw an error (port contract: throws on failure)
    promptAsyncMock.mockImplementation(async () => { throw new Error('network timeout') })
    deps.loop.terminate = vi.fn(async () => true)

    const { attachLoopToSession } = await import('../../src/services/execution')

    const result = await attachLoopToSession(
      deps as any,
      { surface: 'tui', projectId: PROJECT_ID, directory: '/tmp/test' },
      {
        sessionId: 'sess_fail',
        workspaceId: 'ws_fail',
        worktreeDir: '/tmp/wt/fail',
        loopName: 'fail-loop',
        displayName: 'Fail Loop',
        executionName: 'fail-loop',
        maxIterations: 10,
        sandboxEnabled: false,
        planText: '# Fail Plan\n\nWill fail.',
        startWatchdog: false,
      },
    )

    expect(result.ok).toBe(true)

    await vi.waitFor(() => expect(deps.loop.terminate).toHaveBeenCalledWith('fail-loop', { kind: 'first_prompt_failed', message: 'network timeout' }))
  })

  test('attachLoopToSession does NOT call loop.deleteState when setState throws because loop already exists', async () => {
    const { deps } = setupAttach()

    let deleteStateCalled = false
    const originalDeleteState = deps.loop.service.deleteState.bind(deps.loop.service)
    deps.loop.service.deleteState = (name: string) => { deleteStateCalled = true; return originalDeleteState(name) }

    ;(deps.loop.service as any).setState = vi.fn((..._args: any[]) => {
      throw new Error('setState: loop "my-feature" already exists')
    })

    const { attachLoopToSession } = await import('../../src/services/execution')

    const result = await attachLoopToSession(
      deps as any,
      { surface: 'tui', projectId: PROJECT_ID, directory: '/tmp/test' },
      {
        sessionId: 'sess_dup',
        workspaceId: 'ws_dup',
        worktreeDir: '/tmp/wt/dup',
        loopName: 'my-feature',
        displayName: 'My Feature',
        executionName: 'my-feature',
        maxIterations: 50,
        sandboxEnabled: false,
        planText: '# Plan\n\nAlready exists.',
        startWatchdog: false,
      },
    )

    expect(result.ok).toBe(false)
    if (!result.ok) {
      expect(result.code).toBe('already_attached')
    }

    expect(deleteStateCalled).toBe(false)
  })

  test('attachLoopToSession refuses terminal loop row without deleting state', async () => {
    const { deps, loopsRepo, loopService } = setupAttach()

    // Pre-seed a terminal loop row.
    const baseState = {
      active: false,
      sessionId: 'sess_old',
      loopName: 'reusable-loop',
      worktreeDir: '/tmp/wt/old',
      projectDir: '/tmp/test',
      iteration: 5,
      maxIterations: 50,
      startedAt: new Date(Date.now() - 100000).toISOString(),
      phase: 'coding' as const,
      status: 'cancelled' as const,
      worktree: true,
      auditCount: 0,
      errorCount: 0,
      currentSectionIndex: 0,
      totalSections: 0,
      sandbox: false,
    }
    loopService.setState('reusable-loop', baseState as any)
    loopService.setStatus('reusable-loop', 'cancelled')

    const existingBefore = loopsRepo.get(PROJECT_ID, 'reusable-loop')
    expect(existingBefore?.status).toBe('cancelled')

    let deleteStateCalled = false
    const originalDeleteState = deps.loop.service.deleteState.bind(deps.loop.service)
    deps.loop.service.deleteState = (name: string) => { deleteStateCalled = true; return originalDeleteState(name) }

    const { attachLoopToSession } = await import('../../src/services/execution')

    const result = await attachLoopToSession(
      deps as any,
      { surface: 'tui', projectId: PROJECT_ID, directory: '/tmp/test' },
      {
        sessionId: 'sess_new',
        workspaceId: 'ws_new',
        worktreeDir: '/tmp/wt/new',
        loopName: 'reusable-loop',
        displayName: 'Reusable Loop',
        executionName: 'reusable-loop',
        maxIterations: 50,
        sandboxEnabled: false,
        planText: '# Plan\n\nRevive me.',
        startWatchdog: false,
      },
    )

    expect(deleteStateCalled).toBe(false)
    expect(result.ok).toBe(false)
    if (!result.ok) {
      expect(result.code).toBe('conflict')
      expect(result.message).toContain('Use loop restart')
    }
    const after = loopsRepo.get(PROJECT_ID, 'reusable-loop')
    expect(after?.currentSessionId).toBe('sess_old')
    expect(after?.status).toBe('cancelled')
  })

  test('attachLoopToSession returns already_attached when existing row is running', async () => {
    const { deps, loopService } = setupAttach()

    loopService.setState('live-loop', makeLoopState({
      sessionId: 'sess_existing',
      loopName: 'live-loop',
      worktreeDir: '/tmp/wt/live',
      projectDir: '/tmp/test',
      maxIterations: 50,
    }))

    let deleteStateCalled = false
    const originalDeleteState = deps.loop.service.deleteState.bind(deps.loop.service)
    deps.loop.service.deleteState = (name: string) => { deleteStateCalled = true; return originalDeleteState(name) }

    const { attachLoopToSession } = await import('../../src/services/execution')

    const result = await attachLoopToSession(
      deps as any,
      { surface: 'tui', projectId: PROJECT_ID, directory: '/tmp/test' },
      {
        sessionId: 'sess_duplicate',
        workspaceId: 'ws_x',
        worktreeDir: '/tmp/wt/live',
        loopName: 'live-loop',
        displayName: 'Live Loop',
        executionName: 'live-loop',
        maxIterations: 50,
        sandboxEnabled: false,
        planText: '# Plan',
        startWatchdog: false,
      },
    )

    expect(result.ok).toBe(false)
    if (!result.ok) {
      expect(result.code).toBe('already_attached')
    }
    expect(deleteStateCalled).toBe(false)
  })

  test('attach extracts sections via forge-section markers', async () => {
    const { deps, promptAsyncMock } = setupAttach()

    const { attachLoopToSession } = await import('../../src/services/execution')

    const planText = [
      '<!-- forge-section -->',
      '## Setup',
      '### Files',
      '- package.json',
      'Install dependencies.',
      '<!-- forge-section -->',
      '## Build',
      '### Files',
      '- src/index.ts',
      'Compile project.',
    ].join('\n')

    const result = await attachLoopToSession(
      deps as any,
      { surface: 'tui', projectId: PROJECT_ID, directory: '/tmp/test' },
      {
        sessionId: 'sess_sections',
        workspaceId: 'ws_sections',
        worktreeDir: '/tmp/wt/sections',
        loopName: 'sections-loop',
        displayName: 'Sections Loop',
        executionName: 'sections-loop',
        maxIterations: 10,
        sandboxEnabled: false,
        planText,
        startWatchdog: false,
      },
    )

    expect(result.ok).toBe(true)

    const state = (deps.loop.service as any).getActiveState('sections-loop')
    expect(state).not.toBeNull()
    expect(state!.phase).toBe('coding')
    expect(state!.currentSectionIndex).toBe(0)
    expect(state!.totalSections).toBe(2)

    await vi.waitFor(() => expect(promptAsyncMock).toHaveBeenCalledTimes(1))
    const promptCallArgs = promptAsyncMock.mock.calls[0]![0]
    expect(promptCallArgs.agent).toBe('lead-loop')
  })

  test('attach falls back to single-prompt mode when no forge-section markers present', async () => {
    const { deps, promptAsyncMock } = setupAttach()

    const { attachLoopToSession } = await import('../../src/services/execution')

    const planText = [
      '# Plan',
      '## Phase 1: Setup',
      'Install deps.',
      '## Phase 2: Build',
      'Compile.',
    ].join('\n')

    const result = await attachLoopToSession(
      deps as any,
      { surface: 'tui', projectId: PROJECT_ID, directory: '/tmp/test' },
      {
        sessionId: 'sess_phase',
        workspaceId: 'ws_phase',
        worktreeDir: '/tmp/wt/phase',
        loopName: 'phase-loop',
        displayName: 'Phase Loop',
        executionName: 'phase-loop',
        maxIterations: 10,
        sandboxEnabled: false,
        planText,
        startWatchdog: false,
      },
    )

    expect(result.ok).toBe(true)

    const state = (deps.loop.service as any).getActiveState('phase-loop')
    expect(state).not.toBeNull()
    expect(state!.totalSections).toBe(0)
    await waitForPrompt(promptAsyncMock)
    const promptCallArgs = promptAsyncMock.mock.calls[0]![0]
    const promptText = promptCallArgs.parts[0].text as string
    expect(promptCallArgs.agent).toBe('lead-loop')
    expect(promptText).toContain(planText)
    expect(promptText).toContain('## Finish with a handoff')
  })

  test('attach falls back to single raw-plan dispatch when no markers and no phase headings', async () => {
    const { deps, promptAsyncMock } = setupAttach()

    const { attachLoopToSession } = await import('../../src/services/execution')

    const planText = '# Simple Plan\n\nDo some stuff without phases.'

    const result = await attachLoopToSession(
      deps as any,
      { surface: 'tui', projectId: PROJECT_ID, directory: '/tmp/test' },
      {
        sessionId: 'sess_raw',
        workspaceId: 'ws_raw',
        worktreeDir: '/tmp/wt/raw',
        loopName: 'raw-loop',
        displayName: 'Raw Loop',
        executionName: 'raw-loop',
        maxIterations: 10,
        sandboxEnabled: false,
        planText,
        startWatchdog: false,
      },
    )

    expect(result.ok).toBe(true)

    const state = (deps.loop.service as any).getActiveState('raw-loop')
    expect(state).not.toBeNull()
    expect(state!.totalSections).toBe(0)

    await vi.waitFor(() => expect(promptAsyncMock).toHaveBeenCalledTimes(1))
    const promptCallArgs = promptAsyncMock.mock.calls[0]![0]
    expect(promptCallArgs.agent).toBe('lead-loop')
    expect(promptCallArgs.parts[0].text).toContain(planText)
    expect(promptCallArgs.parts[0].text).toContain('## Finish with a handoff')
  })

  test('attach no longer creates a decomposer session', async () => {
    const { deps, promptAsyncMock } = setupAttach()

    const { attachLoopToSession } = await import('../../src/services/execution')

    const result = await attachLoopToSession(
      deps as any,
      { surface: 'tui', projectId: PROJECT_ID, directory: '/tmp/test' },
      {
        sessionId: 'sess_nodecomp',
        workspaceId: 'ws_nodecomp',
        worktreeDir: '/tmp/wt/nodecomp',
        loopName: 'nodecomp-loop',
        displayName: 'No Decomposer Loop',
        executionName: 'nodecomp-loop',
        maxIterations: 10,
        sandboxEnabled: false,
        planText: '# Plan\n\nSimple plan.',
        startWatchdog: true,
      },
    )

    expect(result.ok).toBe(true)

    await vi.waitFor(() => expect(promptAsyncMock).toHaveBeenCalledTimes(1))
    const promptCallArgs = promptAsyncMock.mock.calls[0]![0]
    expect(promptCallArgs.agent).toBe('lead-loop')
    expect(promptCallArgs.sessionID).toBe('sess_nodecomp')

    const state = (deps.loop.service as any).getActiveState('nodecomp-loop')
    expect(state).not.toBeNull()
    expect(state!.phase).toBe('coding')
  })

  test('attachLoopToSession does NOT call session.update for permission repair on any surface', async () => {
    const surfaces: Array<'tui' | 'tool' | 'approval-hook'> = ['tui', 'tool', 'approval-hook']
    for (const surface of surfaces) {
      const { deps, fakeClient } = setupAttach()
      const { attachLoopToSession } = await import('../../src/services/execution')
      await attachLoopToSession(
        deps as any,
        { surface, projectId: PROJECT_ID, directory: '/tmp/test' },
        {
          sessionId: 'sess_abc',
          workspaceId: 'ws_test',
          worktreeDir: '/tmp/wt/abc',
          loopName: 'my-loop',
          displayName: 'My Loop',
          executionName: 'my-loop',
          hostSessionId: 'host-sess',
          executionModel: 'prov/exec',
          auditorModel: 'prov/aud',
          maxIterations: 50,
          sandboxEnabled: false,
          planText: '# Test Plan\n\nDo something.',
          startWatchdog: true,
        },
      )
      // Assert: session.update was NEVER called (no permission repair)
      expect(fakeClient.client.session.update).not.toHaveBeenCalled()
    }
  })

  test('attachLoopToSession persists execution and auditor variants', async () => {
    const { deps, loopsRepo } = setupAttach()

    const { attachLoopToSession } = await import('../../src/services/execution')

    const result = await attachLoopToSession(
      deps as any,
      { surface: 'tui', projectId: PROJECT_ID, directory: '/tmp/test' },
      {
        sessionId: 'sess_variant',
        workspaceId: 'ws_variant',
        worktreeDir: '/tmp/wt/variant',
        loopName: 'variant-loop',
        displayName: 'Variant Loop',
        executionName: 'variant-loop',
        hostSessionId: 'host-variant',
        executionModel: 'prov/exec',
        auditorModel: 'prov/aud',
        executionVariant: 'thinking-max',
        auditorVariant: 'audit-high',
        maxIterations: 50,
        sandboxEnabled: false,
        planText: '# Variant Plan\n\nDo things.',
        startWatchdog: false,
      },
    )

    expect(result.ok).toBe(true)

    // Verify loop state was persisted with variants
    const state = (deps.loop.service as any).getActiveState('variant-loop')
    expect(state).not.toBeNull()
    expect(state!.sessionId).toBe('sess_variant')
    expect(state!.executionVariant).toBe('thinking-max')
    expect(state!.auditorVariant).toBe('audit-high')

    // Verify DB row contains variants
    const row = loopsRepo.get(PROJECT_ID, 'variant-loop')
    expect(row).not.toBeNull()
    expect(row!.executionVariant).toBe('thinking-max')
    expect(row!.auditorVariant).toBe('audit-high')
  })

  test('attachLoopToSession uses a custom execution agent for the lead prompt', async () => {
    const { deps, promptAsyncMock } = setupAttach()

    const { attachLoopToSession } = await import('../../src/services/execution')

    const result = await attachLoopToSession(
      deps as any,
      { surface: 'tui', projectId: PROJECT_ID, directory: '/tmp/test' },
      {
        sessionId: 'sess_custom_agent',
        workspaceId: 'ws_custom_agent',
        worktreeDir: '/tmp/wt/custom-agent',
        loopName: 'custom-agent-loop',
        displayName: 'Custom Agent Loop',
        executionName: 'custom-agent-loop',
        executionModel: 'prov/exec',
        executionVariant: 'high',
        executionAgent: 'custom-coder',
        maxIterations: 10,
        sandboxEnabled: false,
        planText: '# Custom Agent Plan\n\nDo things.',
        startWatchdog: false,
      },
    )

    expect(result.ok).toBe(true)
    const state = (deps.loop.service as any).getActiveState('custom-agent-loop')
    expect(state!.executionAgent).toBe('custom-coder')

    const promptCallArgs = promptAsyncMock.mock.calls[0]![0] as Record<string, unknown>
    expect(promptCallArgs.agent).toBe('custom-coder')
    expect(promptCallArgs.model).toEqual({ providerID: 'prov', modelID: 'exec' })
    expect(promptCallArgs.variant).toBeUndefined()
  })

  test('a loop cancelled during the code-graph snapshot sends no prompt and starts no watchdog', async () => {
    const { deps, loopsRepo, promptAsyncMock } = setupAttach()
    const loopName = 'cancelled-during-snapshot'

    let resolveSnapshot: () => void = () => {}
    const snapshotStarted = new Promise<void>((resolve) => {
      deps.loop.snapshotSectionCodeGraph = () => {
        resolve()
        return new Promise<void>((r) => { resolveSnapshot = r })
      }
    })

    const { attachLoopToSession } = await import('../../src/services/execution')

    const planText = [
      '<!-- forge-section -->',
      '## Setup',
      '### Files',
      '- package.json',
      'Install dependencies.',
      '<!-- forge-section -->',
      '## Build',
      '### Files',
      '- src/index.ts',
      'Compile project.',
    ].join('\n')

    const result = await attachLoopToSession(
      deps as any,
      { surface: 'tui', projectId: PROJECT_ID, directory: '/tmp/test' },
      {
        sessionId: 'sess_cancelled_snapshot',
        workspaceId: 'ws_cancelled_snapshot',
        worktreeDir: '/tmp/wt/cancelled-snapshot',
        loopName,
        displayName: 'Cancelled Snapshot Loop',
        executionName: loopName,
        maxIterations: 10,
        sandboxEnabled: false,
        planText,
        startWatchdog: true,
      },
    )

    expect(result.ok).toBe(true)
    await snapshotStarted

    loopsRepo.terminate(PROJECT_ID, loopName, {
      status: 'cancelled',
      reason: 'user',
      completedAt: Date.now(),
    })
    resolveSnapshot()

    await vi.waitFor(() => expect(isStartInFlight(PROJECT_ID, loopName)).toBe(false))
    expect(promptAsyncMock).not.toHaveBeenCalled()
    expect(deps.loopHandler!.startWatchdog).not.toHaveBeenCalled()

    const row = loopsRepo.get(PROJECT_ID, loopName)
    expect(row).not.toBeNull()
    expect(row!.status).toBe('cancelled')
  })

  const SECTIONED_PLAN = [
    '<!-- forge-section -->',
    '## Setup',
    '### Files',
    '- package.json',
    'Install dependencies.',
    '<!-- forge-section -->',
    '## Build',
    '### Files',
    '- src/index.ts',
    'Compile project.',
  ].join('\n')

  function sectionedAttachInput(loopName: string, sessionId: string) {
    return {
      sessionId,
      workspaceId: `ws_${loopName}`,
      worktreeDir: `/tmp/wt/${loopName}`,
      loopName,
      displayName: loopName,
      executionName: loopName,
      maxIterations: 10,
      sandboxEnabled: false,
      planText: SECTIONED_PLAN,
      startWatchdog: true,
    }
  }

  test('holds the loop from registration through the snapshot and releases it once the first prompt is marked sent', async () => {
    const { deps, promptAsyncMock } = setupAttach()
    const loopName = 'held-until-first-prompt'
    const release = vi.fn()
    const hold = vi.fn((_state: { sessionId: string }) => release)
    deps.loop.holdUntilFirstPrompt = hold
    let heldDuringSnapshot = false
    deps.loop.snapshotSectionCodeGraph = async () => {
      heldDuringSnapshot = hold.mock.calls.length === 1 && release.mock.calls.length === 0
    }

    const { attachLoopToSession } = await import('../../src/services/execution')
    const result = await attachLoopToSession(
      deps as any,
      { surface: 'tui', projectId: PROJECT_ID, directory: '/tmp/test' },
      sectionedAttachInput(loopName, 'sess_held'),
    )

    expect(result.ok).toBe(true)
    expect(hold).toHaveBeenCalledTimes(1)
    expect(hold.mock.calls[0]![0].sessionId).toBe('sess_held')
    await vi.waitFor(() => expect(promptAsyncMock).toHaveBeenCalledTimes(1))
    expect(heldDuringSnapshot).toBe(true)
    expect(release).toHaveBeenCalled()
    expect(release.mock.invocationCallOrder[0]!).toBeLessThan(promptAsyncMock.mock.invocationCallOrder[0]!)
  })

  test('a loop restarted into another session during the snapshot gets no prompt and keeps its state', async () => {
    const { deps, promptAsyncMock } = setupAttach()
    const loopName = 'restarted-during-snapshot'
    const release = vi.fn()
    deps.loop.holdUntilFirstPrompt = () => release
    deps.loop.snapshotSectionCodeGraph = async () => {
      deps.loop.service.registerLoopSession('sess_restarted', loopName)
    }

    const { attachLoopToSession } = await import('../../src/services/execution')
    const result = await attachLoopToSession(
      deps as any,
      { surface: 'tui', projectId: PROJECT_ID, directory: '/tmp/test' },
      sectionedAttachInput(loopName, 'sess_stale'),
    )

    expect(result.ok).toBe(true)
    await vi.waitFor(() => expect(isStartInFlight(PROJECT_ID, loopName)).toBe(false))
    expect(promptAsyncMock).not.toHaveBeenCalled()
    expect(deps.loopHandler!.startWatchdog).not.toHaveBeenCalled()
    expect((deps.loop.service as any).getActiveState(loopName)?.sessionId).toBe('sess_restarted')
    expect(release).toHaveBeenCalled()
  })

  test('a failed first prompt leaves the state of a loop restarted into another session alone', async () => {
    const { deps, promptAsyncMock } = setupAttach()
    const loopName = 'restarted-during-prompt'
    deps.loop.terminate = vi.fn(async () => true)
    promptAsyncMock.mockImplementation(async () => {
      deps.loop.service.registerLoopSession('sess_restarted', loopName)
      throw new Error('session aborted')
    })

    const { attachLoopToSession } = await import('../../src/services/execution')
    const result = await attachLoopToSession(
      deps as any,
      { surface: 'tui', projectId: PROJECT_ID, directory: '/tmp/test' },
      sectionedAttachInput(loopName, 'sess_stale_prompt'),
    )

    expect(result.ok).toBe(true)
    await vi.waitFor(() => expect(isStartInFlight(PROJECT_ID, loopName)).toBe(false))
    expect(promptAsyncMock).toHaveBeenCalled()
    expect(deps.loop.terminate).not.toHaveBeenCalled()
    expect((deps.loop.service as any).getActiveState(loopName)?.sessionId).toBe('sess_restarted')
  })

  test('a first prompt that succeeds after the loop restarted into another session records no first prompt', async () => {
    const { deps, loopsRepo, promptAsyncMock } = setupAttach()
    const loopName = 'restarted-after-successful-prompt'
    deps.loop.terminate = vi.fn(async () => true)
    promptAsyncMock.mockImplementation(async () => {
      deps.loop.service.registerLoopSession('sess_restarted_after_prompt', loopName)
    })

    const { attachLoopToSession } = await import('../../src/services/execution')
    const result = await attachLoopToSession(
      deps as any,
      { surface: 'tui', projectId: PROJECT_ID, directory: '/tmp/test' },
      sectionedAttachInput(loopName, 'sess_stale_success'),
    )

    expect(result.ok).toBe(true)
    await vi.waitFor(() => expect(isStartInFlight(PROJECT_ID, loopName)).toBe(false))
    expect(promptAsyncMock).toHaveBeenCalledTimes(1)
    expect(loopsRepo.get(PROJECT_ID, loopName)!.firstPromptSentAt).toBeNull()
    expect(deps.loopHandler!.startWatchdog).not.toHaveBeenCalled()
    expect(deps.loop.terminate).not.toHaveBeenCalled()
    expect((deps.loop.service as any).getActiveState(loopName)?.sessionId).toBe('sess_restarted_after_prompt')
  })

  test('answers the start before the section snapshot and records the first prompt once it resolves', async () => {
    const { deps, loopsRepo, promptAsyncMock } = setupAttach()
    const loopName = 'reply-before-snapshot'

    let resolveSnapshot: () => void = () => {}
    const snapshotStarted = new Promise<void>((resolve) => {
      deps.loop.snapshotSectionCodeGraph = () => {
        resolve()
        return new Promise<void>((r) => { resolveSnapshot = r })
      }
    })

    const { attachLoopToSession } = await import('../../src/services/execution')
    const result = await attachLoopToSession(
      deps as any,
      { surface: 'tui', projectId: PROJECT_ID, directory: '/tmp/test' },
      sectionedAttachInput(loopName, 'sess_reply_first'),
    )

    expect(result.ok).toBe(true)
    await snapshotStarted
    expect(promptAsyncMock).not.toHaveBeenCalled()

    resolveSnapshot()
    await vi.waitFor(() => expect(promptAsyncMock).toHaveBeenCalledTimes(1))
    await vi.waitFor(() => expect(loopsRepo.get(PROJECT_ID, loopName)!.firstPromptSentAt).not.toBeNull())
    expect(loopsRepo.get(PROJECT_ID, loopName)!.startOwner).toMatch(/^.+:\d+:.+$/)
  })

  test('terminates with first_prompt_failed when the prompt fails after the reply', async () => {
    const { deps, loopsRepo, promptAsyncMock } = setupAttach()
    const loopName = 'first-prompt-failed'

    promptAsyncMock.mockImplementation(async () => { throw new Error('network timeout') })
    deps.loop.terminate = vi.fn(async (name: string, reason: any) => {
      deps.loop.service.terminate(name, {
        status: 'errored',
        reason: reason.kind === 'first_prompt_failed' ? `first_prompt_failed: ${reason.message}` : reason.kind,
        completedAt: Date.now(),
      })
      return true
    })

    const { attachLoopToSession } = await import('../../src/services/execution')
    const result = await attachLoopToSession(
      deps as any,
      { surface: 'tui', projectId: PROJECT_ID, directory: '/tmp/test' },
      sectionedAttachInput(loopName, 'sess_first_prompt_failed'),
    )

    expect(result.ok).toBe(true)
    await vi.waitFor(() => expect(loopsRepo.get(PROJECT_ID, loopName)!.status).toBe('errored'))

    const row = loopsRepo.get(PROJECT_ID, loopName)!
    expect(row.terminationReason).toMatch(/^first_prompt_failed: /)
    expect(row.worktreeDir).toBeTruthy()
    await vi.waitFor(() => expect(isStartInFlight(PROJECT_ID, loopName)).toBe(false))
  })

  test('a provider limit on the first prompt moves to the next auditor fallback model', async () => {
    const loopName = 'first-prompt-provider-limit'
    const promptAsyncMock = vi.fn(async (args: { model?: { providerID: string; modelID: string } }) => {
      if (args.model?.modelID !== 'fb') {
        throw { name: 'APIError', data: { message: 'You have reached your usage limit', statusCode: 429 } }
      }
    })
    const { client } = createFakeForgeClient({
      session: {
        create: async () => ({ id: 'new-session' }),
        get: async () => ({}),
        promptAsync: promptAsyncMock,
        abort: async () => {},
        messages: async () => [],
        status: async () => ({}),
      },
    })
    const runtime = buildLoopRuntime(db, {
      client,
      directory: '/tmp/test',
      config: {
        executionModel: 'prov/exec',
        auditorFallbackModels: [{ model: 'prov/fb', variant: 'fb-high' }],
        loop: { enabled: true },
      },
    })
    runtime.loop.snapshotSectionCodeGraph = async () => {}
    const { deps } = buildExecutionDeps(db, { client, loop: runtime.loop as any })
    const terminateSpy = vi.fn(async () => true)
    deps.loop.terminate = terminateSpy

    const { attachLoopToSession } = await import('../../src/services/execution')
    const result = await attachLoopToSession(
      deps as any,
      { surface: 'tui', projectId: PROJECT_ID, directory: '/tmp/test' },
      {
        ...sectionedAttachInput(loopName, 'sess_provider_limit'),
        auditorModel: 'prov/aud',
        auditorVariant: 'audit-high',
      },
    )

    expect(result.ok).toBe(true)
    await vi.waitFor(() => {
      const fallbackCall = promptAsyncMock.mock.calls.find((call) => call[0].model?.modelID === 'fb')
      expect(fallbackCall).toBeDefined()
    })
    const fallbackCall = promptAsyncMock.mock.calls.find((call) => call[0].model?.modelID === 'fb')![0] as Record<string, unknown>
    expect(fallbackCall.model).toEqual({ providerID: 'prov', modelID: 'fb' })
    expect(fallbackCall.variant).toBe('fb-high')
    expect(fallbackCall.agent).toBe('lead-loop')
    expect(fallbackCall.parts).toEqual([{ type: 'text', text: expect.stringContaining('provider limit') }])
    expect(terminateSpy).not.toHaveBeenCalled()
    const state = runtime.loop.service.getActiveState(loopName)
    expect(state?.active).toBe(true)
    expect(state?.auditorFallbackIndex).toBe(1)
  })

  test('retries recording the first prompt when the marker write fails transiently', async () => {
    const { deps, loopsRepo, loopService } = setupAttach()
    const loopName = 'first-prompt-record-retry'

    let resolveFirstFailure: () => void = () => {}
    const firstFailure = new Promise<void>((resolve) => { resolveFirstFailure = resolve })
    const realRecordFirstPromptSent = loopService.recordFirstPromptSent.bind(loopService)
    let attempts = 0
    const recordSpy = vi.fn((name: string) => {
      attempts += 1
      if (attempts === 1) {
        resolveFirstFailure()
        throw new Error('SQLITE_BUSY: database is locked')
      }
      realRecordFirstPromptSent(name)
    })
    loopService.recordFirstPromptSent = recordSpy

    const { attachLoopToSession } = await import('../../src/services/execution')
    const result = await attachLoopToSession(
      deps as any,
      { surface: 'tui', projectId: PROJECT_ID, directory: '/tmp/test' },
      sectionedAttachInput(loopName, 'sess_record_retry'),
    )

    expect(result.ok).toBe(true)
    await firstFailure

    expect(recordSpy).toHaveBeenCalledTimes(1)
    expect(isStartInFlight(PROJECT_ID, loopName)).toBe(true)
    expect(loopsRepo.get(PROJECT_ID, loopName)!.firstPromptSentAt).toBeNull()
    expect(deps.loopHandler!.startWatchdog).toHaveBeenCalledWith(loopName)

    await vi.waitFor(() => expect(loopsRepo.get(PROJECT_ID, loopName)!.firstPromptSentAt).not.toBeNull())
    await vi.waitFor(() => expect(isStartInFlight(PROJECT_ID, loopName)).toBe(false))
    expect(recordSpy).toHaveBeenCalledTimes(2)
  })

  test('a transient first-prompt write failure without an initial prompt keeps the marker until the retry persists it', async () => {
    const { deps, loopsRepo, loopService } = setupAttach()
    const loopName = 'first-prompt-record-retry-no-prompt'

    let resolveFirstFailure: () => void = () => {}
    const firstFailure = new Promise<void>((resolve) => { resolveFirstFailure = resolve })
    const realRecordFirstPromptSent = loopService.recordFirstPromptSent.bind(loopService)
    let attempts = 0
    const recordSpy = vi.fn((name: string) => {
      attempts += 1
      if (attempts === 1) {
        resolveFirstFailure()
        throw new Error('SQLITE_BUSY: database is locked')
      }
      realRecordFirstPromptSent(name)
    })
    loopService.recordFirstPromptSent = recordSpy

    const { attachLoopToSession } = await import('../../src/services/execution')
    const result = await attachLoopToSession(
      deps as any,
      { surface: 'tui', projectId: PROJECT_ID, directory: '/tmp/test' },
      { ...sectionedAttachInput(loopName, 'sess_record_retry_no_prompt'), sendInitialPrompt: false },
    )

    expect(result.ok).toBe(true)
    await firstFailure

    expect(recordSpy).toHaveBeenCalledTimes(1)
    expect(isStartInFlight(PROJECT_ID, loopName)).toBe(true)
    expect(loopsRepo.get(PROJECT_ID, loopName)!.firstPromptSentAt).toBeNull()
    expect(deps.loopHandler!.startWatchdog).toHaveBeenCalledWith(loopName)

    await vi.waitFor(() => expect(loopsRepo.get(PROJECT_ID, loopName)!.firstPromptSentAt).not.toBeNull())
    await vi.waitFor(() => expect(isStartInFlight(PROJECT_ID, loopName)).toBe(false))
    expect(recordSpy).toHaveBeenCalledTimes(2)
  })

  test('a pending first-prompt retry clears the start-in-flight marker once the loop terminated', async () => {
    const { deps, loopsRepo, loopService } = setupAttach()
    const loopName = 'first-prompt-record-retry-terminated'

    let resolveFirstFailure: () => void = () => {}
    const firstFailure = new Promise<void>((resolve) => { resolveFirstFailure = resolve })
    const realRecordFirstPromptSent = loopService.recordFirstPromptSent.bind(loopService)
    let attempts = 0
    const recordSpy = vi.fn((name: string) => {
      attempts += 1
      if (attempts === 1) {
        resolveFirstFailure()
        throw new Error('SQLITE_BUSY: database is locked')
      }
      realRecordFirstPromptSent(name)
    })
    loopService.recordFirstPromptSent = recordSpy

    const { attachLoopToSession } = await import('../../src/services/execution')
    const result = await attachLoopToSession(
      deps as any,
      { surface: 'tui', projectId: PROJECT_ID, directory: '/tmp/test' },
      sectionedAttachInput(loopName, 'sess_record_retry_terminated'),
    )

    expect(result.ok).toBe(true)
    await firstFailure
    expect(isStartInFlight(PROJECT_ID, loopName)).toBe(true)

    loopService.terminate(loopName, {
      status: 'cancelled',
      reason: 'user_aborted',
      completedAt: Date.now(),
    })

    await vi.waitFor(() => expect(isStartInFlight(PROJECT_ID, loopName)).toBe(false))
    expect(recordSpy).toHaveBeenCalledTimes(1)
    expect(loopsRepo.get(PROJECT_ID, loopName)!.firstPromptSentAt).toBeNull()
  })
})
