import { describe, test, expect, afterEach, onTestFinished, vi } from 'vitest'
import { spawnSync } from 'child_process'
import { mkdtempSync, rmSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'
import { buildAgents } from '../../src/agents'
import { buildArchitectReminder, createForgeCore, type ForgeCore } from '../../src/host/forge-core'
import { closeDatabase, createLoopsRepo, initializeDatabase } from '../../src/storage'
import { registerForgeHooksV2, toV1ToolName, type ForgeHooksV2Core } from '../../src/host/v2-hooks'
import { getPendingBackgroundWork, hasPendingBackgroundWork, recordIdleBackgroundWork, __resetIdleGate } from '../../src/loop/idle-gate'
import { createSessionHooks } from '../../src/hooks/session'
import { resolvePromptsDir } from '../../src/install/paths'
import {
  ensureShellShim,
  SHIM_ENV_CONTAINER,
} from '../../src/sandbox/shell-shim'
import type { SandboxContext } from '../../src/sandbox/context'
import type { LoopRow } from '../../src/storage/repos/loops-repo'
import type { Logger, PluginConfig } from '../../src/types'
import type { SessionInstructionEntries } from '../../src/hooks/sandbox-message'
import { createFakeForgeClient } from '../helpers/fake-client'
import { createFakeV2Context, type V2HookRegistration } from '../helpers/fake-v2-context'
import { createCapturingLogger, createMockLogger } from '../helpers/logger'

const PROJECT = '/tmp/forge-hooks-project'
const WORKTREE = '/tmp/forge-hooks-worktree'
const CONTAINER = 'forge-hooks-loop'

const logger = { log() {}, error() {}, debug() {} } as unknown as Logger

function sandboxContext(containerName = CONTAINER): SandboxContext {
  return {
    runtime: {} as SandboxContext['runtime'],
    containerName,
    hostDir: WORKTREE,
    mounts: [],
  }
}

interface RecordedInstructionPut {
  sessionID: string
  key: string
  value: string
}

function withInstructionEntries(ctx: ReturnType<typeof createFakeV2Context>['ctx']) {
  const puts: RecordedInstructionPut[] = []
  const lists: string[] = []
  let existing: Array<{ key: string }> = []
  const entry = {
    list: vi.fn(async (input: { sessionID: string }) => {
      lists.push(input.sessionID)
      return existing
    }),
    put: vi.fn(async (input: RecordedInstructionPut) => {
      puts.push(input)
    }),
    remove: vi.fn(async () => {}),
  }
  ;(ctx.session as unknown as { instructions: { entry: typeof entry } }).instructions = { entry }
  return {
    entry,
    puts,
    lists,
    setExisting(next: Array<{ key: string }>) {
      existing = next
    },
  }
}

interface StubCoreOptions {
  shellShimPath?: string | null
  resolveSandboxForDirectory?: ForgeHooksV2Core['resolveSandboxForDirectory']
  resolveShellSandbox?: ForgeHooksV2Core['resolveShellSandbox']
  autoApprovesPermissions?: ForgeHooksV2Core['autoApprovesPermissions']
  autoApproveDenyRules?: ForgeHooksV2Core['autoApproveDenyRules']
  sandboxModeDenyRules?: ForgeHooksV2Core['sandboxModeDenyRules']
  architectReminderFor?: ForgeHooksV2Core['architectReminderFor']
  systemAddendumFor?: ForgeHooksV2Core['systemAddendumFor']
  toolBefore?: ForgeHooksV2Core['toolBefore']
  toolAfter?: ForgeHooksV2Core['toolAfter']
  teamNotices?: ForgeHooksV2Core['teamNotices']
  teamToolFailed?: ForgeHooksV2Core['teamToolFailed']
  teamToolCompleted?: ForgeHooksV2Core['teamToolCompleted']
  chatMessage?: ForgeHooksV2Core['chatMessage']
  syncSandboxInstructions?: ForgeHooksV2Core['syncSandboxInstructions']
  syncTeamInstructions?: ForgeHooksV2Core['syncTeamInstructions']
  compacting?: ForgeHooksV2Core['compacting']
  loopMinionModel?: ForgeHooksV2Core['loopMinionModel']
  handleProviderRetry?: ForgeHooksV2Core['handleProviderRetry']
  logger?: Logger
}

interface StubCore {
  core: ForgeHooksV2Core
  before: Array<{ tool: string; args: unknown }>
  after: Array<{ tool: string; output: string }>
  prompts: Array<{ sessionID?: string; messageID?: string; text: string }>
  instructionSyncs: Array<{ sessionID: string; entries: SessionInstructionEntries }>
  teamInstructionSyncs: Array<{ sessionID: string; entries: SessionInstructionEntries }>
  toolCompletions: Array<{ tool: string }>
  sequence: string[]
}

function createStubCore(options: StubCoreOptions = {}): StubCore {
  const before: Array<{ tool: string; args: unknown }> = []
  const after: Array<{ tool: string; output: string }> = []
  const prompts: Array<{ sessionID?: string; messageID?: string; text: string }> = []
  const instructionSyncs: Array<{ sessionID: string; entries: SessionInstructionEntries }> = []
  const teamInstructionSyncs: Array<{ sessionID: string; entries: SessionInstructionEntries }> = []
  const toolCompletions: Array<{ tool: string }> = []
  const sequence: string[] = []
  const logger = options.logger ?? createMockLogger()
  const core: ForgeHooksV2Core = {
    toolBefore: async (input, output) => {
      before.push({ tool: input.tool, args: output.args })
      await options.toolBefore?.(input, output)
    },
    toolAfter: async (input, output) => {
      after.push({ tool: input.tool, output: output.output })
      await options.toolAfter?.(input, output)
    },
    teamNotices: async (sessionID) => {
      sequence.push('teamNotices')
      return options.teamNotices ? options.teamNotices(sessionID) : null
    },
    teamToolFailed: options.teamToolFailed ?? (() => {}),
    teamToolCompleted: async (input) => {
      sequence.push('teamToolCompleted')
      toolCompletions.push({ tool: input.tool })
      await options.teamToolCompleted?.(input)
    },
    chatMessage: async (input, output) => {
      const parts = (output as { parts: Array<{ text: string }> }).parts
      prompts.push({ sessionID: input.sessionID, messageID: input.messageID, text: parts[0]!.text })
      await options.chatMessage?.(input, output)
    },
    syncSandboxInstructions: async (sessionID, entries) => {
      instructionSyncs.push({ sessionID, entries })
      await options.syncSandboxInstructions?.(sessionID, entries)
    },
    syncTeamInstructions: async (sessionID, entries) => {
      teamInstructionSyncs.push({ sessionID, entries })
      await options.syncTeamInstructions?.(sessionID, entries)
    },
    compacting: async (input, output) => {
      output.context.push('compaction context')
      await options.compacting?.(input, output)
    },
    architectReminderFor:
      options.architectReminderFor ?? ((agent) => (agent === 'architect' ? buildArchitectReminder() : null)),
    systemAddendumFor: options.systemAddendumFor ?? (() => null),
    resolveSandboxForDirectory: options.resolveSandboxForDirectory ?? (async () => null),
    resolveShellSandbox: options.resolveShellSandbox ?? (async () => null),
    autoApprovesPermissions: options.autoApprovesPermissions ?? (async () => false),
    autoApproveDenyRules: options.autoApproveDenyRules ?? [],
    sandboxModeDenyRules: options.sandboxModeDenyRules ?? { sandboxed: [], host: [] },
    shellShimPath: options.shellShimPath ?? null,
    loopMinionModel: options.loopMinionModel ?? (async () => null),
    handleProviderRetry: options.handleProviderRetry ?? (async () => null),
    logger,
  }
  return { core, before, after, prompts, instructionSyncs, teamInstructionSyncs, toolCompletions, sequence }
}

function registerHooks(
  ctx: Parameters<typeof registerForgeHooksV2>[0],
  core: ForgeHooksV2Core | null,
  sandboxRequired = false,
) {
  return registerForgeHooksV2(ctx, async () => core, { sandboxRequired })
}

async function invokeHook(
  hooks: V2HookRegistration[],
  domain: string,
  event: string,
  payload: unknown,
): Promise<void> {
  const registration = hooks.find((hook) => hook.domain === domain && hook.event === event)
  expect(registration).toBeDefined()
  await registration!.callback(payload)
}

function shellEvent(overrides: Record<string, unknown> = {}) {
  return {
    command: 'echo hi',
    cwd: WORKTREE,
    timeout: 0,
    shell: '/bin/zsh',
    env: { PATH: '/usr/bin' } as Record<string, string | undefined>,
    ...overrides,
  }
}

describe('toV1ToolName', () => {
  test('maps only the built-in V2 tool names that differ from V1', () => {
    expect(toV1ToolName('shell')).toBe('bash')
    expect(toV1ToolName('subagent')).toBe('task')
    expect(toV1ToolName('read')).toBe('read')
    expect(toV1ToolName('edit')).toBe('edit')
    expect(toV1ToolName('write')).toBe('write')
    expect(toV1ToolName('glob')).toBe('glob')
    expect(toV1ToolName('grep')).toBe('grep')
    expect(toV1ToolName('execute-plan')).toBe('execute-plan')
  })
})

describe('registerForgeHooksV2 permission hook', () => {
  interface PermissionEvent {
    sessionID: string
    agent?: string
    action: string
    resources: string[]
    effect: 'allow' | 'deny' | 'ask'
    message?: string
  }

  function permissionEvent(overrides: Partial<PermissionEvent> = {}): PermissionEvent {
    return { sessionID: 'ses_auto', action: 'shell', resources: ['git push origin main'], effect: 'ask', ...overrides }
  }

  test('registers the evaluate hook even without a shell shim', async () => {
    const { ctx, hooks } = createFakeV2Context()
    const { core } = createStubCore({ shellShimPath: null, autoApprovesPermissions: async () => true })
    await registerHooks(ctx, core)

    expect(hooks.some((hook) => hook.domain === 'permission' && hook.event === 'evaluate')).toBe(true)
  })

  test('leaves allow and deny untouched and never overrides a deny', async () => {
    const { ctx, hooks } = createFakeV2Context()
    const { core } = createStubCore({ autoApprovesPermissions: async () => true })
    await registerHooks(ctx, core)

    const allowed = permissionEvent({ effect: 'allow' })
    await invokeHook(hooks, 'permission', 'evaluate', allowed)
    expect(allowed.effect).toBe('allow')

    const denied = permissionEvent({ effect: 'deny' })
    await invokeHook(hooks, 'permission', 'evaluate', denied)
    expect(denied.effect).toBe('deny')
  })

  test('leaves an ask untouched when the core does not auto-approve', async () => {
    const { ctx, hooks } = createFakeV2Context()
    const { core } = createStubCore({ autoApprovesPermissions: async () => false })
    await registerHooks(ctx, core)

    const asked = permissionEvent()
    await invokeHook(hooks, 'permission', 'evaluate', asked)
    expect(asked.effect).toBe('ask')
  })

  test('allows an ask when auto-approve is on and no deny rule matches', async () => {
    const { ctx, hooks } = createFakeV2Context()
    const { core } = createStubCore({ autoApprovesPermissions: async () => true })
    await registerHooks(ctx, core)

    const asked = permissionEvent()
    await invokeHook(hooks, 'permission', 'evaluate', asked)
    expect(asked.effect).toBe('allow')
  })

  test('denies an ask that matches a configured auto-approve deny rule', async () => {
    const { ctx, hooks } = createFakeV2Context()
    const { core } = createStubCore({
      autoApprovesPermissions: async () => true,
      autoApproveDenyRules: [{ action: 'shell', resource: 'git push *' }],
    })
    await registerHooks(ctx, core)

    const asked = permissionEvent()
    await invokeHook(hooks, 'permission', 'evaluate', asked)
    expect(asked.effect).toBe('deny')
    expect(asked.message).toContain('matches the auto-approve deny rule')
  })
})

describe('registerForgeHooksV2 sandbox mode permission hook', () => {
  interface PermissionEvent {
    sessionID: string
    action: string
    resources: string[]
    effect: 'allow' | 'deny' | 'ask'
    message?: string
  }

  function permissionEvent(overrides: Partial<PermissionEvent> = {}): PermissionEvent {
    return { sessionID: 'ses_sandbox', action: 'shell', resources: ['git push origin main'], effect: 'ask', ...overrides }
  }

  const sandboxedDenyRules = [{ action: 'shell', resource: 'git push *' }]
  const hostDenyRules = [{ action: 'shell', resource: 'rm -rf *' }]

  test('denies an allow effect that matches a sandboxed rule while sandboxed', async () => {
    const { ctx, hooks } = createFakeV2Context()
    const { core } = createStubCore({
      resolveShellSandbox: async () => sandboxContext(),
      sandboxModeDenyRules: { sandboxed: sandboxedDenyRules, host: [] },
    })
    await registerHooks(ctx, core)

    const allowed = permissionEvent({ effect: 'allow' })
    await invokeHook(hooks, 'permission', 'evaluate', allowed)
    expect(allowed.effect).toBe('deny')
    expect(allowed.message).toContain('Blocked while sandboxed')
    expect(allowed.message).toContain('sandbox.permissions.sandboxed')
    expect(allowed.message).toContain('git push origin main')
    expect(allowed.message).toContain('git push *')
  })

  test('denies an ask effect that matches a sandboxed rule while sandboxed', async () => {
    const { ctx, hooks } = createFakeV2Context()
    const { core } = createStubCore({
      autoApprovesPermissions: async () => true,
      resolveShellSandbox: async () => sandboxContext(),
      sandboxModeDenyRules: { sandboxed: sandboxedDenyRules, host: [] },
    })
    await registerHooks(ctx, core)

    const asked = permissionEvent()
    await invokeHook(hooks, 'permission', 'evaluate', asked)
    expect(asked.effect).toBe('deny')
    expect(asked.message).toContain('sandbox.permissions.sandboxed')
  })

  test('leaves a matching sandboxed rule untouched on the host', async () => {
    const { ctx, hooks } = createFakeV2Context()
    const { core } = createStubCore({
      resolveShellSandbox: async () => null,
      sandboxModeDenyRules: { sandboxed: sandboxedDenyRules, host: [] },
    })
    await registerHooks(ctx, core)

    const allowed = permissionEvent({ effect: 'allow' })
    await invokeHook(hooks, 'permission', 'evaluate', allowed)
    expect(allowed.effect).toBe('allow')
    expect(allowed.message).toBeUndefined()
  })

  test('denies a host rule on the host only', async () => {
    const hostContext = createFakeV2Context()
    const { core } = createStubCore({
      resolveShellSandbox: async () => null,
      sandboxModeDenyRules: { sandboxed: [], host: hostDenyRules },
    })
    await registerHooks(hostContext.ctx, core)

    const deniedOnHost = permissionEvent({ resources: ['rm -rf /tmp/build'] })
    await invokeHook(hostContext.hooks, 'permission', 'evaluate', deniedOnHost)
    expect(deniedOnHost.effect).toBe('deny')
    expect(deniedOnHost.message).toContain('Blocked on the host')
    expect(deniedOnHost.message).toContain('sandbox.permissions.host')

    const sandboxedContext = createFakeV2Context()
    const sandboxedCore = createStubCore({
      resolveShellSandbox: async () => sandboxContext(),
      sandboxModeDenyRules: { sandboxed: [], host: hostDenyRules },
    })
    await registerHooks(sandboxedContext.ctx, sandboxedCore.core)

    const allowedInSandbox = permissionEvent({ resources: ['rm -rf /tmp/build'], effect: 'allow' })
    await invokeHook(sandboxedContext.hooks, 'permission', 'evaluate', allowedInSandbox)
    expect(allowedInSandbox.effect).toBe('allow')
  })

  test('does not resolve the shell sandbox when no rule matches', async () => {
    const { ctx, hooks } = createFakeV2Context()
    const resolveShellSandbox = vi.fn(async () => sandboxContext())
    const { core } = createStubCore({
      resolveShellSandbox,
      sandboxModeDenyRules: { sandboxed: sandboxedDenyRules, host: hostDenyRules },
    })
    await registerHooks(ctx, core)

    const asked = permissionEvent({ resources: ['ls'] })
    await invokeHook(hooks, 'permission', 'evaluate', asked)
    expect(asked.effect).toBe('ask')
    expect(resolveShellSandbox).not.toHaveBeenCalled()
  })

  test('fails closed on the matching rule when the sandbox lookup throws', async () => {
    const { ctx, hooks } = createFakeV2Context()
    const { logger: capturingLogger, logs } = createCapturingLogger()
    const { core } = createStubCore({
      logger: capturingLogger,
      resolveShellSandbox: async () => {
        throw new Error('sandbox unavailable')
      },
      sandboxModeDenyRules: { sandboxed: sandboxedDenyRules, host: hostDenyRules },
    })
    await registerHooks(ctx, core)

    const asked = permissionEvent()
    await invokeHook(hooks, 'permission', 'evaluate', asked)
    expect(asked.effect).toBe('deny')
    expect(asked.message).toContain('sandbox.permissions.sandboxed')
    expect(logs).toContainEqual({
      level: 'log',
      message:
        '[sandbox] sandbox-mode deny for ses_sandbox could not resolve the shell mode, applying the matched rule: sandbox unavailable',
    })
  })

  test('fails closed on a host rule when the sandbox lookup throws and only the host rule matches', async () => {
    const { ctx, hooks } = createFakeV2Context()
    const { core } = createStubCore({
      resolveShellSandbox: async () => {
        throw new Error('sandbox unavailable')
      },
      sandboxModeDenyRules: { sandboxed: [], host: hostDenyRules },
    })
    await registerHooks(ctx, core)

    const asked = permissionEvent({ resources: ['rm -rf /tmp/build'] })
    await invokeHook(hooks, 'permission', 'evaluate', asked)
    expect(asked.effect).toBe('deny')
    expect(asked.message).toContain('sandbox.permissions.host')
  })

  test('leaves an already denied effect untouched without a sandbox lookup', async () => {
    const { ctx, hooks } = createFakeV2Context()
    const resolveShellSandbox = vi.fn(async () => sandboxContext())
    const { core } = createStubCore({
      resolveShellSandbox,
      sandboxModeDenyRules: { sandboxed: sandboxedDenyRules, host: hostDenyRules },
    })
    await registerHooks(ctx, core)

    const denied = permissionEvent({ effect: 'deny', message: 'opencode denied it' })
    await invokeHook(hooks, 'permission', 'evaluate', denied)
    expect(denied.effect).toBe('deny')
    expect(denied.message).toBe('opencode denied it')
    expect(resolveShellSandbox).not.toHaveBeenCalled()
  })
})

describe('registerForgeHooksV2 core readiness', () => {
  test('waits for the core before running a hook', async () => {
    const { ctx, hooks } = createFakeV2Context()
    const { core, before } = createStubCore()
    let resolveCore: (core: ForgeHooksV2Core) => void = () => {}
    const pending = new Promise<ForgeHooksV2Core>((resolve) => {
      resolveCore = resolve
    })
    await registerForgeHooksV2(ctx, () => pending, { sandboxRequired: false })

    const event = {
      tool: 'shell',
      sessionID: 'ses_1',
      agent: 'code',
      messageID: 'msg_1',
      id: 'call_1',
      input: { command: 'git push origin main' },
    }
    const invocation = invokeHook(hooks, 'tool', 'execute.before', event)
    resolveCore(core)
    await invocation

    expect(before).toEqual([{ tool: 'bash', args: { command: 'git push origin main' } }])
  })

  test('passes hooks and the shell tool through when the core never becomes available', async () => {
    const fake = createFakeV2Context({ location: { directory: PROJECT, project: { directory: PROJECT } } })
    fake.builtinTools.shell!.execute = async (input) => ({
      content: [{ type: 'text', text: `ran ${(input as { command: string }).command}` }],
    })
    await registerHooks(fake.ctx, null)

    await invokeHook(fake.hooks, 'tool', 'execute.before', {
      tool: 'shell',
      sessionID: 'ses_1',
      agent: 'code',
      messageID: 'msg_1',
      id: 'call_1',
      input: { command: 'echo hi' },
    })

    const shellResult = await fake.builtinTools.shell!.execute({ command: 'echo hi' }, { sessionID: 'ses_1' })
    expect(shellResult).toEqual({ content: [{ type: 'text', text: 'ran echo hi' }] })

    const event = shellEvent({ cwd: PROJECT })
    await invokeHook(fake.hooks, 'shell', 'create.before', event)
    expect(event.shell).toBe('/bin/zsh')
    expect(event.env[SHIM_ENV_CONTAINER]).toBeUndefined()
  })

  const SANDBOX_UNAVAILABLE = 'Forge failed to start, so its sandbox is unavailable'

  test('refuses an agent shell call when the core never becomes available and sandboxing is enabled', async () => {
    const fake = createFakeV2Context({ location: { directory: PROJECT, project: { directory: PROJECT } } })
    const execute = vi.fn(async () => ({ content: [] }))
    fake.builtinTools.shell!.execute = execute
    await registerHooks(fake.ctx, null, true)

    await expect(fake.builtinTools.shell!.execute({ command: 'echo hi' }, { sessionID: 'ses_1' }))
      .rejects.toThrow(`${SANDBOX_UNAVAILABLE}; refusing to run this shell command on the host`)
    expect(execute).not.toHaveBeenCalled()
  })

  test('refuses glob and grep when the core never becomes available and sandboxing is enabled', async () => {
    const { ctx, hooks } = createFakeV2Context({ location: { directory: PROJECT, project: { directory: PROJECT } } })
    await registerHooks(ctx, null, true)

    for (const tool of ['glob', 'grep']) {
      const event = {
        tool,
        sessionID: 'ses_1',
        agent: 'code',
        messageID: 'msg_1',
        id: 'call_1',
        input: { pattern: '**/*.ts' },
      }
      await expect(invokeHook(hooks, 'tool', 'execute.before', event))
        .rejects.toThrow(`${SANDBOX_UNAVAILABLE}; refusing to run this ${tool} search on the host`)
    }

    await expect(invokeHook(hooks, 'tool', 'execute.before', {
      tool: 'read',
      sessionID: 'ses_1',
      agent: 'code',
      messageID: 'msg_1',
      id: 'call_2',
      input: { filePath: '/etc/passwd' },
    })).resolves.toBeUndefined()
  })

  test('leaves shell.create.before untouched when the core never becomes available and sandboxing is enabled', async () => {
    const { ctx, hooks } = createFakeV2Context({ location: { directory: WORKTREE, project: { directory: PROJECT } } })
    await registerHooks(ctx, null, true)

    const event = shellEvent()
    await expect(invokeHook(hooks, 'shell', 'create.before', event)).resolves.toBeUndefined()

    expect(event.command).toBe('echo hi')
    expect(event.shell).toBe('/bin/zsh')
    expect(event.cwd).toBe(WORKTREE)
    expect(event.env[SHIM_ENV_CONTAINER]).toBeUndefined()
  })
})

describe('registerForgeHooksV2 tool hooks', () => {
  test('execute.before maps shell to bash and leaves the command unchanged', async () => {
    const { ctx, hooks } = createFakeV2Context()
    const { core, before } = createStubCore()
    await registerHooks(ctx, core)

    const event = {
      tool: 'shell',
      sessionID: 'ses_1',
      agent: 'code',
      messageID: 'msg_1',
      id: 'call_1',
      input: { command: 'git push origin main', workdir: WORKTREE },
    }
    await invokeHook(hooks, 'tool', 'execute.before', event)

    expect(before).toEqual([{ tool: 'bash', args: { command: 'git push origin main', workdir: WORKTREE } }])
    expect(event.input.command).toBe('git push origin main')
  })

  test('execute.before keeps the V2 glob argument names the sandbox hook reads', async () => {
    const { ctx, hooks } = createFakeV2Context()
    const { core, before } = createStubCore()
    await registerHooks(ctx, core)

    const event = {
      tool: 'grep',
      sessionID: 'ses_1',
      agent: 'code',
      messageID: 'msg_1',
      id: 'call_1',
      input: { pattern: 'needle', path: 'src', include: '*.ts' },
    }
    await invokeHook(hooks, 'tool', 'execute.before', event)

    expect(before).toEqual([{ tool: 'grep', args: { pattern: 'needle', path: 'src', include: '*.ts' } }])
  })

  test('execute.before leaves the tool input untouched and still hands valid paths to the hooks', async () => {
    const { ctx, hooks } = createFakeV2Context()
    const { core, before } = createStubCore()
    await registerHooks(ctx, core)

    const input = { filePath: '/etc/passwd', pattern: 42, query: 'needle' }
    const event = {
      tool: 'read',
      sessionID: 'ses_1',
      agent: 'code',
      messageID: 'msg_1',
      id: 'call_1',
      input,
    }
    await invokeHook(hooks, 'tool', 'execute.before', event)

    expect(event.input).toBe(input)
    expect(event.input).toEqual({ filePath: '/etc/passwd', pattern: 42, query: 'needle' })
    expect(before).toEqual([{ tool: 'read', args: { filePath: '/etc/passwd', pattern: undefined, query: 'needle' } }])
  })

  test('execute.after replaces the text content with the hook output', async () => {
    const { ctx, hooks } = createFakeV2Context()
    const { core, after } = createStubCore({
      toolAfter: async (_input, output) => {
        output.output = 'sandbox glob result'
      },
    })
    await registerHooks(ctx, core)

    const event = {
      tool: 'glob',
      sessionID: 'ses_1',
      agent: 'code',
      messageID: 'msg_1',
      id: 'call_1',
      input: { pattern: '**/*.ts' },
      status: 'completed' as const,
      result: {
        content: [{ type: 'text' as const, text: 'host glob result' }],
        metadata: { truncated: false },
      },
    }
    await invokeHook(hooks, 'tool', 'execute.after', event)

    expect(after).toEqual([{ tool: 'glob', output: 'host glob result' }])
    expect(event.result.content).toEqual([{ type: 'text', text: 'sandbox glob result' }])
  })

  test('execute.after writes hook metadata back into the result', async () => {
    const { ctx, hooks } = createFakeV2Context()
    const { core } = createStubCore({
      toolAfter: async (_input, output) => {
        output.metadata = { ...output.metadata, handled: true }
      },
    })
    await registerHooks(ctx, core)

    const event = {
      tool: 'question',
      sessionID: 'ses_1',
      agent: 'architect',
      messageID: 'msg_1',
      id: 'call_1',
      input: { questions: [] },
      status: 'completed' as const,
      result: {
        content: [{ type: 'text' as const, text: 'answer' }],
        metadata: { answers: [['Loop']] },
      },
    }
    await invokeHook(hooks, 'tool', 'execute.after', event)

    expect(event.result.metadata).toEqual({ answers: [['Loop']], handled: true })
    expect(event.result.content).toEqual([{ type: 'text', text: 'answer' }])
  })

  test('execute.after reports a failed tool with its error message', async () => {
    const { ctx, hooks } = createFakeV2Context()
    const { core, after } = createStubCore()
    await registerHooks(ctx, core)

    const event = {
      tool: 'shell',
      sessionID: 'ses_1',
      agent: 'code',
      messageID: 'msg_1',
      id: 'call_1',
      input: { command: 'false' },
      status: 'error' as const,
      error: { message: 'command failed' },
    }
    await invokeHook(hooks, 'tool', 'execute.after', event)

    expect(after).toEqual([{ tool: 'bash', output: 'command failed' }])
  })

  test('execute.after releases the failed call claims', async () => {
    const { ctx, hooks } = createFakeV2Context()
    const teamToolFailed = vi.fn()
    const { core, after } = createStubCore({ teamToolFailed })
    await registerHooks(ctx, core)

    const event = {
      tool: 'edit',
      sessionID: 'ses_1',
      agent: 'code',
      messageID: 'msg_1',
      id: 'call_1',
      codemode: false,
      input: { path: 'src/a.ts' },
      status: 'error' as const,
      error: { message: 'oldString not found' },
    }
    await invokeHook(hooks, 'tool', 'execute.after', event)

    expect(teamToolFailed).toHaveBeenCalledWith('call_1')
    expect(after).toEqual([{ tool: 'edit', output: 'oldString not found' }])
  })

  test('execute.after keeps the claim of a successful call', async () => {
    const { ctx, hooks } = createFakeV2Context()
    const teamToolFailed = vi.fn()
    const { core } = createStubCore({ teamToolFailed })
    await registerHooks(ctx, core)

    const event = {
      tool: 'edit',
      sessionID: 'ses_1',
      agent: 'code',
      messageID: 'msg_1',
      id: 'call_1',
      codemode: false,
      input: { path: 'src/a.ts' },
      status: 'completed' as const,
      result: { content: 'edited', metadata: {} },
    }
    await invokeHook(hooks, 'tool', 'execute.after', event)

    expect(teamToolFailed).not.toHaveBeenCalled()
  })

  test('execute.after cleans up pending team call state when toolAfter throws', async () => {
    const { ctx, hooks } = createFakeV2Context()
    const teamToolFailed = vi.fn()
    const { core, toolCompletions } = createStubCore({
      teamToolFailed,
      toolAfter: async () => {
        throw new Error('after boom')
      },
    })
    await registerHooks(ctx, core)

    const event = {
      tool: 'read',
      sessionID: 'ses_1',
      agent: 'code',
      messageID: 'msg_1',
      id: 'call_1',
      codemode: false,
      input: { path: 'src/a.ts' },
      status: 'completed' as const,
      result: { content: 'edited', metadata: {} },
    }
    await expect(invokeHook(hooks, 'tool', 'execute.after', event)).rejects.toThrow('after boom')

    expect(teamToolFailed).toHaveBeenCalledWith('call_1')
    expect(toolCompletions).toEqual([])
  })

  test('execute.after tracks a completed file tool before the team notice', async () => {
    const { ctx, hooks } = createFakeV2Context()
    const { core, toolCompletions, sequence } = createStubCore({ teamNotices: async () => 'team notice' })
    await registerHooks(ctx, core)

    const event = {
      tool: 'edit',
      sessionID: 'ses_1',
      agent: 'code',
      messageID: 'msg_1',
      id: 'call_1',
      codemode: false,
      input: { path: 'src/a.ts' },
      status: 'completed' as const,
      result: { content: 'edited', metadata: {} },
    }
    await invokeHook(hooks, 'tool', 'execute.after', event)

    expect(toolCompletions).toEqual([{ tool: 'edit' }])
    expect(sequence).toEqual(['teamToolCompleted', 'teamNotices'])
  })

  test('execute.after does not track a failed file tool', async () => {
    const { ctx, hooks } = createFakeV2Context()
    const { core, toolCompletions } = createStubCore()
    await registerHooks(ctx, core)

    const event = {
      tool: 'edit',
      sessionID: 'ses_1',
      agent: 'code',
      messageID: 'msg_1',
      id: 'call_1',
      codemode: false,
      input: { path: 'src/a.ts' },
      status: 'error' as const,
      error: { message: 'oldString not found' },
    }
    await invokeHook(hooks, 'tool', 'execute.after', event)

    expect(toolCompletions).toEqual([])
  })

  test('execute.after appends a team notice to string content', async () => {
    const { ctx, hooks } = createFakeV2Context()
    const { core } = createStubCore({ teamNotices: async () => '<team-activity>\nnote\n</team-activity>' })
    await registerHooks(ctx, core)

    const event = {
      tool: 'edit',
      sessionID: 'ses_1',
      agent: 'code',
      messageID: 'msg_1',
      id: 'call_1',
      codemode: false,
      input: { path: 'src/a.ts' },
      status: 'completed' as const,
      result: { content: 'edited', metadata: {} },
    }
    await invokeHook(hooks, 'tool', 'execute.after', event)

    expect(event.result.content).toBe('edited\n\n<team-activity>\nnote\n</team-activity>')
  })

  test('execute.after appends the notice as a text part while keeping a non-text part', async () => {
    const { ctx, hooks } = createFakeV2Context()
    const { core } = createStubCore({ teamNotices: async () => 'team notice' })
    await registerHooks(ctx, core)

    const event = {
      tool: 'edit',
      sessionID: 'ses_1',
      agent: 'code',
      messageID: 'msg_1',
      id: 'call_1',
      codemode: false,
      input: { path: 'src/a.ts' },
      status: 'completed' as const,
      result: {
        content: [
          { type: 'text' as const, text: 'edited' },
          { type: 'file' as const, uri: 'file:///tmp/a.ts', mime: 'text/typescript' },
        ],
        metadata: {},
      },
    }
    await invokeHook(hooks, 'tool', 'execute.after', event)

    expect(event.result.content).toEqual([
      { type: 'text', text: 'edited' },
      { type: 'file', uri: 'file:///tmp/a.ts', mime: 'text/typescript' },
      { type: 'text', text: 'team notice' },
    ])
  })

  test('execute.after does not request a notice in codemode', async () => {
    const { ctx, hooks } = createFakeV2Context()
    const teamNotices = vi.fn(async () => 'team notice')
    const { core } = createStubCore({ teamNotices })
    await registerHooks(ctx, core)

    const event = {
      tool: 'edit',
      sessionID: 'ses_1',
      agent: 'code',
      messageID: 'msg_1',
      id: 'call_1',
      codemode: true,
      input: { path: 'src/a.ts' },
      status: 'completed' as const,
      result: { content: 'edited', metadata: {} },
    }
    await invokeHook(hooks, 'tool', 'execute.after', event)

    expect(teamNotices).not.toHaveBeenCalled()
    expect(event.result.content).toBe('edited')
  })

  test('execute.after does not request a notice when the result has no content', async () => {
    const { ctx, hooks } = createFakeV2Context()
    const teamNotices = vi.fn(async () => 'team notice')
    const { core } = createStubCore({ teamNotices })
    await registerHooks(ctx, core)

    const event = {
      tool: 'edit',
      sessionID: 'ses_1',
      agent: 'code',
      messageID: 'msg_1',
      id: 'call_1',
      codemode: false,
      input: { path: 'src/a.ts' },
      status: 'completed' as const,
      result: { content: undefined, metadata: {} },
    }
    await invokeHook(hooks, 'tool', 'execute.after', event)

    expect(teamNotices).not.toHaveBeenCalled()
    expect(event.result.content).toBeUndefined()
  })

  test('execute.after does not request a notice for a failed tool', async () => {
    const { ctx, hooks } = createFakeV2Context()
    const teamNotices = vi.fn(async () => 'team notice')
    const { core } = createStubCore({ teamNotices })
    await registerHooks(ctx, core)

    const event = {
      tool: 'edit',
      sessionID: 'ses_1',
      agent: 'code',
      messageID: 'msg_1',
      id: 'call_1',
      codemode: false,
      input: { path: 'src/a.ts' },
      status: 'error' as const,
      error: { message: 'boom' },
    }
    await invokeHook(hooks, 'tool', 'execute.after', event)

    expect(teamNotices).not.toHaveBeenCalled()
  })
})

describe('registerForgeHooksV2 subagent default model', () => {
  function subagentEvent(input: Record<string, unknown> = {}, tool = 'subagent') {
    return {
      tool,
      sessionID: 'ses_1',
      agent: 'code',
      messageID: 'msg_1',
      id: 'call_1',
      input: { agent: 'minion', prompt: 'do work', ...input },
    }
  }

  function agentLookup(model?: { id: string; providerID: string }) {
    return async () => ({
      location: { directory: WORKTREE },
      data: {
        id: 'minion',
        name: 'minion',
        mode: 'subagent',
        hidden: false,
        request: { settings: {}, headers: {}, body: {} },
        permissions: [],
        ...(model ? { model } : {}),
      },
    })
  }

  const defaultModel = async () => ({
    location: { directory: WORKTREE },
    data: { id: 'default-model', modelID: 'default-model', providerID: 'default-provider' },
  })

  test('sets the default model even when the core failed to start', async () => {
    const { ctx, hooks } = createFakeV2Context({
      agent: { get: agentLookup() },
      model: { default: defaultModel },
    })
    await registerForgeHooksV2(ctx, async () => null, { sandboxRequired: false })

    const event = subagentEvent()
    await invokeHook(hooks, 'tool', 'execute.before', event)

    expect(event.input).toEqual({
      agent: 'minion',
      prompt: 'do work',
      model: 'default-provider/default-model',
    })
  })

  test('sets the default model for a new minion launch whose agent has no model', async () => {
    const { ctx, hooks, calls } = createFakeV2Context({
      agent: { get: agentLookup() },
      model: { default: defaultModel },
    })
    const { core, before } = createStubCore()
    await registerHooks(ctx, core)

    const event = subagentEvent()
    await invokeHook(hooks, 'tool', 'execute.before', event)

    expect(calls).toContainEqual({ method: 'agent.get', args: [{ agentID: 'minion' }] })
    expect(calls.map((call) => call.method)).toContain('model.default')
    expect(event.input).toEqual({
      agent: 'minion',
      prompt: 'do work',
      model: 'default-provider/default-model',
    })
    expect(before).toEqual([{ tool: 'task', args: event.input }])
  })

  test('leaves the input alone when the resolved agent has a model', async () => {
    const { ctx, hooks, calls } = createFakeV2Context({
      agent: { get: agentLookup({ id: 'pinned-model', providerID: 'pinned-provider' }) },
      model: { default: defaultModel },
    })
    const { core } = createStubCore()
    await registerHooks(ctx, core)

    const event = subagentEvent()
    await invokeHook(hooks, 'tool', 'execute.before', event)

    expect(calls.map((call) => call.method)).not.toContain('model.default')
    expect(event.input).toEqual({ agent: 'minion', prompt: 'do work' })
  })

  test('leaves the input alone for an agent outside the default-model list', async () => {
    const { ctx, hooks, calls } = createFakeV2Context({
      agent: { get: agentLookup() },
      model: { default: defaultModel },
    })
    const { core } = createStubCore()
    await registerHooks(ctx, core)

    const event = subagentEvent({ agent: 'other' })
    await invokeHook(hooks, 'tool', 'execute.before', event)

    expect(calls.map((call) => call.method)).not.toContain('agent.get')
    expect(calls.map((call) => call.method)).not.toContain('model.default')
    expect(event.input).toEqual({ agent: 'other', prompt: 'do work' })
  })

  test('leaves the input alone when the caller passed a model', async () => {
    const { ctx, hooks, calls } = createFakeV2Context({
      agent: { get: agentLookup() },
      model: { default: defaultModel },
    })
    const { core, before } = createStubCore()
    await registerHooks(ctx, core)

    const event = subagentEvent({ model: 'other-provider/other-model' })
    await invokeHook(hooks, 'tool', 'execute.before', event)

    expect(calls.map((call) => call.method)).not.toContain('agent.get')
    expect(event.input).toEqual({ agent: 'minion', prompt: 'do work', model: 'other-provider/other-model' })
    expect(before).toEqual([{ tool: 'task', args: event.input }])
  })

  test('leaves a continuation of an existing child alone', async () => {
    const { ctx, hooks, calls } = createFakeV2Context({
      agent: { get: agentLookup() },
      model: { default: defaultModel },
    })
    const { core } = createStubCore()
    await registerHooks(ctx, core)

    const event = subagentEvent({ sessionID: 'ses_child' })
    await invokeHook(hooks, 'tool', 'execute.before', event)

    expect(calls.map((call) => call.method)).not.toContain('agent.get')
    expect(event.input).toEqual({ agent: 'minion', prompt: 'do work', sessionID: 'ses_child' })
  })

  test('leaves the input alone for other tools', async () => {
    const { ctx, hooks, calls } = createFakeV2Context({
      agent: { get: agentLookup() },
      model: { default: defaultModel },
    })
    const { core } = createStubCore()
    await registerHooks(ctx, core)

    const event = subagentEvent({}, 'grep')
    await invokeHook(hooks, 'tool', 'execute.before', event)

    expect(calls.map((call) => call.method)).not.toContain('agent.get')
    expect(event.input).toEqual({ agent: 'minion', prompt: 'do work' })
  })

  test('leaves the input alone when the agent lookup fails', async () => {
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {})
    const { ctx, hooks } = createFakeV2Context({
      agent: {
        get: async () => {
          throw new Error('agent lookup failed')
        },
      },
      model: { default: defaultModel },
    })
    const { core, before } = createStubCore()
    await registerHooks(ctx, core)

    const event = subagentEvent()
    await invokeHook(hooks, 'tool', 'execute.before', event)

    expect(event.input).toEqual({ agent: 'minion', prompt: 'do work' })
    expect(before).toEqual([{ tool: 'task', args: event.input }])
    expect(errorSpy).toHaveBeenCalled()
    errorSpy.mockRestore()
  })

  test('leaves the input alone when resolving the default model fails', async () => {
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {})
    const { ctx, hooks } = createFakeV2Context({
      agent: { get: agentLookup() },
      model: {
        default: async () => {
          throw new Error('model lookup failed')
        },
      },
    })
    const { core, before } = createStubCore()
    await registerHooks(ctx, core)

    const event = subagentEvent()
    await invokeHook(hooks, 'tool', 'execute.before', event)

    expect(event.input).toEqual({ agent: 'minion', prompt: 'do work' })
    expect(before).toEqual([{ tool: 'task', args: event.input }])
    expect(errorSpy).toHaveBeenCalled()
    errorSpy.mockRestore()
  })

  test('leaves the input alone when no default model is configured', async () => {
    const { ctx, hooks } = createFakeV2Context({
      agent: { get: agentLookup() },
      model: { default: async () => ({ location: { directory: WORKTREE }, data: null }) },
    })
    const { core } = createStubCore()
    await registerHooks(ctx, core)

    const event = subagentEvent()
    await invokeHook(hooks, 'tool', 'execute.before', event)

    expect(event.input).toEqual({ agent: 'minion', prompt: 'do work' })
  })
})

