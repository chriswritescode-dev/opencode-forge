import { mkdtempSync, rmSync, writeFileSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'
import { describe, test, expect, afterEach, vi } from 'vitest'
import { createTools, createToolManifest } from '../../src/tools'
import { registerForgeToolsV2 } from '../../src/host/v2-tools'
import { createFakeV2Context, type FakeV2Context, type RecordedTool } from '../helpers/fake-v2-context'
import type { ToolContext } from '../../src/tools/types'
import type { ShellRunInput, ShellRunResult, ToolDefinition } from '../../src/tools/tool'

const PLAN = '# Plan\n\nLine A\nLine B'
const PLAN_A = '# Plan A\n\nproject A content'
const PLAN_B = '# Plan B\n\nproject B content'

const unregisters: Array<() => void> = []

afterEach(() => {
  for (const unregister of unregisters.splice(0)) unregister()
})

function stubContext(overrides: Partial<ToolContext> = {}): ToolContext {
  return {
    projectId: 'proj_v2',
    directory: '/tmp/forge-v2-tools',
    config: {} as never,
    logger: { log() {}, error() {}, debug() {} },
    db: {} as never,
    dataDir: '/tmp',
    loopHandler: {} as never,
    loop: { service: { resolveLoopName: () => null } } as never,
    client: {} as never,
    cleanup: async () => {},
    sandboxManager: null,
    plansRepo: { getForSession: () => ({ content: PLAN }) } as never,
    reviewFindingsRepo: {} as never,
    loopsRepo: {} as never,
    sectionPlansRepo: {} as never,
    pendingTeardowns: {} as never,
    resolveActiveLoopForSession: async () => null,
    ...overrides,
  }
}

function callContext(sessionID: string) {
  return {
    sessionID,
    messageID: 'msg_v2',
    agent: 'code',
    id: 'call_v2',
    signal: new AbortController().signal,
    progress: async () => {},
  }
}

async function register(
  fake: FakeV2Context,
  context: ToolContext,
): Promise<RecordedTool[]> {
  unregisters.push(await registerForgeToolsV2(fake.ctx, Promise.resolve(createTools(context))))
  return fake.tools
}

async function registerTools(context: ToolContext): Promise<RecordedTool[]> {
  return register(createFakeV2Context({ location: { directory: context.directory } }), context)
}

function planRead(tools: RecordedTool[]): RecordedTool {
  return tools.find((tool) => tool.name === 'plan-read')!
}

function sessionAt(directory: string) {
  return async (input?: { sessionID?: string }) => ({
    id: input?.sessionID ?? 'ses_v2',
    projectID: 'proj_fake',
    location: { directory },
    time: { created: 1, updated: 1 },
  })
}

describe('registerForgeToolsV2', () => {
  test('registers every Forge tool with its V1 name, description, and Code Mode options', async () => {
    const forgeTools = createTools(stubContext())
    const registered = await registerTools(stubContext())
    const loopPhaseNames = ['loop-handoff', 'loop-complete', 'loop-check']
    const teamNames = ['team-note', 'team-read']

    expect(registered.map((tool) => tool.name)).toEqual(Object.keys(forgeTools))
    for (const tool of registered) {
      expect(tool.name).toMatch(/^[A-Za-z0-9_-]{1,64}$/)
      expect(tool.description).toBe(forgeTools[tool.name].description)
      const expected = loopPhaseNames.includes(tool.name)
        ? { codemode: false }
        : teamNames.includes(tool.name)
          ? { codemode: true }
          : { codemode: { pinned: true } }
      expect(tool.options).toEqual(expected)
      expect(tool.input).toMatchObject({ type: 'object' })
    }
    for (const name of [...loopPhaseNames, ...teamNames]) {
      expect(registered.map((tool) => tool.name)).toContain(name)
    }
  })

  test('advertises defaulted arguments as optional and drops the JSON Schema dialect', async () => {
    const registered = await registerTools(stubContext())
    const executePlan = registered.find((tool) => tool.name === 'execute-plan')!
    const input = executePlan.input as {
      $schema?: unknown
      required?: string[]
      properties: Record<string, { default?: unknown }>
    }

    expect(input.$schema).toBeUndefined()
    expect(input.required).toEqual(['title'])
    expect(input.properties.mode).toMatchObject({ default: 'loop' })
  })

  test('plan-read executes through the V2 tool context and returns content only', async () => {
    const registered = await registerTools(stubContext())
    const result = (await planRead(registered).execute({}, callContext('ses_v2'))) as Record<string, unknown>

    expect(Object.keys(result)).toEqual(['content'])
    expect(result.content).toContain('1: # Plan')
  })

  test('invalid input rejects with the zod issues', async () => {
    const registered = await registerTools(stubContext())

    await expect(planRead(registered).execute({ offset: 'nope' }, callContext('ses_v2'))).rejects.toThrow(/offset/)
  })

  test('routes a call to the instance registered for the calling session location', async () => {
    const a = createFakeV2Context({ location: { directory: '/project-a' } })
    const b = createFakeV2Context({ location: { directory: '/project-b' }, session: { get: sessionAt('/project-a') } })

    await register(a, stubContext({
      directory: '/project-a',
      plansRepo: { getForSession: () => ({ content: PLAN_A }) } as never,
    }))
    const registeredB = await register(b, stubContext({
      directory: '/project-b',
      plansRepo: { getForSession: () => ({ content: PLAN_B }) } as never,
    }))

    const result = (await planRead(registeredB).execute({}, callContext('ses_a'))) as Record<string, unknown>
    expect(result.content).toContain('project A content')
    expect(result.content).not.toContain('project B content')
  })

  test('a failed registration at an already registered location keeps the earlier registration', async () => {
    const a = createFakeV2Context({ location: { directory: '/project-a' }, session: { get: sessionAt('/project-a') } })
    await register(a, stubContext({
      directory: '/project-a',
      plansRepo: { getForSession: () => ({ content: PLAN_A }) } as never,
    }))

    const failing = createFakeV2Context({
      location: { directory: '/project-a' },
      tool: { transform: async () => { throw new Error('transform failed') } },
    })

    await expect(registerForgeToolsV2(failing.ctx, Promise.resolve(createTools(stubContext({ directory: '/project-a' })))))
      .rejects.toThrow('transform failed')

    const result = (await planRead(a.tools).execute({}, callContext('ses_a'))) as Record<string, unknown>
    expect(result.content).toContain('project A content')
  })

  test('rejects a session located in a directory with no registered instance', async () => {
    const fake = createFakeV2Context({
      location: { directory: '/project-b' },
      session: { get: sessionAt('/project-nowhere') },
    })
    const registered = await register(fake, stubContext({ directory: '/project-b' }))

    await expect(planRead(registered).execute({}, callContext('ses_foreign')))
      .rejects.toThrow('Forge is not loaded for this session\'s location (/project-nowhere); retry once it has started.')
  })

  test('rejects with a clear error when the session lookup fails', async () => {
    const fake = createFakeV2Context({
      location: { directory: '/project-b' },
      session: { get: async () => { throw new Error('session lookup failed') } },
    })
    const registered = await register(fake, stubContext({ directory: '/project-b' }))

    await expect(planRead(registered).execute({}, callContext('ses_missing')))
      .rejects.toThrow(/could not resolve the location of session ses_missing/)
  })

  test('waits for the location tools to load before executing', async () => {
    const fake = createFakeV2Context({ location: { directory: '/project-a' }, session: { get: sessionAt('/project-a') } })
    let resolveTools: (tools: ReturnType<typeof createTools>) => void = () => {}
    const pending = new Promise<ReturnType<typeof createTools>>((resolve) => {
      resolveTools = resolve
    })
    unregisters.push(await registerForgeToolsV2(fake.ctx, pending))

    const execution = planRead(fake.tools).execute({}, callContext('ses_a'))
    resolveTools(createTools(stubContext({ directory: '/project-a' })))

    const result = (await execution) as Record<string, unknown>
    expect(result.content).toContain('1: # Plan')
  })

  test('reports a core startup failure when the location tools reject', async () => {
    const fake = createFakeV2Context({ location: { directory: '/project-a' }, session: { get: sessionAt('/project-a') } })
    const failing = Promise.reject(new Error('db unavailable'))
    failing.catch(() => {})
    unregisters.push(await registerForgeToolsV2(fake.ctx, failing))

    await expect(planRead(fake.tools).execute({}, callContext('ses_a')))
      .rejects.toThrow('Forge failed to start: db unavailable')
  })

  test('unregistering a location rejects its sessions and leaves a newer registration intact', async () => {
    const fake = createFakeV2Context({ location: { directory: '/project-a' }, session: { get: sessionAt('/project-a') } })

    const unregisterOld = await registerForgeToolsV2(fake.ctx, Promise.resolve(createTools(stubContext({
      directory: '/project-a',
      plansRepo: { getForSession: () => ({ content: PLAN_A }) } as never,
    }))))
    unregisterOld()

    await expect(planRead(fake.tools).execute({}, callContext('ses_a')))
      .rejects.toThrow(/Forge is not loaded for this session's location \(\/project-a\)/)

    fake.tools.length = 0
    const unregisterNew = await registerForgeToolsV2(fake.ctx, Promise.resolve(createTools(stubContext({
      directory: '/project-a',
      plansRepo: { getForSession: () => ({ content: PLAN_B }) } as never,
    }))))
    unregisters.push(unregisterNew)

    unregisterOld()
    const result = (await planRead(fake.tools).execute({}, callContext('ses_a'))) as Record<string, unknown>
    expect(result.content).toContain('project B content')

    unregisterNew()
    await expect(planRead(fake.tools).execute({}, callContext('ses_a')))
      .rejects.toThrow(/Forge is not loaded for this session's location \(\/project-a\)/)
  })
})

describe('createToolManifest', () => {
  test('builds every tool definition without an executable context and matches a real context', () => {
    const manifest = createToolManifest()
    const real = createTools(stubContext())

    expect(Object.keys(manifest).sort()).toEqual(Object.keys(real).sort())
    for (const [name, definition] of Object.entries(real)) {
      expect(manifest[name].description).toBe(definition.description)
      expect(Object.keys(manifest[name].args).sort()).toEqual(Object.keys(definition.args).sort())
    }
  })

  test('rejects executing a manifest tool because its context is not executable', async () => {
    const manifest = createToolManifest()

    await expect(manifest['plan-read'].execute({}, callContext('ses_manifest')))
      .rejects.toThrow('Forge tool manifest context is not executable')
  })
})

describe('tool call runShell', () => {
  const input: ShellRunInput = { command: 'false | cat', cwd: '/project-a/pkg', timeoutMs: 50 }

  async function runShell(
    execute: (input: unknown, context: Record<string, unknown>) => Promise<unknown>,
    options: { input?: ShellRunInput; progress?: (update: unknown) => Promise<void> } = {},
  ): Promise<ShellRunResult> {
    const fake = createFakeV2Context({
      location: { directory: '/project-a' },
      session: { get: sessionAt('/project-a') },
      tool: { list: async () => [{ id: 'read' }, { id: 'shell', execute }] },
    })
    let result: ShellRunResult | undefined
    const planRead: ToolDefinition = {
      description: '',
      args: {},
      execute: async (_args, context) => {
        result = await context.runShell(options.input ?? input)
        return ''
      },
    }
    unregisters.push(await registerForgeToolsV2(fake.ctx, Promise.resolve({ 'plan-read': planRead })))
    const toolContext = options.progress
      ? { ...callContext('ses_a'), progress: options.progress }
      : callContext('ses_a')
    await fake.tools.find((tool) => tool.name === 'plan-read')!.execute({}, toolContext)
    return result!
  }

  test('runs the OpenCode shell tool with pipefail, waiting for the exit code', async () => {
    const execute = vi.fn(async () => ({ output: { exitCode: 3, output: 'boom' } }))

    expect(await runShell(execute)).toEqual({ exitCode: 3, output: 'boom' })
    expect(execute).toHaveBeenCalledWith(
      { command: 'set -o pipefail || exit 2\nfalse | cat', workdir: '/project-a/pkg', timeout: 50 },
      expect.objectContaining({ sessionID: 'ses_a', id: 'call_v2', codemode: true }),
    )
  })

  test('returns the full output of a truncated run', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'forge-shell-output-'))
    try {
      const fullOutputPath = join(dir, 'out')
      writeFileSync(fullOutputPath, 'everything')
      expect(await runShell(async () => ({ output: { exitCode: 0, output: 'part', fullOutputPath } })))
        .toEqual({ exitCode: 0, output: 'everything' })
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  test('never reports a command ended by a signal as passed', async () => {
    expect(await runShell(async () => ({ output: { exitCode: null, signal: 'SIGKILL', output: '' } })))
      .toEqual({ exitCode: 137, output: '' })
  })

  test('reports a stopped or backgrounded command as timed out', async () => {
    const message = '`sleep 9` was stopped at its 0.05-second timeout. If it needs longer, pass a larger timeout.'
    expect(await runShell(async () => { throw new Error(message) })).toEqual({ exitCode: 124, output: message })
    expect(await runShell(async () => ({ output: { exitCode: null, output: 'moved to the background', shellID: 'sh_1' } })))
      .toEqual({ exitCode: 124, output: 'moved to the background' })
  })

  test('rethrows a refusal that arrives after the timeout', async () => {
    const refuse = async () => {
      await new Promise((resolve) => setTimeout(resolve, 60))
      throw new Error('Permission denied: shell')
    }
    await expect(runShell(refuse)).rejects.toThrow('Permission denied: shell')
  })

  test('suppresses host progress callbacks when running a background shell command', async () => {
    const progress = vi.fn(async (_update: unknown) => {
      throw new Error('Tool progress outside running call: call_v2')
    })
    const execute = async (_input: unknown, context: Record<string, unknown>) => {
      await (context.progress as (update: unknown) => Promise<void>)({ shellID: 'sh_bg' })
      return { output: { exitCode: 0, output: 'bg' } }
    }

    expect(await runShell(execute, {
      input: { command: 'echo bg', cwd: '/project-a', timeoutMs: 50, background: true },
      progress,
    })).toEqual({ exitCode: 0, output: 'bg' })
    expect(progress).not.toHaveBeenCalled()
  })

  test('ignores a throwing host progress callback on foreground shell runs', async () => {
    const progress = vi.fn(async (_update: unknown) => {
      throw new Error('Tool progress outside running call: call_v2')
    })
    const execute = async (_input: unknown, context: Record<string, unknown>) => {
      await (context.progress as (update: unknown) => Promise<void>)({ shellID: 'sh_fg' })
      return { output: { exitCode: 0, output: 'fg' } }
    }

    expect(await runShell(execute, {
      input: { command: 'echo fg', cwd: '/project-a', timeoutMs: 50, background: false },
      progress,
    })).toEqual({ exitCode: 0, output: 'fg' })
    expect(progress).toHaveBeenCalledTimes(1)
    expect(progress).toHaveBeenCalledWith({ shellID: 'sh_fg' })
  })
})
