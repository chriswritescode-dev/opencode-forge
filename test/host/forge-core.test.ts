import { describe, test, expect, beforeEach, afterEach, vi } from 'vitest'
import { mkdirSync, readFileSync, rmSync, existsSync, writeFileSync } from 'fs'
import { join } from 'path'
import { createForgeAgentConfig, createForgeCore, type ForgeCore } from '../../src/host/forge-core'
import type { HostConfig } from '../../src/config'
import type { ForgeTuiEvent } from '../../src/host/forge-rpc'
import {
  closeDatabase,
  createLoopsRepo,
  createPlansRepo,
  createSessionAutoApproveRepo,
  createSessionSandboxPreferencesRepo,
  initializeDatabase,
  SESSION_AUTO_APPROVE_KEY_PREFIX,
  SESSION_AUTO_APPROVE_TTL_MS,
} from '../../src/storage'
import type { LoopRow } from '../../src/storage/repos/loops-repo'
import type { SessionSandboxDesiredState } from '../../src/storage'
import { LOOP_COMPACTION_CONTEXT } from '../../src/hooks/session'
import type { Session } from '../../src/client/port'
import { ForgeClientError } from '../../src/client/port'
import type { AutoApproveDenyRule, PluginConfig } from '../../src/types'
import { resolveSessionAutoApproveFlag } from '../../src/utils/session-auto-approve-flag'
import { DEFAULT_SANDBOX_IMAGE } from '../../src/sandbox/template'
import { createFakeForgeClient, type RecordedCall } from '../helpers/fake-client'

const TEST_ROOT = join('/tmp', `forge-core-test-${Date.now()}`)