describe('registerForgeHooksV2 loop minion model', () => {
  function subagentEvent(input: Record<string, unknown> = {}) {
    return {
      tool: 'subagent',
      sessionID: 'ses_lead',
      agent: 'lead-loop',
      messageID: 'msg_1',
      id: 'call_1',
      input: { agent: 'minion', prompt: 'do work', ...input },
    }
  }

  function agentLookup(model?: { id: string; providerID: string }) {
    return async () => ({
      location: { directory: WORKTREE },
      data: {
        id: 'minion',
        name: 'minion',
        mode: 'subagent',
        hidden: false,
        request: { settings: {}, headers: {}, body: {} },
        permissions: [],
        ...(model ? { model } : {}),
      },
    })
  }

  const defaultModel = async () => ({
    location: { directory: WORKTREE },
    data: { id: 'default-model', modelID: 'default-model', providerID: 'default-provider' },
  })

  test('applies the loop model with its variant to a new minion launch', async () => {
    const loopMinionModel = vi.fn(async () => 'prov/loop#high')
    const { ctx, hooks } = createFakeV2Context({
      agent: { get: agentLookup() },
      model: { default: defaultModel },
    })
    const { core, before } = createStubCore({ loopMinionModel })
    await registerHooks(ctx, core)

    const event = subagentEvent()
    await invokeHook(hooks, 'tool', 'execute.before', event)

    expect(loopMinionModel).toHaveBeenCalledWith('ses_lead')
    expect(event.input).toEqual({ agent: 'minion', prompt: 'do work', model: 'prov/loop#high' })
    expect(before).toEqual([{ tool: 'task', args: event.input }])
  })

  test('replaces a caller-passed model for a minion in a loop', async () => {
    const loopMinionModel = vi.fn(async () => 'prov/loop#high')
    const { ctx, hooks, calls } = createFakeV2Context({
      agent: { get: agentLookup() },
      model: { default: defaultModel },
    })
    const { core, before } = createStubCore({ loopMinionModel })
    await registerHooks(ctx, core)

    const event = subagentEvent({ model: 'other-provider/other-model' })
    await invokeHook(hooks, 'tool', 'execute.before', event)

    expect(calls.map((call) => call.method)).not.toContain('agent.get')
    expect(event.input).toEqual({ agent: 'minion', prompt: 'do work', model: 'prov/loop#high' })
    expect(before).toEqual([{ tool: 'task', args: event.input }])
  })

  test('leaves a resumed minion session alone', async () => {
    const loopMinionModel = vi.fn(async () => 'prov/loop#high')
    const { ctx, hooks } = createFakeV2Context({
      agent: { get: agentLookup() },
      model: { default: defaultModel },
    })
    const { core, before } = createStubCore({ loopMinionModel })
    await registerHooks(ctx, core)

    const event = subagentEvent({ sessionID: 'ses_child' })
    await invokeHook(hooks, 'tool', 'execute.before', event)

    expect(loopMinionModel).not.toHaveBeenCalled()
    expect(event.input).toEqual({ agent: 'minion', prompt: 'do work', sessionID: 'ses_child' })
    expect(before).toEqual([{ tool: 'task', args: event.input }])
  })

  test('leaves other subagents alone', async () => {
    const loopMinionModel = vi.fn(async () => 'prov/loop#high')
    const { ctx, hooks } = createFakeV2Context({
      agent: { get: agentLookup() },
      model: { default: defaultModel },
    })
    const { core } = createStubCore({ loopMinionModel })
    await registerHooks(ctx, core)

    const event = subagentEvent({ agent: 'explore' })
    await invokeHook(hooks, 'tool', 'execute.before', event)

    expect(loopMinionModel).not.toHaveBeenCalled()
    expect(event.input).toEqual({ agent: 'explore', prompt: 'do work' })
  })

  test('leaves a minion launch outside a loop untouched', async () => {
    const loopMinionModel = vi.fn(async () => null)
    const { ctx, hooks } = createFakeV2Context({
      agent: { get: agentLookup({ id: 'pinned-model', providerID: 'pinned-provider' }) },
      model: { default: defaultModel },
    })
    const { core, before } = createStubCore({ loopMinionModel })
    await registerHooks(ctx, core)

    const event = subagentEvent()
    await invokeHook(hooks, 'tool', 'execute.before', event)

    expect(loopMinionModel).toHaveBeenCalledWith('ses_lead')
    expect(event.input).toEqual({ agent: 'minion', prompt: 'do work' })
    expect(before).toEqual([{ tool: 'task', args: event.input }])
  })

  test('leaves the input unchanged when the loop model lookup throws', async () => {
    const { logger: capturingLogger, logs } = createCapturingLogger()
    const loopMinionModel = vi.fn(async () => {
      throw new Error('loop lookup failed')
    })
    const { ctx, hooks } = createFakeV2Context({
      agent: { get: agentLookup({ id: 'pinned-model', providerID: 'pinned-provider' }) },
      model: { default: defaultModel },
    })
    const { core, before } = createStubCore({ loopMinionModel, logger: capturingLogger })
    await registerHooks(ctx, core)

    const event = subagentEvent()
    await invokeHook(hooks, 'tool', 'execute.before', event)

    expect(event.input).toEqual({ agent: 'minion', prompt: 'do work' })
    expect(before).toEqual([{ tool: 'task', args: event.input }])
    expect(logs).toContainEqual({
      level: 'log',
      message: '[forge] Failed to resolve the loop model for a minion launch: loop lookup failed',
    })
  })
})

