import { describe, test, expect, vi } from 'vitest'
import { buildAgents } from '../../src/agents'
import { createConfigHandler } from '../../src/config'
import { registerForgeAgentsV2, registerForgeCommandsV2, registerLoopModelSettingsV2, resolveForgeConfigMaps } from '../../src/host/v2-config'
import { DEFAULT_LOOP_MODEL_INPUT_LIMIT } from '../../src/constants/loop'
import { createFakeV2Context, type RecordedCommand } from '../helpers/fake-v2-context'

function configMaps() {
  return resolveForgeConfigMaps(createConfigHandler(buildAgents()))
}

function permissionsOf(agent: { info: Record<string, any> }) {
  return agent.info.permissions as Array<{ action: string; resource: string; effect: string }>
}

function requireCommand(commands: RecordedCommand[], name: string): RecordedCommand {
  const command = commands.find((entry) => entry.name === name)
  if (!command) throw new Error(`Command ${name} not registered`)
  return command
}

describe('resolveForgeConfigMaps', () => {
  test('resolves the agent and command maps from createConfigHandler', async () => {
    const cfg = await configMaps()

    expect(Object.keys(cfg.agent)).toEqual(expect.arrayContaining(['code', 'architect', 'auditor', 'build', 'plan']))
    expect(Object.keys(cfg.command)).toEqual(expect.arrayContaining(['execute-plan', 'loop-cancel']))
    for (const removed of ['review', 'review-plan', 'loop-status']) {
      expect(cfg.command).not.toHaveProperty(removed)
    }
  })

  test('drops only the malformed agent and command entries', async () => {
    const applyConfig = createConfigHandler(buildAgents())
    const cfg = await resolveForgeConfigMaps(async (doc) => {
      await applyConfig(doc)
      doc.agent = { ...doc.agent, broken: { mode: 'not-a-mode' } }
      doc.command = { ...doc.command, broken: { template: 42 } }
    })

    expect(cfg.agent.broken).toBeUndefined()
    expect(cfg.command.broken).toBeUndefined()
    expect(Object.keys(cfg.agent)).toEqual(expect.arrayContaining(['code', 'architect', 'auditor']))
    expect(Object.keys(cfg.command)).toEqual(expect.arrayContaining(['execute-plan', 'loop-cancel']))
    for (const removed of ['review', 'review-plan', 'loop-status']) {
      expect(cfg.command).not.toHaveProperty(removed)
    }
  })
})

