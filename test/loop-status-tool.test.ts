import { describe, test, expect, beforeEach, afterEach } from 'vitest'
import { mkdirSync } from 'fs'
import { createLoopService } from '../src/loop/service'
import { createLoopsRepo } from '../src/storage/repos/loops-repo'
import { createPlansRepo } from '../src/storage/repos/plans-repo'
import { createReviewFindingsRepo } from '../src/storage/repos/review-findings-repo'
import { createLoopSessionUsageRepo } from '../src/storage/repos/loop-session-usage-repo'
import { createLoopTools } from '../src/tools/loop'
import { createLogger } from '../src/utils/logger'
import { createLoopEventHandler } from '../src/hooks/loop'
import { buildPermissionRulesetForPhase, resolveLoopPermissionOptions } from '../src/constants/loop'
import { Database } from 'bun:sqlite'
import { createTestDb } from './helpers/test-db'
import { createFakeForgeClient } from './helpers/fake-client'
import { makeLoopState } from './helpers/loop-fixtures'
import { createPendingTeardownRegistry } from '../src/workspace/pending-teardown'

const TEST_DIR = '/tmp/opencode-loop-status-test-' + Date.now()

describe('loop-status tool restart path', () => {
  let db: Database
  let dbPath: string
  let testDb: ReturnType<typeof createTestDb>
  const projectId = 'test-project'
  const loopName = 'test-loop'
  const workspaceId = 'mock-workspace-123'
  const hostSessionId = 'host-session-456'

  beforeEach(() => {
    testDb = createTestDb()
    db = testDb.db
    dbPath = testDb.path
  })

  afterEach(() => {
    testDb.cleanup()
  })

  test('force-restart preserves workspaceId and hostSessionId', async () => {
    const { client: forgeClient } = createFakeForgeClient()
    const logger = createLogger({ enabled: false, file: '' })
    
    const loopsRepo = createLoopsRepo(db)
    const plansRepo = createPlansRepo(db)
    const reviewFindingsRepo = createReviewFindingsRepo(db)
    const loopService = createLoopService(loopsRepo, plansRepo, reviewFindingsRepo, projectId, logger)
    
    // Seed a running worktree loop with workspace metadata
    const oldSessionId = 'old-session-123'
    const worktreeDir = `${TEST_DIR}/worktree`
    mkdirSync(worktreeDir, { recursive: true })
    
    loopService.setState(
      loopName,
      makeLoopState({
        sessionId: oldSessionId,
        loopName,
        worktreeDir: `${TEST_DIR}/worktree`,
        projectDir: TEST_DIR,
        worktreeBranch: 'opencode/loop-test-loop',
        iteration: 2,
        phase: 'auditing',
        auditCount: 1,
        executionModel: 'test-model',
        auditorModel: 'test-auditor',
        workspaceId,
        hostSessionId,
      }),
    )
    
    const loopHandler = createLoopEventHandler(loopsRepo, plansRepo, reviewFindingsRepo, projectId, forgeClient, logger, () => ({}), undefined, dbPath)
    const tools = createLoopTools({
      client: forgeClient,
      pendingTeardowns: createPendingTeardownRegistry(),
      directory: TEST_DIR,
      config: {},
      loopService,
      loopHandler,
      logger,
      plansRepo,
      loopsRepo,
      projectId,
      dataDir: dbPath,
      loop: loopHandler.loop,
    } as any)
    
    // Invoke force-restart
    const result = await tools['loop-status'].execute({
      name: loopName,
      restart: true,
      force: true,
    }, { sessionID: 'test-session' } as any)
    
    // Assert result mentions restart
    expect(result).toContain('Restarted loop')
    
    // Verify new session was created with workspaceID
    const createCalls = ((forgeClient.session.create as any)).mock.calls
    expect(createCalls.length).toBeGreaterThan(0)
    const lastCreateCall = createCalls[createCalls.length - 1][0]
    // Restart creates a FRESH workspace, so directory points to the new workspace directory
    expect(lastCreateCall.workspaceID).toMatch(/^ws_fake_/)
    expect(lastCreateCall.title).toContain(loopName)
    expect(lastCreateCall).not.toHaveProperty('parentID')

    // Verify workspace binding was called with the fresh workspace id
    expect((forgeClient.workspace.warp as any)).toHaveBeenCalled()

    // Verify persisted state has a fresh workspaceId (new on every restart)
    // and preserves hostSessionId
    const newState = loopService.getActiveState(loopName)
    expect(newState).toBeDefined()
    expect(newState?.workspaceId).toMatch(/^ws_fake_/)
    expect(newState?.workspaceId).not.toBe(workspaceId) // fresh workspace, not old one
    expect(newState?.hostSessionId).toBe(hostSessionId)
    // Suppress unused variable warning for worktreeDir
    void worktreeDir
  })

  test('force-restart during auditing phase prevents double-rotation', async () => {
    const { client: forgeClient } = createFakeForgeClient()
    const logger = createLogger({ enabled: false, file: '' })
    
    const loopsRepo = createLoopsRepo(db)
    const plansRepo = createPlansRepo(db)
    const reviewFindingsRepo = createReviewFindingsRepo(db)
    const loopService = createLoopService(loopsRepo, plansRepo, reviewFindingsRepo, projectId, logger)
    
    const oldSessionId = 'old-session-456'
    const worktreeDir = `${TEST_DIR}/worktree2`
    mkdirSync(worktreeDir, { recursive: true })
    
    loopService.setState(
      loopName,
      makeLoopState({
        sessionId: oldSessionId,
        loopName,
        worktreeDir: `${TEST_DIR}/worktree`,
        projectDir: TEST_DIR,
        worktreeBranch: 'opencode/loop-test-loop2',
        maxIterations: 3,
        prompt: 'Test prompt 2',
        phase: 'auditing',
        executionModel: 'test-model',
        auditorModel: 'test-auditor',
        workspaceId,
        hostSessionId,
      }),
    )
    
    const loopHandler = createLoopEventHandler(loopsRepo, plansRepo, reviewFindingsRepo, projectId, forgeClient, logger, () => ({}), undefined, dbPath)
    const tools = createLoopTools({
      client: forgeClient,
      pendingTeardowns: createPendingTeardownRegistry(),
      directory: TEST_DIR,
      config: {},
      loopService,
      loopHandler,
      logger,
      plansRepo,
      loopsRepo,
      projectId,
      dataDir: dbPath,
      loop: loopHandler.loop,
    } as any)
    
    // Start force-restart
    const restartPromise = tools['loop-status'].execute({
      name: loopName,
      restart: true,
      force: true,
    }, { sessionID: 'test-session' } as any)
    
    // Wait for restart to complete
    await restartPromise
    
    // Verify only one new session was created (not multiple)
    const createCalls = ((forgeClient.session.create as any)).mock.calls
    // Should have exactly one create call for the restart
    expect(createCalls.length).toBe(1)
    const createArgs = createCalls[0][0]
    expect(createArgs).not.toHaveProperty('parentID')
    
    // Verify old session was unregistered
    const resolvedOld = loopService.resolveLoopName(oldSessionId)
    expect(resolvedOld).toBeNull()
  })

  test('force-restart clears workspaceId but preserves hostSessionId when bind fails', async () => {
    const toastCalls: Array<{ variant?: string; message?: string }> = []
    const { client: forgeClient } = createFakeForgeClient({
      workspace: {
        warp: async () => { throw new Error('workspace gone') },
      },
      toast: async (opts: any) => {
        toastCalls.push({ variant: opts?.variant, message: opts?.message })
      },
    })
    const logger = createLogger({ enabled: false, file: '' })

    const loopsRepo = createLoopsRepo(db)
    const plansRepo = createPlansRepo(db)
    const reviewFindingsRepo = createReviewFindingsRepo(db)
    const loopService = createLoopService(loopsRepo, plansRepo, reviewFindingsRepo, projectId, logger)

    // Seed a running worktree loop with workspace metadata
    const oldSessionId = 'old-session-bindfail'
    const worktreeDir = `${TEST_DIR}/worktree-bindfail`
    mkdirSync(worktreeDir, { recursive: true })

    loopService.setState(
      loopName,
      makeLoopState({
        sessionId: oldSessionId,
        loopName,
        worktreeDir,
        projectDir: TEST_DIR,
        worktreeBranch: 'opencode/loop-test-bindfail',
        iteration: 2,
        phase: 'auditing',
        auditCount: 1,
        executionModel: 'test-model',
        auditorModel: 'test-auditor',
        workspaceId,
        hostSessionId,
      }),
    )

    const loopHandler = createLoopEventHandler(loopsRepo, plansRepo, reviewFindingsRepo, projectId, forgeClient, logger, () => ({}), undefined, dbPath)
    const tools = createLoopTools({
      client: forgeClient,
      pendingTeardowns: createPendingTeardownRegistry(),
      directory: TEST_DIR,
      config: {},
      loopService,
      loopHandler,
      logger,
      plansRepo,
      loopsRepo,
      projectId,
      dataDir: dbPath,
      loop: loopHandler.loop,
    } as any)

    const result = await tools['loop-status'].execute({
      name: loopName,
      restart: true,
      force: true,
    }, { sessionID: 'test-session' } as any)

    expect(result).toContain('Restarted loop')

    const createCalls = ((forgeClient.session.create as any)).mock.calls
    expect(createCalls.length).toBeGreaterThan(0)
    const createArgs = createCalls[0][0]
    expect(createArgs).not.toHaveProperty('parentID')

    const newState = loopService.getActiveState(loopName)
    expect(newState).toBeDefined()
    // workspaceId is cleared because bind failed
    expect(newState?.workspaceId).toBeUndefined()
    // hostSessionId is preserved so post-completion TUI redirect still works
    expect(newState?.hostSessionId).toBe(hostSessionId)
    expect(newState?.active).toBe(true)

    // A warning toast should have been surfaced
    const warningToasts = toastCalls.filter((t) => t.variant === 'warning')
    expect(warningToasts.length).toBeGreaterThan(0)
    expect(warningToasts[0].message).toContain('Workspace attachment lost')
  })

  test('non-force restart (inactive loop) preserves metadata', async () => {
    const { client: forgeClient } = createFakeForgeClient()
    const logger = createLogger({ enabled: false, file: '' })
    
    const loopsRepo = createLoopsRepo(db)
    const plansRepo = createPlansRepo(db)
    const reviewFindingsRepo = createReviewFindingsRepo(db)
    const loopService = createLoopService(loopsRepo, plansRepo, reviewFindingsRepo, projectId, logger)
    
    const oldSessionId = 'old-session-789'
    const worktreeDir = `${TEST_DIR}/worktree3`
    mkdirSync(worktreeDir, { recursive: true })
    
    // Create an inactive loop
    loopService.setState(
      loopName,
      makeLoopState({
        active: false,
        sessionId: oldSessionId,
        loopName,
        worktreeDir: `${TEST_DIR}/worktree`,
        projectDir: TEST_DIR,
        worktreeBranch: 'opencode/loop-test-loop',
        iteration: 2,
        status: 'cancelled',
        executionModel: 'test-model',
        auditorModel: 'test-auditor',
        workspaceId,
        hostSessionId,
        completedAt: new Date().toISOString(),
        terminationReason: 'cancelled',
      }),
    )
    
    const loopHandler = createLoopEventHandler(loopsRepo, plansRepo, reviewFindingsRepo, projectId, forgeClient, logger, () => ({}), undefined, dbPath)
    const tools = createLoopTools({
      client: forgeClient,
      pendingTeardowns: createPendingTeardownRegistry(),
      directory: TEST_DIR,
      config: {},
      loopService,
      loopHandler,
      logger,
      plansRepo,
      loopsRepo,
      projectId,
      dataDir: dbPath,
      loop: loopHandler.loop,
    } as any)
    
    // Invoke non-force restart
    const result = await tools['loop-status'].execute({
      name: loopName,
      restart: true,
      force: false,
    }, { sessionID: 'test-session' } as any)
    
    expect(result).toContain('Restarted loop')

    // Verify new state has fresh workspace (created on every restart)
    // hostSessionId is preserved for post-completion TUI redirect
    const newState = loopService.getActiveState(loopName)
    expect(newState?.workspaceId).toMatch(/^ws_fake_/)
    expect(newState?.workspaceId).not.toBe(workspaceId)
    expect(newState?.hostSessionId).toBe(hostSessionId)

    // Verify restart session was created without parentID
    const createCalls = ((forgeClient.session.create as any)).mock.calls
    expect(createCalls.length).toBeGreaterThan(0)
    const createArgs = createCalls[0][0]
    expect(createArgs).not.toHaveProperty('parentID')
    // Suppress unused warning
    void worktreeDir
  })

  test('force-restart errored loop without workspace includes permission ruleset', async () => {
    const { client: forgeClient } = createFakeForgeClient()
    const logger = createLogger({ enabled: false, file: '' })

    const loopsRepo = createLoopsRepo(db)
    const plansRepo = createPlansRepo(db)
    const reviewFindingsRepo = createReviewFindingsRepo(db)
    const loopService = createLoopService(loopsRepo, plansRepo, reviewFindingsRepo, projectId, logger)

    const oldSessionId = 'old-session-errored-noworkspace'
    const worktreeDir = `${TEST_DIR}/worktree-errored-loop`
    mkdirSync(worktreeDir, { recursive: true })

    loopService.setState(
      loopName,
      makeLoopState({
        active: false,
        sessionId: oldSessionId,
        loopName,
        worktreeDir,
        projectDir: TEST_DIR,
        worktreeBranch: 'opencode/loop-test-errored-loop',
        iteration: 2,
        prompt: 'Test prompt for errored loop restart without workspace',
        status: 'errored',
        executionModel: 'test-model',
        auditorModel: 'test-auditor',
        workspaceId: undefined,
        hostSessionId,
        terminationReason: 'error_max_retries: test error',
        completedAt: new Date().toISOString(),
      }),
    )

    const loopHandler = createLoopEventHandler(loopsRepo, plansRepo, reviewFindingsRepo, projectId, forgeClient, logger, () => ({}), undefined, dbPath)
    const tools = createLoopTools({
      client: forgeClient,
      pendingTeardowns: createPendingTeardownRegistry(),
      directory: TEST_DIR,
      config: {},
      loopService,
      loopHandler,
      logger,
      plansRepo,
      loopsRepo,
      projectId,
      dataDir: dbPath,
      loop: loopHandler.loop,
    } as any)

    await tools['loop-status'].execute({
      name: loopName,
      restart: true,
      force: true,
    }, { sessionID: 'test-session' } as any)

    const createCalls = ((forgeClient.session.create as any)).mock.calls
    expect(createCalls.length).toBeGreaterThan(0)

    // Find the session.create call that has permission property
    const callWithPermission = createCalls.find((call: any[]) =>
      call[0]?.permission !== undefined
    )
    expect(callWithPermission).toBeDefined()
    expect(callWithPermission![0].permission).toEqual(buildPermissionRulesetForPhase('coding', resolveLoopPermissionOptions(undefined)))
  })

  test('auditor model label clamps persisted fallback index to the chain', async () => {
    const { client: forgeClient } = createFakeForgeClient()
    const logger = createLogger({ enabled: false, file: '' })

    const loopsRepo = createLoopsRepo(db)
    const plansRepo = createPlansRepo(db)
    const reviewFindingsRepo = createReviewFindingsRepo(db)
    const loopService = createLoopService(loopsRepo, plansRepo, reviewFindingsRepo, projectId, logger)

    const worktreeDir = `${TEST_DIR}/worktree-clamped-index`
    mkdirSync(worktreeDir, { recursive: true })

    loopService.setState(
      loopName,
      makeLoopState({
        active: false,
        sessionId: 'session-clamped-index',
        loopName,
        worktreeDir,
        projectDir: TEST_DIR,
        worktreeBranch: 'opencode/loop-test-clamped-index',
        iteration: 2,
        prompt: 'Test prompt clamped index',
        phase: 'auditing',
        auditCount: 1,
        status: 'completed',
        executionModel: 'test-model',
        auditorModel: 'prov/primary',
        auditorFallbackIndex: 3,
        workspaceId: 'ws-clamped',
        hostSessionId: 'host-clamped',
        terminationReason: 'completed',
        completedAt: new Date().toISOString(),
      }),
    )

    const loopHandler = createLoopEventHandler(loopsRepo, plansRepo, reviewFindingsRepo, projectId, forgeClient, logger, () => ({}), undefined, dbPath)
    const tools = createLoopTools({
      client: forgeClient,
      pendingTeardowns: createPendingTeardownRegistry(),
      directory: TEST_DIR,
      config: { auditorFallbackModels: ['prov/fb'] },
      loopService,
      loopHandler,
      logger,
      plansRepo,
      loopsRepo,
      projectId,
      dataDir: dbPath,
      loop: loopHandler.loop,
    } as any)

    const result = await tools['loop-status'].execute({
      name: loopName,
    }, { sessionID: 'test-session' } as any)

    expect(result).toContain('prov/fb (fallback 1/1)')
    expect(result).not.toContain('(fallback 3/1)')
  })
})