describe('registerForgeHooksV2 retry hook', () => {
  function retryEvent(overrides: Record<string, unknown> = {}) {
    return {
      sessionID: 'ses_child',
      agent: 'minion',
      model: { providerID: 'prov', id: 'refused', variant: 'high' },
      error: { type: 'ProviderAuthError', message: 'invalid api key', status: 403 },
      attempt: 1,
      decision: { retry: false } as { retry: false } | { retry: true; delay: number },
      ...overrides,
    }
  }

  test('switches to the fallback model and retries with the returned delay', async () => {
    const handleProviderRetry = vi.fn(async () => ({
      model: { providerID: 'prov', modelID: 'next' },
      variant: 'max',
      delayMs: 2500,
    }))
    const get = vi.fn(async () => ({
      id: 'ses_child',
      model: { providerID: 'prov', id: 'refused', variant: 'high' },
    }))
    const switchModel = vi.fn(async () => {})
    const { ctx, hooks } = createFakeV2Context({ session: { get, switchModel } })
    const { core } = createStubCore({ handleProviderRetry })
    await registerHooks(ctx, core)

    const event = retryEvent()
    await invokeHook(hooks, 'session', 'retry', event)

    expect(handleProviderRetry).toHaveBeenCalledWith({
      sessionId: 'ses_child',
      agent: 'minion',
      model: { providerID: 'prov', modelID: 'refused' },
      error: { name: 'ProviderAuthError', message: 'invalid api key', statusCode: 403 },
      willRetry: false,
      attempt: 1,
    })
    expect(get).toHaveBeenCalledWith({ sessionID: 'ses_child' })
    expect(switchModel).toHaveBeenCalledWith({
      sessionID: 'ses_child',
      model: { providerID: 'prov', id: 'next', variant: 'max' },
    })
    expect(event.decision).toEqual({ retry: true, delay: 2500 })
  })

  test('keeps the decision when the core returns null', async () => {
    const handleProviderRetry = vi.fn(async () => null)
    const get = vi.fn(async () => ({ id: 'ses_child', model: { providerID: 'prov', id: 'refused' } }))
    const switchModel = vi.fn(async () => {})
    const { ctx, hooks } = createFakeV2Context({ session: { get, switchModel } })
    const { core } = createStubCore({ handleProviderRetry })
    await registerHooks(ctx, core)

    const event = retryEvent({ decision: { retry: true, delay: 777 } })
    await invokeHook(hooks, 'session', 'retry', event)

    expect(handleProviderRetry).toHaveBeenCalledWith(expect.objectContaining({ willRetry: true }))
    expect(get).not.toHaveBeenCalled()
    expect(switchModel).not.toHaveBeenCalled()
    expect(event.decision).toEqual({ retry: true, delay: 777 })
  })

  test('keeps the decision when another plugin already switched the session model', async () => {
    const handleProviderRetry = vi.fn(async () => ({
      model: { providerID: 'prov', modelID: 'next' },
      delayMs: 1000,
    }))
    const get = vi.fn(async () => ({
      id: 'ses_child',
      model: { providerID: 'prov', id: 'next' },
    }))
    const switchModel = vi.fn(async () => {})
    const { ctx, hooks } = createFakeV2Context({ session: { get, switchModel } })
    const { core } = createStubCore({ handleProviderRetry })
    await registerHooks(ctx, core)

    const event = retryEvent({ decision: { retry: true, delay: 4321 } })
    await invokeHook(hooks, 'session', 'retry', event)

    expect(get).toHaveBeenCalledWith({ sessionID: 'ses_child' })
    expect(switchModel).not.toHaveBeenCalled()
    expect(event.decision).toEqual({ retry: true, delay: 4321 })
  })

  test('still retries with at least 5000 ms when switching the model fails', async () => {
    const handleProviderRetry = vi.fn(async () => ({
      model: { providerID: 'prov', modelID: 'next' },
      delayMs: 100,
    }))
    const get = vi.fn(async () => ({
      id: 'ses_child',
      model: { providerID: 'prov', id: 'refused', variant: 'high' },
    }))
    const switchModel = vi.fn(async () => {
      throw new Error('switch failed')
    })
    const { logger: capturingLogger, logs } = createCapturingLogger()
    const { ctx, hooks } = createFakeV2Context({ session: { get, switchModel } })
    const { core } = createStubCore({ handleProviderRetry, logger: capturingLogger })
    await registerHooks(ctx, core)

    const event = retryEvent()
    await invokeHook(hooks, 'session', 'retry', event)

    expect(event.decision).toEqual({ retry: true, delay: 5000 })
    expect(logs).toContainEqual({
      level: 'log',
      message: '[forge] Failed to switch the model for session ses_child during provider retry: switch failed',
    })
  })

  test('keeps a switch-failure delay larger than 5000 ms', async () => {
    const handleProviderRetry = vi.fn(async () => ({
      model: { providerID: 'prov', modelID: 'next' },
      delayMs: 7000,
    }))
    const get = vi.fn(async () => ({
      id: 'ses_child',
      model: { providerID: 'prov', id: 'refused', variant: 'high' },
    }))
    const switchModel = vi.fn(async () => {
      throw new Error('switch failed')
    })
    const { ctx, hooks } = createFakeV2Context({ session: { get, switchModel } })
    const { core } = createStubCore({ handleProviderRetry })
    await registerHooks(ctx, core)

    const event = retryEvent()
    await invokeHook(hooks, 'session', 'retry', event)

    expect(event.decision).toEqual({ retry: true, delay: 7000 })
  })

  test('leaves a non-loop session untouched without looking it up', async () => {
    const handleProviderRetry = vi.fn(async () => null)
    const get = vi.fn(async () => ({ id: 'ses_child', model: { providerID: 'prov', id: 'refused' } }))
    const switchModel = vi.fn(async () => {})
    const { ctx, hooks } = createFakeV2Context({ session: { get, switchModel } })
    const { core } = createStubCore({ handleProviderRetry })
    await registerHooks(ctx, core)

    const event = retryEvent()
    await invokeHook(hooks, 'session', 'retry', event)

    expect(handleProviderRetry).toHaveBeenCalledTimes(1)
    expect(get).not.toHaveBeenCalled()
    expect(switchModel).not.toHaveBeenCalled()
    expect(event.decision).toEqual({ retry: false })
  })

  test('logs a hook failure and leaves the decision untouched', async () => {
    const handleProviderRetry = vi.fn(async () => {
      throw new Error('kernel panic')
    })
    const get = vi.fn(async () => ({ id: 'ses_child', model: { providerID: 'prov', id: 'refused' } }))
    const switchModel = vi.fn(async () => {})
    const { logger: capturingLogger, logs } = createCapturingLogger()
    const { ctx, hooks } = createFakeV2Context({ session: { get, switchModel } })
    const { core } = createStubCore({ handleProviderRetry, logger: capturingLogger })
    await registerHooks(ctx, core)

    const event = retryEvent({ decision: { retry: true, delay: 123 } })
    await invokeHook(hooks, 'session', 'retry', event)

    expect(event.decision).toEqual({ retry: true, delay: 123 })
    expect(get).not.toHaveBeenCalled()
    expect(switchModel).not.toHaveBeenCalled()
    expect(logs).toContainEqual({
      level: 'log',
      message: '[forge] Provider retry handling failed for session ses_child: kernel panic',
    })
  })
})