describe('createForgeCore', () => {
  let testDir: string
  let core: ForgeCore | null

  beforeEach(() => {
    testDir = join(TEST_ROOT, Math.random().toString(36).slice(2))
    mkdirSync(testDir, { recursive: true })
    core = null
  })

  afterEach(async () => {
    await core?.cleanup()
    core = null
    if (existsSync(testDir)) rmSync(testDir, { recursive: true, force: true })
  })

  async function buildCore(
    config: PluginConfig = {},
    clientOverrides?: Parameters<typeof createFakeForgeClient>[0],
    hostOverrides?: { publishTuiEvent?: (event: ForgeTuiEvent) => void },
  ): Promise<{ core: ForgeCore; calls: RecordedCall[]; adapters: unknown[]; projectId: string }> {
    const projectId = `proj-${Date.now()}-${Math.random().toString(36).slice(2)}`
    const { client, calls } = createFakeForgeClient({
      session: {
        get: async () => ({ id: 'ses_host_1', projectID: projectId, directory: testDir, parentID: null }),
      },
      ...clientOverrides,
    })
    const adapters: unknown[] = []
    core = await createForgeCore(
      {
        dataDir: join(testDir, 'memory'),
        ...config,
        sandbox: { hostSessions: false, ...(config.sandbox ?? {}) },
      },
      {
        directory: testDir,
        projectId,
        projectRoot: testDir,
        client,
        registerWorkspaceAdapter: (adapter) => adapters.push(adapter),
        ...(hostOverrides?.publishTuiEvent ? { publishTuiEvent: hostOverrides.publishTuiEvent } : {}),
      },
    )
    return { core, calls, adapters, projectId }
  }

  function autoApproveExpiresAt(db: ReturnType<typeof initializeDatabase>, projectId: string, sessionId: string): number | null {
    const row = db
      .prepare('SELECT expires_at FROM tui_preferences WHERE project_id = ? AND key = ?')
      .get(projectId, `${SESSION_AUTO_APPROVE_KEY_PREFIX}${sessionId}`) as { expires_at: number } | null
    return row?.expires_at ?? null
  }

  function runningLoopRow(projectId: string, sessionId: string): LoopRow {
    return {
      projectId,
      loopName: 'core-loop',
      status: 'running',
      currentSessionId: sessionId,
      worktree: false,
      worktreeDir: testDir,
      worktreeBranch: null,
      projectDir: testDir,
      maxIterations: 10,
      iteration: 1,
      auditCount: 0,
      errorCount: 0,
      phase: 'coding',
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
      currentSectionIndex: 0,
      totalSections: 0,
      executionVariant: null,
      auditorVariant: null,
      baseCommit: null,
      standbySessionId: null,
    }
  }

  function seedRunningLoop(projectId: string, sessionId: string): void {
    const db = initializeDatabase(join(testDir, 'memory'))
    try {
      createLoopsRepo(db).insert(runningLoopRow(projectId, sessionId), { lastAuditResult: null })
    } finally {
      closeDatabase(db)
    }
  }

  async function settleTuiEvents(): Promise<void> {
    await new Promise((resolve) => setTimeout(resolve, 0))
  }

  function seedHostSandboxDesired(projectId: string, state: SessionSandboxDesiredState): void {
    const db = initializeDatabase(join(testDir, 'memory'))
    try {
      createSessionSandboxPreferencesRepo(db).setDesired(projectId, state)
    } finally {
      closeDatabase(db)
    }
  }

  function readHostSandboxDesired(projectId: string): SessionSandboxDesiredState | null {
    const db = initializeDatabase(join(testDir, 'memory'))
    try {
      return createSessionSandboxPreferencesRepo(db).getDesired(projectId)
    } finally {
      closeDatabase(db)
    }
  }

  function createdSessionInfo(projectId: string, id: string, overrides: Partial<Session> = {}): Session {
    return {
      id,
      slug: id,
      projectID: projectId,
      directory: testDir,
      title: id,
      version: '1',
      time: { created: 1, updated: 1 },
      ...overrides,
    }
  }

  test('registers the forge workspace adapter and writes the sandbox shim', async () => {
    const built = await buildCore()

    expect(built.adapters).toHaveLength(1)
    const shimPath = built.core.shellShimPath
    expect(shimPath).not.toBeNull()
    expect(shimPath !== null && existsSync(shimPath)).toBe(true)
  })

  test('resolveShellSandbox skips session lookups while no loop or host sandbox is active', async () => {
    const binDir = join(testDir, 'bin')
    mkdirSync(binDir, { recursive: true })
    writeFileSync(
      join(binDir, 'msb'),
      `#!/bin/sh\nif [ "$1" = "images" ]; then printf '[{"reference":"${DEFAULT_SANDBOX_IMAGE}"}]\\n'; fi\nexit 0\n`,
      { mode: 0o755 },
    )
    const originalPath = process.env.PATH
    process.env.PATH = originalPath === undefined ? binDir : `${binDir}:${originalPath}`
    try {
      const built = await buildCore({ sandbox: { hostSessions: false } })

      await expect(built.core.resolveShellSandbox('ses_host_1')).resolves.toBeNull()
      expect(built.calls.some((call) => call.method === 'session.get')).toBe(false)
    } finally {
      if (originalPath === undefined) delete process.env.PATH
      else process.env.PATH = originalPath
    }
  })

  test('a deleted session drops its host sandbox preference entry and notifies the TUI', async () => {
    const events: ForgeTuiEvent[] = []
    const built = await buildCore({ sandbox: { hostSessions: false } }, undefined, {
      publishTuiEvent: (event) => events.push(event),
    })

    const seedDb = initializeDatabase(join(testDir, 'memory'))
    try {
      createSessionSandboxPreferencesRepo(seedDb).setDesired(built.projectId, {
        version: 2,
        revision: 'rev-1',
        sessions: { ses_host_1: true, ses_other: false },
        requestedAt: 1,
        overrides: { allowLan: true },
      })
    } finally {
      closeDatabase(seedDb)
    }

    await built.core.onEvent({ event: { type: 'session.deleted', properties: { sessionID: 'ses_host_1' } } })
    await settleTuiEvents()

    const readDb = initializeDatabase(join(testDir, 'memory'))
    try {
      const desired = createSessionSandboxPreferencesRepo(readDb).getDesired(built.projectId)
      expect(desired?.sessions).toEqual({ ses_other: false })
      expect(desired?.overrides).toEqual({ allowLan: true })
      expect(desired?.revision).not.toBe('rev-1')
    } finally {
      closeDatabase(readDb)
    }
    expect(events.filter((event) => event.type === 'hostSandboxChanged').length).toBeGreaterThan(0)
  })

  test('a moved session carries its host sandbox preference entry to the new project', async () => {
    const events: ForgeTuiEvent[] = []
    const built = await buildCore({ sandbox: { hostSessions: false } }, undefined, {
      publishTuiEvent: (event) => events.push(event),
    })
    const otherProjectId = `${built.projectId}-other`

    const seedDb = initializeDatabase(join(testDir, 'memory'))
    try {
      createSessionSandboxPreferencesRepo(seedDb).setDesired(otherProjectId, {
        version: 2,
        revision: 'rev-other',
        sessions: { ses_host_1: false, ses_other: true },
        requestedAt: 1,
      })
    } finally {
      closeDatabase(seedDb)
    }

    await built.core.onEvent({
      event: { type: 'session.moved', properties: { sessionID: 'ses_host_1', projectID: built.projectId } },
    })
    await settleTuiEvents()

    const readDb = initializeDatabase(join(testDir, 'memory'))
    try {
      const preferences = createSessionSandboxPreferencesRepo(readDb)
      expect(preferences.getDesired(built.projectId)?.sessions).toEqual({ ses_host_1: false })
      expect(preferences.getDesired(otherProjectId)?.sessions).toEqual({ ses_other: true })
    } finally {
      closeDatabase(readDb)
    }
    expect(events.filter((event) => event.type === 'hostSandboxChanged').length).toBeGreaterThan(0)
  })

  test('a new top-level session pins a stored default that differs from the config default and notifies the TUI', async () => {
    const events: ForgeTuiEvent[] = []
    const built = await buildCore({ sandbox: { enabled: false, hostSessions: false } }, undefined, {
      publishTuiEvent: (event) => events.push(event),
    })
    seedHostSandboxDesired(built.projectId, {
      version: 2,
      revision: 'rev-seed',
      sessions: {},
      defaultEnabled: true,
      requestedAt: 1,
    })

    await built.core.onEvent({
      event: { type: 'session.created', properties: { info: createdSessionInfo(built.projectId, 'ses_new') } },
    })
    await settleTuiEvents()

    const desired = readHostSandboxDesired(built.projectId)
    expect(desired?.sessions).toEqual({ ses_new: true })
    expect(desired?.defaultEnabled).toBe(true)
    expect(desired?.revision).toBe('rev-seed')
    expect(events.filter((event) => event.type === 'hostSandboxChanged').length).toBeGreaterThan(0)
  })

  test('a new session is not pinned when the stored default matches the config default', async () => {
    const built = await buildCore({ sandbox: { hostSessions: false } })
    seedHostSandboxDesired(built.projectId, {
      version: 2,
      revision: 'rev-seed',
      sessions: {},
      defaultEnabled: false,
      requestedAt: 1,
    })

    await built.core.onEvent({
      event: { type: 'session.created', properties: { info: createdSessionInfo(built.projectId, 'ses_new') } },
    })
    await settleTuiEvents()

    const desired = readHostSandboxDesired(built.projectId)
    expect(desired?.sessions).toEqual({})
    expect(desired?.revision).toBe('rev-seed')
  })

  test('a creation event for a session in another project is not pinned', async () => {
    const built = await buildCore({ sandbox: { hostSessions: false } })
    seedHostSandboxDesired(built.projectId, {
      version: 2,
      revision: 'rev-seed',
      sessions: {},
      defaultEnabled: true,
      requestedAt: 1,
    })

    await built.core.onEvent({
      event: {
        type: 'session.created',
        properties: { info: createdSessionInfo(`${built.projectId}-other`, 'ses_other') },
      },
    })
    await settleTuiEvents()

    const desired = readHostSandboxDesired(built.projectId)
    expect(desired?.sessions).toEqual({})
    expect(desired?.revision).toBe('rev-seed')
  })

  test('a session created with a workspace is not pinned', async () => {
    const built = await buildCore({ sandbox: { hostSessions: false } })
    seedHostSandboxDesired(built.projectId, {
      version: 2,
      revision: 'rev-seed',
      sessions: {},
      defaultEnabled: true,
      requestedAt: 1,
    })

    await built.core.onEvent({
      event: {
        type: 'session.created',
        properties: {
          info: createdSessionInfo(built.projectId, 'ses_workspace', { workspaceID: 'ws-loop' }),
        },
      },
    })
    await settleTuiEvents()

    const desired = readHostSandboxDesired(built.projectId)
    expect(desired?.sessions).toEqual({})
    expect(desired?.revision).toBe('rev-seed')
  })

  test('a child session is not pinned', async () => {
    const built = await buildCore({ sandbox: { hostSessions: false } })
    seedHostSandboxDesired(built.projectId, {
      version: 2,
      revision: 'rev-seed',
      sessions: {},
      defaultEnabled: true,
      requestedAt: 1,
    })

    await built.core.onEvent({
      event: {
        type: 'session.created',
        properties: { info: createdSessionInfo(built.projectId, 'ses_child', { parentID: 'ses_parent' }) },
      },
    })
    await settleTuiEvents()

    const desired = readHostSandboxDesired(built.projectId)
    expect(desired?.sessions).toEqual({})
    expect(desired?.revision).toBe('rev-seed')
  })

  test('a new session is not pinned when no stored default exists', async () => {
    const built = await buildCore({ sandbox: { hostSessions: false } })

    await built.core.onEvent({
      event: { type: 'session.created', properties: { info: createdSessionInfo(built.projectId, 'ses_new') } },
    })
    await settleTuiEvents()

    const desired = readHostSandboxDesired(built.projectId)
    expect(Object.hasOwn(desired?.sessions ?? {}, 'ses_new')).toBe(false)
    expect(desired?.defaultEnabled).toBeUndefined()
  })

  test('a session created in a forge loop worktree is not pinned', async () => {
    const built = await buildCore({ sandbox: { hostSessions: false } })
    seedHostSandboxDesired(built.projectId, {
      version: 2,
      revision: 'rev-seed',
      sessions: {},
      defaultEnabled: true,
      requestedAt: 1,
    })

    await built.core.onEvent({
      event: {
        type: 'session.created',
        properties: {
          info: createdSessionInfo(built.projectId, 'ses_worktree', {
            directory: join(testDir, 'memory', 'worktrees', 'loop-1'),
          }),
        },
      },
    })
    await settleTuiEvents()

    const desired = readHostSandboxDesired(built.projectId)
    expect(desired?.sessions).toEqual({})
    expect(desired?.revision).toBe('rev-seed')
  })

  test('a creation event for a loop session is not pinned', async () => {
    const built = await buildCore({ sandbox: { hostSessions: false } })
    seedHostSandboxDesired(built.projectId, {
      version: 2,
      revision: 'rev-seed',
      sessions: {},
      defaultEnabled: true,
      requestedAt: 1,
    })
    seedRunningLoop(built.projectId, 'ses_loop')

    await built.core.onEvent({
      event: { type: 'session.created', properties: { info: createdSessionInfo(built.projectId, 'ses_loop') } },
    })
    await settleTuiEvents()

    const desired = readHostSandboxDesired(built.projectId)
    expect(desired?.sessions).toEqual({})
    expect(desired?.revision).toBe('rev-seed')
  })

  test('a new session keeps an existing own entry instead of overwriting it with the default', async () => {
    const built = await buildCore({ sandbox: { hostSessions: false } })
    seedHostSandboxDesired(built.projectId, {
      version: 2,
      revision: 'rev-seed',
      sessions: { ses_new: true },
      defaultEnabled: true,
      requestedAt: 1,
    })

    await built.core.onEvent({
      event: { type: 'session.created', properties: { info: createdSessionInfo(built.projectId, 'ses_new') } },
    })
    await settleTuiEvents()

    const desired = readHostSandboxDesired(built.projectId)
    expect(desired?.sessions).toEqual({ ses_new: true })
    expect(desired?.revision).toBe('rev-seed')
  })

  test('a session whose creation event never arrived is pinned to a stored default off on its first sandbox resolution', async () => {
    const defaultSetAt = 1_700_000_000_000
    const originalPath = process.env.PATH
    process.env.PATH = join(testDir, 'no-such-bin')
    try {
      let projectId = ''
      const built = await buildCore(
        { sandbox: { hostSessions: true } },
        {
          session: {
            get: async (input: { sessionID: string }) => createdSessionInfo(projectId, input.sessionID, {
              time: input.sessionID === 'ses_old'
                ? { created: defaultSetAt - 1, updated: defaultSetAt - 1 }
                : { created: defaultSetAt + 1, updated: defaultSetAt + 1 },
            }),
          },
        },
      )
      projectId = built.projectId
      seedHostSandboxDesired(built.projectId, {
        version: 2,
        revision: 'rev-default-off',
        sessions: {},
        defaultEnabled: false,
        defaultSetAt,
        requestedAt: defaultSetAt,
      })

      await expect(built.core.resolveShellSandbox('ses_new')).resolves.toBeNull()
      await expect(built.core.autoApprovesPermissions('ses_new')).resolves.toBe(false)
      expect(readHostSandboxDesired(built.projectId)?.sessions).toEqual({ ses_new: false })

      await expect(built.core.resolveShellSandbox('ses_new')).resolves.toBeNull()

      await expect(built.core.resolveShellSandbox('ses_old')).rejects.toThrow()
      expect(readHostSandboxDesired(built.projectId)?.sessions).toEqual({ ses_new: false })
    } finally {
      if (originalPath === undefined) delete process.env.PATH
      else process.env.PATH = originalPath
    }
  })

  test('an unpinnable session is not re-checked until the stored default changes', async () => {
    const defaultSetAt = 1_700_000_000_000
    const originalPath = process.env.PATH
    process.env.PATH = join(testDir, 'no-such-bin')
    try {
      let projectId = ''
      const built = await buildCore(
        { sandbox: { hostSessions: false } },
        {
          session: {
            get: async (input: { sessionID: string }) => createdSessionInfo(projectId, input.sessionID, {
              time: { created: defaultSetAt - 1, updated: defaultSetAt - 1 },
            }),
          },
        },
      )
      projectId = built.projectId
      seedHostSandboxDesired(built.projectId, {
        version: 2,
        revision: 'rev-default-on',
        sessions: {},
        defaultEnabled: true,
        defaultSetAt,
        requestedAt: defaultSetAt,
      })

      const sessionGetCalls = () => built.calls.filter((call) => call.method === 'session.get').length

      await expect(built.core.resolveShellSandbox('ses_old')).resolves.toBeNull()
      const afterFirstResolution = sessionGetCalls()

      await expect(built.core.autoApprovesPermissions('ses_old')).resolves.toBe(false)
      await expect(built.core.resolveShellSandbox('ses_old')).resolves.toBeNull()
      expect(sessionGetCalls()).toBe(afterFirstResolution)

      seedHostSandboxDesired(built.projectId, {
        version: 2,
        revision: 'rev-default-on-2',
        sessions: {},
        defaultEnabled: true,
        defaultSetAt: defaultSetAt + 1,
        requestedAt: defaultSetAt + 1,
      })

      await expect(built.core.resolveShellSandbox('ses_old')).resolves.toBeNull()
      expect(sessionGetCalls()).toBe(afterFirstResolution + 1)
      expect(readHostSandboxDesired(built.projectId)?.sessions).toEqual({})
    } finally {
      if (originalPath === undefined) delete process.env.PATH
      else process.env.PATH = originalPath
    }
  })

  test('a transient session lookup failure is retried instead of negatively cached', async () => {
    const defaultSetAt = 1_700_000_000_000
    const originalPath = process.env.PATH
    process.env.PATH = join(testDir, 'no-such-bin')
    try {
      let projectId = ''
      let lookups = 0
      const built = await buildCore(
        { sandbox: { hostSessions: false } },
        {
          session: {
            get: async (input: { sessionID: string }) => {
              lookups += 1
              if (lookups === 2) throw new Error('transient lookup failure')
              return createdSessionInfo(projectId, input.sessionID, {
                time: { created: defaultSetAt + 1, updated: defaultSetAt + 1 },
              })
            },
          },
        },
      )
      projectId = built.projectId
      seedHostSandboxDesired(built.projectId, {
        version: 2,
        revision: 'rev-default-on',
        sessions: {},
        defaultEnabled: true,
        defaultSetAt,
        requestedAt: defaultSetAt,
      })

      await expect(built.core.resolveShellSandbox('ses_new')).resolves.toBeNull()
      expect(readHostSandboxDesired(built.projectId)?.sessions).toEqual({})

      await expect(built.core.autoApprovesPermissions('ses_new')).resolves.toBe(false)
      expect(lookups).toBe(4)
      expect(readHostSandboxDesired(built.projectId)?.sessions).toEqual({ ses_new: true })
    } finally {
      if (originalPath === undefined) delete process.env.PATH
      else process.env.PATH = originalPath
    }
  })

  test('a not-found session lookup is negatively cached instead of retried', async () => {
    const defaultSetAt = 1_700_000_000_000
    const originalPath = process.env.PATH
    process.env.PATH = join(testDir, 'no-such-bin')
    try {
      let projectId = ''
      let lookups = 0
      const built = await buildCore(
        { sandbox: { hostSessions: false } },
        {
          session: {
            get: async (input: { sessionID: string }) => {
              lookups += 1
              if (lookups > 1) {
                throw new ForgeClientError({ kind: 'not-found', method: 'session.get', message: 'not found' })
              }
              return createdSessionInfo(projectId, input.sessionID, {
                time: { created: defaultSetAt + 1, updated: defaultSetAt + 1 },
              })
            },
          },
        },
      )
      projectId = built.projectId
      seedHostSandboxDesired(built.projectId, {
        version: 2,
        revision: 'rev-default-on',
        sessions: {},
        defaultEnabled: true,
        defaultSetAt,
        requestedAt: defaultSetAt,
      })

      await expect(built.core.resolveShellSandbox('ses_gone')).resolves.toBeNull()
      const afterFirstResolution = lookups

      await expect(built.core.autoApprovesPermissions('ses_gone')).resolves.toBe(false)
      await expect(built.core.resolveShellSandbox('ses_gone')).resolves.toBeNull()
      expect(lookups).toBe(afterFirstResolution)
      expect(readHostSandboxDesired(built.projectId)?.sessions).toEqual({})
    } finally {
      if (originalPath === undefined) delete process.env.PATH
      else process.env.PATH = originalPath
    }
  })

  test('a subagent of an unpinned session created after the default was set pins its root session off', async () => {
    const defaultSetAt = 1_700_000_000_000
    const originalPath = process.env.PATH
    process.env.PATH = join(testDir, 'no-such-bin')
    try {
      let projectId = ''
      const built = await buildCore(
        { sandbox: { hostSessions: true } },
        {
          session: {
            get: async (input: { sessionID: string }) => {
              const info = createdSessionInfo(projectId, input.sessionID, {
                time: { created: defaultSetAt + 1, updated: defaultSetAt + 1 },
              })
              return input.sessionID === 'ses_child' ? { ...info, parentID: 'ses_root' } : info
            },
          },
        },
      )
      projectId = built.projectId
      seedHostSandboxDesired(built.projectId, {
        version: 2,
        revision: 'rev-default-off',
        sessions: {},
        defaultEnabled: false,
        defaultSetAt,
        requestedAt: defaultSetAt,
      })

      await expect(built.core.resolveShellSandbox('ses_child')).resolves.toBeNull()

      expect(readHostSandboxDesired(built.projectId)?.sessions).toEqual({ ses_root: false })
    } finally {
      if (originalPath === undefined) delete process.env.PATH
      else process.env.PATH = originalPath
    }
  })

  test('turning the host sandbox on through the TUI stops resolveShellSandbox from short-circuiting as idle', async () => {
    const originalPath = process.env.PATH
    process.env.PATH = join(testDir, 'no-such-bin')
    try {
      const built = await buildCore({ sandbox: { hostSessions: false } })
      await expect(built.core.resolveShellSandbox('ses_host_1')).resolves.toBeNull()

      const result = built.core.tui.requestHostSandbox({ sessionId: 'ses_host_1', enabled: true })
      expect('revision' in result).toBe(true)

      await expect(built.core.resolveShellSandbox('ses_host_1')).rejects.toThrow()
    } finally {
      if (originalPath === undefined) delete process.env.PATH
      else process.env.PATH = originalPath
    }
  })

  test('autoApprovesPermissions honors the per-session auto-approve flag', async () => {
    const built = await buildCore()

    const db = initializeDatabase(join(testDir, 'memory'))
    try {
      createSessionAutoApproveRepo(db).enable(built.projectId, 'ses_host_1', Date.now())
    } finally {
      closeDatabase(db)
    }

    await expect(built.core.autoApprovesPermissions('ses_host_1')).resolves.toBe(true)
    await expect(built.core.autoApprovesPermissions('ses_other')).resolves.toBe(false)
  })

  test('getSessionAutoApproveState reports own, inherited, and disabled states', async () => {
    const built = await buildCore({}, {
      session: {
        get: async (input: { sessionID: string }) => ({
          id: input.sessionID,
          projectID: 'proj-parented',
          directory: testDir,
          parentID: input.sessionID === 'ses_child' ? 'ses_parent' : null,
        }),
      },
    })

    await expect(built.core.getSessionAutoApproveState('ses_host_1')).resolves.toEqual({ enabled: false, inherited: false })

    const db = initializeDatabase(join(testDir, 'memory'))
    try {
      createSessionAutoApproveRepo(db).enable(built.projectId, 'ses_parent', Date.now())
    } finally {
      closeDatabase(db)
    }

    await expect(built.core.getSessionAutoApproveState('ses_parent')).resolves.toEqual({
      enabled: true,
      ownerSessionId: 'ses_parent',
      inherited: false,
    })
    await expect(built.core.getSessionAutoApproveState('ses_child')).resolves.toEqual({
      enabled: true,
      ownerSessionId: 'ses_parent',
      inherited: true,
    })
  })

  test('setSessionAutoApprove enables and disables a session flag', async () => {
    const built = await buildCore()

    await expect(built.core.setSessionAutoApprove('ses_host_1', true)).resolves.toEqual({
      enabled: true,
      ownerSessionId: 'ses_host_1',
      inherited: false,
    })
    await expect(built.core.autoApprovesPermissions('ses_host_1')).resolves.toBe(true)

    await expect(built.core.setSessionAutoApprove('ses_host_1', false)).resolves.toEqual({ enabled: false, inherited: false })
    await expect(built.core.autoApprovesPermissions('ses_host_1')).resolves.toBe(false)
  })

  test('setSessionAutoApprove refuses to toggle an inherited flag', async () => {
    const built = await buildCore({}, {
      session: {
        get: async (input: { sessionID: string }) => ({
          id: input.sessionID,
          projectID: 'proj-parented',
          directory: testDir,
          parentID: input.sessionID === 'ses_child' ? 'ses_parent' : null,
        }),
      },
    })

    const db = initializeDatabase(join(testDir, 'memory'))
    try {
      createSessionAutoApproveRepo(db).enable(built.projectId, 'ses_parent', Date.now())
    } finally {
      closeDatabase(db)
    }

    await expect(built.core.setSessionAutoApprove('ses_child', true)).resolves.toEqual({
      error: 'Auto-approve is inherited from parent session ses_parent; toggle it there',
    })
    await expect(built.core.setSessionAutoApprove('ses_child', false)).resolves.toEqual({
      error: 'Auto-approve is inherited from parent session ses_parent; toggle it there',
    })
  })

  test('setSessionAutoApprove refuses to enable inside an active loop', async () => {
    const built = await buildCore()

    const db = initializeDatabase(join(testDir, 'memory'))
    try {
      createLoopsRepo(db).insert(runningLoopRow(built.projectId, 'ses_host_1'), { lastAuditResult: null })
    } finally {
      closeDatabase(db)
    }

    await expect(built.core.setSessionAutoApprove('ses_host_1', true)).resolves.toEqual({
      error: 'Loop sessions already auto-approve everything not denied',
    })
  })

  test('emits autoApproveChanged when a session flag changes', async () => {
    const events: ForgeTuiEvent[] = []
    const built = await buildCore({}, undefined, { publishTuiEvent: (event) => events.push(event) })

    await expect(built.core.setSessionAutoApprove('ses_host_1', true)).resolves.toEqual({
      enabled: true,
      ownerSessionId: 'ses_host_1',
      inherited: false,
    })
    expect(events.filter((event) => event.type === 'autoApproveChanged'))
      .toEqual([{ type: 'autoApproveChanged', projectId: built.projectId, sessionId: 'ses_host_1' }])

    events.length = 0
    await expect(built.core.setSessionAutoApprove('ses_host_1', false)).resolves.toEqual({ enabled: false, inherited: false })
    expect(events.filter((event) => event.type === 'autoApproveChanged'))
      .toEqual([{ type: 'autoApproveChanged', projectId: built.projectId, sessionId: 'ses_host_1' }])
  })

  test('emits hostSandboxChanged when the desired host sandbox revision is written', async () => {
    const events: ForgeTuiEvent[] = []
    const originalPath = process.env.PATH
    process.env.PATH = join(testDir, 'no-such-bin')
    try {
      const built = await buildCore({}, undefined, { publishTuiEvent: (event) => events.push(event) })

      const result = built.core.tui.requestHostSandbox({ sessionId: 'ses_host_1', enabled: true })
      expect('revision' in result).toBe(true)
      expect(events.filter((event) => event.type === 'hostSandboxChanged').at(-1))
        .toEqual({ type: 'hostSandboxChanged', projectId: built.projectId })

      await expect(built.core.resolveShellSandbox('ses_host_1')).rejects.toThrow()
    } finally {
      if (originalPath === undefined) delete process.env.PATH
      else process.env.PATH = originalPath
    }
  })

  test('emits a coalesced loopsChanged for the restart and its first prompt', async () => {
    const events: ForgeTuiEvent[] = []
    const built = await buildCore({ sandbox: { enabled: false } }, undefined, { publishTuiEvent: (event) => events.push(event) })

    const db = initializeDatabase(join(testDir, 'memory'))
    try {
      createLoopsRepo(db).insert({
        ...runningLoopRow(built.projectId, 'ses_loop_1'),
        status: 'stalled',
        terminationReason: 'stall_timeout',
      }, { lastAuditResult: null })
    } finally {
      closeDatabase(db)
    }

    const restarted = await built.core.tui.restartLoop({
      loopName: 'core-loop',
      auditorModel: 'prov/aud',
      auditorVariant: '',
    })
    expect('sessionId' in restarted).toBe(true)

    await new Promise((resolve) => setTimeout(resolve, 0))
    expect(events.filter((event) => event.type === 'loopsChanged')).toEqual([
      { type: 'loopsChanged', projectId: built.projectId },
      { type: 'loopsChanged', projectId: built.projectId },
    ])
  })

  test('tui restartLoop forwards explicit auditorFallbackModels to the loop row', async () => {
    const built = await buildCore({ sandbox: { enabled: false } })

    const db = initializeDatabase(join(testDir, 'memory'))
    try {
      createLoopsRepo(db).insert({
        ...runningLoopRow(built.projectId, 'ses_loop_1'),
        status: 'stalled',
        terminationReason: 'stall_timeout',
        auditorModel: 'prov/aud',
        auditorVariant: 'high',
        auditorFallbackModels: ['prov/old-fb'],
      }, { lastAuditResult: null })
    } finally {
      closeDatabase(db)
    }

    const restarted = await built.core.tui.restartLoop({
      loopName: 'core-loop',
      auditorModel: 'prov/aud',
      auditorVariant: 'high',
      auditorFallbackModels: [],
    })
    expect('sessionId' in restarted).toBe(true)

    const verifyDb = initializeDatabase(join(testDir, 'memory'))
    try {
      expect(createLoopsRepo(verifyDb).get(built.projectId, 'core-loop')!.auditorFallbackModels).toEqual([])
    } finally {
      closeDatabase(verifyDb)
    }
  })

  test('tui cancelLoop cancels an exact loop without removing its worktree and reports retries', async () => {
    const worktreeDir = join(testDir, 'cancel-worktree')
    mkdirSync(worktreeDir, { recursive: true })
    const marker = join(worktreeDir, 'keep.txt')
    writeFileSync(marker, 'keep')
    const built = await buildCore({ sandbox: { enabled: false }, loop: { cleanupWorktree: true } })

    const db = initializeDatabase(join(testDir, 'memory'))
    try {
      createLoopsRepo(db).insert({
        ...runningLoopRow(built.projectId, 'ses_loop_1'),
        loopName: 'cancel-rpc-loop',
        worktree: true,
        worktreeDir,
      }, { lastAuditResult: null })
    } finally {
      closeDatabase(db)
    }

    await expect(built.core.tui.cancelLoop({ loopName: 'cancel-rpc' }))
      .resolves.toEqual({ error: 'No loop named "cancel-rpc".' })
    await expect(built.core.tui.cancelLoop({ loopName: 'cancel-rpc-loop' })).resolves.toEqual({
      loopName: 'cancel-rpc-loop',
      status: 'cancelled',
      changed: true,
    })
    expect(existsSync(marker)).toBe(true)

    const verifyDb = initializeDatabase(join(testDir, 'memory'))
    try {
      expect(createLoopsRepo(verifyDb).get(built.projectId, 'cancel-rpc-loop')!.status).toBe('cancelled')
    } finally {
      closeDatabase(verifyDb)
    }

    await expect(built.core.tui.cancelLoop({ loopName: 'cancel-rpc-loop' })).resolves.toEqual({
      loopName: 'cancel-rpc-loop',
      status: 'cancelled',
      changed: false,
    })
  })

  test('emits one coalesced loopsChanged when a review finding is written inside a loop', async () => {
    const events: ForgeTuiEvent[] = []
    const built = await buildCore({ sandbox: { enabled: false } }, undefined, { publishTuiEvent: (event) => events.push(event) })
    seedRunningLoop(built.projectId, 'ses_host_1')

    const result = await built.core.tools['review-write'].execute(
      { file: 'src/core.ts', line: 7, severity: 'bug', description: 'A bug' },
      { sessionID: 'ses_host_1', directory: testDir } as any,
    )
    expect(result).toContain('Stored review finding')

    await settleTuiEvents()
    expect(events.filter((event) => event.type === 'loopsChanged')).toEqual([
      { type: 'loopsChanged', projectId: built.projectId },
    ])
  })

  test('emits one coalesced plansChanged when a session plan is written', async () => {
    const events: ForgeTuiEvent[] = []
    const built = await buildCore({ sandbox: { enabled: false } }, undefined, { publishTuiEvent: (event) => events.push(event) })

    const result = await built.core.tools['plan-write'].execute(
      { content: '# Plan\n\n## Phase 1: Build\n\nDo the work.' },
      { sessionID: 'ses_host_1', directory: testDir } as any,
    )
    expect(result).not.toContain('plan-write failed')

    await settleTuiEvents()
    expect(events.filter((event) => event.type === 'plansChanged')).toEqual([
      { type: 'plansChanged', projectId: built.projectId },
    ])
  })

  test('emits plansChanged when the dashboard deletes a plan', async () => {
    const events: ForgeTuiEvent[] = []
    const built = await buildCore({ sandbox: { enabled: false } }, undefined, { publishTuiEvent: (event) => events.push(event) })
    const db = initializeDatabase(join(testDir, 'memory'))
    try {
      createPlansRepo(db).writeForSession(built.projectId, 'ses_plan', '# Plan')
    } finally {
      closeDatabase(db)
    }

    expect(built.core.dashboard.deletePlan(built.projectId, 'ses_plan')).toEqual({ deleted: true })
    await settleTuiEvents()
    expect(events.filter((event) => event.type === 'plansChanged')).toEqual([
      { type: 'plansChanged', projectId: built.projectId },
    ])

    expect(built.core.dashboard.deletePlan(built.projectId, 'ses_plan')).toEqual({ error: 'Plan not found' })
    await settleTuiEvents()
    expect(events.filter((event) => event.type === 'plansChanged')).toEqual([
      { type: 'plansChanged', projectId: built.projectId },
      { type: 'plansChanged', projectId: built.projectId },
    ])
  })

  test('publishes plansChanged for the project the deleted plan belongs to', async () => {
    const events: ForgeTuiEvent[] = []
    const built = await buildCore({ sandbox: { enabled: false } }, undefined, { publishTuiEvent: (event) => events.push(event) })
    const otherProjectId = 'other-project'
    const db = initializeDatabase(join(testDir, 'memory'))
    try {
      createPlansRepo(db).writeForSession(otherProjectId, 'ses_other_plan', '# Plan')
    } finally {
      closeDatabase(db)
    }

    expect(built.core.dashboard.deletePlan(otherProjectId, 'ses_other_plan')).toEqual({ deleted: true })
    await settleTuiEvents()
    expect(events.filter((event) => event.type === 'plansChanged')).toEqual([
      { type: 'plansChanged', projectId: otherProjectId },
    ])
  })

  test('coalesces plansChanged per project when plans for different projects change', async () => {
    const events: ForgeTuiEvent[] = []
    const built = await buildCore({ sandbox: { enabled: false } }, undefined, { publishTuiEvent: (event) => events.push(event) })
    const otherProjectId = 'other-project'
    const db = initializeDatabase(join(testDir, 'memory'))
    try {
      const plansRepo = createPlansRepo(db)
      plansRepo.writeForSession(built.projectId, 'ses_own_plan', '# Plan')
      plansRepo.writeForSession(otherProjectId, 'ses_other_plan', '# Plan')
    } finally {
      closeDatabase(db)
    }

    expect(built.core.dashboard.deletePlan(built.projectId, 'ses_own_plan')).toEqual({ deleted: true })
    expect(built.core.dashboard.deletePlan(otherProjectId, 'ses_other_plan')).toEqual({ deleted: true })
    await settleTuiEvents()
    expect(events.filter((event) => event.type === 'plansChanged')).toEqual([
      { type: 'plansChanged', projectId: built.projectId },
      { type: 'plansChanged', projectId: otherProjectId },
    ])
  })

  test('throttles the flag TTL touch to once an hour per session', async () => {
    const built = await buildCore()
    const db = initializeDatabase(join(testDir, 'memory'))
    const nowSpy = vi.spyOn(Date, 'now')
    try {
      const base = 1_000_000
      nowSpy.mockReturnValue(base)
      createSessionAutoApproveRepo(db).enable(built.projectId, 'ses_host_1', base)
      expect(autoApproveExpiresAt(db, built.projectId, 'ses_host_1')).toBe(base + SESSION_AUTO_APPROVE_TTL_MS)

      nowSpy.mockReturnValue(base + 1000)
      await built.core.chatMessage({ sessionID: 'ses_host_1' }, { message: {}, parts: [{ type: 'text', text: 'one' }] })
      const afterFirstTouch = autoApproveExpiresAt(db, built.projectId, 'ses_host_1')
      expect(afterFirstTouch).toBe(base + 1000 + SESSION_AUTO_APPROVE_TTL_MS)

      nowSpy.mockReturnValue(base + 2000)
      await built.core.chatMessage({ sessionID: 'ses_host_1' }, { message: {}, parts: [{ type: 'text', text: 'two' }] })
      expect(autoApproveExpiresAt(db, built.projectId, 'ses_host_1')).toBe(afterFirstTouch)
    } finally {
      nowSpy.mockRestore()
      closeDatabase(db)
    }
  })

  test('logs and toasts invalid autoApprove.deny entries without throwing', async () => {
    const logFile = join(testDir, 'forge.log')
    const built = await buildCore({
      logging: { enabled: true, file: logFile },
      autoApprove: { deny: [{ action: 'shell' }, 'nope'] as unknown as AutoApproveDenyRule[] },
    })

    expect(built.core.autoApproveDenyRules).toEqual([])
    const log = readFileSync(logFile, 'utf-8')
    expect(log).toContain('autoApprove.deny entry 0 is ignored')
    expect(log).toContain('autoApprove.deny entry 1 is ignored')
    expect(
      built.calls.some((call) => call.method === 'toast' && (call.params as { title?: string }).title === 'Forge auto-approve config'),
    ).toBe(true)
  })

  test('ignores a non-array autoApprove.deny without throwing', async () => {
    const built = await buildCore({ autoApprove: { deny: 'nope' as unknown as AutoApproveDenyRule[] } })

    expect(built.core.autoApproveDenyRules).toEqual([])
  })

  test('defaults sandbox mode deny rules to empty lists', async () => {
    const built = await buildCore()

    expect(built.core.sandboxModeDenyRules).toEqual({ sandboxed: [], host: [] })
  })

  test('parses sandbox mode deny lists and warns about invalid entries', async () => {
    const logFile = join(testDir, 'forge.log')
    const built = await buildCore({
      logging: { enabled: true, file: logFile },
      sandbox: {
        hostSessions: false,
        permissions: {
          sandboxed: {
            deny: [
              { action: 'shell', resource: 'git push *' },
              { action: 'shell' },
            ] as unknown as AutoApproveDenyRule[],
          },
          host: { deny: [{ action: 'shell', resource: 'rm -rf *' }] },
        },
      },
    })

    expect(built.core.sandboxModeDenyRules).toEqual({
      sandboxed: [{ action: 'shell', resource: 'git push *' }],
      host: [{ action: 'shell', resource: 'rm -rf *' }],
    })
    const log = readFileSync(logFile, 'utf-8')
    expect(log).toContain('sandbox.permissions.sandboxed.deny entry 1 is ignored')
    expect(
      built.calls.some(
        (call) =>
          call.method === 'toast' &&
          (call.params as { title?: string }).title === 'Forge sandbox permissions config',
      ),
    ).toBe(true)
  })

  test('loopDefaults reports the configured max iterations and resolved sandbox resources', async () => {
    const built = await buildCore({
      loop: { defaultMaxIterations: 7 },
      sandbox: { resources: { memory: '2g' }, network: { allowLan: true } },
    })

    expect(built.core.loopDefaults()).toEqual({
      maxIterations: 7,
      sandbox: {
        available: true,
        resources: { memory: '2g', cpus: '4', dockerDisk: '16g', cacheDisk: '16g' },
        allowLan: true,
      },
      agents: { execution: 'lead-loop', auditor: 'auditor-loop', postAction: 'code-loop' },
    })
  })

  test('loopMinionModel reports the active loop execution model and variant', async () => {
    const built = await buildCore({ executionModel: 'prov/config', executionVariant: 'low' })
    const db = initializeDatabase(join(testDir, 'memory'))
    try {
      createLoopsRepo(db).insert({
        ...runningLoopRow(built.projectId, 'ses_host_1'),
        executionModel: 'prov/loop',
        executionVariant: 'high',
      }, { lastAuditResult: null })
    } finally {
      closeDatabase(db)
    }

    await expect(built.core.loopMinionModel('ses_host_1')).resolves.toBe('prov/loop#high')
  })

  test('loopMinionModel at index 0 keeps the primary model including an embedded variant', async () => {
    const built = await buildCore({ executionModel: 'prov/config', executionVariant: 'low' })
    const db = initializeDatabase(join(testDir, 'memory'))
    try {
      createLoopsRepo(db).insert({
        ...runningLoopRow(built.projectId, 'ses_host_1'),
        executionModel: 'prov/loop#low',
        executionVariant: 'high',
        executionFallbackModels: ['prov/fb'],
        executionFallbackIndex: 0,
      }, { lastAuditResult: null })
    } finally {
      closeDatabase(db)
    }

    await expect(built.core.loopMinionModel('ses_host_1')).resolves.toBe('prov/loop#low')
  })

  test('loopMinionModel uses the fallback entry at executionFallbackIndex', async () => {
    const built = await buildCore({ executionModel: 'prov/config' })
    const db = initializeDatabase(join(testDir, 'memory'))
    try {
      const repo = createLoopsRepo(db)
      repo.insert({
        ...runningLoopRow(built.projectId, 'ses_host_1'),
        executionModel: 'prov/loop',
        executionVariant: 'high',
        executionFallbackModels: ['prov/fb', { model: 'prov/fb2', variant: 'max' }],
        executionFallbackIndex: 0,
      }, { lastAuditResult: null })
      repo.advanceExecutionFallbackIndex(built.projectId, 'core-loop', 0, 1)
    } finally {
      closeDatabase(db)
    }

    await expect(built.core.loopMinionModel('ses_host_1')).resolves.toBe('prov/fb')

    const db2 = initializeDatabase(join(testDir, 'memory'))
    try {
      createLoopsRepo(db2).advanceExecutionFallbackIndex(built.projectId, 'core-loop', 1, 2)
    } finally {
      closeDatabase(db2)
    }

    await expect(built.core.loopMinionModel('ses_host_1')).resolves.toBe('prov/fb2#max')
  })

  test('compacting adds loop continuation guidance for a coding lead session', async () => {
    const built = await buildCore()
    seedRunningLoop(built.projectId, 'ses_host_1')
    const output = { context: [] as string[] }

    await built.core.compacting({ sessionID: 'ses_host_1' }, output)

    expect(output.context).toEqual([LOOP_COMPACTION_CONTEXT])
  })

  test('compacting adds no loop continuation guidance for a non-loop session', async () => {
    const built = await buildCore()
    const output = { context: [] as string[] }

    await built.core.compacting({ sessionID: 'ses_host_1' }, output)

    expect(output.context).toEqual([])
  })

  test('loopDefaults reports resolved loop agents and configured models', async () => {
    const built = await buildCore({
      executionModel: 'prov/exec',
      executionVariant: 'high',
      auditorModel: 'prov/aud',
      auditorVariant: 'max',
      loop: {
        executionAgent: 'custom-coder',
        auditorAgent: 'custom-auditor',
        postAction: { agent: 'custom-post', model: 'prov/post', variant: 'fast' },
      },
    })

    expect(built.core.loopDefaults()).toMatchObject({
      agents: { execution: 'custom-coder', auditor: 'custom-auditor', postAction: 'custom-post' },
      models: {
        execution: 'prov/exec',
        executionVariant: 'high',
        auditor: 'prov/aud',
        auditorVariant: 'max',
        postAction: 'prov/post',
        postActionVariant: 'fast',
      },
    })
  })

  test('loopDefaults hides sandbox rows when the sandbox is disabled', async () => {
    const built = await buildCore({ sandbox: { enabled: false } })

    expect(built.core.loopDefaults()).toEqual({
      maxIterations: 0,
      sandbox: {
        available: false,
        resources: { memory: '8g', cpus: '4', dockerDisk: '16g', cacheDisk: '16g' },
        allowLan: false,
      },
      agents: { execution: 'lead-loop', auditor: 'auditor-loop', postAction: 'code-loop' },
    })
  })
})