describe('registerForgeAgentsV2', () => {
  test('auditor agent keeps its mode, prompt, and excluded tools as deny rules', async () => {
    const cfg = await configMaps()
    const { ctx, agents } = createFakeV2Context()

    await registerForgeAgentsV2(ctx, cfg.agent)

    const auditor = agents.find((agent) => agent.id === 'auditor')
    expect(auditor).toBeDefined()
    expect(auditor?.info.mode).toBe('subagent')
    expect(auditor?.info.system).toBe(buildAgents().auditor.systemPrompt)

    const rules = permissionsOf(auditor!)
    const denies = rules.filter((rule) => rule.effect === 'deny' && rule.resource === '*').map((rule) => rule.action)
    expect(denies).toEqual(
      expect.arrayContaining([
        'edit',
        'plan-write',
        'plan-edit',
        'execute-plan',
        'question',
        'loop-cancel',
        'loop-status',
      ]),
    )
    expect(denies).not.toContain('write')

    const allowAll = rules.findIndex(
      (rule) => rule.action === '*' && rule.resource === '*' && rule.effect === 'allow',
    )
    expect(allowAll).toBeGreaterThanOrEqual(0)
    expect(rules.findIndex((rule) => rule.effect === 'deny')).toBeGreaterThan(allowAll)
  })

  test('maps every V1 agent field onto the V2 agent info', async () => {
    const { ctx, agents } = createFakeV2Context()

    await registerForgeAgentsV2(ctx, {
      custom: {
        description: 'custom agent',
        model: 'anthropic/claude-sonnet-4-5',
        prompt: 'system prompt',
        mode: 'primary',
        hidden: true,
        color: '#abcdef',
        variant: 'fast',
        steps: 12,
        temperature: 0.2,
        permission: { bash: 'deny', read: { 'src/**': 'allow' } },
      },
    })

    const custom = agents.find((agent) => agent.id === 'custom')
    expect(custom?.info).toMatchObject({
      name: 'custom',
      system: 'system prompt',
      description: 'custom agent',
      mode: 'primary',
      hidden: true,
      color: '#abcdef',
      steps: 12,
    })
    expect(custom?.info.model).toEqual({ id: 'claude-sonnet-4-5', providerID: 'anthropic', variant: 'fast' })
    expect(custom?.info.request.body.temperature).toBe(0.2)
    expect(permissionsOf(custom!)).toEqual(
      expect.arrayContaining([
        { action: 'shell', resource: '*', effect: 'deny' },
        { action: 'read', resource: 'src/**', effect: 'allow' },
      ]),
    )
  })

  test('leaves the code agent without a system prompt so OpenCode builds its default', async () => {
    const cfg = await configMaps()
    const { ctx, agents } = createFakeV2Context()

    await registerForgeAgentsV2(ctx, cfg.agent)

    expect(agents.find((agent) => agent.id === 'code')?.info.system).toBeUndefined()
    expect(agents.find((agent) => agent.id === 'auditor')?.info.system).toBeDefined()
  })

  test('keeps the replaced built-in agents hidden and defaults to code', async () => {
    const cfg = await configMaps()
    const { ctx, agents, defaultAgent } = createFakeV2Context()

    await registerForgeAgentsV2(ctx, cfg.agent)

    expect(agents.map((agent) => agent.id)).toEqual(Object.keys(cfg.agent))
    for (const id of ['build', 'plan']) {
      const agent = agents.find((entry) => entry.id === id)
      expect(agent?.info.hidden).toBe(true)
    }
    expect(defaultAgent.id).toBe('code')
  })

  test('allows an existing explore subagent to use the team tools and execute', async () => {
    const { ctx, agents } = createFakeV2Context()
    agents.push({
      id: 'explore',
      info: {
        id: 'explore',
        name: 'explore',
        mode: 'subagent',
        hidden: false,
        request: { settings: {}, headers: {}, body: {} },
        permissions: [{ action: '*', resource: '*', effect: 'deny' }],
      },
    })

    await registerForgeAgentsV2(ctx, {})

    const explore = agents.find((agent) => agent.id === 'explore')
    const rules = permissionsOf(explore!)
    const denyAllIndex = rules.findIndex(
      (rule) => rule.action === '*' && rule.resource === '*' && rule.effect === 'deny',
    )
    expect(denyAllIndex).toBeGreaterThanOrEqual(0)
    for (const action of ['team-note', 'team-read', 'execute']) {
      const index = rules.findIndex(
        (rule) => rule.action === action && rule.resource === '*' && rule.effect === 'allow',
      )
      expect(index).toBeGreaterThan(denyAllIndex)
    }
  })

  test('preserves a user deny rule for explore execute while allowing the team tools', async () => {
    const { ctx, agents } = createFakeV2Context()
    agents.push({
      id: 'explore',
      info: {
        id: 'explore',
        name: 'explore',
        mode: 'subagent',
        hidden: false,
        request: { settings: {}, headers: {}, body: {} },
        permissions: [
          { action: '*', resource: '*', effect: 'deny' },
          { action: 'execute', resource: '*', effect: 'deny' },
        ],
      },
    })

    await registerForgeAgentsV2(ctx, {})

    const rules = permissionsOf(agents.find((agent) => agent.id === 'explore')!)
    const executeRules = rules.filter((rule) => rule.action === 'execute')
    expect(executeRules.at(-1)).toEqual({ action: 'execute', resource: '*', effect: 'deny' })
    expect(rules).toContainEqual({ action: 'team-note', resource: '*', effect: 'allow' })
    expect(rules).toContainEqual({ action: 'team-read', resource: '*', effect: 'allow' })
  })

  test('does not create an explore agent when none exists', async () => {
    const { ctx, agents } = createFakeV2Context()

    await registerForgeAgentsV2(ctx, {})

    expect(agents.find((agent) => agent.id === 'explore')).toBeUndefined()
  })
})

