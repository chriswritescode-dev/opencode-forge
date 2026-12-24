import { describe, test, expect, vi, beforeEach } from 'vitest'
import { buildLoopPermissionRuleset, buildAuditSessionPermissionRuleset, buildPermissionRulesetForPhase, buildPostActionPermissionRuleset, parseLoopPermissionRules } from '../src/constants/loop'
import { createLoopPermissionPatcher, __resetLoopPermissionCache } from '../src/hooks/loop-permission'
import { createAuditSession } from '../src/utils/audit-session'
import { createLoopSessionWithWorkspace } from '../src/utils/loop-session'
import { createFakeForgeClient } from './helpers/fake-client'
import { createMockLogger } from './helpers/logger'

beforeEach(() => {
  __resetLoopPermissionCache()
})

describe('buildLoopPermissionRuleset', () => {
  test('loop ruleset: allow-all first, then code-agent denies, then operational denies last', () => {
    const rules = buildLoopPermissionRuleset()
    expect(rules).toEqual([
      { permission: '*',                  pattern: '*', action: 'allow' },
      { permission: 'review-write',       pattern: '*', action: 'deny' },
      { permission: 'review-delete',      pattern: '*', action: 'deny' },
      { permission: 'plan-write',         pattern: '*', action: 'deny' },
      { permission: 'plan-edit',          pattern: '*', action: 'deny' },
      { permission: 'execute-plan',       pattern: '*', action: 'deny' },
      { permission: 'question',           pattern: '*', action: 'deny' },
      { permission: 'loop-cancel',        pattern: '*', action: 'deny' },
      { permission: 'loop-status',        pattern: '*', action: 'deny' },
      { permission: 'loop-complete',      pattern: '*', action: 'deny' },
    ])
  })

  test('emits no sh or bash rules (native bash is covered by the blanket allow)', () => {
    const rules = buildLoopPermissionRuleset()
    expect(rules.some((r) => r.permission === 'sh' || r.permission === 'bash')).toBe(false)
  })

  test('EMITS session-level denies for code-agent tool exclusions (auditor now runs in separate session)', () => {
    const required = ['review-write', 'review-delete', 'plan-write', 'plan-edit', 'execute-plan', 'question']
    const rules = buildLoopPermissionRuleset()
    for (const tool of required) {
      expect(rules.find((r) => r.permission === tool && r.action === 'deny')).toBeDefined()
    }
  })

  test('emits no external_directory rules, so external directories fall under the blanket allow', () => {
    const rules = buildLoopPermissionRuleset()
    expect(rules.some((r) => r.permission === 'external_directory')).toBe(false)
  })
})

describe('buildAuditSessionPermissionRuleset', () => {
  test('audit session ruleset: allow-all, mutation denies', () => {
    const rules = buildAuditSessionPermissionRuleset()
    expect(rules[0]).toEqual({ permission: '*', pattern: '*', action: 'allow' })

    // Mutation denies
    expect(rules.some(r => r.permission === 'edit' && r.pattern === '*' && r.action === 'deny')).toBe(true)
    expect(rules.some(r => r.permission === 'write' && r.pattern === '*' && r.action === 'deny')).toBe(true)

    // No shell-specific rules: native bash is covered by the blanket allow.
    expect(rules.some(r => r.permission === 'sh' || r.permission === 'bash')).toBe(false)

    // Loop/plan denies
    expect(rules.some(r => r.permission === 'execute-plan' && r.pattern === '*' && r.action === 'deny')).toBe(true)
    expect(rules.some(r => r.permission === 'question' && r.pattern === '*' && r.action === 'deny')).toBe(true)
    expect(rules.some(r => r.permission === 'loop-cancel' && r.pattern === '*' && r.action === 'deny')).toBe(true)
    expect(rules.some(r => r.permission === 'loop-status' && r.pattern === '*' && r.action === 'deny')).toBe(true)
    // Plan-authoring tools: auditor's sanctioned path is plan-adjust, never plan-write/plan-edit.
    expect(rules.some(r => r.permission === 'plan-write' && r.pattern === '*' && r.action === 'deny')).toBe(true)
    expect(rules.some(r => r.permission === 'plan-edit' && r.pattern === '*' && r.action === 'deny')).toBe(true)
  })

  test('emits no external_directory rules, so external directories fall under the blanket allow', () => {
    const rules = buildAuditSessionPermissionRuleset()
    expect(rules.some((r) => r.permission === 'external_directory')).toBe(false)
  })

  test('denies loop-complete but keeps loop-handoff for the auditor', () => {
    const rules = buildAuditSessionPermissionRuleset()
    expect(rules).toContainEqual({ permission: 'loop-complete', pattern: '*', action: 'deny' })
    expect(rules.some(r => r.permission === 'loop-handoff' && r.action === 'deny')).toBe(false)
  })
})