describe('loop-status cumulative usage', () => {
  let db: Database
  let dbPath: string
  let testDb: ReturnType<typeof createTestDb>
  const projectId = 'test-project'
  const loopName = 'test-loop-usage'

  beforeEach(() => {
    testDb = createTestDb()
    db = testDb.db
    dbPath = testDb.path
  })

  afterEach(() => {
    testDb.cleanup()
  })

  // (createMockV2ClientWithMessages removed - use createFakeForgeClient with session overrides instead)

  test('cumulative usage appears in detailed status for inactive loop', async () => {
    const { client: forgeClient } = createFakeForgeClient()
    const logger = createLogger({ enabled: false, file: '' })
    
    const loopsRepo = createLoopsRepo(db)
    const plansRepo = createPlansRepo(db)
    const reviewFindingsRepo = createReviewFindingsRepo(db)
    const loopSessionUsageRepo = createLoopSessionUsageRepo(db)
    const loopService = createLoopService(loopsRepo, plansRepo, reviewFindingsRepo, projectId, logger)
    
    const worktreeDir = `${TEST_DIR}/worktree-usage`
    mkdirSync(worktreeDir, { recursive: true })
    
    // Create inactive loop
    loopService.setState(
      loopName,
      makeLoopState({
        active: false,
        sessionId: 'session-done',
        loopName,
        worktreeDir,
        projectDir: TEST_DIR,
        worktreeBranch: 'opencode/loop-test-usage',
        iteration: 3,
        status: 'completed',
        executionModel: 'test-model',
        auditorModel: 'test-auditor',
        workspaceId: 'ws-123',
        hostSessionId: 'host-456',
        terminationReason: 'completed',
        completedAt: new Date().toISOString(),
      }),
    )
    
    // Insert usage data
    loopSessionUsageRepo.upsertSessionUsage({
      projectId,
      loopName,
      sessionId: 'session-done',
      role: 'code',
      model: 'anthropic/claude-3-5-sonnet',
      cost: 0.0525,
      inputTokens: 5000,
      outputTokens: 2500,
      reasoningTokens: 500,
      cacheReadTokens: 100,
      cacheWriteTokens: 200,
      messageCount: 10,
      capturedAt: Date.now(),
    })
    
    const loopHandler = createLoopEventHandler(loopsRepo, plansRepo, reviewFindingsRepo, projectId, forgeClient, logger, () => ({}), undefined, dbPath, {}, undefined, undefined, undefined, loopSessionUsageRepo)
    const tools = createLoopTools({
      client: forgeClient,
      pendingTeardowns: createPendingTeardownRegistry(),
      directory: TEST_DIR,
      config: {},
      loopService,
      loopHandler,
      logger,
      plansRepo,
      loopsRepo,
      projectId,
      dataDir: dbPath,
      loop: loopHandler.loop,
      loopSessionUsageRepo,
    } as any)
    
    const result = await tools['loop-status'].execute({
      name: loopName,
    }, { sessionID: 'test-session' } as any)
    
    expect(result).toContain('Cumulative Usage:')
    expect(result).toContain('Total Cost:')
    expect(result).toContain('$0.0525')
    expect(result).toContain('anthropic/claude-3-5-sonnet')
  })

  test('cumulative usage appears in detailed status for active loop', async () => {
    const { client: forgeClient } = createFakeForgeClient()
    const logger = createLogger({ enabled: false, file: '' })
    
    const loopsRepo = createLoopsRepo(db)
    const plansRepo = createPlansRepo(db)
    const reviewFindingsRepo = createReviewFindingsRepo(db)
    const loopSessionUsageRepo = createLoopSessionUsageRepo(db)
    const loopService = createLoopService(loopsRepo, plansRepo, reviewFindingsRepo, projectId, logger)
    
    const worktreeDir = `${TEST_DIR}/worktree-usage-active`
    mkdirSync(worktreeDir, { recursive: true })
    
    // Create active loop
    loopService.setState(
      loopName,
      makeLoopState({
        sessionId: 'session-active',
        loopName,
        worktreeDir,
        projectDir: TEST_DIR,
        worktreeBranch: 'opencode/loop-test-usage-active',
        iteration: 2,
        prompt: 'Test prompt active',
        phase: 'auditing',
        auditCount: 1,
        executionModel: 'test-model',
        auditorModel: 'test-auditor',
        workspaceId: 'ws-789',
        hostSessionId: 'host-012',
      }),
    )
    
    // Insert usage data from previous session
    loopSessionUsageRepo.upsertSessionUsage({
      projectId,
      loopName,
      sessionId: 'session-prev',
      role: 'code',
      model: 'anthropic/claude-3-opus',
      cost: 0.1250,
      inputTokens: 10000,
      outputTokens: 5000,
      reasoningTokens: 1000,
      cacheReadTokens: 200,
      cacheWriteTokens: 400,
      messageCount: 20,
      capturedAt: Date.now() - 10000,
    })
    
    const loopHandler = createLoopEventHandler(loopsRepo, plansRepo, reviewFindingsRepo, projectId, forgeClient, logger, () => ({}), undefined, dbPath, {}, undefined, undefined, undefined, loopSessionUsageRepo)
    const tools = createLoopTools({
      client: forgeClient,
      pendingTeardowns: createPendingTeardownRegistry(),
      directory: TEST_DIR,
      config: {},
      loopService,
      loopHandler,
      logger,
      plansRepo,
      loopsRepo,
      projectId,
      dataDir: dbPath,
      loop: loopHandler.loop,
      loopSessionUsageRepo,
    } as any)
    
    const result = await tools['loop-status'].execute({
      name: loopName,
    }, { sessionID: 'test-session' } as any)
    
    expect(result).toContain('Cumulative Usage:')
    expect(result).toContain('$0.1250')
    expect(result).toContain('anthropic/claude-3-opus')
  })

  test('per-model totals appear in cumulative usage', async () => {
    const { client: forgeClient } = createFakeForgeClient()
    const logger = createLogger({ enabled: false, file: '' })
    
    const loopsRepo = createLoopsRepo(db)
    const plansRepo = createPlansRepo(db)
    const reviewFindingsRepo = createReviewFindingsRepo(db)
    const loopSessionUsageRepo = createLoopSessionUsageRepo(db)
    const loopService = createLoopService(loopsRepo, plansRepo, reviewFindingsRepo, projectId, logger)
    
    const worktreeDir = `${TEST_DIR}/worktree-usage-multi`
    mkdirSync(worktreeDir, { recursive: true })
    
    loopService.setState(
      loopName,
      makeLoopState({
        active: false,
        sessionId: 'session-multi',
        loopName,
        worktreeDir,
        projectDir: TEST_DIR,
        worktreeBranch: 'opencode/loop-test-multi',
        maxIterations: 3,
        prompt: 'Test',
        status: 'completed',
        executionModel: 'model-a',
        auditorModel: 'model-b',
        workspaceId: 'ws-multi',
        hostSessionId: 'host-multi',
        terminationReason: 'completed',
        completedAt: new Date().toISOString(),
      }),
    )
    
    // Insert multiple models
    loopSessionUsageRepo.upsertSessionUsage([
      {
        projectId,
        loopName,
        sessionId: 'session-multi',
        role: 'code',
        model: 'anthropic/claude-3-5-sonnet',
        cost: 0.05,
        inputTokens: 5000,
        outputTokens: 2500,
        reasoningTokens: 500,
        cacheReadTokens: 100,
        cacheWriteTokens: 200,
        messageCount: 10,
        capturedAt: Date.now(),
      },
      {
        projectId,
        loopName,
        sessionId: 'session-multi',
        role: 'auditor',
        model: 'openai/gpt-4o',
        cost: 0.08,
        inputTokens: 8000,
        outputTokens: 4000,
        reasoningTokens: 800,
        cacheReadTokens: 150,
        cacheWriteTokens: 300,
        messageCount: 15,
        capturedAt: Date.now(),
      },
    ])
    
    const loopHandler = createLoopEventHandler(loopsRepo, plansRepo, reviewFindingsRepo, projectId, forgeClient, logger, () => ({}), undefined, dbPath, {}, undefined, undefined, undefined, loopSessionUsageRepo)
    const tools = createLoopTools({
      client: forgeClient,
      pendingTeardowns: createPendingTeardownRegistry(),
      directory: TEST_DIR,
      config: {},
      loopService,
      loopHandler,
      logger,
      plansRepo,
      loopsRepo,
      projectId,
      dataDir: dbPath,
      loop: loopHandler.loop,
      loopSessionUsageRepo,
    } as any)
    
    const result = await tools['loop-status'].execute({
      name: loopName,
    }, { sessionID: 'test-session' } as any)
    
    expect(result).toContain('Per-model usage:')
    expect(result).toContain('anthropic/claude-3-5-sonnet')
    expect(result).toContain('openai/gpt-4o')
  })

  test('live current session is merged when not persisted', async () => {
    const { client: forgeClient } = createFakeForgeClient({
      session: {
        messages: async () => [
          { id: 'msg-0', role: 'assistant', parts: [{ type: 'text' as const, text: 'test' }], info: { role: 'assistant', cost: 0.02, tokens: { input: 2000, output: 1000, reasoning: 200, cache: { read: 50, write: 25 } }, model: 'anthropic/claude-3-5-sonnet' } },
        ],
        get: async () => ({ summary: { additions: 10, deletions: 5, files: 2 } } as any),
      },
    })
    const logger = createLogger({ enabled: false, file: '' })
    
    const loopsRepo = createLoopsRepo(db)
    const plansRepo = createPlansRepo(db)
    const reviewFindingsRepo = createReviewFindingsRepo(db)
    const loopSessionUsageRepo = createLoopSessionUsageRepo(db)
    const loopService = createLoopService(loopsRepo, plansRepo, reviewFindingsRepo, projectId, logger)
    
    const worktreeDir = `${TEST_DIR}/worktree-usage-merge`
    mkdirSync(worktreeDir, { recursive: true })
    
    // Active loop with current session NOT persisted
    loopService.setState(
      loopName,
      makeLoopState({
        sessionId: 'session-current-live',
        loopName,
        worktreeDir,
        projectDir: TEST_DIR,
        worktreeBranch: 'opencode/loop-test-merge',
        iteration: 2,
        prompt: 'Test prompt merge',
        executionModel: 'test-model',
        auditorModel: 'test-auditor',
        workspaceId: 'ws-merge',
        hostSessionId: 'host-merge',
      }),
    )
    
    // Insert persisted data from PREVIOUS session only
    loopSessionUsageRepo.upsertSessionUsage({
      projectId,
      loopName,
      sessionId: 'session-prev',
      role: 'code',
      model: 'anthropic/claude-3-opus',
      cost: 0.10,
      inputTokens: 8000,
      outputTokens: 4000,
      reasoningTokens: 800,
      cacheReadTokens: 200,
      cacheWriteTokens: 400,
      messageCount: 15,
      capturedAt: Date.now() - 10000,
    })
    
    const loopHandler = createLoopEventHandler(loopsRepo, plansRepo, reviewFindingsRepo, projectId, forgeClient, logger, () => ({}), undefined, dbPath, {}, undefined, undefined, undefined, loopSessionUsageRepo)
    const tools = createLoopTools({
      client: forgeClient,
      pendingTeardowns: createPendingTeardownRegistry(),
      directory: TEST_DIR,
      config: {},
      loopService,
      loopHandler,
      logger,
      plansRepo,
      loopsRepo,
      projectId,
      dataDir: dbPath,
      loop: loopHandler.loop,
      loopSessionUsageRepo,
    } as any)
    
    const result = await tools['loop-status'].execute({
      name: loopName,
    }, { sessionID: 'test-session' } as any)
    
    // Should show merged total: 0.10 (persisted) + 0.02 (live) = 0.12
    expect(result).toContain('Cumulative Usage:')
    expect(result).toContain('$0.1200')
    // Both models should appear
    expect(result).toContain('anthropic/claude-3-opus')
    expect(result).toContain('anthropic/claude-3-5-sonnet')
  })

  test('already-persisted current session is not double-counted', async () => {
    const { client: forgeClient } = createFakeForgeClient({
      session: {
        messages: async () => [
          { id: 'msg-0', role: 'assistant', parts: [{ type: 'text' as const, text: 'test' }], info: { role: 'assistant', cost: 0.03, tokens: { input: 3000, output: 1500, reasoning: 300, cache: { read: 75, write: 40 } }, model: 'anthropic/claude-3-5-sonnet' } },
        ],
        get: async () => ({ summary: { additions: 10, deletions: 5, files: 2 } } as any),
      },
    })
    const logger = createLogger({ enabled: false, file: '' })
    
    const loopsRepo = createLoopsRepo(db)
    const plansRepo = createPlansRepo(db)
    const reviewFindingsRepo = createReviewFindingsRepo(db)
    const loopSessionUsageRepo = createLoopSessionUsageRepo(db)
    const loopService = createLoopService(loopsRepo, plansRepo, reviewFindingsRepo, projectId, logger)
    
    const worktreeDir = `${TEST_DIR}/worktree-usage-nodouble`
    mkdirSync(worktreeDir, { recursive: true })
    
    // Active loop with current session ALREADY persisted
    loopService.setState(
      loopName,
      makeLoopState({
        sessionId: 'session-current-persisted',
        loopName,
        worktreeDir,
        projectDir: TEST_DIR,
        worktreeBranch: 'opencode/loop-test-nodouble',
        iteration: 2,
        prompt: 'Test prompt nodouble',
        phase: 'auditing',
        auditCount: 1,
        executionModel: 'test-model',
        auditorModel: 'test-auditor',
        workspaceId: 'ws-nodouble',
        hostSessionId: 'host-nodouble',
      }),
    )
    
    // Insert persisted data including CURRENT session
    loopSessionUsageRepo.upsertSessionUsage([
      {
        projectId,
        loopName,
        sessionId: 'session-prev-nodouble',
        role: 'code',
        model: 'anthropic/claude-3-opus',
        cost: 0.10,
        inputTokens: 8000,
        outputTokens: 4000,
        reasoningTokens: 800,
        cacheReadTokens: 200,
        cacheWriteTokens: 400,
        messageCount: 15,
        capturedAt: Date.now() - 10000,
      },
      {
        projectId,
        loopName,
        sessionId: 'session-current-persisted',
        role: 'code',
        model: 'anthropic/claude-3-5-sonnet',
        cost: 0.03,
        inputTokens: 3000,
        outputTokens: 1500,
        reasoningTokens: 300,
        cacheReadTokens: 75,
        cacheWriteTokens: 40,
        messageCount: 5,
        capturedAt: Date.now(),
      },
    ])
    
    const loopHandler = createLoopEventHandler(loopsRepo, plansRepo, reviewFindingsRepo, projectId, forgeClient, logger, () => ({}), undefined, dbPath, {}, undefined, undefined, undefined, loopSessionUsageRepo)
    const tools = createLoopTools({
      client: forgeClient,
      pendingTeardowns: createPendingTeardownRegistry(),
      directory: TEST_DIR,
      config: {},
      loopService,
      loopHandler,
      logger,
      plansRepo,
      loopsRepo,
      projectId,
      dataDir: dbPath,
      loop: loopHandler.loop,
      loopSessionUsageRepo,
    } as any)
    
    const result = await tools['loop-status'].execute({
      name: loopName,
    }, { sessionID: 'test-session' } as any)
    
    // Should show ONLY persisted total: 0.10 + 0.03 = 0.13 (NOT double-counted)
    expect(result).toContain('Cumulative Usage:')
    expect(result).toContain('$0.1300')
    // Should NOT be 0.16 (which would indicate double-counting)
    expect(result).not.toContain('$0.1600')
    expect(result).toContain('anthropic/claude-3-opus')
    expect(result).toContain('anthropic/claude-3-5-sonnet')
  })

  test('cumulative usage appears from live usage even when no persisted aggregate exists', async () => {
    const { client: forgeClient } = createFakeForgeClient({
      session: {
        messages: async () => [
          { id: 'msg-0', role: 'assistant', parts: [{ type: 'text' as const, text: 'test' }], info: { role: 'assistant', cost: 0.015, tokens: { input: 1500, output: 750, reasoning: 150, cache: { read: 40, write: 20 } }, model: 'anthropic/claude-3-5-sonnet' } },
        ],
        get: async () => ({ summary: { additions: 10, deletions: 5, files: 2 } } as any),
      },
    })
    const logger = createLogger({ enabled: false, file: '' })
    
    const loopsRepo = createLoopsRepo(db)
    const plansRepo = createPlansRepo(db)
    const reviewFindingsRepo = createReviewFindingsRepo(db)
    const loopSessionUsageRepo = createLoopSessionUsageRepo(db)
    const loopService = createLoopService(loopsRepo, plansRepo, reviewFindingsRepo, projectId, logger)
    
    const worktreeDir = `${TEST_DIR}/worktree-usage-liveonly`
    mkdirSync(worktreeDir, { recursive: true })
    
    // Active loop with NO persisted usage
    loopService.setState(
      loopName,
      makeLoopState({
        sessionId: 'session-live-only',
        loopName,
        worktreeDir,
        projectDir: TEST_DIR,
        worktreeBranch: 'opencode/loop-test-liveonly',
        prompt: 'Test prompt live only',
        executionModel: 'test-model',
        auditorModel: 'test-auditor',
        workspaceId: 'ws-liveonly',
        hostSessionId: 'host-liveonly',
      }),
    )
    
    // NO persisted usage inserted
    
    const loopHandler = createLoopEventHandler(loopsRepo, plansRepo, reviewFindingsRepo, projectId, forgeClient, logger, () => ({}), undefined, dbPath, {}, undefined, undefined, undefined, loopSessionUsageRepo)
    const tools = createLoopTools({
      client: forgeClient,
      pendingTeardowns: createPendingTeardownRegistry(),
      directory: TEST_DIR,
      config: {},
      loopService,
      loopHandler,
      logger,
      plansRepo,
      loopsRepo,
      projectId,
      dataDir: dbPath,
      loop: loopHandler.loop,
      loopSessionUsageRepo,
    } as any)
    
    const result = await tools['loop-status'].execute({
      name: loopName,
    }, { sessionID: 'test-session' } as any)
    
    // Should show live usage only
    expect(result).toContain('Cumulative Usage:')
    expect(result).toContain('$0.0150')
    expect(result).toContain('anthropic/claude-3-5-sonnet')
  })

  test('inactive loop merges live final session when not persisted', async () => {
    const { client: forgeClient } = createFakeForgeClient({
      session: {
        messages: async () => [
          { id: 'msg-0', role: 'assistant', parts: [{ type: 'text' as const, text: 'test' }], info: { role: 'assistant', cost: 0.025, tokens: { input: 2500, output: 1250, reasoning: 250, cache: { read: 60, write: 30 } }, model: 'anthropic/claude-3-5-sonnet' } },
        ],
        get: async () => ({ summary: { additions: 10, deletions: 5, files: 2 } } as any),
      },
    })
    const logger = createLogger({ enabled: false, file: '' })
    
    const loopsRepo = createLoopsRepo(db)
    const plansRepo = createPlansRepo(db)
    const reviewFindingsRepo = createReviewFindingsRepo(db)
    const loopSessionUsageRepo = createLoopSessionUsageRepo(db)
    const loopService = createLoopService(loopsRepo, plansRepo, reviewFindingsRepo, projectId, logger)
    
    const worktreeDir = `${TEST_DIR}/worktree-usage-inactive-live`
    mkdirSync(worktreeDir, { recursive: true })
    
    // Inactive loop with final session NOT persisted (simulates failed termination capture)
    loopService.setState(
      loopName,
      makeLoopState({
        active: false,
        sessionId: 'session-final-live',
        loopName,
        worktreeDir,
        projectDir: TEST_DIR,
        worktreeBranch: 'opencode/loop-test-inactive-live',
        iteration: 3,
        prompt: 'Test prompt inactive live',
        status: 'completed',
        executionModel: 'test-model',
        auditorModel: 'test-auditor',
        workspaceId: 'ws-inactive-live',
        hostSessionId: 'host-inactive-live',
        terminationReason: 'completed',
        completedAt: new Date().toISOString(),
      }),
    )
    
    // Insert persisted data from PREVIOUS sessions only (final session NOT persisted)
    loopSessionUsageRepo.upsertSessionUsage({
      projectId,
      loopName,
      sessionId: 'session-prev-inactive',
      role: 'code',
      model: 'anthropic/claude-3-opus',
      cost: 0.08,
      inputTokens: 7000,
      outputTokens: 3500,
      reasoningTokens: 700,
      cacheReadTokens: 180,
      cacheWriteTokens: 360,
      messageCount: 12,
      capturedAt: Date.now() - 10000,
    })
    
    const loopHandler = createLoopEventHandler(loopsRepo, plansRepo, reviewFindingsRepo, projectId, forgeClient, logger, () => ({}), undefined, dbPath, {}, undefined, undefined, undefined, loopSessionUsageRepo)
    const tools = createLoopTools({
      client: forgeClient,
      pendingTeardowns: createPendingTeardownRegistry(),
      directory: TEST_DIR,
      config: {},
      loopService,
      loopHandler,
      logger,
      plansRepo,
      loopsRepo,
      projectId,
      dataDir: dbPath,
      loop: loopHandler.loop,
      loopSessionUsageRepo,
    } as any)
    
    const result = await tools['loop-status'].execute({
      name: loopName,
    }, { sessionID: 'test-session' } as any)
    
    // Should show merged total: 0.08 (persisted) + 0.025 (live) = 0.105
    expect(result).toContain('Cumulative Usage:')
    expect(result).toContain('$0.1050')
    // Both models should appear
    expect(result).toContain('anthropic/claude-3-opus')
    expect(result).toContain('anthropic/claude-3-5-sonnet')
  })

  test('per-role totals appear in cumulative usage for an inactive loop', async () => {
    const { client: forgeClient } = createFakeForgeClient()
    const logger = createLogger({ enabled: false, file: '' })

    const loopsRepo = createLoopsRepo(db)
    const plansRepo = createPlansRepo(db)
    const reviewFindingsRepo = createReviewFindingsRepo(db)
    const loopSessionUsageRepo = createLoopSessionUsageRepo(db)
    const loopService = createLoopService(loopsRepo, plansRepo, reviewFindingsRepo, projectId, logger)

    const worktreeDir = `${TEST_DIR}/worktree-usage-perrole-inactive`
    mkdirSync(worktreeDir, { recursive: true })

    loopService.setState(
      loopName,
      makeLoopState({
        active: false,
        sessionId: 'session-perrole',
        loopName,
        worktreeDir,
        projectDir: TEST_DIR,
        worktreeBranch: 'opencode/loop-test-perrole-inactive',
        iteration: 2,
        prompt: 'Test prompt per role inactive',
        auditCount: 1,
        status: 'completed',
        executionModel: 'test-model',
        auditorModel: 'test-auditor',
        workspaceId: 'ws-perrole-inactive',
        hostSessionId: 'host-perrole-inactive',
        terminationReason: 'completed',
        completedAt: new Date().toISOString(),
      }),
    )

    loopSessionUsageRepo.upsertSessionUsage([
      {
        projectId, loopName, sessionId: 'session-perrole', role: 'code', model: 'anthropic/claude-3-5-sonnet',
        cost: 0.0525, inputTokens: 5000, outputTokens: 2500, reasoningTokens: 500,
        cacheReadTokens: 100, cacheWriteTokens: 200, messageCount: 10, capturedAt: Date.now(),
      },
      {
        projectId, loopName, sessionId: 'session-perrole', role: 'auditor', model: 'anthropic/claude-3-opus',
        cost: 0.0275, inputTokens: 3000, outputTokens: 1500, reasoningTokens: 300,
        cacheReadTokens: 60, cacheWriteTokens: 120, messageCount: 4, capturedAt: Date.now(),
      },
    ])

    const loopHandler = createLoopEventHandler(loopsRepo, plansRepo, reviewFindingsRepo, projectId, forgeClient, logger, () => ({}), undefined, dbPath, {}, undefined, undefined, undefined, loopSessionUsageRepo)
    const tools = createLoopTools({
      client: forgeClient,
      pendingTeardowns: createPendingTeardownRegistry(),
      directory: TEST_DIR,
      config: {},
      loopService,
      loopHandler,
      logger,
      plansRepo,
      loopsRepo,
      projectId,
      dataDir: dbPath,
      loop: loopHandler.loop,
      loopSessionUsageRepo,
    } as any)

    const result = await tools['loop-status'].execute({
      name: loopName,
    }, { sessionID: 'test-session' } as any)

    expect(result).toContain('Per-role usage:')
    expect(result).toContain('code: $0.0525')
    expect(result).toContain('auditor: $0.0275')
  })

  test('inactive loop uses persisted-only when final session is already persisted', async () => {
    const { client: forgeClient } = createFakeForgeClient({
      session: {
        messages: async () => [
          { id: 'msg-0', role: 'assistant', parts: [{ type: 'text' as const, text: 'test' }], info: { role: 'assistant', cost: 0.035, tokens: { input: 3500, output: 1750, reasoning: 350, cache: { read: 90, write: 45 } }, model: 'anthropic/claude-3-5-sonnet' } },
        ],
        get: async () => ({ summary: { additions: 10, deletions: 5, files: 2 } } as any),
      },
    })
    const logger = createLogger({ enabled: false, file: '' })
    
    const loopsRepo = createLoopsRepo(db)
    const plansRepo = createPlansRepo(db)
    const reviewFindingsRepo = createReviewFindingsRepo(db)
    const loopSessionUsageRepo = createLoopSessionUsageRepo(db)
    const loopService = createLoopService(loopsRepo, plansRepo, reviewFindingsRepo, projectId, logger)
    
    const worktreeDir = `${TEST_DIR}/worktree-usage-inactive-persisted`
    mkdirSync(worktreeDir, { recursive: true })
    
    // Inactive loop with final session ALREADY persisted
    loopService.setState(
      loopName,
      makeLoopState({
        active: false,
        sessionId: 'session-final-persisted',
        loopName,
        worktreeDir,
        projectDir: TEST_DIR,
        worktreeBranch: 'opencode/loop-test-inactive-persisted',
        iteration: 2,
        prompt: 'Test prompt inactive persisted',
        phase: 'auditing',
        auditCount: 1,
        status: 'completed',
        executionModel: 'test-model',
        auditorModel: 'test-auditor',
        workspaceId: 'ws-inactive-persisted',
        hostSessionId: 'host-inactive-persisted',
        terminationReason: 'completed',
        completedAt: new Date().toISOString(),
      }),
    )
    
    // Insert persisted data including final session
    loopSessionUsageRepo.upsertSessionUsage([
      {
        projectId,
        loopName,
        sessionId: 'session-prev-inactive-p',
        role: 'code',
        model: 'anthropic/claude-3-opus',
        cost: 0.09,
        inputTokens: 7500,
        outputTokens: 3750,
        reasoningTokens: 750,
        cacheReadTokens: 190,
        cacheWriteTokens: 380,
        messageCount: 14,
        capturedAt: Date.now() - 10000,
      },
      {
        projectId,
        loopName,
        sessionId: 'session-final-persisted',
        role: 'code',
        model: 'anthropic/claude-3-5-sonnet',
        cost: 0.035,
        inputTokens: 3500,
        outputTokens: 1750,
        reasoningTokens: 350,
        cacheReadTokens: 90,
        cacheWriteTokens: 45,
        messageCount: 6,
        capturedAt: Date.now(),
      },
    ])
    
    const loopHandler = createLoopEventHandler(loopsRepo, plansRepo, reviewFindingsRepo, projectId, forgeClient, logger, () => ({}), undefined, dbPath, {}, undefined, undefined, undefined, loopSessionUsageRepo)
    const tools = createLoopTools({
      client: forgeClient,
      pendingTeardowns: createPendingTeardownRegistry(),
      directory: TEST_DIR,
      config: {},
      loopService,
      loopHandler,
      logger,
      plansRepo,
      loopsRepo,
      projectId,
      dataDir: dbPath,
      loop: loopHandler.loop,
      loopSessionUsageRepo,
    } as any)
    
    const result = await tools['loop-status'].execute({
      name: loopName,
    }, { sessionID: 'test-session' } as any)
    
    // Should show ONLY persisted total: 0.09 + 0.035 = 0.125 (NOT double-counted with live)
    expect(result).toContain('Cumulative Usage:')
    expect(result).toContain('$0.1250')
    // Should NOT be 0.160 (which would indicate double-counting with live 0.035)
    expect(result).not.toContain('$0.1600')
    expect(result).toContain('anthropic/claude-3-opus')
    expect(result).toContain('anthropic/claude-3-5-sonnet')
  })

  test('active loop attributes live usage to executionModel when messages lack model metadata', async () => {
    // Messages WITHOUT model field - should fall back to loop state's executionModel
    const { client: forgeClient } = createFakeForgeClient({
      session: {
        messages: async () => [
          { id: 'msg-0', role: 'assistant', parts: [{ type: 'text' as const, text: 'test' }], info: { role: 'assistant', cost: 0.02, tokens: { input: 2000, output: 1000, reasoning: 200, cache: { read: 50, write: 25 } } } },
        ],
        get: async () => ({ summary: { additions: 10, deletions: 5, files: 2 } } as any),
      },
    })
    const logger = createLogger({ enabled: false, file: '' })
    
    const loopsRepo = createLoopsRepo(db)
    const plansRepo = createPlansRepo(db)
    const reviewFindingsRepo = createReviewFindingsRepo(db)
    const loopSessionUsageRepo = createLoopSessionUsageRepo(db)
    const loopService = createLoopService(loopsRepo, plansRepo, reviewFindingsRepo, projectId, logger)
    
    const worktreeDir = `${TEST_DIR}/worktree-usage-attrib-active`
    mkdirSync(worktreeDir, { recursive: true })
    
    // Active loop in coding phase with dialog-selected model
    loopService.setState(
      loopName,
      makeLoopState({
        sessionId: 'session-live-attrib',
        loopName,
        worktreeDir,
        projectDir: TEST_DIR,
        worktreeBranch: 'opencode/loop-test-attrib-active',
        prompt: 'Test prompt attribution',
        executionModel: 'anthropic/claude-3-7-sonnet',
        auditorModel: 'anthropic/claude-3-opus',
        workspaceId: 'ws-attrib-active',
        hostSessionId: 'host-attrib-active',
      }),
    )
    
    const loopHandler = createLoopEventHandler(loopsRepo, plansRepo, reviewFindingsRepo, projectId, forgeClient, logger, () => ({}), undefined, dbPath, {}, undefined, undefined, undefined, loopSessionUsageRepo)
    const tools = createLoopTools({
      client: forgeClient,
      pendingTeardowns: createPendingTeardownRegistry(),
      directory: TEST_DIR,
      config: {},
      loopService,
      loopHandler,
      logger,
      plansRepo,
      loopsRepo,
      projectId,
      dataDir: dbPath,
      loop: loopHandler.loop,
      loopSessionUsageRepo,
    } as any)
    
    const result = await tools['loop-status'].execute({
      name: loopName,
    }, { sessionID: 'test-session' } as any)
    
    // Live usage should be attributed to executionModel from loop state, NOT 'default/session model'
    expect(result).toContain('Cumulative Usage:')
    expect(result).toContain('anthropic/claude-3-7-sonnet')
    expect(result).not.toContain('default/session model')
  })

  test('active loop in auditing phase attributes live usage to auditorModel when messages lack model metadata', async () => {
    // Messages WITHOUT model field - should fall back to loop state's auditorModel
    const { client: forgeClient } = createFakeForgeClient({
      session: {
        messages: async () => [
          { id: 'msg-0', role: 'assistant', parts: [{ type: 'text' as const, text: 'test' }], info: { role: 'assistant', cost: 0.025, tokens: { input: 2500, output: 1250, reasoning: 250, cache: { read: 60, write: 30 } } } },
        ],
        get: async () => ({ summary: { additions: 10, deletions: 5, files: 2 } } as any),
      },
    })
    const logger = createLogger({ enabled: false, file: '' })
    
    const loopsRepo = createLoopsRepo(db)
    const plansRepo = createPlansRepo(db)
    const reviewFindingsRepo = createReviewFindingsRepo(db)
    const loopSessionUsageRepo = createLoopSessionUsageRepo(db)
    const loopService = createLoopService(loopsRepo, plansRepo, reviewFindingsRepo, projectId, logger)
    
    const worktreeDir = `${TEST_DIR}/worktree-usage-attrib-audit`
    mkdirSync(worktreeDir, { recursive: true })
    
    // Active loop in auditing phase with distinct auditor model
    loopService.setState(
      loopName,
      makeLoopState({
        sessionId: 'session-live-audit-attrib',
        loopName,
        worktreeDir,
        projectDir: TEST_DIR,
        worktreeBranch: 'opencode/loop-test-attrib-audit',
        iteration: 2,
        prompt: 'Test prompt audit attribution',
        phase: 'auditing',
        auditCount: 1,
        executionModel: 'anthropic/claude-3-7-sonnet',
        auditorModel: 'openai/gpt-4o',
        workspaceId: 'ws-attrib-audit',
        hostSessionId: 'host-attrib-audit',
      }),
    )
    
    const loopHandler = createLoopEventHandler(loopsRepo, plansRepo, reviewFindingsRepo, projectId, forgeClient, logger, () => ({}), undefined, dbPath, {}, undefined, undefined, undefined, loopSessionUsageRepo)
    const tools = createLoopTools({
      client: forgeClient,
      pendingTeardowns: createPendingTeardownRegistry(),
      directory: TEST_DIR,
      config: {},
      loopService,
      loopHandler,
      logger,
      plansRepo,
      loopsRepo,
      projectId,
      dataDir: dbPath,
      loop: loopHandler.loop,
      loopSessionUsageRepo,
    } as any)
    
    const result = await tools['loop-status'].execute({
      name: loopName,
    }, { sessionID: 'test-session' } as any)
    
    // Live usage should be attributed to auditorModel from loop state, NOT 'default/session model'
    expect(result).toContain('Cumulative Usage:')
    expect(result).toContain('openai/gpt-4o')
    expect(result).not.toContain('default/session model')
    // Live usage carries an auditor-role attribution through to the per-role block.
    expect(result).toContain('Per-role usage:')
    expect(result).toContain('auditor: $0.0250')
  })
})