describe('registerForgeHooksV2 shell hook', () => {
  test('create.before routes a sandboxed loop worktree through the shim', async () => {
    const { ctx, hooks } = createFakeV2Context({
      location: { directory: WORKTREE, project: { directory: PROJECT } },
    })
    const { core } = createStubCore({
      shellShimPath: '/data/forge-shell',
      resolveSandboxForDirectory: async (directory) =>
        directory === WORKTREE ? sandboxContext() : null,
    })
    await registerHooks(ctx, core)

    const event = shellEvent()
    await invokeHook(hooks, 'shell', 'create.before', event)

    expect(event.shell).toBe('/data/forge-shell')
    expect(event.env[SHIM_ENV_CONTAINER]).toBe(CONTAINER)
    expect(event.command).toBe('echo hi')
    expect(event.cwd).toBe(WORKTREE)
  })

  test('create.before leaves a non-loop location untouched', async () => {
    const { ctx, hooks } = createFakeV2Context({
      location: { directory: PROJECT, project: { directory: PROJECT } },
    })
    const { core } = createStubCore({ shellShimPath: '/data/forge-shell' })
    await registerHooks(ctx, core)

    const event = shellEvent({ cwd: PROJECT })
    await invokeHook(hooks, 'shell', 'create.before', event)

    expect(event.shell).toBe('/bin/zsh')
    expect(event.env[SHIM_ENV_CONTAINER]).toBeUndefined()
  })

  test('create.before resolves a canonical project shell by its cwd', async () => {
    const seen: string[] = []
    const { ctx, hooks } = createFakeV2Context({
      location: { directory: PROJECT, project: { directory: PROJECT } },
    })
    const { core } = createStubCore({
      shellShimPath: '/data/forge-shell',
      resolveSandboxForDirectory: async (directory) => {
        seen.push(directory)
        return directory === WORKTREE ? sandboxContext() : null
      },
    })
    await registerHooks(ctx, core)

    const event = shellEvent()
    await invokeHook(hooks, 'shell', 'create.before', event)

    expect(seen).toEqual([WORKTREE])
    expect(event.shell).toBe('/data/forge-shell')
    expect(event.env[SHIM_ENV_CONTAINER]).toBe(CONTAINER)
  })

  test('create.before rejects when the sandbox cannot be restored', async () => {
    const { ctx, hooks } = createFakeV2Context({
      location: { directory: WORKTREE, project: { directory: PROJECT } },
    })
    const { core } = createStubCore({
      shellShimPath: '/data/forge-shell',
      resolveSandboxForDirectory: async () => {
        throw new Error('sandbox restore failed')
      },
    })
    await registerHooks(ctx, core)

    const event = shellEvent()
    await expect(invokeHook(hooks, 'shell', 'create.before', event)).rejects.toThrow('sandbox restore failed')
    expect(event.shell).toBe('/bin/zsh')
    expect(event.env[SHIM_ENV_CONTAINER]).toBeUndefined()
  })

  test('create.before leaves the event untouched when no shim is available', async () => {
    const { ctx, hooks } = createFakeV2Context({
      location: { directory: WORKTREE, project: { directory: PROJECT } },
    })
    const { core } = createStubCore({
      shellShimPath: null,
      resolveSandboxForDirectory: async () => sandboxContext(),
    })
    await registerHooks(ctx, core)

    const event = shellEvent()
    await invokeHook(hooks, 'shell', 'create.before', event)

    expect(event.shell).toBe('/bin/zsh')
    expect(event.env[SHIM_ENV_CONTAINER]).toBeUndefined()
  })
})

