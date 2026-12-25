import { describe, test, expect, beforeEach, afterEach, vi } from 'vitest'
import { spawnSync } from 'child_process'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'fs'
import { join } from 'path'
import { hostname, tmpdir } from 'os'
import { createLoopsRepo, createPlansRepo, createSessionSandboxPreferencesRepo } from '../../src/storage'
import type { LoopsRepo } from '../../src/storage/repos/loops-repo'
import type { SessionSandboxDesiredState } from '../../src/storage'
import { toForgeRpcJson, type ForgeLoopRestartInput, type ForgeLoopRestartOutput } from '../../src/host/forge-rpc'
import { createTuiRpcService, type TuiRpcService, type TuiRpcServiceDeps } from '../../src/services/tui-rpc-service'
import { forgeWorktreesRoot } from '../../src/workspace/forge-naming'
import { makeLoopRow } from '../helpers/dashboard-fixtures'
import { buildLoopRuntime, makeLoopState } from '../helpers/loop-fixtures'
import { createMockLogger } from '../helpers/logger'
import { createTestDb } from '../helpers/test-db'

const PROJECT = 'project-a'
const logger = createMockLogger()

function exitedChildPid(): number {
  const result = spawnSync(process.execPath, ['-e', ''])
  if (result.pid === undefined) throw new Error('spawnSync reported no child pid')
  return result.pid
}