describe('loop-status restartability display', () => {
  let db: Database
  let dbPath: string
  let testDb: ReturnType<typeof createTestDb>
  const projectId = 'test-project'
  const loopName = 'test-loop-restart'

  beforeEach(() => {
    testDb = createTestDb()
    db = testDb.db
    dbPath = testDb.path
  })

  afterEach(() => {
    testDb.cleanup()
  })

  // (createMockV2ClientWithWorktreeCheck removed - use createFakeForgeClient instead)

  test('inactive cancelled loop with worktree shows Restart: available', async () => {
    const { client: forgeClient } = createFakeForgeClient()
    const logger = createLogger({ enabled: false, file: '' })
    
    const loopsRepo = createLoopsRepo(db)
    const plansRepo = createPlansRepo(db)
    const reviewFindingsRepo = createReviewFindingsRepo(db)
    const loopService = createLoopService(loopsRepo, plansRepo, reviewFindingsRepo, projectId, logger)
    
    const worktreeDir = `${TEST_DIR}/worktree-restart-cancelled`
    mkdirSync(worktreeDir, { recursive: true })
    
    loopService.setState(
      loopName,
      makeLoopState({
        active: false,
        sessionId: 'session-cancelled',
        loopName,
        worktreeDir,
        projectDir: TEST_DIR,
        worktreeBranch: 'opencode/loop-test-restart',
        iteration: 2,
        status: 'cancelled',
        executionModel: 'test-model',
        auditorModel: 'test-auditor',
        workspaceId: 'ws-123',
        hostSessionId: 'host-456',
        terminationReason: 'cancelled',
        completedAt: new Date().toISOString(),
      }),
    )
    
    const loopHandler = createLoopEventHandler(loopsRepo, plansRepo, reviewFindingsRepo, projectId, forgeClient, logger, () => ({}), undefined, dbPath)
    const tools = createLoopTools({
      client: forgeClient,
      pendingTeardowns: createPendingTeardownRegistry(),
      directory: TEST_DIR,
      config: {},
      loopService,
      loopHandler,
      logger,
      plansRepo,
      loopsRepo,
      projectId,
      dataDir: dbPath,
      loop: loopHandler.loop,
    } as any)
    
    const result = await tools['loop-status'].execute({
      name: loopName,
    }, { sessionID: 'test-session' } as any)
    
    expect(result).toContain('Restart: available with loop-status name=test-loop-restart restart=true')
  })

  test('inactive errored loop with worktree shows Restart: available', async () => {
    const { client: forgeClient } = createFakeForgeClient()
    const logger = createLogger({ enabled: false, file: '' })
    
    const loopsRepo = createLoopsRepo(db)
    const plansRepo = createPlansRepo(db)
    const reviewFindingsRepo = createReviewFindingsRepo(db)
    const loopService = createLoopService(loopsRepo, plansRepo, reviewFindingsRepo, projectId, logger)
    
    const worktreeDir = `${TEST_DIR}/worktree-restart-errored`
    mkdirSync(worktreeDir, { recursive: true })
    
    loopService.setState(
      loopName,
      makeLoopState({
        active: false,
        sessionId: 'session-errored',
        loopName,
        worktreeDir,
        projectDir: TEST_DIR,
        worktreeBranch: 'opencode/loop-test-errored',
        iteration: 2,
        errorCount: 3,
        status: 'errored',
        executionModel: 'test-model',
        auditorModel: 'test-auditor',
        workspaceId: 'ws-123',
        hostSessionId: 'host-456',
        terminationReason: 'error_max_retries: test error',
        completedAt: new Date().toISOString(),
      }),
    )
    
    const loopHandler = createLoopEventHandler(loopsRepo, plansRepo, reviewFindingsRepo, projectId, forgeClient, logger, () => ({}), undefined, dbPath)
    const tools = createLoopTools({
      client: forgeClient,
      pendingTeardowns: createPendingTeardownRegistry(),
      directory: TEST_DIR,
      config: {},
      loopService,
      loopHandler,
      logger,
      plansRepo,
      loopsRepo,
      projectId,
      dataDir: dbPath,
      loop: loopHandler.loop,
    } as any)
    
    const result = await tools['loop-status'].execute({
      name: loopName,
    }, { sessionID: 'test-session' } as any)
    
    expect(result).toContain('Restart: available with loop-status name=test-loop-restart restart=true')
  })

  test('inactive stalled loop with worktree shows Restart: available', async () => {
    const { client: forgeClient } = createFakeForgeClient()
    const logger = createLogger({ enabled: false, file: '' })
    
    const loopsRepo = createLoopsRepo(db)
    const plansRepo = createPlansRepo(db)
    const reviewFindingsRepo = createReviewFindingsRepo(db)
    const loopService = createLoopService(loopsRepo, plansRepo, reviewFindingsRepo, projectId, logger)
    
    const worktreeDir = `${TEST_DIR}/worktree-restart-stalled`
    mkdirSync(worktreeDir, { recursive: true })
    
    loopService.setState(
      loopName,
      makeLoopState({
        active: false,
        sessionId: 'session-stalled',
        loopName,
        worktreeDir,
        projectDir: TEST_DIR,
        worktreeBranch: 'opencode/loop-test-stalled',
        iteration: 2,
        status: 'stalled',
        executionModel: 'test-model',
        auditorModel: 'test-auditor',
        workspaceId: 'ws-123',
        hostSessionId: 'host-456',
        terminationReason: 'stalled',
        completedAt: new Date().toISOString(),
      }),
    )
    
    const loopHandler = createLoopEventHandler(loopsRepo, plansRepo, reviewFindingsRepo, projectId, forgeClient, logger, () => ({}), undefined, dbPath)
    const tools = createLoopTools({
      client: forgeClient,
      pendingTeardowns: createPendingTeardownRegistry(),
      directory: TEST_DIR,
      config: {},
      loopService,
      loopHandler,
      logger,
      plansRepo,
      loopsRepo,
      projectId,
      dataDir: dbPath,
      loop: loopHandler.loop,
    } as any)
    
    const result = await tools['loop-status'].execute({
      name: loopName,
    }, { sessionID: 'test-session' } as any)
    
    expect(result).toContain('Restart: available with loop-status name=test-loop-restart restart=true')
  })

  test('completed loop shows Restart: not available (completed)', async () => {
    const { client: forgeClient } = createFakeForgeClient()
    const logger = createLogger({ enabled: false, file: '' })
    
    const loopsRepo = createLoopsRepo(db)
    const plansRepo = createPlansRepo(db)
    const reviewFindingsRepo = createReviewFindingsRepo(db)
    const loopService = createLoopService(loopsRepo, plansRepo, reviewFindingsRepo, projectId, logger)
    
    const worktreeDir = `${TEST_DIR}/worktree-restart-completed`
    mkdirSync(worktreeDir, { recursive: true })
    
    loopService.setState(
      loopName,
      makeLoopState({
        active: false,
        sessionId: 'session-completed',
        loopName,
        worktreeDir,
        projectDir: TEST_DIR,
        worktreeBranch: 'opencode/loop-test-completed',
        iteration: 3,
        status: 'completed',
        executionModel: 'test-model',
        auditorModel: 'test-auditor',
        workspaceId: 'ws-789',
        hostSessionId: 'host-012',
        terminationReason: 'completed',
        completedAt: new Date().toISOString(),
      }),
    )
    
    const loopHandler = createLoopEventHandler(loopsRepo, plansRepo, reviewFindingsRepo, projectId, forgeClient, logger, () => ({}), undefined, dbPath)
    const tools = createLoopTools({
      client: forgeClient,
      pendingTeardowns: createPendingTeardownRegistry(),
      directory: TEST_DIR,
      config: {},
      loopService,
      loopHandler,
      logger,
      plansRepo,
      loopsRepo,
      projectId,
      dataDir: dbPath,
      loop: loopHandler.loop,
    } as any)
    
    const result = await tools['loop-status'].execute({
      name: loopName,
    }, { sessionID: 'test-session' } as any)
    
    expect(result).toContain('Restart: not available (completed)')
  })

  test('loop with missing worktree shows Restart blocked message', async () => {
    const { client: forgeClient } = createFakeForgeClient()
    const logger = createLogger({ enabled: false, file: '' })
    
    const loopsRepo = createLoopsRepo(db)
    const plansRepo = createPlansRepo(db)
    const reviewFindingsRepo = createReviewFindingsRepo(db)
    const loopService = createLoopService(loopsRepo, plansRepo, reviewFindingsRepo, projectId, logger)
    
    const worktreeDir = `${TEST_DIR}/worktree-restart-missing`
    // Do NOT create directory - simulate missing worktree
    
    loopService.setState(
      loopName,
      makeLoopState({
        active: false,
        sessionId: 'session-missing-wt',
        loopName,
        worktreeDir,
        projectDir: TEST_DIR,
        worktreeBranch: 'opencode/loop-test-missing',
        iteration: 2,
        status: 'errored',
        executionModel: 'test-model',
        auditorModel: 'test-auditor',
        workspaceId: 'ws-missing',
        hostSessionId: 'host-missing',
        terminationReason: 'error_max_retries: test',
        completedAt: new Date().toISOString(),
      }),
    )
    
    const loopHandler = createLoopEventHandler(loopsRepo, plansRepo, reviewFindingsRepo, projectId, forgeClient, logger, () => ({}), undefined, dbPath)
    const tools = createLoopTools({
      client: forgeClient,
      pendingTeardowns: createPendingTeardownRegistry(),
      directory: TEST_DIR,
      config: {},
      loopService,
      loopHandler,
      logger,
      plansRepo,
      loopsRepo,
      projectId,
      dataDir: dbPath,
      loop: loopHandler.loop,
    } as any)
    
    const result = await tools['loop-status'].execute({
      name: loopName,
    }, { sessionID: 'test-session' } as any)
    
    expect(result).toContain(`Restart blocked: Cannot restart "${loopName}": worktree directory no longer exists at ${worktreeDir} and its branch is gone.`)
  })

  test('active loop shows Restart: available with force=true', async () => {
    const { client: forgeClient } = createFakeForgeClient()
    const logger = createLogger({ enabled: false, file: '' })
    
    const loopsRepo = createLoopsRepo(db)
    const plansRepo = createPlansRepo(db)
    const reviewFindingsRepo = createReviewFindingsRepo(db)
    const loopService = createLoopService(loopsRepo, plansRepo, reviewFindingsRepo, projectId, logger)
    
    const worktreeDir = `${TEST_DIR}/worktree-restart-active`
    mkdirSync(worktreeDir, { recursive: true })
    
    loopService.setState(
      loopName,
      makeLoopState({
        sessionId: 'session-active-restart',
        loopName,
        worktreeDir,
        projectDir: TEST_DIR,
        worktreeBranch: 'opencode/loop-test-active',
        iteration: 2,
        prompt: 'Test prompt active',
        phase: 'auditing',
        auditCount: 1,
        executionModel: 'test-model',
        auditorModel: 'test-auditor',
        workspaceId: 'ws-active',
        hostSessionId: 'host-active',
      }),
    )
    
    const loopHandler = createLoopEventHandler(loopsRepo, plansRepo, reviewFindingsRepo, projectId, forgeClient, logger, () => ({}), undefined, dbPath)
    const tools = createLoopTools({
      client: forgeClient,
      pendingTeardowns: createPendingTeardownRegistry(),
      directory: TEST_DIR,
      config: {},
      loopService,
      loopHandler,
      logger,
      plansRepo,
      loopsRepo,
      projectId,
      dataDir: dbPath,
      loop: loopHandler.loop,
    } as any)
    
    const result = await tools['loop-status'].execute({
      name: loopName,
    }, { sessionID: 'test-session' } as any)
    
    expect(result).toContain('Restart: available with force=true')
  })

  test('detailed loop status shows custom agents only when they differ from the defaults', async () => {
    const { client: forgeClient } = createFakeForgeClient()
    const logger = createLogger({ enabled: false, file: '' })

    const loopsRepo = createLoopsRepo(db)
    const plansRepo = createPlansRepo(db)
    const reviewFindingsRepo = createReviewFindingsRepo(db)
    const loopService = createLoopService(loopsRepo, plansRepo, reviewFindingsRepo, projectId, logger)

    const worktreeDir = `${TEST_DIR}/worktree-custom-agents`
    mkdirSync(worktreeDir, { recursive: true })

    loopService.setState(
      loopName,
      makeLoopState({
        active: true,
        sessionId: 'session-custom-agents',
        loopName,
        worktreeDir,
        projectDir: TEST_DIR,
        worktreeBranch: 'opencode/loop-test-custom-agents',
        executionModel: 'test-model',
        auditorModel: 'test-auditor',
        executionAgent: 'custom-coder',
        auditorAgent: 'custom-auditor',
        workspaceId: 'ws-custom',
        hostSessionId: 'host-custom',
      }),
    )

    const loopHandler = createLoopEventHandler(loopsRepo, plansRepo, reviewFindingsRepo, projectId, forgeClient, logger, () => ({}), undefined, dbPath)
    const tools = createLoopTools({
      client: forgeClient,
      pendingTeardowns: createPendingTeardownRegistry(),
      directory: TEST_DIR,
      config: {},
      loopService,
      loopHandler,
      logger,
      plansRepo,
      loopsRepo,
      projectId,
      dataDir: dbPath,
      loop: loopHandler.loop,
    } as any)

    const activeResult = await tools['loop-status'].execute({ name: loopName }, { sessionID: 'test-session' } as any)
    expect(activeResult).toContain('Lead agent: custom-coder')
    expect(activeResult).toContain('Reviewer agent: custom-auditor')
    expect(activeResult).not.toContain('Lead agent: lead-loop')
    expect(activeResult).not.toContain('Reviewer agent: auditor-loop')

    loopService.setState(
      'inactive-custom-agents-loop',
      makeLoopState({
        active: false,
        sessionId: 'session-custom-agents-inactive',
        loopName: 'inactive-custom-agents-loop',
        worktreeDir,
        projectDir: TEST_DIR,
        worktreeBranch: 'opencode/inactive-custom-agents-loop',
        executionModel: 'test-model',
        auditorModel: 'test-auditor',
        executionAgent: 'custom-coder',
        auditorAgent: 'custom-auditor',
        workspaceId: 'ws-custom',
        hostSessionId: 'host-custom',
        status: 'completed',
        terminationReason: 'completed',
        completedAt: new Date().toISOString(),
      }),
    )

    const inactiveResult = await tools['loop-status'].execute({ name: 'inactive-custom-agents-loop' }, { sessionID: 'test-session' } as any)
    expect(inactiveResult).toContain('Lead agent: custom-coder')
    expect(inactiveResult).toContain('Reviewer agent: custom-auditor')
    expect(inactiveResult).not.toContain('Lead agent: lead-loop')
    expect(inactiveResult).not.toContain('Reviewer agent: auditor-loop')
  })
})