describe('registerForgeHooksV2 shell tool sandbox routing', () => {
  const toolContext = { sessionID: 'ses_host', agent: 'code', messageID: 'msg_1', id: 'call_1' }

  async function setup(resolveShellSandbox: ForgeHooksV2Core['resolveShellSandbox']) {
    const fake = createFakeV2Context({ location: { directory: PROJECT, project: { directory: PROJECT } } })
    const shellEvents: Array<ReturnType<typeof shellEvent>> = []
    fake.builtinTools.shell!.execute = async (input) => {
      const event = shellEvent({ command: (input as { command: string }).command, cwd: PROJECT })
      await invokeHook(fake.hooks, 'shell', 'create.before', event)
      shellEvents.push(event)
      return { content: [] }
    }
    const { core } = createStubCore({ shellShimPath: '/data/forge-shell', resolveShellSandbox })
    await registerHooks(fake.ctx, core)
    return { shell: fake.builtinTools.shell!, shellEvents }
  }

  test('routes a sandboxed session shell call through the shim with the original command', async () => {
    const { shell, shellEvents } = await setup(async (sessionID) => (sessionID === 'ses_host' ? sandboxContext('forge-host') : null))

    await shell.execute({ command: 'echo hi' }, toolContext)

    expect(shellEvents).toHaveLength(1)
    expect(shellEvents[0]!.command).toBe('echo hi')
    expect(shellEvents[0]!.shell).toBe('/data/forge-shell')
    expect(shellEvents[0]!.env[SHIM_ENV_CONTAINER]).toBe('forge-host')
  })

  test('leaves a non-sandboxed session shell call untouched', async () => {
    const { shell, shellEvents } = await setup(async () => null)

    await shell.execute({ command: 'echo hi' }, toolContext)

    expect(shellEvents[0]!.command).toBe('echo hi')
    expect(shellEvents[0]!.shell).toBe('/bin/zsh')
    expect(shellEvents[0]!.env[SHIM_ENV_CONTAINER]).toBeUndefined()
  })

  test('routes identical concurrent commands to their own session sandboxes', async () => {
    const fake = createFakeV2Context({ location: { directory: PROJECT, project: { directory: PROJECT } } })
    const commands: string[] = []
    const releases: Array<() => void> = []
    fake.builtinTools.shell!.execute = async (input) => {
      commands.push((input as { command: string }).command)
      await new Promise<void>((resolve) => releases.push(resolve))
      return { content: [] }
    }
    const { core } = createStubCore({
      shellShimPath: '/data/forge-shell',
      resolveShellSandbox: async (sessionID) => sandboxContext(`forge-${sessionID}`),
    })
    await registerHooks(fake.ctx, core)

    const first = fake.builtinTools.shell!.execute({ command: 'make test' }, { ...toolContext, sessionID: 'a' })
    const second = fake.builtinTools.shell!.execute({ command: 'make test' }, { ...toolContext, sessionID: 'b' })
    await vi.waitFor(() => expect(commands).toHaveLength(2))

    const events = commands.map((command) => shellEvent({ command, cwd: PROJECT }))
    await invokeHook(fake.hooks, 'shell', 'create.before', events[1])
    await invokeHook(fake.hooks, 'shell', 'create.before', events[0])
    for (const release of releases) release()
    await Promise.all([first, second])

    expect(events.map((event) => event.command)).toEqual(['make test', 'make test'])
    expect(events.map((event) => event.env[SHIM_ENV_CONTAINER])).toEqual(['forge-a', 'forge-b'])
  })

  test('keeps an unmatched marker on the command so the shell fails instead of running on the host', async () => {
    const { ctx, hooks } = createFakeV2Context({ location: { directory: PROJECT, project: { directory: PROJECT } } })
    const { core } = createStubCore({ shellShimPath: '/data/forge-shell' })
    await registerHooks(ctx, core)

    const command = 'forge-sandbox-required-00000000-0000-0000-0000-000000000000 && echo hi'
    const event = shellEvent({ command, cwd: PROJECT })
    await invokeHook(hooks, 'shell', 'create.before', event)

    expect(event.command).toBe(command)
    expect(event.shell).toBe('/bin/zsh')
  })

  test('propagates a fail-closed sandbox resolution error from the shell tool', async () => {
    const { shell, shellEvents } = await setup(async () => {
      throw new Error('Host sandbox unavailable for the selected session')
    })

    await expect(shell.execute({ command: 'echo hi' }, toolContext)).rejects.toThrow('Host sandbox unavailable')
    expect(shellEvents).toHaveLength(0)
  })
})