describe('buildPostActionPermissionRuleset', () => {
  test('denies loop-handoff and keeps loop-complete for the post-action session', () => {
    const rules = buildPostActionPermissionRuleset()
    expect(rules).toContainEqual({ permission: 'loop-handoff', pattern: '*', action: 'deny' })
    expect(rules.some(r => r.permission === 'loop-complete' && r.action === 'deny')).toBe(false)
  })

  test('otherwise matches the loop ruleset, including configured rules', () => {
    const configured = { permission: 'webfetch', pattern: '*', action: 'deny' as const }
    const postAction = buildPostActionPermissionRuleset({ extraRules: [configured] })
    const loop = buildLoopPermissionRuleset({ extraRules: [configured] })
    expect(postAction).toEqual([
      ...loop.filter(r => r.permission !== 'loop-complete'),
      { permission: 'loop-handoff', pattern: '*', action: 'deny' },
    ])
  })
})

describe('Forge-managed loop phase tools', () => {
  test('drops loop.permissions entries naming either phase tool with the managed warning', () => {
    const result = parseLoopPermissionRules({ deny: ['loop-handoff', 'loop-complete'] })
    expect(result.rules).toEqual([])
    expect(result.warnings).toEqual([
      'loop.permissions.deny entry "loop-handoff" is ignored: Forge manages this permission for every loop and audit session',
      'loop.permissions.deny entry "loop-complete" is ignored: Forge manages this permission for every loop and audit session',
    ])
  })
})

describe('createAuditSession passes audit permission rules into session creation', () => {
  test('session.create receives permission equal to buildAuditSessionPermissionRuleset()', async () => {
    const expectedPermission = buildAuditSessionPermissionRuleset()
    const { client, calls } = createFakeForgeClient({
      session: { create: async () => ({ id: 'audit-session' }) },
    })
    const logger = createMockLogger()

    await createAuditSession({
      client,
      loopName: 'permission-loop',
      iteration: 1,
      worktreeDir: '/tmp/permission-loop',
      prompt: 'audit',
      logger,
    })

    expect(calls.some((call) => call.method === 'session.create')).toBe(true)
    const callArgs = calls.find((call) => call.method === 'session.create')!.params as any
    expect(callArgs.directory).toBe('/tmp/permission-loop')
    expect(callArgs.permission).toEqual(expectedPermission)
    expect(callArgs.permission.some((r: { permission: string }) => r.permission === 'external_directory')).toBe(false)
  })
})

describe('createLoopSessionWithWorkspace passes loop permission rules into session creation', () => {
  test('session.create receives permission exactly equal to buildLoopPermissionRuleset()', async () => {
    const expectedPermission = buildLoopPermissionRuleset()
    const { client, calls } = createFakeForgeClient({
      session: { create: async () => ({ id: 'loop-session' }) },
    })
    const logger = createMockLogger()

    await createLoopSessionWithWorkspace({
      client,
      title: 'test loop session',
      directory: '/tmp/permission-loop',
      permission: expectedPermission,
      logPrefix: 'test',
      logger,
    })

    expect(calls.some((call) => call.method === 'session.create')).toBe(true)
    const callArgs = calls.find((call) => call.method === 'session.create')!.params as any
    expect(callArgs.permission).toEqual(expectedPermission)
    expect(callArgs.directory).toBe('/tmp/permission-loop')
    expect(callArgs.permission.some((r: { permission: string }) => r.permission === 'external_directory')).toBe(false)
  })
})