describe('createForgeAgentConfig minion model', () => {
  type MinionAgentConfig = { model?: string; variant?: string }

  async function minionHostConfig(config: Parameters<typeof createForgeAgentConfig>[0]): Promise<MinionAgentConfig> {
    const { applyConfig } = createForgeAgentConfig(config)
    const hostConfig: HostConfig = {}
    await applyConfig(hostConfig)
    return (hostConfig.agent as Record<string, MinionAgentConfig>).minion
  }

  test('inherits the execution model and variant when no minion model is configured', async () => {
    const { agents } = createForgeAgentConfig({ executionModel: 'prov/exec', executionVariant: 'high' })

    expect(agents.minion.defaultModel).toBe('prov/exec')
    expect(agents.minion.variant).toBe('high')
    await expect(minionHostConfig({ executionModel: 'prov/exec', executionVariant: 'high' })).resolves.toMatchObject({
      model: 'prov/exec',
      variant: 'high',
    })
  })

  test('decouples the minion from the execution model without inheriting the execution variant', async () => {
    const config = {
      executionModel: 'prov/exec',
      executionVariant: 'high',
      agents: { minion: { model: 'prov/minion' } },
    }
    const { agents } = createForgeAgentConfig(config)

    expect(agents.minion.defaultModel).toBe('prov/minion')
    expect(agents.minion.variant).toBeUndefined()
    await expect(minionHostConfig(config)).resolves.toMatchObject({ model: 'prov/minion' })
    await expect(minionHostConfig(config)).resolves.not.toHaveProperty('variant')
  })

  test('clears the inherited execution variant with an empty minion variant', async () => {
    const config = {
      executionModel: 'prov/exec',
      executionVariant: 'high',
      agents: { minion: { variant: '' } },
    }
    const { agents } = createForgeAgentConfig(config)

    expect(agents.minion.defaultModel).toBe('prov/exec')
    expect(agents.minion.variant).toBeUndefined()
    await expect(minionHostConfig(config)).resolves.not.toHaveProperty('variant')
  })

  test('clears the inherited model with an empty minion model', async () => {
    const config = {
      executionModel: 'prov/exec',
      executionVariant: 'high',
      agents: { minion: { model: '' } },
    }
    const { agents } = createForgeAgentConfig(config)

    expect(agents.minion.defaultModel).toBeUndefined()
    expect(agents.minion.variant).toBeUndefined()
    await expect(minionHostConfig(config)).resolves.toMatchObject({ model: '' })
  })
})