describe('registerForgeHooksV2 session hooks', () => {
  function contextAgentLookup(system?: string) {
    return async () => ({
      location: { directory: PROJECT },
      data: {
        id: 'code',
        name: 'code',
        mode: 'primary',
        hidden: false,
        request: { settings: {}, headers: {}, body: {} },
        permissions: [],
        ...(system === undefined ? {} : { system }),
      },
    })
  }

  test('prompt forwards the session, message, and text to the core', async () => {
    const { ctx, hooks } = createFakeV2Context()
    const { core, prompts } = createStubCore()
    await registerHooks(ctx, core)

    await invokeHook(hooks, 'session', 'prompt', {
      sessionID: 'ses_1',
      messageID: 'msg_1',
      prompt: { text: 'hello' },
      delivery: 'queue',
    })

    expect(prompts).toEqual([{ sessionID: 'ses_1', messageID: 'msg_1', text: 'hello' }])
  })

  test('prompt and context sync the sandbox instructions through the session port', async () => {
    const fake = createFakeV2Context()
    const entries = withInstructionEntries(fake.ctx)
    entries.setExisting([{ key: 'forge-sandbox' }])
    const { core, instructionSyncs } = createStubCore()
    await registerHooks(fake.ctx, core)

    await invokeHook(fake.hooks, 'session', 'prompt', {
      sessionID: 'ses_1',
      messageID: 'msg_1',
      prompt: { text: 'hello' },
      delivery: 'queue',
    })
    await invokeHook(fake.hooks, 'session', 'context', { sessionID: 'ses_2', agent: 'code', system: [], messages: [] })

    expect(instructionSyncs.map((sync) => sync.sessionID)).toEqual(['ses_1', 'ses_2'])

    const adapter = instructionSyncs[0]!.entries
    await expect(adapter.list('ses_1')).resolves.toEqual([{ key: 'forge-sandbox' }])
    await adapter.put({ sessionID: 'ses_1', key: 'forge-sandbox', value: 'note' })

    expect(entries.lists).toEqual(['ses_1'])
    expect(entries.entry.put).toHaveBeenCalledWith({ sessionID: 'ses_1', key: 'forge-sandbox', value: 'note' })
    expect(entries.puts).toEqual([{ sessionID: 'ses_1', key: 'forge-sandbox', value: 'note' }])
  })

  test('prompt and context sync the team instructions through the session port', async () => {
    const fake = createFakeV2Context()
    const entries = withInstructionEntries(fake.ctx)
    entries.setExisting([{ key: 'forge-team' }])
    const { core, teamInstructionSyncs } = createStubCore()
    await registerHooks(fake.ctx, core)

    await invokeHook(fake.hooks, 'session', 'prompt', {
      sessionID: 'ses_1',
      messageID: 'msg_1',
      prompt: { text: 'hello' },
      delivery: 'queue',
    })
    await invokeHook(fake.hooks, 'session', 'context', { sessionID: 'ses_2', agent: 'code', system: [], messages: [] })

    expect(teamInstructionSyncs.map((sync) => sync.sessionID)).toEqual(['ses_1', 'ses_2'])

    const adapter = teamInstructionSyncs[0]!.entries
    await expect(adapter.list('ses_1')).resolves.toEqual([{ key: 'forge-team' }])
    await adapter.put({ sessionID: 'ses_1', key: 'forge-team', value: 'note' })

    expect(entries.lists).toEqual(['ses_1'])
    expect(entries.entry.put).toHaveBeenCalledWith({ sessionID: 'ses_1', key: 'forge-team', value: 'note' })
    expect(entries.puts).toEqual([{ sessionID: 'ses_1', key: 'forge-team', value: 'note' }])
  })

  test('context appends the architect reminder without touching the system parts', async () => {
    const { ctx, hooks } = createFakeV2Context()
    const { core, instructionSyncs } = createStubCore()
    await registerHooks(ctx, core)

    const messages = [
      { role: 'user', content: [{ type: 'text', text: 'plan this' }] },
      { role: 'assistant', content: [{ type: 'text', text: 'ok' }] },
    ]
    const event = { sessionID: 'ses_1', agent: 'architect', system: [], messages }
    await invokeHook(hooks, 'session', 'context', event)

    expect(event.system).toEqual([])
    expect(instructionSyncs.map((sync) => sync.sessionID)).toEqual(['ses_1'])
    expect(messages[0]!.content).toEqual([
      { type: 'text', text: 'plan this' },
      { type: 'text', text: buildArchitectReminder() },
    ])
    expect(messages[1]!.content).toEqual([{ type: 'text', text: 'ok' }])
  })

  test('context appends no reminder for a non-architect agent', async () => {
    const { ctx, hooks } = createFakeV2Context()
    const { core } = createStubCore()
    await registerHooks(ctx, core)

    const messages = [{ role: 'user', content: [{ type: 'text', text: 'implement this' }] }]
    const event = { sessionID: 'ses_1', agent: 'code', system: [], messages }
    await invokeHook(hooks, 'session', 'context', event)

    expect(messages[0]!.content).toEqual([{ type: 'text', text: 'implement this' }])
  })

  test('context inserts the agent system addendum after the base prompt', async () => {
    const { ctx, hooks } = createFakeV2Context({ agent: { get: contextAgentLookup() } })
    const { core } = createStubCore({
      systemAddendumFor: (agent) => (agent === 'code' ? 'ADDENDUM' : null),
    })
    await registerHooks(ctx, core)

    const event = {
      sessionID: 'ses_1',
      agent: 'code',
      system: [
        { type: 'text', text: 'base' },
        { type: 'text', text: 'instructions' },
      ],
      messages: [],
    }
    await invokeHook(hooks, 'session', 'context', event)

    expect(event.system).toEqual([
      { type: 'text', text: 'base' },
      { type: 'text', text: 'ADDENDUM' },
      { type: 'text', text: 'instructions' },
    ])
  })

  test('context omits the agent system addendum when the user configured a system prompt', async () => {
    const { ctx, hooks } = createFakeV2Context({ agent: { get: contextAgentLookup('user prompt') } })
    const { core } = createStubCore({
      systemAddendumFor: (agent) => (agent === 'code' ? 'ADDENDUM' : null),
    })
    await registerHooks(ctx, core)

    const event = {
      sessionID: 'ses_1',
      agent: 'code',
      system: [
        { type: 'text', text: 'base' },
        { type: 'text', text: 'instructions' },
      ],
      messages: [],
    }
    await invokeHook(hooks, 'session', 'context', event)

    expect(event.system).toEqual([
      { type: 'text', text: 'base' },
      { type: 'text', text: 'instructions' },
    ])
  })

  test('context keeps the agent system addendum when the agent lookup fails', async () => {
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {})
    const { ctx, hooks } = createFakeV2Context({
      agent: {
        get: async () => {
          throw new Error('agent lookup failed')
        },
      },
    })
    const { core } = createStubCore({
      systemAddendumFor: (agent) => (agent === 'code' ? 'ADDENDUM' : null),
    })
    await registerHooks(ctx, core)

    const event = { sessionID: 'ses_1', agent: 'code', system: [{ type: 'text', text: 'base' }], messages: [] }
    await invokeHook(hooks, 'session', 'context', event)

    expect(event.system).toEqual([
      { type: 'text', text: 'base' },
      { type: 'text', text: 'ADDENDUM' },
    ])
    expect(errorSpy).toHaveBeenCalled()
    errorSpy.mockRestore()
  })

  test('context inserts no addendum for an agent without one', async () => {
    const { ctx, hooks, calls } = createFakeV2Context({ agent: { get: contextAgentLookup() } })
    const { core } = createStubCore({
      systemAddendumFor: (agent) => (agent === 'code' ? 'ADDENDUM' : null),
    })
    await registerHooks(ctx, core)

    const event = { sessionID: 'ses_1', agent: 'auditor', system: [{ type: 'text', text: 'base' }], messages: [] }
    await invokeHook(hooks, 'session', 'context', event)

    expect(event.system).toEqual([
      { type: 'text', text: 'base' },
    ])
    expect(calls.map((call) => call.method)).not.toContain('agent.get')
  })

  test('compaction appends the context to the system parts', async () => {
    const { ctx, hooks } = createFakeV2Context()
    const { core } = createStubCore()
    await registerHooks(ctx, core)

    const event = { sessionID: 'ses_1', system: [], messages: [] }
    await invokeHook(hooks, 'session', 'compaction', event)

    expect(event.system).toEqual([{ type: 'text', text: 'compaction context' }])
  })

  test('compaction keeps context additions alongside the real session hook prompt', async () => {
    const sessionHooks = createSessionHooks('proj_compaction', logger)
    const { ctx, hooks } = createFakeV2Context()
    const { core } = createStubCore({ compacting: sessionHooks.onCompacting })
    await registerHooks(ctx, core)

    const event = { sessionID: 'ses_1', system: [] as Array<{ type: string; text: string }>, messages: [] }
    await invokeHook(hooks, 'session', 'compaction', event)

    expect(event.system.map((part) => part.text)).toEqual([
      expect.stringContaining('Your summary will be the ONLY context after compaction'),
      'compaction context',
    ])
  })
})