describe('createLoopPermissionPatcher (session.created path)', () => {
  test('does not update subagent session permissions when the session is outside an active loop', async () => {
    const mockGet = vi.fn(async () => ({ permission: buildLoopPermissionRuleset() }))
    const mockUpdate = vi.fn(async () => {})
    const mockResolve = vi.fn(async () => null)
    const logger = createMockLogger()

    const hook = createLoopPermissionPatcher({
      client: {
        session: {
          get: mockGet,
          update: mockUpdate,
        },
      } as any,
      sessionLoopResolver: {
        resolveActiveLoopForSession: mockResolve,
      } as any,
      directory: '/repo',
      logger,
    })

    await hook.onSessionCreated({
      event: {
        type: 'session.created',
        properties: {
          info: {
            id: 'child-session',
            parentID: 'parent-session',
            directory: '/repo',
          },
        },
      },
    })

    expect(mockResolve).toHaveBeenCalledWith('child-session')
    expect(mockGet).not.toHaveBeenCalled()
    expect(mockUpdate).not.toHaveBeenCalled()
  })

  test('copies active loop parent permissions onto child subagent sessions', async () => {
    const parentPermission = buildLoopPermissionRuleset()
    const mockGet = vi.fn(async () => ({ permission: parentPermission }))
    const mockUpdate = vi.fn(async () => {})
    const logger = createMockLogger()

    const hook = createLoopPermissionPatcher({
      client: {
        session: {
          get: mockGet,
          update: mockUpdate,
        },
      } as any,
      sessionLoopResolver: {
        resolveActiveLoopForSession: vi.fn(async () => ({
          loopName: 'active-loop',
          active: true,
          worktreeDir: '/repo/.worktrees/active-loop',
          sandbox: true,
        })),
      } as any,
      directory: '/repo',
      logger,
    })

    await hook.onSessionCreated({
      event: {
        type: 'session.created',
        properties: {
          info: {
            id: 'child-session',
            parentID: 'parent-session',
          },
        },
      },
    })

    expect(mockGet).toHaveBeenCalledWith({
      sessionID: 'parent-session',
      directory: '/repo/.worktrees/active-loop',
    })
    expect(mockUpdate).toHaveBeenCalledWith({
      sessionID: 'child-session',
      directory: '/repo/.worktrees/active-loop',
      permission: parentPermission,
    })
  })

  test('drops edit and write denies from inherited rules for a coding-phase child', async () => {
    const parentPermission = buildPermissionRulesetForPhase('coding')
    const mockGet = vi.fn(async () => ({ permission: parentPermission }))
    const mockUpdate = vi.fn(async () => {})
    const logger = createMockLogger()

    const hook = createLoopPermissionPatcher({
      client: { session: { get: mockGet, update: mockUpdate } } as any,
      sessionLoopResolver: {
        resolveActiveLoopForSession: vi.fn(async () => ({
          loopName: 'active-loop',
          active: true,
          phase: 'coding',
          worktreeDir: '/repo/.worktrees/active-loop',
          sandbox: true,
        })),
      } as any,
      directory: '/repo',
      logger,
    })

    await hook.onSessionCreated({
      event: {
        type: 'session.created',
        properties: { info: { id: 'child-session', parentID: 'parent-session' } },
      },
    })

    const applied = (mockUpdate.mock.calls[0] as unknown as [{ permission: Array<{ permission: string; pattern: string; action: string }> }])[0].permission
    expect(applied.some((r) => r.permission === 'edit' && r.action === 'deny')).toBe(false)
    expect(applied.some((r) => r.permission === 'write' && r.action === 'deny')).toBe(false)
    expect(applied).toContainEqual({ permission: '*', pattern: '*', action: 'allow' })
    expect(applied).toContainEqual({ permission: 'review-write', pattern: '*', action: 'deny' })
  })

  test('keeps edit and write denies from inherited rules for an auditing-phase child', async () => {
    const parentPermission = buildPermissionRulesetForPhase('coding')
    const mockGet = vi.fn(async () => ({ permission: parentPermission }))
    const mockUpdate = vi.fn(async () => {})
    const logger = createMockLogger()

    const hook = createLoopPermissionPatcher({
      client: { session: { get: mockGet, update: mockUpdate } } as any,
      sessionLoopResolver: {
        resolveActiveLoopForSession: vi.fn(async () => ({
          loopName: 'active-loop',
          active: true,
          phase: 'auditing',
          worktreeDir: '/repo/.worktrees/active-loop',
          sandbox: true,
        })),
      } as any,
      directory: '/repo',
      logger,
    })

    await hook.onSessionCreated({
      event: {
        type: 'session.created',
        properties: { info: { id: 'child-session', parentID: 'parent-session' } },
      },
    })

    expect(mockUpdate).toHaveBeenCalledWith({
      sessionID: 'child-session',
      directory: '/repo/.worktrees/active-loop',
      permission: parentPermission,
    })
  })

  test('falls back to worktree-only rules when parent permissions are unavailable for a non-sandbox loop', async () => {
    const mockGet = vi.fn(async () => ({}))
    const mockUpdate = vi.fn(async () => {})
    const logger = createMockLogger()

    const hook = createLoopPermissionPatcher({
      client: { session: { get: mockGet, update: mockUpdate } } as any,
      sessionLoopResolver: {
        resolveActiveLoopForSession: vi.fn(async () => ({
          loopName: 'active-loop',
          active: true,
          worktreeDir: '/repo/.worktrees/active-loop',
          sandbox: false,
        })),
      } as any,
      directory: '/repo',
      logger,
    })

    await hook.onSessionCreated({
      event: {
        type: 'session.created',
        properties: { info: { id: 'child-session', parentID: 'parent-session' } },
      },
    })

    expect(mockUpdate).toHaveBeenCalledWith({
      sessionID: 'child-session',
      directory: '/repo/.worktrees/active-loop',
      permission: buildLoopPermissionRuleset(),
    })
  })

  test('fallback ruleset includes configured loop.permissions deny rules for subagent sessions', async () => {
    const mockGet = vi.fn(async () => ({}))
    const mockUpdate = vi.fn(async () => {})
    const logger = createMockLogger()
    const options = { extraRules: [{ permission: 'webfetch', pattern: '*', action: 'deny' as const }] }

    const hook = createLoopPermissionPatcher({
      client: { session: { get: mockGet, update: mockUpdate } } as any,
      sessionLoopResolver: {
        resolveActiveLoopForSession: vi.fn(async () => ({
          loopName: 'active-loop',
          active: true,
          worktreeDir: '/repo/.worktrees/active-loop',
          sandbox: false,
        })),
      } as any,
      directory: '/repo',
      logger,
      getPermissionOptions: () => options,
    })

    await hook.onSessionCreated({
      event: {
        type: 'session.created',
        properties: { info: { id: 'child-session', parentID: 'parent-session' } },
      },
    })

    expect(mockUpdate).toHaveBeenCalledWith({
      sessionID: 'child-session',
      directory: '/repo/.worktrees/active-loop',
      permission: buildLoopPermissionRuleset(options),
    })
  })

  test('is idempotent: firing twice for the same child session results in a single session.update call', async () => {
    const parentPermission = buildLoopPermissionRuleset()
    const mockGet = vi.fn(async () => ({ permission: parentPermission }))
    const mockUpdate = vi.fn(async () => {})
    const logger = createMockLogger()

    const hook = createLoopPermissionPatcher({
      client: { session: { get: mockGet, update: mockUpdate } } as any,
      sessionLoopResolver: {
        resolveActiveLoopForSession: vi.fn(async () => ({
          loopName: 'active-loop',
          active: true,
          worktreeDir: '/repo/.worktrees/active-loop',
          sandbox: true,
        })),
      } as any,
      directory: '/repo',
      logger,
    })

    const event = {
      event: {
        type: 'session.created',
        properties: { info: { id: 'child-session', parentID: 'parent-session' } },
      },
    }
    await hook.onSessionCreated(event)
    await hook.onSessionCreated(event)

    expect(mockUpdate).toHaveBeenCalledTimes(1)
  })

  test('transient ancestry lookup rejection does not reject onSessionCreated and skips patching', async () => {
    const mockGet = vi.fn(async () => ({}))
    const mockUpdate = vi.fn(async () => {})
    const logger = createMockLogger()

    const hook = createLoopPermissionPatcher({
      client: { session: { get: mockGet, update: mockUpdate } } as any,
      sessionLoopResolver: {
        resolveActiveLoopForSession: vi.fn(async () => { throw new Error('transient ancestry failure') }),
      } as any,
      directory: '/repo',
      logger,
    })

    await expect(
      hook.onSessionCreated({
        event: {
          type: 'session.created',
          properties: { info: { id: 'child-session', parentID: 'parent-session' } },
        },
      }),
    ).resolves.toBeUndefined()

    expect(logger.error).toHaveBeenCalledWith(
      expect.stringContaining('ancestry lookup failed'),
      expect.any(Error),
    )
    expect(mockGet).not.toHaveBeenCalled()
    expect(mockUpdate).not.toHaveBeenCalled()
  })
})