describe('loop-status first prompt reporting', () => {
  let db: Database
  let dbPath: string
  let testDb: ReturnType<typeof createTestDb>
  const projectId = 'test-project'
  const loopName = 'test-loop-first-prompt'

  beforeEach(() => {
    testDb = createTestDb()
    db = testDb.db
    dbPath = testDb.path
  })

  afterEach(() => {
    testDb.cleanup()
  })

  function buildTools(loopService: ReturnType<typeof createLoopService>) {
    const { client: forgeClient } = createFakeForgeClient()
    const logger = createLogger({ enabled: false, file: '' })
    const loopsRepo = createLoopsRepo(db)
    const plansRepo = createPlansRepo(db)
    const reviewFindingsRepo = createReviewFindingsRepo(db)
    const loopHandler = createLoopEventHandler(loopsRepo, plansRepo, reviewFindingsRepo, projectId, forgeClient, logger, () => ({}), undefined, dbPath)
    const tools = createLoopTools({
      client: forgeClient,
      pendingTeardowns: createPendingTeardownRegistry(),
      directory: TEST_DIR,
      config: {},
      loopService,
      loopHandler,
      logger,
      plansRepo,
      loopsRepo,
      projectId,
      dataDir: dbPath,
      loop: loopHandler.loop,
    } as any)
    return { tools, loopsRepo }
  }

  function buildLoopService() {
    const logger = createLogger({ enabled: false, file: '' })
    return createLoopService(createLoopsRepo(db), createPlansRepo(db), createReviewFindingsRepo(db), projectId, logger)
  }

  test('unprompted running loop reports first prompt not sent in list and detail', async () => {
    const loopService = buildLoopService()
    const worktreeDir = `${TEST_DIR}/worktree-first-prompt-unprompted`
    mkdirSync(worktreeDir, { recursive: true })
    loopService.setState(loopName, makeLoopState({
      loopName,
      sessionId: 'session-unprompted',
      worktreeDir,
      projectDir: TEST_DIR,
      firstPromptSentAt: undefined,
    }))

    const { tools } = buildTools(loopService)

    const listOutput = await tools['loop-status'].execute({}, { sessionID: 'test-session' } as any)
    expect(listOutput).toContain('First prompt: not sent')

    const detailOutput = await tools['loop-status'].execute({ name: loopName }, { sessionID: 'test-session' } as any)
    expect(detailOutput).toContain('First prompt: not sent')
  })

  test('prompted loop reports first prompt sent and its request key in detail', async () => {
    const loopService = buildLoopService()
    const worktreeDir = `${TEST_DIR}/worktree-first-prompt-sent`
    mkdirSync(worktreeDir, { recursive: true })
    loopService.setState(loopName, makeLoopState({
      loopName,
      sessionId: 'session-prompted',
      worktreeDir,
      projectDir: TEST_DIR,
      firstPromptSentAt: new Date().toISOString(),
      requestKey: 'req-abc',
    }))

    const { tools } = buildTools(loopService)

    const detailOutput = await tools['loop-status'].execute({ name: loopName }, { sessionID: 'test-session' } as any)
    expect(detailOutput).toContain('First prompt: sent')
    expect(detailOutput).toContain('Request key: req-abc')
  })
})