describe('registerForgeAgentsV2 replaceable agents', () => {
  const replaceableCfg = {
    minion: {
      description: 'forge minion',
      prompt: 'forge minion prompt',
      mode: 'subagent' as const,
      model: '',
      permission: { task: 'deny' },
    },
    code: { description: 'forge code', prompt: 'forge code prompt', mode: 'primary' as const, model: '' },
  }

  function userAgentInfo(id: string, system: string) {
    return {
      id,
      name: id,
      mode: 'subagent',
      hidden: false,
      system,
      model: { id: 'user-model', providerID: 'user-provider' },
      request: { settings: {}, headers: {}, body: {} },
      permissions: [],
    }
  }

  test('registers the minion when no user agent exists', async () => {
    const { ctx, agents } = createFakeV2Context()

    await registerForgeAgentsV2(ctx, replaceableCfg)

    expect(agents.find((agent) => agent.id === 'minion')?.info.system).toBe('forge minion prompt')
  })

  test('keeps a user-defined minion and adds only the Forge permission rules', async () => {
    const { ctx, agents } = createFakeV2Context()
    agents.push({ id: 'minion', info: userAgentInfo('minion', 'user minion prompt') })

    await registerForgeAgentsV2(ctx, replaceableCfg)

    const minion = agents.find((agent) => agent.id === 'minion')
    expect(minion?.info.system).toBe('user minion prompt')
    expect(minion?.info.model).toEqual({ id: 'user-model', providerID: 'user-provider' })
    expect(minion?.info.description).toBeUndefined()
    expect(minion?.info.permissions).toContainEqual({ action: 'subagent', resource: '*', effect: 'deny' })
  })

  test('always updates a non-replaceable agent that already exists', async () => {
    const { ctx, agents } = createFakeV2Context()
    agents.push({ id: 'code', info: userAgentInfo('code', 'user code prompt') })

    await registerForgeAgentsV2(ctx, replaceableCfg)

    expect(agents.find((agent) => agent.id === 'code')?.info.system).toBe('forge code prompt')
  })

  test('maps a minion model and variant like any other agent', async () => {
    const { ctx, agents } = createFakeV2Context()

    await registerForgeAgentsV2(ctx, {
      minion: { model: 'anthropic/claude-sonnet-4-5', variant: 'fast', mode: 'subagent' },
    })

    expect(agents.find((agent) => agent.id === 'minion')?.info.model).toEqual({
      id: 'claude-sonnet-4-5',
      providerID: 'anthropic',
      variant: 'fast',
    })
  })
})