describe('createLoopPermissionPatcher.ensurePatched (fallback path)', () => {
  const ACTIVE_LOOP = {
    loopName: 'active-loop',
    active: true,
    worktreeDir: '/repo/.worktrees/active-loop',
    sandbox: false,
  }

  function makePatcher(overrides: {
    sessions?: Record<string, { parentID?: string; permission?: unknown }>
    resolve?: () => Promise<unknown>
    getPermissionOptions?: () => Promise<never>
  }) {
    const sessions = overrides.sessions ?? {}
    const mockGet = vi.fn(async ({ sessionID }: { sessionID: string }) => {
      const session = sessions[sessionID]
      if (!session) throw new Error(`not found: ${sessionID}`)
      return session
    })
    const mockUpdate = vi.fn(async () => {})
    const mockResolve = vi.fn(overrides.resolve ?? (async () => ACTIVE_LOOP))
    const logger = createMockLogger()

    const patcher = createLoopPermissionPatcher({
      client: { session: { get: mockGet, update: mockUpdate } } as any,
      sessionLoopResolver: { resolveActiveLoopForSession: mockResolve } as any,
      directory: '/repo',
      logger,
      getPermissionOptions: overrides.getPermissionOptions,
    })
    return { patcher, mockGet, mockUpdate, mockResolve, logger }
  }

  test('patches an unpatched subagent session inside an active loop', async () => {
    const parentPermission = buildLoopPermissionRuleset()
    const { patcher, mockUpdate } = makePatcher({
      sessions: {
        'child-session': {
          parentID: 'loop-session',
          permission: [{ permission: 'external_directory', pattern: '*', action: 'deny' }],
        },
        'loop-session': { permission: parentPermission },
      },
    })

    await patcher.ensurePatched({ sessionID: 'child-session' })

    expect(mockUpdate).toHaveBeenCalledWith({
      sessionID: 'child-session',
      directory: '/repo/.worktrees/active-loop',
      permission: parentPermission,
    })
  })

  test('accepts a pre-resolved loop and skips its own resolver call', async () => {
    const { patcher, mockUpdate, mockResolve } = makePatcher({
      sessions: {
        'child-session': { parentID: 'loop-session', permission: [] },
        'loop-session': { permission: buildLoopPermissionRuleset() },
      },
    })

    await patcher.ensurePatched({ sessionID: 'child-session', resolved: ACTIVE_LOOP as any })

    expect(mockResolve).not.toHaveBeenCalled()
    expect(mockUpdate).toHaveBeenCalledTimes(1)
  })

  test('skips sessions that already carry a blanket allow rule and caches the result', async () => {
    const { patcher, mockGet, mockUpdate } = makePatcher({
      sessions: {
        'child-session': { parentID: 'loop-session', permission: buildLoopPermissionRuleset() },
      },
    })

    await patcher.ensurePatched({ sessionID: 'child-session' })
    await patcher.ensurePatched({ sessionID: 'child-session' })

    expect(mockUpdate).not.toHaveBeenCalled()
    expect(mockGet).toHaveBeenCalledTimes(1)
  })

  test('skips loop root sessions (no parentID) and caches the result', async () => {
    const { patcher, mockGet, mockUpdate } = makePatcher({
      sessions: {
        'loop-session': { permission: [{ permission: 'external_directory', pattern: '*', action: 'deny' }] },
      },
    })

    await patcher.ensurePatched({ sessionID: 'loop-session' })
    await patcher.ensurePatched({ sessionID: 'loop-session' })

    expect(mockUpdate).not.toHaveBeenCalled()
    expect(mockGet).toHaveBeenCalledTimes(1)
  })

  test('does nothing for sessions outside an active loop', async () => {
    const { patcher, mockGet, mockUpdate } = makePatcher({ resolve: async () => null })

    await patcher.ensurePatched({ sessionID: 'host-session' })

    expect(mockGet).not.toHaveBeenCalled()
    expect(mockUpdate).not.toHaveBeenCalled()
  })

  test('does not cache on fetch failure so a later attempt can retry', async () => {
    const { patcher, mockGet, mockUpdate } = makePatcher({ sessions: {} })

    await patcher.ensurePatched({ sessionID: 'child-session' })
    await patcher.ensurePatched({ sessionID: 'child-session' })

    expect(mockGet).toHaveBeenCalledTimes(2)
    expect(mockUpdate).not.toHaveBeenCalled()
  })

  test('falls back to the loop-default ruleset when the parent lacks a blanket allow', async () => {
    const { patcher, mockUpdate } = makePatcher({
      sessions: {
        'child-session': { parentID: 'other-subagent', permission: [] },
        'other-subagent': { permission: [{ permission: 'task', pattern: '*', action: 'deny' }] },
      },
    })

    await patcher.ensurePatched({ sessionID: 'child-session' })

    expect(mockUpdate).toHaveBeenCalledWith({
      sessionID: 'child-session',
      directory: '/repo/.worktrees/active-loop',
      permission: buildLoopPermissionRuleset(),
    })
  })

  test('applies the loop-default ruleset when permission option resolution fails', async () => {
    const { patcher, mockUpdate, logger } = makePatcher({
      sessions: {
        'child-session': { parentID: 'other-subagent', permission: [] },
        'other-subagent': { permission: [] },
      },
      getPermissionOptions: async () => { throw new Error('lookup failed') },
    })

    await patcher.ensurePatched({ sessionID: 'child-session' })

    expect(mockUpdate).toHaveBeenCalledWith({
      sessionID: 'child-session',
      directory: '/repo/.worktrees/active-loop',
      permission: buildLoopPermissionRuleset(),
    })
    expect(logger.error).toHaveBeenCalledWith(
      expect.stringContaining('failed to resolve permission options'),
      expect.any(Error),
    )
  })

  test('fallback path applies portable rules from the workspace when parent inheritance is unavailable', async () => {
    const portableRule = { permission: 'webfetch', pattern: '*', action: 'deny' as const }
    const mockGet = vi.fn(async ({ sessionID }: { sessionID: string }) => {
      if (sessionID === 'child-session') return { parentID: 'other-subagent', permission: [] }
      return { permission: [{ permission: 'task', pattern: '*', action: 'deny' }] }
    })
    const mockUpdate = vi.fn(async () => {})
    const logger = createMockLogger()

    const patcher = createLoopPermissionPatcher({
      client: { session: { get: mockGet, update: mockUpdate } } as any,
      sessionLoopResolver: {
        resolveActiveLoopForSession: vi.fn(async () => ({
          loopName: 'active-loop',
          active: true,
          worktreeDir: '/repo/.worktrees/active-loop',
          sandbox: false,
          workspaceId: 'ws-portable',
        })),
      } as any,
      directory: '/repo',
      logger,
      getPermissionOptions: vi.fn(async (workspaceId?: string) => {
        expect(workspaceId).toBe('ws-portable')
        return { extraRules: [portableRule] }
      }),
    })

    await patcher.ensurePatched({ sessionID: 'child-session' })

    expect(mockUpdate).toHaveBeenCalledTimes(1)
    const updateArgs = (mockUpdate as any).mock.calls[0][0]
    expect(updateArgs.permission).toContainEqual(portableRule)
  })

  test('transient ancestry lookup rejection does not reject ensurePatched and skips patching', async () => {
    const mockGet = vi.fn(async () => ({}))
    const mockUpdate = vi.fn(async () => {})
    const logger = createMockLogger()

    const patcher = createLoopPermissionPatcher({
      client: { session: { get: mockGet, update: mockUpdate } } as any,
      sessionLoopResolver: {
        resolveActiveLoopForSession: vi.fn(async () => { throw new Error('transient ancestry failure') }),
      } as any,
      directory: '/repo',
      logger,
    })

    await expect(patcher.ensurePatched({ sessionID: 'child-session' })).resolves.toBeUndefined()

    expect(logger.error).toHaveBeenCalledWith(
      expect.stringContaining('ancestry lookup failed'),
      expect.any(Error),
    )
    expect(mockGet).not.toHaveBeenCalled()
    expect(mockUpdate).not.toHaveBeenCalled()
  })
})