describe('registerForgeHooksV2 experimental idle hook', () => {
  async function idleEvent(sessionID: string, background: unknown[]) {
    const { ctx, hooks } = createFakeV2Context()
    const { core } = createStubCore()
    await registerHooks(ctx, core)
    await invokeHook(hooks, 'session', 'experimental.idle', { sessionID, background })
  }

  test('records background work owned by the idle session with its labels', async () => {
    __resetIdleGate()
    await idleEvent('ses_own', [
      { kind: 'shell', sessionID: 'ses_own', shellID: 'shell_1', command: 'pnpm dev' },
      { kind: 'subagent', sessionID: 'ses_own', childSessionID: 'ses_child', agent: 'code', description: 'audit helpers' },
    ])
    expect(getPendingBackgroundWork('ses_own')?.jobs).toEqual([
      { kind: 'shell', label: 'pnpm dev' },
      { kind: 'subagent', label: 'audit helpers' },
    ])
  })

  test('records a newer job kind such as codemode by its job ID', async () => {
    __resetIdleGate()
    await idleEvent('ses_own', [{ kind: 'codemode', sessionID: 'ses_own', jobID: 'job_123' }])
    expect(getPendingBackgroundWork('ses_own')?.jobs).toEqual([{ kind: 'codemode', label: 'job_123' }])
  })

  test('ignores background work owned only by a descendant session', async () => {
    __resetIdleGate()
    await idleEvent('ses_parent', [{ kind: 'subagent', sessionID: 'ses_child', agent: 'code', description: 'audit helpers' }])
    expect(hasPendingBackgroundWork('ses_parent')).toBe(false)
  })

  test('clears the marker when the session has no remaining work', async () => {
    __resetIdleGate()
    recordIdleBackgroundWork('ses_done', [{ kind: 'shell', label: 'pnpm dev' }])
    await idleEvent('ses_done', [])
    expect(hasPendingBackgroundWork('ses_done')).toBe(false)
  })
})