describe('registerForgeCommandsV2', () => {
  test('execute-plan command switches to code and substitutes $ARGUMENTS', async () => {
    const cfg = await configMaps()
    const { ctx, calls, commands } = createFakeV2Context()

    await registerForgeCommandsV2(ctx, cfg.command)

    expect(commands.map((command) => command.name)).toEqual(Object.keys(cfg.command))

    const executePlan = commands.find((command) => command.name === 'execute-plan')
    expect(executePlan?.description).toBe(cfg.command['execute-plan'].description)

    await executePlan?.execute({
      sessionID: 'ses_1',
      prompt: { text: 'HEAD~1', files: [{ uri: 'file:///tmp/plan.md' }] },
      delivery: 'queue',
    })

    expect(calls).toContainEqual({
      method: 'session.switchAgent',
      args: [{ sessionID: 'ses_1', agent: 'code' }],
    })

    const prompt = calls.find((call) => call.method === 'session.prompt')
    expect(prompt?.args[0]).toMatchObject({
      sessionID: 'ses_1',
      delivery: 'queue',
      files: [{ uri: 'file:///tmp/plan.md' }],
    })
    const text = (prompt?.args[0] as { text: string }).text
    expect(text).toContain('HEAD~1')
    expect(text).not.toContain('$ARGUMENTS')
  })

  test('inserts arguments literally without interpreting replacement metacharacters', async () => {
    const cfg = await configMaps()
    const { ctx, calls, commands } = createFakeV2Context()

    await registerForgeCommandsV2(ctx, cfg.command)

    const template = cfg.command['execute-plan'].template
    expect(template.split('$ARGUMENTS').length).toBeGreaterThan(1)

    const executePlan = commands.find((command) => command.name === 'execute-plan')
    const input = 'literal $& $$ $` $\' and $ARGUMENTS end'
    await executePlan?.execute({
      sessionID: 'ses_2',
      prompt: { text: input, files: [{ uri: 'file:///tmp/plan.md' }] },
      delivery: 'queue',
    })

    expect(calls).toContainEqual({
      method: 'session.switchAgent',
      args: [{ sessionID: 'ses_2', agent: 'code' }],
    })

    const prompt = calls.find((call) => call.method === 'session.prompt')
    expect(prompt?.args[0]).toMatchObject({
      sessionID: 'ses_2',
      delivery: 'queue',
      files: [{ uri: 'file:///tmp/plan.md' }],
    })
    expect((prompt?.args[0] as { text: string }).text).toBe(template.split('$ARGUMENTS').join(input))
  })

  test('restores the previous agent after the command turn', async () => {
    const cfg = await configMaps()
    let getCount = 0
    const { ctx, calls, commands } = createFakeV2Context({
      session: {
        get: async () => ({ agent: getCount++ === 0 ? 'architect' : 'code' }),
        wait: async () => {},
      },
    })

    await registerForgeCommandsV2(ctx, cfg.command)

    const executePlan = commands.find((command) => command.name === 'execute-plan')
    await executePlan?.execute({
      sessionID: 'ses_1',
      prompt: { text: 'HEAD~1', files: [] },
      delivery: 'queue',
    })

    await vi.waitFor(() => {
      expect(calls.filter((call) => call.method.startsWith('session.')).map((call) => call.method)).toEqual([
        'session.get',
        'session.switchAgent',
        'session.prompt',
        'session.wait',
        'session.get',
        'session.switchAgent',
      ])
    })

    const switches = calls.filter((call) => call.method === 'session.switchAgent')
    expect(switches[0].args).toEqual([{ sessionID: 'ses_1', agent: 'code' }])
    expect(switches[1].args).toEqual([{ sessionID: 'ses_1', agent: 'architect' }])
  })

  test('does not restore when the user switched agents during the turn', async () => {
    const cfg = await configMaps()
    let getCount = 0
    const { ctx, calls, commands } = createFakeV2Context({
      session: {
        get: async () => ({ agent: getCount++ === 0 ? 'architect' : 'auditor' }),
        wait: async () => {},
      },
    })

    await registerForgeCommandsV2(ctx, cfg.command)

    const executePlan = commands.find((command) => command.name === 'execute-plan')
    await executePlan?.execute({
      sessionID: 'ses_1',
      prompt: { text: 'HEAD~1', files: [] },
      delivery: 'queue',
    })

    await vi.waitFor(() => {
      expect(calls.filter((call) => call.method === 'session.get')).toHaveLength(2)
    })

    const switches = calls.filter((call) => call.method === 'session.switchAgent')
    expect(switches).toHaveLength(1)
    expect(switches[0].args).toEqual([{ sessionID: 'ses_1', agent: 'code' }])
  })

  test('does not switch or restore when already on the command agent', async () => {
    const cfg = await configMaps()
    const { ctx, calls, commands } = createFakeV2Context({
      session: {
        get: async () => ({ agent: 'code' }),
        wait: async () => {},
      },
    })

    await registerForgeCommandsV2(ctx, cfg.command)

    const executePlan = commands.find((command) => command.name === 'execute-plan')
    await executePlan?.execute({
      sessionID: 'ses_1',
      prompt: { text: 'HEAD~1', files: [] },
      delivery: 'queue',
    })

    expect(calls.filter((call) => call.method.startsWith('session.')).map((call) => call.method)).toEqual([
      'session.get',
      'session.prompt',
    ])
  })

  test('switches and prompts without restoring when reading the agent fails', async () => {
    const cfg = await configMaps()
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {})
    const { ctx, calls, commands } = createFakeV2Context({
      session: {
        get: async () => {
          throw new Error('get failed')
        },
        wait: async () => {},
      },
    })

    await registerForgeCommandsV2(ctx, cfg.command)

    const executePlan = commands.find((command) => command.name === 'execute-plan')
    await executePlan?.execute({
      sessionID: 'ses_1',
      prompt: { text: 'HEAD~1', files: [] },
      delivery: 'queue',
    })

    expect(calls.filter((call) => call.method.startsWith('session.')).map((call) => call.method)).toEqual([
      'session.get',
      'session.switchAgent',
      'session.prompt',
    ])
    expect(calls.find((call) => call.method === 'session.switchAgent')?.args).toEqual([
      { sessionID: 'ses_1', agent: 'code' },
    ])
    expect(errorSpy).toHaveBeenCalled()
    errorSpy.mockRestore()
  })

  test('resolves execute even when the restore fails', async () => {
    const cfg = await configMaps()
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {})
    const { ctx, calls, commands } = createFakeV2Context({
      session: {
        get: async () => ({ agent: 'architect' }),
        wait: async () => {
          throw new Error('wait failed')
        },
      },
    })

    await registerForgeCommandsV2(ctx, cfg.command)

    const executePlan = commands.find((command) => command.name === 'execute-plan')
    await expect(
      executePlan?.execute({
        sessionID: 'ses_1',
        prompt: { text: 'HEAD~1', files: [] },
        delivery: 'queue',
      }),
    ).resolves.toBeUndefined()

    await vi.waitFor(() => {
      expect(errorSpy).toHaveBeenCalled()
    })
    expect(calls.filter((call) => call.method === 'session.switchAgent')).toHaveLength(1)
    expect(calls.find((call) => call.method === 'session.switchAgent')?.args).toEqual([
      { sessionID: 'ses_1', agent: 'code' },
    ])
    errorSpy.mockRestore()
  })

  test('registers the sandbox, auto-approve, and loop-status commands alongside config commands', async () => {
    const cfg = await configMaps()
    const { ctx, commands } = createFakeV2Context()
    const run = vi.fn(async () => ({ ok: true, summary: 'summary', message: 'message' }))

    await registerForgeCommandsV2(ctx, cfg.command, { run })

    expect(commands.map((command) => command.name)).toEqual(
      expect.arrayContaining([...Object.keys(cfg.command), 'sandbox', 'auto-approve', 'loop-status']),
    )
    expect(commands).toHaveLength(Object.keys(cfg.command).length + 3)
    expect(commands.find((command) => command.name === 'sandbox')?.description).toContain('/sandbox [on|off|toggle|status]')
    expect(commands.find((command) => command.name === 'auto-approve')?.description).toContain(
      '/auto-approve [on|off|toggle|status]',
    )
    expect(commands.find((command) => command.name === 'loop-status')?.description).toContain(
      '/loop-status [name] [restart] [force]',
    )
  })

  test('does not add a built-in command that config already defines', async () => {
    const cfg = await configMaps()
    const { ctx, commands } = createFakeV2Context()
    const run = vi.fn(async () => ({ ok: true, summary: 'summary', message: 'message' }))

    await registerForgeCommandsV2(ctx, { sandbox: cfg.command['execute-plan'] }, { run })

    const sandboxes = commands.filter((command) => command.name === 'sandbox')
    expect(sandboxes).toHaveLength(1)
    expect(sandboxes[0]?.description).toBe(cfg.command['execute-plan'].description)
    expect(commands.some((command) => command.name === 'auto-approve')).toBe(true)
    expect(commands.some((command) => command.name === 'loop-status')).toBe(true)
  })

  test('executing a built-in command delegates to the runner and posts its result synthetically without resuming', async () => {
    const cfg = await configMaps()
    const { ctx, calls, commands } = createFakeV2Context()
    const run = vi.fn(async (name: string, sessionID: string, rawArgs: string) => ({
      ok: true,
      summary: `${name} summary`,
      message: `${name} result for ${rawArgs}`,
    }))

    await registerForgeCommandsV2(ctx, cfg.command, { run })

    const sandbox = requireCommand(commands, 'sandbox')
    await sandbox.execute({
      sessionID: 'ses_1',
      prompt: { text: 'on', files: [] },
      delivery: 'queue',
    })
    expect(run).toHaveBeenCalledWith('sandbox', 'ses_1', 'on')
    const sandboxSynthetic = calls.find((call) => call.method === 'session.synthetic')
    expect(sandboxSynthetic?.args[0]).toMatchObject({
      sessionID: 'ses_1',
      description: 'sandbox summary',
      delivery: 'queue',
    })
    expect((sandboxSynthetic?.args[0] as { resume?: unknown }).resume).toBe(false)
    expect((sandboxSynthetic?.args[0] as { text: string }).text).toBe('sandbox result for on')

    const autoApprove = requireCommand(commands, 'auto-approve')
    await autoApprove.execute({
      sessionID: 'ses_2',
      prompt: { text: 'status', files: [] },
      delivery: 'steer',
    })
    expect(run).toHaveBeenCalledWith('auto-approve', 'ses_2', 'status')
    const autoSynthetic = calls.filter((call) => call.method === 'session.synthetic').at(-1)
    expect(autoSynthetic?.args[0]).toMatchObject({
      sessionID: 'ses_2',
      description: 'auto-approve summary',
      delivery: 'steer',
    })
    expect((autoSynthetic?.args[0] as { resume?: unknown }).resume).toBe(false)
    expect((autoSynthetic?.args[0] as { text: string }).text).toBe('auto-approve result for status')

    const loopStatus = requireCommand(commands, 'loop-status')
    await loopStatus.execute({
      sessionID: 'ses_3',
      prompt: { text: 'name restart', files: [] },
      delivery: 'queue',
    })
    expect(run).toHaveBeenCalledWith('loop-status', 'ses_3', 'name restart')
    const loopSynthetic = calls.filter((call) => call.method === 'session.synthetic').at(-1)
    expect(loopSynthetic?.args[0]).toMatchObject({
      sessionID: 'ses_3',
      description: 'loop-status summary',
      delivery: 'queue',
    })
    expect((loopSynthetic?.args[0] as { resume?: unknown }).resume).toBe(false)
    expect((loopSynthetic?.args[0] as { text: string }).text).toBe('loop-status result for name restart')

    expect(calls.some((call) => call.method === 'session.prompt')).toBe(false)
    expect(calls.some((call) => call.method === 'session.switchAgent')).toBe(false)
  })

  test('registerLoopModelSettingsV2 caps large models and leaves small, zero-limit, and cached models alone', async () => {
    const fake = createFakeV2Context({
      models: [
        { providerID: 'prov', id: 'large', limit: { context: 1_000_000, output: 32_000 }, cost: [] },
        { providerID: 'prov', id: 'small', limit: { context: 200_000, output: 16_000 }, cost: [] },
        { providerID: 'prov', id: 'zero', limit: { context: 0, input: 0, output: 0 }, cost: [] },
        { providerID: 'prov', id: 'small-input', limit: { context: 1_000_000, input: 128_000, output: 16_000 }, cost: [] },
      ],
    })

    await registerLoopModelSettingsV2(fake.ctx)

    const limits = Object.fromEntries(fake.models.map((model) => [model.id, model.limit.input]))
    expect(limits).toEqual({
      large: DEFAULT_LOOP_MODEL_INPUT_LIMIT,
      small: undefined,
      zero: 0,
      'small-input': 128_000,
    })
  })

  test('registerLoopModelSettingsV2 uses a configured input limit and leaves limits alone at 0', async () => {
    for (const [limit, expected] of [[150_000, 150_000], [0, undefined]] as const) {
      const fake = createFakeV2Context({
        models: [{ providerID: 'prov', id: 'large', limit: { context: 1_000_000, output: 32_000 }, cost: [] }],
      })

      await registerLoopModelSettingsV2(fake.ctx, limit)

      expect(fake.models[0].limit.input).toBe(expected)
    }
  })

  test('registerLoopModelSettingsV2 enables cache warming only for models with a cached-read price', async () => {
    const cachedPrice = { input: 3, output: 15, cache: { read: 0.3, write: 3.75 } }
    const zeroPrice = { input: 0, output: 0, cache: { read: 0, write: 0 } }
    const fake = createFakeV2Context({
      models: [
        { providerID: 'prov', id: 'cached', limit: { context: 200_000, output: 16_000 }, cost: [cachedPrice] },
        { providerID: 'prov', id: 'free', limit: { context: 200_000, output: 16_000 }, cost: [zeroPrice] },
        {
          providerID: 'prov',
          id: 'explicit-off',
          limit: { context: 200_000, output: 16_000 },
          cost: [cachedPrice],
          settings: { cache: { warming: false } },
        },
        {
          providerID: 'prov',
          id: 'with-ttl',
          limit: { context: 200_000, output: 16_000 },
          cost: [cachedPrice],
          settings: { cache: { ttl: '5m' } },
        },
      ],
    })

    await registerLoopModelSettingsV2(fake.ctx)

    const settings = Object.fromEntries(fake.models.map((model) => [model.id, model.settings]))
    expect(settings).toEqual({
      cached: { cache: { warming: true } },
      free: undefined,
      'explicit-off': { cache: { warming: false } },
      'with-ttl': { cache: { ttl: '5m', warming: true } },
    })
    expect(fake.models.map((model) => model.limit.input)).toEqual([undefined, undefined, undefined, undefined])
  })

  test('registerLoopModelSettingsV2 applies both settings with one update per model', async () => {
    const models = [
      {
        providerID: 'prov',
        id: 'both',
        limit: { context: 1_000_000, output: 16_000 },
        cost: [{ input: 3, output: 15, cache: { read: 0.3, write: 3.75 } }],
      },
    ]
    const updates: Array<[string, string]> = []
    const ctx = {
      model: {
        transform: async (callback: (editor: any) => void) => {
          callback({
            list: () => models,
            update: (providerID: string, modelID: string, apply: (draft: any) => void) => {
              updates.push([providerID, modelID])
              const model = models.find((entry) => entry.providerID === providerID && entry.id === modelID)
              if (model) apply(model)
            },
          })
          return { dispose: async () => {} }
        },
      },
    } as unknown as Parameters<typeof registerLoopModelSettingsV2>[0]

    await registerLoopModelSettingsV2(ctx)

    expect(updates).toEqual([['prov', 'both']])
    expect(models[0].limit).toMatchObject({ input: DEFAULT_LOOP_MODEL_INPUT_LIMIT })
    expect((models[0] as { settings?: unknown }).settings).toEqual({ cache: { warming: true } })
  })

  test('a throwing runner posts a synthetic failure rather than rejecting', async () => {
    const cfg = await configMaps()
    const { ctx, calls, commands } = createFakeV2Context()
    const run = vi.fn(async () => {
      throw new Error('boom')
    })

    await registerForgeCommandsV2(ctx, cfg.command, { run })

    await expect(
      requireCommand(commands, 'sandbox').execute({
        sessionID: 'ses_1',
        prompt: { text: 'on', files: [] },
        delivery: 'queue',
      }),
    ).resolves.toBeUndefined()

    expect(run).toHaveBeenCalledWith('sandbox', 'ses_1', 'on')
    const synthetic = calls.find((call) => call.method === 'session.synthetic')
    expect(synthetic?.args[0]).toMatchObject({
      sessionID: 'ses_1',
      description: '/sandbox failed',
      delivery: 'queue',
    })
    expect((synthetic?.args[0] as { resume?: unknown }).resume).toBe(false)
    expect((synthetic?.args[0] as { text: string }).text).toContain('boom')
  })
})