describe('createTuiRpcService', () => {
  let tempDir: string
  let db: ReturnType<typeof createTestDb>['db']
  let testDb: ReturnType<typeof createTestDb>
  let loopsRepo: ReturnType<typeof createLoopsRepo>
  let plansRepo: ReturnType<typeof createPlansRepo>
  let sandboxPreferences: ReturnType<typeof createSessionSandboxPreferencesRepo>

  beforeEach(() => {
    tempDir = mkdtempSync(join(tmpdir(), 'tui-rpc-service-test-'))
    testDb = createTestDb({ path: join(tempDir, 'forge.db') })
    db = testDb.db
    loopsRepo = createLoopsRepo(db)
    plansRepo = createPlansRepo(db)
    sandboxPreferences = createSessionSandboxPreferencesRepo(db)
  })

  afterEach(() => {
    testDb.cleanup()
    rmSync(tempDir, { recursive: true, force: true })
  })

  function createService(overrides: Partial<TuiRpcServiceDeps> = {}): TuiRpcService {
    return createTuiRpcService({
      projectId: PROJECT,
      dataDir: tempDir,
      config: {},
      loopsRepo,
      plansRepo,
      sandboxPreferences,
      restartLoop: async () => ({ sessionId: 'ses-default' }),
      pauseLoop: async (request) => ({ loopName: request.loopName, status: 'paused', changed: true }),
      resumeLoop: async (request) => ({ loopName: request.loopName, status: 'running', sessionId: 'ses-default', changed: true }),
      cancelLoop: async (request) => ({ loopName: request.loopName, status: 'cancelled', changed: true }),
      reconcileInterruptedStarts: async () => [],
      logger,
      ...overrides,
    })
  }

  describe('listLoops', () => {
    test('maps loop rows with restartability', async () => {
      loopsRepo.insert(makeLoopRow({
        projectId: PROJECT,
        loopName: 'loop-done',
        status: 'cancelled',
        iteration: 3,
        executionModel: 'anthropic/claude',
        executionVariant: 'high',
        auditorModel: 'openai/gpt',
        auditorVariant: 'low',
        executionAgent: 'code-loop',
        auditorAgent: 'auditor-loop',
        postActionAgent: 'code-loop',
        postActionModel: 'anthropic/claude',
        postActionVariant: 'high',
        startedAt: 1_700_000_000_000,
      }), { lastAuditResult: null })
      loopsRepo.insert(makeLoopRow({ projectId: PROJECT, loopName: 'loop-running', status: 'running', currentSessionId: 'session-running' }), { lastAuditResult: null })

      const result = await createService().listLoops()
      if ('error' in result) throw new Error(result.error)

      const done = result.loops.find((loop) => loop.name === 'loop-done')
      expect(done).toMatchObject({
        name: 'loop-done',
        status: 'cancelled',
        phase: 'coding',
        iteration: 3,
        maxIterations: 10,
        sessionId: 'session-1',
        restartable: true,
        restartRequiresForce: false,
        executionModel: 'anthropic/claude',
        executionVariant: 'high',
        auditorModel: 'openai/gpt',
        auditorVariant: 'low',
        executionAgent: 'code-loop',
        auditorAgent: 'auditor-loop',
        postActionAgent: 'code-loop',
        postActionModel: 'anthropic/claude',
        postActionVariant: 'high',
      })
      expect(done?.startedAt).toBe(new Date(1_700_000_000_000).toISOString())
      expect(done).not.toHaveProperty('active')
      expect(done).not.toHaveProperty('sections')

      const running = result.loops.find((loop) => loop.name === 'loop-running')
      expect(running).toMatchObject({ restartable: true, restartRequiresForce: true })
      expect((running as Record<string, unknown> | undefined)?.sections).toBeUndefined()
    })

    test('a loop with unset optional fields is JSON-clean after toForgeRpcJson', async () => {
      loopsRepo.insert(makeLoopRow({
        projectId: PROJECT,
        loopName: 'loop-sparse',
        auditorVariant: null,
        executionVariant: null,
        executionAgent: null,
        auditorAgent: null,
        postActionAgent: null,
        postActionModel: null,
        postActionVariant: null,
        completedAt: null,
      }), { lastAuditResult: null })

      const result = await createService().listLoops()
      if ('error' in result) throw new Error(result.error)
      const sparse = result.loops.find((loop) => loop.name === 'loop-sparse')
      expect(Object.hasOwn(sparse ?? {}, 'auditorVariant')).toBe(true)
      expect(sparse?.auditorVariant).toBeUndefined()

      const wire = toForgeRpcJson(result)
      const hasUndefined = (value: unknown): boolean =>
        value === undefined || (typeof value === 'object' && value !== null && Object.values(value).some(hasUndefined))
      expect(hasUndefined(wire)).toBe(false)
      expect(Object.hasOwn(wire.loops.find((loop) => loop.name === 'loop-sparse') ?? {}, 'auditorVariant')).toBe(false)
    })

    test('carries the loop worktree branch through to the loop info', async () => {
      loopsRepo.insert(makeLoopRow({ projectId: PROJECT, loopName: 'loop-branched', status: 'cancelled', worktreeBranch: 'pm-61-export' }), { lastAuditResult: null })
      loopsRepo.insert(makeLoopRow({ projectId: PROJECT, loopName: 'loop-unbranched', status: 'cancelled', worktreeBranch: null }), { lastAuditResult: null })

      const result = await createService().listLoops()
      if ('error' in result) throw new Error(result.error)

      expect(result.loops.find((loop) => loop.name === 'loop-branched')?.branch).toBe('pm-61-export')
      expect(result.loops.find((loop) => loop.name === 'loop-unbranched')?.branch).toBeUndefined()
    })

    test('reports first-prompt and request-key state for a prompted loop', async () => {
      loopsRepo.insert(makeLoopRow({ projectId: PROJECT, loopName: 'loop-prompted', status: 'running', requestKey: 'req-1' }), { lastAuditResult: null })
      loopsRepo.setFirstPromptSentAt(PROJECT, 'loop-prompted', Date.now())

      const result = await createService().listLoops()
      if ('error' in result) throw new Error(result.error)

      expect(result.loops.find((loop) => loop.name === 'loop-prompted')).toMatchObject({
        firstPromptSent: true,
        requestKey: 'req-1',
      })
    })

    test('reconciles an interrupted start before reading loop rows', async () => {
      const startOwner = `${hostname()}:${exitedChildPid()}:dead-token`
      const notify = vi.fn()
      const runtime = buildLoopRuntime(db, { projectId: PROJECT, notify })
      runtime.loopService.setState('loop-interrupted', makeLoopState({
        loopName: 'loop-interrupted',
        sessionId: 'session-interrupted',
        startOwner,
        firstPromptSentAt: undefined,
        worktreeDir: tempDir,
        projectDir: tempDir,
      }))

      const service = createService({
        reconcileInterruptedStarts: () => runtime.loop.reconcileInterruptedStarts(),
      })
      const result = await service.listLoops()
      if ('error' in result) throw new Error(result.error)

      expect(result.loops.find((loop) => loop.name === 'loop-interrupted')).toMatchObject({
        status: 'interrupted',
        restartable: true,
        restartRequiresForce: false,
        firstPromptSent: false,
      })
      expect(notify.mock.calls.some(([reason, name]) => reason === 'settled' && name === 'loop-interrupted')).toBe(true)
    })

    test('reports an error when the repo throws', async () => {
      const throwingRepo = { listAll: () => { throw new Error('database gone') } } as unknown as LoopsRepo
      const result = await createService({ loopsRepo: throwingRepo }).listLoops()
      expect(result).toEqual({ error: 'database gone' })
    })
  })

  describe('listLoopSidebar', () => {
    test('returns the sidebar rows for the project', () => {
      loopsRepo.insert(makeLoopRow({ projectId: PROJECT, loopName: 'loop-running', status: 'running', iteration: 3, startedAt: 200 }), { lastAuditResult: null })
      loopsRepo.insert(makeLoopRow({ projectId: PROJECT, loopName: 'loop-done', status: 'completed', iteration: 3, startedAt: 100 }), { lastAuditResult: null })

      const result = createService().listLoopSidebar(5)
      if ('error' in result) throw new Error(result.error)

      expect(result.loops.map((row) => row.loopName)).toEqual(['loop-running', 'loop-done'])
      expect(result.loops[0]).toEqual({ loopName: 'loop-running', status: 'running', iteration: 3, maxIterations: 10, startedAt: 200, phase: 'coding', phaseStartedAt: 200, currentSectionIndex: 0, totalSections: 1 })
    })
  })

  describe('listWorktrees', () => {
    test('returns an empty dir list when the worktrees root is missing', () => {
      expect(createService().listWorktrees()).toEqual({ root: forgeWorktreesRoot(tempDir), dirs: [] })
    })

    test('lists only directory entries under the worktrees root', () => {
      const root = forgeWorktreesRoot(tempDir)
      mkdirSync(join(root, 'loop-a'), { recursive: true })
      mkdirSync(join(root, 'loop-b'), { recursive: true })
      writeFileSync(join(root, 'notes.txt'), '')

      const result = createService().listWorktrees()
      if ('error' in result) throw new Error(result.error)

      expect(result.root).toBe(root)
      expect(result.dirs.sort()).toEqual([join(root, 'loop-a'), join(root, 'loop-b')].sort())
    })
  })

  describe('getSessionPlan', () => {
    test('returns the stored plan content for the session', () => {
      plansRepo.writeForSession(PROJECT, 'session-plan', '# Plan\n## Phase')

      expect(createService().getSessionPlan('session-plan')).toEqual({ plan: '# Plan\n## Phase' })
    })

    test('returns null for an unknown session', () => {
      plansRepo.writeForSession(PROJECT, 'session-plan', '# Plan')

      expect(createService().getSessionPlan('session-other')).toEqual({ plan: null })
    })

    test('reads another project plan when a projectId is provided', () => {
      plansRepo.writeForSession(PROJECT, 'session-plan', '# Local')
      plansRepo.writeForSession('project-b', 'session-plan', '# Remote')

      const service = createService()
      expect(service.getSessionPlan('session-plan', 'project-b')).toEqual({ plan: '# Remote' })
      expect(service.getSessionPlan('session-plan')).toEqual({ plan: '# Local' })
    })
  })

  describe('restartLoop', () => {
    const request: ForgeLoopRestartInput = {
      loopName: 'loop-1',
      auditorModel: 'openai/gpt',
      auditorVariant: 'high',
    }

    test('two concurrent restarts of different loops both reach the restart dependency', async () => {
      let releaseFirst!: (output: ForgeLoopRestartOutput) => void
      const firstPromise = new Promise<ForgeLoopRestartOutput>((resolve) => { releaseFirst = resolve })
      const restart = vi.fn((input: ForgeLoopRestartInput): Promise<ForgeLoopRestartOutput> =>
        input.loopName === 'loop-1' ? firstPromise : Promise.resolve({ sessionId: 'ses_2' }))
      const service = createService({ restartLoop: restart })

      const first = service.restartLoop({ ...request, loopName: 'loop-1' })
      const second = await service.restartLoop({ ...request, loopName: 'loop-2' })

      expect(second).toEqual({ sessionId: 'ses_2' })
      expect(restart).toHaveBeenCalledTimes(2)

      releaseFirst({ sessionId: 'ses_1' })
      await expect(first).resolves.toEqual({ sessionId: 'ses_1' })
    })

    test('forwards force and expectedStartedAt to the restart dependency', async () => {
      const restart = vi.fn(async (): Promise<ForgeLoopRestartOutput> => ({ sessionId: 'ses_1' }))
      const service = createService({ restartLoop: restart })

      await expect(service.restartLoop({ ...request, force: false, expectedStartedAt: '2026-01-01T00:00:00.000Z' }))
        .resolves.toEqual({ sessionId: 'ses_1' })
      expect(restart).toHaveBeenCalledWith({ ...request, force: false, expectedStartedAt: '2026-01-01T00:00:00.000Z' })
    })

    test('maps a thrown restart failure into an error result', async () => {
      const restart = vi.fn(async () => { throw new Error('dispatch failed') })
      const service = createService({ restartLoop: restart })

      await expect(service.restartLoop(request)).resolves.toEqual({ error: 'dispatch failed' })
    })
  })

  describe('pauseLoop, resumeLoop, and cancelLoop', () => {
    test('forward the loop name to their dependencies', async () => {
      const pause = vi.fn(async () => ({ loopName: 'loop-1', status: 'paused' as const, changed: true }))
      const resume = vi.fn(async () => ({ loopName: 'loop-1', status: 'running' as const, sessionId: 'ses_1', changed: true }))
      const cancel = vi.fn(async () => ({ loopName: 'loop-1', status: 'cancelled' as const, changed: true }))
      const service = createService({ pauseLoop: pause, resumeLoop: resume, cancelLoop: cancel })

      await expect(service.pauseLoop({ loopName: 'loop-1' }))
        .resolves.toEqual({ loopName: 'loop-1', status: 'paused', changed: true })
      await expect(service.resumeLoop({ loopName: 'loop-1' }))
        .resolves.toEqual({ loopName: 'loop-1', status: 'running', sessionId: 'ses_1', changed: true })
      await expect(service.cancelLoop({ loopName: 'loop-1' }))
        .resolves.toEqual({ loopName: 'loop-1', status: 'cancelled', changed: true })
      expect(pause).toHaveBeenCalledWith({ loopName: 'loop-1' })
      expect(resume).toHaveBeenCalledWith({ loopName: 'loop-1' })
      expect(cancel).toHaveBeenCalledWith({ loopName: 'loop-1' })
    })

    test('map thrown pause, resume, and cancel failures into error results', async () => {
      const service = createService({
        pauseLoop: async () => { throw new Error('pause failed') },
        resumeLoop: async () => { throw new Error('resume failed') },
        cancelLoop: async () => { throw new Error('cancel failed') },
      })

      await expect(service.pauseLoop({ loopName: 'loop-1' })).resolves.toEqual({ error: 'pause failed' })
      await expect(service.resumeLoop({ loopName: 'loop-1' })).resolves.toEqual({ error: 'resume failed' })
      await expect(service.cancelLoop({ loopName: 'loop-1' })).resolves.toEqual({ error: 'cancel failed' })
    })

    test('listLoops reports a paused loop with paused status', async () => {
      loopsRepo.insert(makeLoopRow({ projectId: PROJECT, loopName: 'loop-paused', status: 'paused' }), { lastAuditResult: null })

      const result = await createService().listLoops()
      if ('error' in result) throw new Error(result.error)
      expect(result.loops).toHaveLength(1)
      expect(result.loops[0]!.status).toBe('paused')
    })
  })

  describe('getHostSandboxState', () => {
    test('reports config, the project default, preference pair, and running loop sandboxes', () => {
      const desired: SessionSandboxDesiredState = {
        version: 2,
        revision: 'rev-1',
        sessions: { 'session-1': true },
        requestedAt: 1,
      }
      sandboxPreferences.setDesired(PROJECT, desired)
      loopsRepo.insert(makeLoopRow({ projectId: PROJECT, loopName: 'loop-sandboxed', status: 'running', currentSessionId: 'session-loop', sandbox: true }), { lastAuditResult: null })

      const result = createService().getHostSandboxState()
      if ('error' in result) throw new Error(result.error)

      expect(result.configEnabled).toBe(true)
      expect(result.hostSessionsDefault).toBe(true)
      expect(result.desired).toEqual(desired)
      expect(result.applied).toBeNull()
      expect(result.controller).toBeNull()
      expect(result.activeLoopSandboxes).toEqual({ 'session-loop': true })
    })

    test('reports a disabled project default for host sessions', () => {
      const result = createService({ config: { sandbox: { hostSessions: false } } }).getHostSandboxState()
      if ('error' in result) throw new Error(result.error)

      expect(result.configEnabled).toBe(true)
      expect(result.hostSessionsDefault).toBe(false)
    })

    test('omits activeLoopSandboxes when no loop is running and honors a disabled config', () => {
      const result = createService({ config: { sandbox: { enabled: false } } }).getHostSandboxState()
      if ('error' in result) throw new Error(result.error)

      expect(result.configEnabled).toBe(false)
      expect(result.activeLoopSandboxes).toBeUndefined()
    })
  })

  describe('requestHostSandbox', () => {
    test('refuses to write when sandboxing is disabled by config', () => {
      const service = createService({ config: { sandbox: { enabled: false } } })

      expect(service.requestHostSandbox({ sessionId: 'session-1', enabled: true }))
        .toEqual({ error: 'Host sandbox is disabled by config (sandbox.enabled: false)' })
      expect(sandboxPreferences.getDesired(PROJECT)).toBeNull()
    })

    test('writes a fresh desired revision with the per-session preference', () => {
      const result = createService().requestHostSandbox({ sessionId: 'session-1', enabled: true })
      if ('error' in result) throw new Error(result.error)

      expect(typeof result.revision).toBe('string')
      expect(sandboxPreferences.getDesired(PROJECT)).toMatchObject({
        version: 2,
        revision: result.revision,
        sessions: { 'session-1': true },
      })
    })

    test('an enabled change stores the project default, an overrides-only change preserves it, and a later enabled change replaces it', () => {
      const service = createService()
      service.requestHostSandbox({ sessionId: 'session-1', enabled: false })
      expect(sandboxPreferences.getDesired(PROJECT)?.defaultEnabled).toBe(false)

      service.requestHostSandbox({ sessionId: 'session-2', overrides: { resources: { cpus: '8' } } })
      expect(sandboxPreferences.getDesired(PROJECT)?.defaultEnabled).toBe(false)

      service.requestHostSandbox({ sessionId: 'session-3', enabled: true })
      expect(sandboxPreferences.getDesired(PROJECT)?.defaultEnabled).toBe(true)
    })

    test('an overrides-only change leaves an absent project default absent', () => {
      createService().requestHostSandbox({ sessionId: 'session-1', overrides: { resources: { cpus: '8' } } })
      expect(sandboxPreferences.getDesired(PROJECT)).not.toHaveProperty('defaultEnabled')
      expect(sandboxPreferences.getDesired(PROJECT)).not.toHaveProperty('defaultSetAt')
    })

    test('an enabled change stamps the default timestamp and an overrides-only change preserves it', () => {
      vi.useFakeTimers()
      try {
        const service = createService()

        vi.setSystemTime(1_700_000_000_000)
        service.requestHostSandbox({ sessionId: 'session-1', enabled: false })
        expect(sandboxPreferences.getDesired(PROJECT)?.defaultSetAt).toBe(1_700_000_000_000)
        expect(sandboxPreferences.getDesired(PROJECT)?.requestedAt).toBe(1_700_000_000_000)

        vi.setSystemTime(1_700_000_001_000)
        service.requestHostSandbox({ sessionId: 'session-2', overrides: { resources: { cpus: '8' } } })
        expect(sandboxPreferences.getDesired(PROJECT)?.defaultSetAt).toBe(1_700_000_000_000)
        expect(sandboxPreferences.getDesired(PROJECT)?.requestedAt).toBe(1_700_000_001_000)

        vi.setSystemTime(1_700_000_002_000)
        service.requestHostSandbox({ sessionId: 'session-3', enabled: true })
        expect(sandboxPreferences.getDesired(PROJECT)?.defaultSetAt).toBe(1_700_000_002_000)
      } finally {
        vi.useRealTimers()
      }
    })

    test('an overrides-only change on a legacy default backfills defaultSetAt to the previous requestedAt', () => {
      vi.useFakeTimers()
      try {
        vi.setSystemTime(1_700_000_000_000)
        sandboxPreferences.setDesired(PROJECT, {
          version: 2,
          revision: 'rev-legacy',
          sessions: {},
          defaultEnabled: true,
          requestedAt: 1_600_000_000_000,
        })

        createService().requestHostSandbox({ sessionId: 'session-1', overrides: { resources: { cpus: '8' } } })

        expect(sandboxPreferences.getDesired(PROJECT)?.defaultSetAt).toBe(1_600_000_000_000)
        expect(sandboxPreferences.getDesired(PROJECT)?.requestedAt).toBe(1_700_000_000_000)
      } finally {
        vi.useRealTimers()
      }
    })

    test('keeps other sessions entries when one session opts out', () => {
      const service = createService()
      service.requestHostSandbox({ sessionId: 'session-1', enabled: true })
      service.requestHostSandbox({ sessionId: 'session-2', enabled: true })

      service.requestHostSandbox({ sessionId: 'session-1', enabled: false })

      expect(sandboxPreferences.getDesired(PROJECT)).toMatchObject({
        version: 2,
        sessions: { 'session-1': false, 'session-2': true },
      })
    })

    test('an on/off change keeps the saved overrides', () => {
      const service = createService()
      service.requestHostSandbox({ sessionId: 'session-1', enabled: true, overrides: { resources: { cpus: '6' }, allowLan: true } })

      service.requestHostSandbox({ sessionId: 'session-1', enabled: false })

      expect(sandboxPreferences.getDesired(PROJECT)).toMatchObject({
        sessions: { 'session-1': false },
        overrides: { resources: { cpus: '6' }, allowLan: true },
      })
    })

    test('an overrides change keeps the session entries, validates, and {} resets', () => {
      const service = createService()
      service.requestHostSandbox({ sessionId: 'session-a', enabled: true })

      service.requestHostSandbox({ sessionId: 'session-b', overrides: { resources: { cpus: '8', memory: 'lots' } } })
      expect(sandboxPreferences.getDesired(PROJECT)).toMatchObject({
        sessions: { 'session-a': true },
        overrides: { resources: { cpus: '8' } },
      })

      service.requestHostSandbox({ sessionId: 'session-b', overrides: {} })
      expect(sandboxPreferences.getDesired(PROJECT)?.overrides).toBeUndefined()
    })

    test('refuses a request that changes nothing', () => {
      expect(createService().requestHostSandbox({ sessionId: 'session-1' }))
        .toEqual({ error: 'Host sandbox request changes nothing: pass enabled or overrides' })
    })
  })
})