describe('generated shim', () => {
  test('passes through to the host shell when no container env is set', () => {
    const dir = mkdtempSync(join(tmpdir(), 'forge-hooks-shim-'))
    onTestFinished(() => rmSync(dir, { recursive: true, force: true }))
    const shim = ensureShellShim(dir, logger)
    expect(shim).not.toBeNull()

    const env = { ...process.env }
    delete env[SHIM_ENV_CONTAINER]
    const result = spawnSync(shim!, ['-c', 'echo ok'], { env, encoding: 'utf-8' })

    expect(result.status).toBe(0)
    expect(result.stdout.trim()).toBe('ok')
  })
})

describe('createForgeCore integration', () => {
  const tempDirs: string[] = []
  let core: ForgeCore | null = null
  let coreDataDir: string | null = null

  afterEach(async () => {
    await core?.cleanup()
    core = null
    for (const dir of tempDirs.splice(0)) {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  function tempDir(prefix: string): string {
    const dir = mkdtempSync(join(tmpdir(), prefix))
    tempDirs.push(dir)
    return dir
  }

  async function buildCore(config: PluginConfig = {}): Promise<ForgeCore> {
    const directory = tempDir('forge-hooks-project-')
    const dataDir = join(directory, 'memory')
    coreDataDir = dataDir
    const { client } = createFakeForgeClient()
    core = await createForgeCore(
      { dataDir, ...config },
      { directory, projectId: 'proj_hooks', projectRoot: directory, client, registerWorkspaceAdapter: () => {} },
    )
    return core
  }

  function runningSandboxLoopRow(projectId: string, worktreeDir: string): LoopRow {
    return {
      projectId,
      loopName: 'hooks-loop',
      status: 'running',
      currentSessionId: 'ses_loop',
      worktree: true,
      worktreeDir,
      worktreeBranch: null,
      projectDir: worktreeDir,
      maxIterations: 10,
      iteration: 1,
      auditCount: 0,
      errorCount: 0,
      phase: 'coding',
      executionModel: null,
      auditorModel: null,
      modelFailed: false,
      sandbox: true,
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
    }
  }

  test('gates the architect reminder on the agent and the transform config', async () => {
    const built = await buildCore()
    const architect = buildAgents().architect.displayName

    expect(built.architectReminderFor(architect)).toBe(buildArchitectReminder())
    expect(built.architectReminderFor('code')).toBeNull()
    expect(built.architectReminderFor(undefined)).toBeNull()
  })

  test('resolves the system addendum for the code agent only', async () => {
    const built = await buildCore()

    expect(built.systemAddendumFor('code')).toBe(buildAgents(resolvePromptsDir()).code.systemAddendum)
    expect(built.systemAddendumFor('architect')).toBeNull()
    expect(built.systemAddendumFor(undefined)).toBeNull()
  })

  test('architect reminder narrows with grouped question rounds before storing', () => {
    const reminder = buildArchitectReminder()

    expect(reminder).toContain('grouped `question` rounds')
    expect(reminder).toContain('Once the plan is stored, do not call the `question` tool')
  })

  test('omits the architect reminder when the transform is disabled', async () => {
    const built = await buildCore({ messagesTransform: { enabled: false } })

    expect(built.architectReminderFor(buildAgents().architect.displayName)).toBeNull()
  })

  test('fails closed for a sandboxed loop worktree and ignores other directories', async () => {
    const built = await buildCore({ sandbox: { enabled: true, image: 'forge-hooks-missing-image:latest' } })
    const worktree = tempDir('forge-hooks-worktree-')

    const db = initializeDatabase(coreDataDir!)
    const loopsRepo = createLoopsRepo(db)
    try {
      loopsRepo.insert(runningSandboxLoopRow('proj_hooks', worktree), { lastAuditResult: null })

      await expect(built.resolveSandboxForDirectory(worktree, { throwOnRestoreError: true })).rejects.toThrow()
      await expect(built.resolveSandboxForDirectory(join(tmpdir(), 'forge-hooks-unrelated'))).resolves.toBeNull()

      loopsRepo.setStatus('proj_hooks', 'hooks-loop', 'completed')
      await expect(built.resolveSandboxForDirectory(worktree, { throwOnRestoreError: true })).resolves.toBeNull()
    } finally {
      closeDatabase(db)
    }
  })

  test('bridges the real core compaction prompt into the V2 system parts', async () => {
    const built = await buildCore()
    const { ctx, hooks } = createFakeV2Context()
    await registerHooks(ctx, built)

    const event = {
      sessionID: 'ses_compaction',
      system: [{ type: 'text', text: 'existing system context' }] as Array<{ type: string; text: string }>,
      messages: [],
    }
    await invokeHook(hooks, 'session', 'compaction', event)

    expect(event.system).toHaveLength(2)
    expect(event.system[0]).toEqual({ type: 'text', text: 'existing system context' })
    expect(event.system[1]!.type).toBe('text')
    expect(event.system[1]!.text).toContain('Your summary will be the ONLY context after compaction')
  })

  test('omits the compaction prompt when the core disables customPrompt', async () => {
    const built = await buildCore({ compaction: { customPrompt: false } })
    const { ctx, hooks } = createFakeV2Context()
    await registerHooks(ctx, built)

    const event = { sessionID: 'ses_compaction', system: [] as Array<{ type: string; text: string }>, messages: [] }
    await invokeHook(hooks, 'session', 'compaction', event)

    expect(event.system).toEqual([])
  })
})