describe('resolveSessionAutoApproveFlag', () => {
  const enabledSet = (ids: string[]) => (sessionID: string) => ids.includes(sessionID)
  const parents = (map: Record<string, string | null>) => async (sessionID: string) => map[sessionID] ?? null

  test('returns true when the flag is enabled for the session itself', async () => {
    const result = await resolveSessionAutoApproveFlag({
      sessionID: 'a',
      isEnabled: enabledSet(['a']),
      getParentId: parents({}),
      isInActiveLoop: async () => false,
    })

    expect(result).toEqual({ enabled: true, flagOwnerId: 'a' })
  })

  test('returns true when the flag is enabled for an ancestor', async () => {
    const result = await resolveSessionAutoApproveFlag({
      sessionID: 'c',
      isEnabled: enabledSet(['a']),
      getParentId: parents({ c: 'b', b: 'a' }),
      isInActiveLoop: async () => false,
    })

    expect(result).toEqual({ enabled: true, flagOwnerId: 'a' })
  })

  test('returns false inside an active loop even when the flag is enabled', async () => {
    const result = await resolveSessionAutoApproveFlag({
      sessionID: 'a',
      isEnabled: enabledSet(['a']),
      getParentId: parents({}),
      isInActiveLoop: async () => true,
    })

    expect(result).toEqual({ enabled: false })
  })

  test('fails closed when a parent lookup throws', async () => {
    const error = new Error('lookup failed')
    const result = await resolveSessionAutoApproveFlag({
      sessionID: 'a',
      isEnabled: enabledSet([]),
      getParentId: async () => {
        throw error
      },
      isInActiveLoop: async () => false,
    })

    expect(result).toEqual({ enabled: false, error })
  })

  test('stops on a cycle instead of looping forever', async () => {
    const result = await resolveSessionAutoApproveFlag({
      sessionID: 'a',
      isEnabled: enabledSet([]),
      getParentId: parents({ a: 'b', b: 'a' }),
      isInActiveLoop: async () => false,
    })

    expect(result).toEqual({ enabled: false })
  })

  test('returns false when nothing is enabled', async () => {
    const result = await resolveSessionAutoApproveFlag({
      sessionID: 'a',
      isEnabled: enabledSet([]),
      getParentId: parents({ a: 'b', b: null }),
      isInActiveLoop: async () => false,
    })

    expect(result).toEqual({ enabled: false })
  })

  test('checks the flag before the active-loop rule', async () => {
    let loopChecked = false
    const result = await resolveSessionAutoApproveFlag({
      sessionID: 'a',
      isEnabled: enabledSet([]),
      getParentId: parents({}),
      isInActiveLoop: async () => {
        loopChecked = true
        return true
      },
    })

    expect(result).toEqual({ enabled: false })
    expect(loopChecked).toBe(false)
  })

  test('walks up to the shared ancestor depth and stops beyond it', async () => {
    const chain: Record<string, string | null> = {}
    for (let i = 0; i < 12; i++) chain[`s${i}`] = `s${i + 1}`
    chain['s12'] = null

    const atDepth = await resolveSessionAutoApproveFlag({
      sessionID: 's0',
      isEnabled: enabledSet(['s10']),
      getParentId: parents(chain),
      isInActiveLoop: async () => false,
    })
    expect(atDepth).toEqual({ enabled: true, flagOwnerId: 's10' })

    const beyondDepth = await resolveSessionAutoApproveFlag({
      sessionID: 's0',
      isEnabled: enabledSet(['s11']),
      getParentId: parents(chain),
      isInActiveLoop: async () => false,
    })
    expect(beyondDepth).toEqual({ enabled: false })
  })
})
