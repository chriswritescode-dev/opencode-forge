import { describe, test, expect, vi, beforeEach } from 'vitest'

vi.mock('solid-js', async () => await import('solid-js/dist/dev.js'))

const dashboardStoreMock = vi.hoisted(() => {
  const store = {
    open: vi.fn(),
    activate: vi.fn(),
    deactivate: vi.fn(),
    handleChange: vi.fn(),
    handleResubscribed: vi.fn(),
    dispose: vi.fn(),
  }
  return { store, createDashboardStore: vi.fn(() => store) }
})

vi.mock('../../src/tui/dashboard/store', () => ({
  createDashboardStore: dashboardStoreMock.createDashboardStore,
}))

const sandboxBuildDialogMock = vi.hoisted(() => ({ openSandboxBuildDialog: vi.fn() }))

vi.mock('../../src/tui/sandbox-build-dialog', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../src/tui/sandbox-build-dialog')>()
  return { ...actual, openSandboxBuildDialog: sandboxBuildDialogMock.openSandboxBuildDialog }
})

import { createSignal } from 'solid-js'
import type { Plugin } from '@opencode/plugin/tui'
import type { ForgeHostSandboxSetInput, ForgeHostSandboxState } from '../../src/host/forge-rpc'
import { resolveV2TuiProjectId, setupForgeTuiV2, VERSION_CHECK_MAX_ATTEMPTS, VERSION_CHECK_RETRY_DELAY_MS } from '../../src/tui/v2'
import tuiModule from '../../src/tui'
import { formatForgeTitle, resolveTuiOptions } from '../../src/tui/options'
import { VERSION } from '../../src/version'
import { useTempConfigHome } from '../helpers/temp-config'
import { join } from 'path'
import { resolveForgeDataDir } from '../../src/utils/opencode-paths'
import { forgeWorktreesRoot } from '../../src/workspace/forge-naming'

interface RecordedCommand {
  id?: string
  title?: string
  description?: string
  group?: string
  palette?: boolean
  bind?: string | false
  run?: (...args: unknown[]) => unknown
}

interface RecordedLayer {
  mode?: string
  commands?: RecordedCommand[]
  bindings?: readonly string[]
}

interface RecordedSlot {
  placement: string
  target: string
  render: (input: unknown) => unknown
}

interface RecordedRpcSubscription {
  name: string
  handler: (event: { data: Record<string, unknown> }) => void
  signal?: AbortSignal
  end: () => void
}

interface RecordedPage {
  name: string
  render: (input: { data?: Record<string, unknown> }) => unknown
}

type FakeRoute =
  | { type: 'home' }
  | { type: 'session'; sessionID: string }
  | { type: 'plugin'; name: string; data?: Record<string, unknown> }

const SLOT_PLACEMENTS = ['prepend', 'append', 'before', 'after', 'replace'] as const

function recordSlot(claim: Record<string, unknown>, slots: RecordedSlot[]): void {
  const placements = SLOT_PLACEMENTS.filter((placement) => claim[placement] !== undefined)
  if (placements.length !== 1) throw new Error('slot claim requires exactly one placement key')
  const placement = placements[0]
  slots.push({
    placement,
    target: String(claim[placement]),
    render: claim.render as RecordedSlot['render'],
  })
}

interface FakeV2TuiOptions {
  options?: Record<string, unknown>
  location?: { directory: string; workspaceID?: string }
  defaultDirectory?: string
  defaultDirectoryThrows?: boolean
  locationGet?: (input?: { location?: { directory?: string } }) => Promise<{ project: { id: string } }>
  route?: { type: 'home' } | { type: 'session'; sessionID: string }
  sessions?: Array<{ id: string; location: { directory: string } }>
  worktrees?: { root: string; dirs: string[] } | { error: string }
  version?: { version: string } | { error: string }
}

type DataHandler = (event: { data: Record<string, unknown> }) => void

function createFakeV2TuiContext(fakeOptions: FakeV2TuiOptions = {}) {
  const layers: RecordedLayer[] = []
  const slots: RecordedSlot[] = []
  const toasts: Array<Record<string, unknown>> = []
  const rpcDefinitions: unknown[] = []
  const rpcSubscriptions: RecordedRpcSubscription[] = []
  const dataHandlers = new Map<string, DataHandler[]>()
  const navigations: unknown[] = []
  const dialogRenders: Array<() => unknown> = []
  const prompts: Array<Record<string, unknown>> = []
  const pages: RecordedPage[] = []
  const unregisterPage = vi.fn()
  const [route, setRoute] = createSignal<FakeRoute>(
    fakeOptions.route ?? { type: 'home' as const },
  )
  const [location, setLocation] = createSignal(fakeOptions.location)
  const [sessions, setSessions] = createSignal<Array<{ id: string; location: { directory: string } }>>(
    fakeOptions.sessions ?? [],
  )

  const sessionRemove = vi.fn(async (_input: { sessionID: string }) => {})
  const sessionList = vi.fn(async () => ({ data: [], cursor: {} }))
  const sessionCreate = vi.fn(async (input?: { location?: { directory: string } }) => ({
    id: 'ses_created',
    location: { directory: input?.location?.directory ?? '/test/project' },
  }))

  const worktrees = fakeOptions.worktrees ?? { root: forgeWorktreesRoot(resolveForgeDataDir()), dirs: [] }
  const worktreesMock = vi.fn(async () => worktrees)
  const loopSidebar = vi.fn(async () => ({ loops: [] }))
  const hostSandboxState = vi.fn(async (): Promise<ForgeHostSandboxState> => ({
    configEnabled: true,
    hostSessionsDefault: true,
    desired: null,
    applied: null,
    controller: null,
  }))
  const hostSandboxSet = vi.fn(async (_input: ForgeHostSandboxSetInput) => ({ revision: 'rev-1' }))
  const loopDefaults = vi.fn(async () => ({
    maxIterations: 0,
    sandbox: { available: true, resources: { cpus: '4', memory: '8g', dockerDisk: '16g', cacheDisk: '16g' }, allowLan: false },
  }))
  const autoApproveState = vi.fn(async () => ({ enabled: false, inherited: false }))
  const autoApproveSet = vi.fn(async () => ({ enabled: true, inherited: false }))
  const version = vi.fn(async () => fakeOptions.version ?? { version: VERSION })
  const sessionPlan = vi.fn(async () => ({ plan: null }))
  const sandboxTemplateBuildStatus = vi.fn(async () => ({
    phase: 'idle',
    image: 'oc-forge-sandbox:latest',
    contextDir: '/server/container',
    tail: [],
  }))
  const sandboxTemplateBuildStart = vi.fn(async () => ({
    phase: 'running',
    image: 'oc-forge-sandbox:latest',
    contextDir: '/server/container',
    tail: [],
  }))

  const locationGet = vi.fn(
    fakeOptions.locationGet ?? (async () => ({ project: { id: 'proj-1' } })),
  )

  const rpc = vi.fn((definition: unknown) => {
    rpcDefinitions.push(definition)
    return {
      worktrees: worktreesMock,
      loops: vi.fn(async () => ({ loops: [] })),
      loopSidebar,
      hostSandboxState,
      hostSandboxSet,
      loopDefaults,
      autoApproveState,
      autoApproveSet,
      version,
      sessionPlan,
      sandboxTemplateBuildStatus,
      sandboxTemplateBuildStart,
      events: {
        subscribe: vi.fn((name: string, options?: { signal?: AbortSignal }) => {
          type Event = { data: Record<string, unknown> }
          const queued: Event[] = []
          let wake: (() => void) | null = null
          let ended = false
          const subscription: RecordedRpcSubscription = {
            name,
            signal: options?.signal,
            handler: (event) => {
              queued.push(event)
              wake?.()
            },
            end: () => {
              ended = true
              wake?.()
            },
          }
          rpcSubscriptions.push(subscription)
          return {
            async *[Symbol.asyncIterator]() {
              while (true) {
                const next = queued.shift()
                if (next) {
                  yield next
                  continue
                }
                if (ended) return
                await new Promise<void>((resolve) => { wake = resolve })
                wake = null
              }
            },
          }
        }),
      },
    }
  })

  const ctx = {
    options: fakeOptions.options ?? {},
    get location() {
      return location()
    },
    data: {
      location: {
        default: () => {
          if (fakeOptions.defaultDirectoryThrows) throw new Error('no default location')
          return { directory: fakeOptions.defaultDirectory ?? '/test/project' }
        },
      },
      on: vi.fn((type: string, handler: DataHandler) => {
        dataHandlers.set(type, [...(dataHandlers.get(type) ?? []), handler])
        return () => {
          dataHandlers.set(type, (dataHandlers.get(type) ?? []).filter((candidate) => candidate !== handler))
        }
      }),
      session: {
        list: () => sessions(),
        get: (sessionID: string) => sessions().find((session) => session.id === sessionID),
      },
    },
    client: { location: { get: locationGet }, rpc, session: { list: sessionList, remove: sessionRemove, create: sessionCreate } },
    theme: {
      text: { base: '#ffffff', muted: '#888888' },
      surface: () => ({
        text: {
          base: '#ffffff',
          muted: '#888888',
          feedback: { error: { base: '#ff0000' } },
          action: { primary: { focused: '#000000' } },
        },
        background: { action: { primary: { focused: '#ffffff' } } },
      }),
    },
    keymap: {
      layer: vi.fn((input: () => RecordedLayer) => {
        layers.push(input())
      }),
    },
    ui: {
      slot: vi.fn((claim: Record<string, unknown>) => {
        recordSlot(claim, slots)
        return () => {}
      }),
      toast: {
        show: vi.fn((input: Record<string, unknown>) => {
          toasts.push(input)
        }),
      },
      router: {
        current: () => route(),
        register: vi.fn((page: RecordedPage) => {
          pages.push(page)
          return unregisterPage
        }),
        navigate: vi.fn((destination: FakeRoute) => {
          navigations.push(destination)
          setRoute(destination)
        }),
      },
      dialog: {
        show: vi.fn((render: () => unknown) => {
          dialogRenders.push(render)
        }),
        set: vi.fn(),
        clear: vi.fn(),
        select: vi.fn(async () => undefined),
        prompt: vi.fn(async (input: Record<string, unknown>) => {
          prompts.push(input)
          return undefined
        }),
      },
    },
  } as unknown as Plugin.Context

  const emit = (type: string, data: Record<string, unknown>) => {
    for (const handler of dataHandlers.get(type) ?? []) handler({ data })
  }

  return {
    ctx,
    layers,
    slots,
    toasts,
    locationGet,
    sessionRemove,
    sessionList,
    sessionCreate,
    rpc,
    rpcDefinitions,
    rpcSubscriptions,
    navigations,
    prompts,
    pages,
    dialogRenders,
    unregisterPage,
    emit,
    dataHandlers,
    worktrees: worktreesMock,
    loopSidebar,
    hostSandboxState,
    hostSandboxSet,
    loopDefaults,
    autoApproveState,
    autoApproveSet,
    version,
    sessionPlan,
    sandboxTemplateBuildStatus,
    sandboxTemplateBuildStart,
    setRoute,
    setLocation,
    setSessions,
    findRpcSubscription: (name: string) => rpcSubscriptions.find((subscription) => subscription.name === name),
  }
}

function findCommand(fake: ReturnType<typeof createFakeV2TuiContext>, id: string): RecordedCommand {
  findSlot(fake.slots, 'app').render({})
  const command = fake.layers[0]?.commands?.find((candidate) => candidate.id === id)
  if (!command) throw new Error(`no command registered for ${id}`)
  return command
}

function findSlot(slots: RecordedSlot[], target: string): RecordedSlot {
  const slot = slots.find((candidate) => candidate.target === target)
  if (!slot) throw new Error(`no slot appended for ${target}`)
  return slot
}

describe('V2 TUI setup', () => {
  useTempConfigHome('forge-v2-tui')

  beforeEach(() => {
    for (const mock of Object.values(dashboardStoreMock.store)) mock.mockClear()
    sandboxBuildDialogMock.openSandboxBuildDialog.mockClear()
  })

  test('the TUI module exports the V2 setup', () => {
    expect(tuiModule.id).toBe('oc-forge')
    expect(typeof tuiModule.setup).toBe('function')
  })

  test('registers the forge.dashboard palette command from the app slot', () => {
    const fake = createFakeV2TuiContext()

    const cleanup = setupForgeTuiV2(fake.ctx)
    findSlot(fake.slots, 'app').render({})

    expect(fake.layers).toHaveLength(1)
    expect(fake.layers[0]?.mode).toBe('global')
    const dashboard = fake.layers[0]?.commands?.find((command) => command.id === 'forge.dashboard')
    expect(dashboard).toMatchObject({
      title: 'Open dashboard',
      group: 'Forge',
      palette: true,
    })
    cleanup()
  })

  test('registers both dashboard pages and unregisters them on cleanup', () => {
    const fake = createFakeV2TuiContext()

    const cleanup = setupForgeTuiV2(fake.ctx)

    expect(fake.pages.map((page) => page.name)).toEqual(['forge-dashboard', 'forge-dashboard-loop'])
    expect(fake.unregisterPage).not.toHaveBeenCalled()

    cleanup()
    expect(fake.unregisterPage).toHaveBeenCalledTimes(2)
  })

  test('opens the dashboard route from the palette command and records the previous route', () => {
    const fake = createFakeV2TuiContext({ route: { type: 'session', sessionID: 'ses_1' } })

    const cleanup = setupForgeTuiV2(fake.ctx)
    findCommand(fake, 'forge.dashboard').run?.()

    expect(dashboardStoreMock.store.open).toHaveBeenCalledWith({ type: 'session', sessionID: 'ses_1' })
    expect(fake.navigations).toEqual([{ type: 'plugin', name: 'forge-dashboard' }])
    cleanup()
  })

  test('appends the loop sidebar slot for the current project', () => {
    const fake = createFakeV2TuiContext()

    const cleanup = setupForgeTuiV2(fake.ctx)

    expect(findSlot(fake.slots, 'sidebar.content').placement).toBe('append')
    cleanup()
  })

  test('omits the loop sidebar slot when the sidebar option is disabled', () => {
    const fake = createFakeV2TuiContext({ options: { sidebar: false } })

    const cleanup = setupForgeTuiV2(fake.ctx)

    expect(fake.slots.some((slot) => slot.target === 'sidebar.content')).toBe(false)
    cleanup()
  })

  test('shows an RPC toast emitted for the current project', async () => {
    const fake = createFakeV2TuiContext()

    const cleanup = setupForgeTuiV2(fake.ctx)

    expect(fake.rpcSubscriptions.map((subscription) => subscription.name)).toEqual([
      'toast',
      'sessionDelete',
      'loopsChanged',
      'plansChanged',
      'autoApproveChanged',
      'hostSandboxChanged',
    ])
    fake.rpcSubscriptions[0]?.handler({
      data: { projectId: 'proj-1', title: 'Loop done', message: 'All sections passed', variant: 'success', duration: 4000 },
    })

    await vi.waitFor(() => expect(fake.toasts).toEqual([{
      title: 'Loop done',
      message: 'All sections passed',
      variant: 'success',
      duration: 4000,
    }]))
    cleanup()
  })

  test('ignores an RPC toast emitted for another project', async () => {
    const fake = createFakeV2TuiContext()

    const cleanup = setupForgeTuiV2(fake.ctx)

    fake.rpcSubscriptions[0]?.handler({
      data: { projectId: 'proj-2', message: 'Other project', variant: 'info' },
    })
    await vi.waitFor(() => expect(fake.locationGet).toHaveBeenCalled())
    await new Promise((resolve) => setTimeout(resolve, 0))

    expect(fake.toasts).toEqual([])
    cleanup()
  })

  test('deletes the session named by a sessionDelete RPC event', async () => {
    const fake = createFakeV2TuiContext()

    const cleanup = setupForgeTuiV2(fake.ctx)
    const subscription = fake.rpcSubscriptions.find((candidate) => candidate.name === 'sessionDelete')
    subscription?.handler({ data: { sessionID: 'ses_retired' } })
    subscription?.handler({ data: {} })

    await vi.waitFor(() => expect(fake.sessionRemove).toHaveBeenCalledWith({ sessionID: 'ses_retired' }))
    expect(fake.sessionRemove).toHaveBeenCalledTimes(1)
    cleanup()
  })

  test('cleanup aborts the RPC toast subscription', () => {
    const fake = createFakeV2TuiContext()

    const cleanup = setupForgeTuiV2(fake.ctx)
    const signal = fake.rpcSubscriptions[0]?.signal

    expect(signal?.aborted).toBe(false)
    cleanup()
    expect(signal?.aborted).toBe(true)
  })

  test('refetches the sidebar on loopsChanged for the current project only', async () => {
    const fake = createFakeV2TuiContext()

    const cleanup = setupForgeTuiV2(fake.ctx)
    await vi.waitFor(() => expect(fake.loopSidebar).toHaveBeenCalledTimes(1))

    fake.findRpcSubscription('loopsChanged')?.handler({ data: { projectId: 'proj-2' } })
    await new Promise((resolve) => setTimeout(resolve, 0))
    expect(fake.loopSidebar).toHaveBeenCalledTimes(1)

    fake.findRpcSubscription('loopsChanged')?.handler({ data: { projectId: 'proj-1' } })
    await vi.waitFor(() => expect(fake.loopSidebar).toHaveBeenCalledTimes(2))
    cleanup()
  })

  test('resubscribes to loopsChanged after the event stream ends and re-reads the sidebar', async () => {
    const fake = createFakeV2TuiContext()

    const cleanup = setupForgeTuiV2(fake.ctx)
    await vi.waitFor(() => expect(fake.loopSidebar).toHaveBeenCalledTimes(1))
    const first = fake.findRpcSubscription('loopsChanged')
    first?.end()

    await vi.waitFor(() => expect(fake.loopSidebar).toHaveBeenCalledTimes(2), { timeout: 3000 })
    const subscriptions = fake.rpcSubscriptions.filter((subscription) => subscription.name === 'loopsChanged')
    expect(subscriptions).toHaveLength(2)

    subscriptions[1]?.handler({ data: { projectId: 'proj-1' } })
    await vi.waitFor(() => expect(fake.loopSidebar).toHaveBeenCalledTimes(3))
    cleanup()
  })

  test('subscribes to plansChanged and forwards it to the dashboard store', async () => {
    const fake = createFakeV2TuiContext()

    const cleanup = setupForgeTuiV2(fake.ctx)

    expect(fake.findRpcSubscription('plansChanged')).toBeDefined()

    fake.findRpcSubscription('plansChanged')?.handler({ data: { projectId: 'proj-2' } })
    fake.findRpcSubscription('plansChanged')?.handler({ data: {} })

    await vi.waitFor(() => expect(dashboardStoreMock.store.handleChange.mock.calls).toEqual([
      ['plans', 'proj-2'],
    ]))
    cleanup()
  })

  test('forwards a loopsChanged event from another project to the dashboard store while the sidebar ignores it', async () => {
    const fake = createFakeV2TuiContext()

    const cleanup = setupForgeTuiV2(fake.ctx)
    await vi.waitFor(() => expect(fake.loopSidebar).toHaveBeenCalledTimes(1))

    fake.findRpcSubscription('loopsChanged')?.handler({ data: { projectId: 'proj-2' } })

    await vi.waitFor(() => expect(dashboardStoreMock.store.handleChange).toHaveBeenCalledWith('loops', 'proj-2'))
    await new Promise((resolve) => setTimeout(resolve, 0))
    expect(fake.loopSidebar).toHaveBeenCalledTimes(1)
    cleanup()
  })

  test('refreshes the dashboard store on server.connected', () => {
    const fake = createFakeV2TuiContext()

    const cleanup = setupForgeTuiV2(fake.ctx)
    fake.emit('server.connected', {})

    expect(dashboardStoreMock.store.handleResubscribed).toHaveBeenCalledTimes(1)
    cleanup()
  })

  test('starts no recurring timers for the sidebar', () => {
    const setIntervalSpy = vi.spyOn(globalThis, 'setInterval')
    const fake = createFakeV2TuiContext()

    const cleanup = setupForgeTuiV2(fake.ctx)

    expect(setIntervalSpy).not.toHaveBeenCalled()
    setIntervalSpy.mockRestore()
    cleanup()
  })

  test('refetches auto-approve on autoApproveChanged and session change', async () => {
    const fake = createFakeV2TuiContext()

    const cleanup = setupForgeTuiV2(fake.ctx)
    await vi.waitFor(() => expect(fake.version).toHaveBeenCalledTimes(1))
    expect(fake.autoApproveState).toHaveBeenCalledTimes(0)

    fake.findRpcSubscription('autoApproveChanged')?.handler({ data: { projectId: 'proj-2', sessionId: 'ses_other' } })
    await new Promise((resolve) => setTimeout(resolve, 0))
    expect(fake.autoApproveState).toHaveBeenCalledTimes(0)

    fake.setRoute({ type: 'session', sessionID: 'ses_1' })
    await vi.waitFor(() => expect(fake.autoApproveState).toHaveBeenCalledTimes(1))

    fake.findRpcSubscription('autoApproveChanged')?.handler({ data: { projectId: 'proj-1', sessionId: 'ses_child' } })
    await vi.waitFor(() => expect(fake.autoApproveState).toHaveBeenCalledTimes(2))
    cleanup()
  })

  test('refetches host sandbox on hostSandboxChanged and loopsChanged', async () => {
    const fake = createFakeV2TuiContext()

    const cleanup = setupForgeTuiV2(fake.ctx)
    await vi.waitFor(() => expect(fake.hostSandboxState).toHaveBeenCalledTimes(1))

    fake.findRpcSubscription('hostSandboxChanged')?.handler({ data: { projectId: 'proj-1' } })
    await vi.waitFor(() => expect(fake.hostSandboxState).toHaveBeenCalledTimes(2))

    fake.findRpcSubscription('loopsChanged')?.handler({ data: { projectId: 'proj-1' } })
    await vi.waitFor(() => expect(fake.hostSandboxState).toHaveBeenCalledTimes(3))
    cleanup()
  })

  test('acknowledges a host sandbox toggle after the TUI switches to another project', async () => {
    const projects: Record<string, string> = { '/work/a': 'proj-a', '/work/b': 'proj-b' }
    const fake = createFakeV2TuiContext({ location: { directory: '/work/a' } })
    fake.locationGet.mockImplementation(async (input) => ({
      project: { id: projects[input?.location?.directory ?? ''] ?? 'unknown' },
    }))
    const serverState: ForgeHostSandboxState = {
      configEnabled: true,
      hostSessionsDefault: false,
      desired: null,
      applied: null,
      controller: null,
    }
    fake.hostSandboxState.mockImplementation(async () => serverState)
    fake.hostSandboxSet.mockImplementation(async (input) => {
      serverState.desired = {
        version: 2,
        revision: 'rev-b',
        sessions: { [input.sessionId]: input.enabled === true },
        requestedAt: Date.now(),
      }
      return { revision: 'rev-b' }
    })

    const cleanup = setupForgeTuiV2(fake.ctx)
    await vi.waitFor(() => expect(fake.loopSidebar).toHaveBeenCalledTimes(1))
    fake.findRpcSubscription('loopsChanged')?.handler({ data: { projectId: 'proj-a' } })
    await vi.waitFor(() => expect(fake.loopSidebar).toHaveBeenCalledTimes(2))

    const statesBeforeSwitch = fake.hostSandboxState.mock.calls.length
    fake.setLocation({ directory: '/work/b' })
    fake.setRoute({ type: 'session', sessionID: 'ses_b' })
    await vi.waitFor(() => expect(fake.hostSandboxState.mock.calls.length).toBeGreaterThan(statesBeforeSwitch))
    expect(fake.hostSandboxState.mock.calls.at(-1)?.[1]).toEqual({ location: { directory: '/work/b' } })

    findCommand(fake, 'forge.sandbox.toggleHost').run?.()
    await vi.waitFor(() => expect(fake.hostSandboxSet).toHaveBeenCalledTimes(1))
    expect(fake.hostSandboxSet.mock.calls[0]?.[0]).toEqual({ sessionId: 'ses_b', enabled: true })

    serverState.applied = {
      version: 2,
      revision: 'rev-b',
      running: true,
      error: null,
      appliedAt: Date.now(),
    }
    fake.findRpcSubscription('hostSandboxChanged')?.handler({ data: { projectId: 'proj-b' } })

    try {
      await vi.waitFor(() => expect(fake.toasts).toContainEqual(expect.objectContaining({
        variant: 'success',
        message: expect.stringContaining('Sandbox on for this session'),
      })))
    } finally {
      cleanup()
    }
  })

  test('creates and opens a session when toggling on the new-session page', async () => {
    const fake = createFakeV2TuiContext({ location: { directory: '/work/a' }, route: { type: 'home' } })

    const cleanup = setupForgeTuiV2(fake.ctx)
    try {
      await vi.waitFor(() => expect(fake.hostSandboxState).toHaveBeenCalledTimes(1))

      findCommand(fake, 'forge.sandbox.toggleHost').run?.()

      await vi.waitFor(() => expect(fake.hostSandboxSet).toHaveBeenCalledTimes(1))
      expect(fake.sessionCreate).toHaveBeenCalledWith({ location: { directory: '/work/a' } })
      expect(fake.hostSandboxSet.mock.calls[0]?.[0]).toEqual({ sessionId: 'ses_created', enabled: false })
      expect(fake.navigations).toEqual([{ type: 'session', sessionID: 'ses_created' }])
    } finally {
      cleanup()
    }
  })

  test('refetches every state when the TUI location settles without a session change', async () => {
    const projects: Record<string, string> = { '/work/a': 'proj-a', '/work/b': 'proj-b' }
    const fake = createFakeV2TuiContext({ location: { directory: '/work/a' } })
    fake.locationGet.mockImplementation(async (input) => ({
      project: { id: projects[input?.location?.directory ?? ''] ?? 'unknown' },
    }))

    const cleanup = setupForgeTuiV2(fake.ctx)
    try {
      await vi.waitFor(() => expect(fake.hostSandboxState).toHaveBeenCalledTimes(1))

      fake.setRoute({ type: 'session', sessionID: 'ses_a' })
      await vi.waitFor(() => expect(fake.autoApproveState).toHaveBeenCalledTimes(1))
      await vi.waitFor(() => expect(fake.hostSandboxState).toHaveBeenCalledTimes(2))

      fake.setLocation({ directory: '/work/b' })

      await vi.waitFor(() => expect(fake.hostSandboxState).toHaveBeenCalledTimes(3))
      expect(fake.hostSandboxState.mock.calls.at(-1)?.[1]).toEqual({ location: { directory: '/work/b' } })

      await vi.waitFor(() => expect(fake.autoApproveState).toHaveBeenCalledTimes(2))
      expect(fake.autoApproveState.mock.calls.at(-1)?.[1]).toEqual({ location: { directory: '/work/b' } })

      await vi.waitFor(() => expect(fake.loopSidebar).toHaveBeenCalledTimes(2))
      expect(fake.loopSidebar.mock.calls.at(-1)?.[1]).toEqual({ location: { directory: '/work/b' } })
    } finally {
      cleanup()
    }
  })

  test('follows the session directory when a tab switches to a session in another repo', async () => {
    const projects: Record<string, string> = { '/work/a': 'proj-a', '/work/b': 'proj-b' }
    const fake = createFakeV2TuiContext({
      location: { directory: '/work/a' },
      route: { type: 'session', sessionID: 'ses_a' },
      sessions: [
        { id: 'ses_a', location: { directory: '/work/a' } },
        { id: 'ses_b', location: { directory: '/work/b' } },
      ],
    })
    fake.locationGet.mockImplementation(async (input) => ({
      project: { id: projects[input?.location?.directory ?? ''] ?? 'unknown' },
    }))

    const cleanup = setupForgeTuiV2(fake.ctx)
    try {
      await vi.waitFor(() => expect(fake.loopSidebar).toHaveBeenCalledTimes(1))
      await vi.waitFor(() => expect(fake.hostSandboxState).toHaveBeenCalledTimes(1))
      await vi.waitFor(() => expect(fake.autoApproveState).toHaveBeenCalledTimes(1))
      expect(fake.loopSidebar.mock.calls.at(-1)?.[1]).toEqual({ location: { directory: '/work/a' } })

      fake.setRoute({ type: 'session', sessionID: 'ses_b' })

      await vi.waitFor(() => expect(fake.loopSidebar).toHaveBeenCalledTimes(2))
      expect(fake.loopSidebar.mock.calls.at(-1)?.[1]).toEqual({ location: { directory: '/work/b' } })

      await vi.waitFor(() => expect(fake.hostSandboxState).toHaveBeenCalledTimes(2))
      expect(fake.hostSandboxState.mock.calls.at(-1)?.[1]).toEqual({ location: { directory: '/work/b' } })

      await vi.waitFor(() => expect(fake.autoApproveState).toHaveBeenCalledTimes(2))
      expect(fake.autoApproveState.mock.calls.at(-1)?.[1]).toEqual({ location: { directory: '/work/b' } })

      findCommand(fake, 'forge.sandbox.toggleHost').run?.()
      await vi.waitFor(() => expect(fake.hostSandboxSet).toHaveBeenCalledTimes(1))
      expect(fake.hostSandboxSet.mock.calls[0]?.[0]).toEqual({ sessionId: 'ses_b', enabled: false })
      expect(fake.hostSandboxSet.mock.calls[0]?.[1]).toEqual({ location: { directory: '/work/b' } })
    } finally {
      cleanup()
    }
  })

  test('falls back to the TUI location when the route leaves a session', async () => {
    const projects: Record<string, string> = { '/work/a': 'proj-a', '/work/b': 'proj-b' }
    const fake = createFakeV2TuiContext({
      location: { directory: '/work/a' },
      route: { type: 'session', sessionID: 'ses_b' },
      sessions: [{ id: 'ses_b', location: { directory: '/work/b' } }],
    })
    fake.locationGet.mockImplementation(async (input) => ({
      project: { id: projects[input?.location?.directory ?? ''] ?? 'unknown' },
    }))

    const cleanup = setupForgeTuiV2(fake.ctx)
    try {
      await vi.waitFor(() => expect(fake.loopSidebar).toHaveBeenCalledTimes(1))
      await vi.waitFor(() => expect(fake.hostSandboxState).toHaveBeenCalledTimes(1))
      expect(fake.loopSidebar.mock.calls.at(-1)?.[1]).toEqual({ location: { directory: '/work/b' } })

      fake.setRoute({ type: 'home' })

      await vi.waitFor(() => expect(fake.loopSidebar).toHaveBeenCalledTimes(2))
      expect(fake.loopSidebar.mock.calls.at(-1)?.[1]).toEqual({ location: { directory: '/work/a' } })

      await vi.waitFor(() => expect(fake.hostSandboxState).toHaveBeenCalledTimes(2))
      expect(fake.hostSandboxState.mock.calls.at(-1)?.[1]).toEqual({ location: { directory: '/work/a' } })
    } finally {
      cleanup()
    }
  })

  test('waits for a session to hydrate before following its directory', async () => {
    const projects: Record<string, string> = { '/work/a': 'proj-a', '/work/b': 'proj-b' }
    const fake = createFakeV2TuiContext({
      location: { directory: '/work/a' },
      route: { type: 'session', sessionID: 'ses_b' },
    })
    fake.locationGet.mockImplementation(async (input) => ({
      project: { id: projects[input?.location?.directory ?? ''] ?? 'unknown' },
    }))

    const cleanup = setupForgeTuiV2(fake.ctx)
    try {
      await vi.waitFor(() => expect(fake.loopSidebar).toHaveBeenCalledTimes(1))
      await vi.waitFor(() => expect(fake.hostSandboxState).toHaveBeenCalledTimes(1))
      expect(fake.loopSidebar.mock.calls.at(-1)?.[1]).toEqual({ location: { directory: '/work/a' } })

      fake.setSessions([{ id: 'ses_b', location: { directory: '/work/b' } }])

      await vi.waitFor(() => expect(fake.loopSidebar).toHaveBeenCalledTimes(2))
      expect(fake.loopSidebar.mock.calls.at(-1)?.[1]).toEqual({ location: { directory: '/work/b' } })

      await vi.waitFor(() => expect(fake.hostSandboxState).toHaveBeenCalledTimes(2))
      expect(fake.hostSandboxState.mock.calls.at(-1)?.[1]).toEqual({ location: { directory: '/work/b' } })

      await vi.waitFor(() => expect(fake.autoApproveState).toHaveBeenCalled())
      expect(fake.autoApproveState.mock.calls.at(-1)?.[1]).toEqual({ location: { directory: '/work/b' } })
    } finally {
      cleanup()
    }
  })

  test('the sandbox settings command opens the settings dialog without toggling', async () => {
    const fake = createFakeV2TuiContext({ route: { type: 'session', sessionID: 'ses_1' } })

    const cleanup = setupForgeTuiV2(fake.ctx)
    await vi.waitFor(() => expect(fake.hostSandboxState).toHaveBeenCalledTimes(1))

    findCommand(fake, 'forge.sandbox.settings').run?.()

    const dialogSelect = (fake.ctx.ui as unknown as { dialog: { select: ReturnType<typeof vi.fn> } }).dialog.select
    try {
      await vi.waitFor(() => expect(dialogSelect).toHaveBeenCalled())
      expect(dialogSelect.mock.calls[0]?.[0]).toMatchObject({ title: 'Sandbox settings' })
      expect(fake.loopDefaults).toHaveBeenCalled()
      expect(fake.hostSandboxSet).not.toHaveBeenCalled()
    } finally {
      cleanup()
    }
  })

  test('the sandbox build command reads the server build status over RPC and does not warn about a local build context', async () => {
    const fake = createFakeV2TuiContext()

    const cleanup = setupForgeTuiV2(fake.ctx)
    try {
      findCommand(fake, 'forge.sandbox.buildImage').run?.()

      expect(sandboxBuildDialogMock.openSandboxBuildDialog).toHaveBeenCalledTimes(1)
      const deps = sandboxBuildDialogMock.openSandboxBuildDialog.mock.calls[0]?.[1] as {
        start: () => Promise<unknown>
        readStatus: () => Promise<unknown>
      }

      await deps.readStatus()
      expect(fake.sandboxTemplateBuildStatus).toHaveBeenCalledTimes(1)
      expect(fake.sandboxTemplateBuildStatus.mock.calls[0]?.[1]).toEqual({ location: { directory: '/test/project' } })

      await deps.start()
      expect(fake.sandboxTemplateBuildStart).toHaveBeenCalledTimes(1)
      expect(fake.sandboxTemplateBuildStart.mock.calls[0]?.[1]).toEqual({ location: { directory: '/test/project' } })

      fake.setLocation({ directory: '/other/project' })

      await deps.readStatus()
      expect(fake.sandboxTemplateBuildStatus).toHaveBeenCalledTimes(2)
      expect(fake.sandboxTemplateBuildStatus.mock.calls[1]?.[1]).toEqual({ location: { directory: '/other/project' } })

      await deps.start()
      expect(fake.sandboxTemplateBuildStart).toHaveBeenCalledTimes(2)
      expect(fake.sandboxTemplateBuildStart.mock.calls[1]?.[1]).toEqual({ location: { directory: '/other/project' } })

      expect(fake.toasts.map((toast) => toast['title'])).not.toContain('Sandbox build context missing')
    } finally {
      cleanup()
    }
  })

  test('refreshes host sandbox state when the current project cannot be resolved', async () => {
    const fake = createFakeV2TuiContext()
    fake.locationGet.mockRejectedValue(new Error('location unavailable'))

    const cleanup = setupForgeTuiV2(fake.ctx)
    await vi.waitFor(() => expect(fake.hostSandboxState).toHaveBeenCalledTimes(1))

    fake.findRpcSubscription('hostSandboxChanged')?.handler({ data: { projectId: 'proj-1' } })
    await vi.waitFor(() => expect(fake.hostSandboxState).toHaveBeenCalledTimes(2))

    fake.findRpcSubscription('toast')?.handler({ data: { projectId: 'proj-1', message: 'Unresolved toast', variant: 'info' } })
    await new Promise((resolve) => setTimeout(resolve, 0))
    await new Promise((resolve) => setTimeout(resolve, 0))

    expect(fake.toasts).toEqual([])
    cleanup()
  })

  test('drops a toast whose project lookup finishes after the TUI switched location', async () => {
    let resolveLookup: (value: { project: { id: string } }) => void = () => {}
    const pendingLookup = new Promise<{ project: { id: string } }>((resolve) => { resolveLookup = resolve })
    const fake = createFakeV2TuiContext({ location: { directory: '/work/b' } })
    fake.locationGet.mockImplementation(async (input) => (
      input?.location?.directory === '/work/b' ? await pendingLookup : { project: { id: 'proj-a' } }
    ))

    const cleanup = setupForgeTuiV2(fake.ctx)
    const lookupsBeforeToast = fake.locationGet.mock.calls.length
    fake.findRpcSubscription('toast')?.handler({ data: { projectId: 'proj-b', message: 'Late toast', variant: 'info' } })
    await vi.waitFor(() => expect(fake.locationGet.mock.calls.length).toBeGreaterThan(lookupsBeforeToast))

    fake.setLocation({ directory: '/work/a' })
    resolveLookup({ project: { id: 'proj-b' } })
    await new Promise((resolve) => setTimeout(resolve, 0))
    await new Promise((resolve) => setTimeout(resolve, 0))

    expect(fake.toasts.filter((toast) => toast.message === 'Late toast')).toEqual([])
    expect(fake.locationGet).toHaveBeenCalledWith({ location: { directory: '/work/b' } })
    cleanup()
  })

  test('refetches every state on server.connected', async () => {
    const fake = createFakeV2TuiContext({ route: { type: 'session', sessionID: 'ses_1' } })

    const cleanup = setupForgeTuiV2(fake.ctx)
    await vi.waitFor(() => expect(fake.loopSidebar).toHaveBeenCalledTimes(1))
    await vi.waitFor(() => expect(fake.autoApproveState).toHaveBeenCalledTimes(1))
    await vi.waitFor(() => expect(fake.hostSandboxState).toHaveBeenCalledTimes(1))

    fake.emit('server.connected', {})
    await vi.waitFor(() => expect(fake.loopSidebar).toHaveBeenCalledTimes(2))
    await vi.waitFor(() => expect(fake.autoApproveState).toHaveBeenCalledTimes(2))
    await vi.waitFor(() => expect(fake.hostSandboxState).toHaveBeenCalledTimes(2))
    cleanup()
  })

  test('warns once when the server version differs from the TUI', async () => {
    const fake = createFakeV2TuiContext({ version: { version: '0.0.1' } })

    const cleanup = setupForgeTuiV2(fake.ctx)

    await vi.waitFor(() => expect(fake.toasts).toEqual([{
      message: `Forge server plugin 0.0.1 differs from TUI ${VERSION}; restart the OpenCode server`,
      variant: 'warning',
      duration: 10_000,
    }]))
    cleanup()
  })

  test('warns when the server has no version method', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout'] })
    try {
      const fake = createFakeV2TuiContext({ version: { error: 'method not found' } })

      const cleanup = setupForgeTuiV2(fake.ctx)
      for (let attempt = 1; attempt < VERSION_CHECK_MAX_ATTEMPTS; attempt += 1) {
        await vi.advanceTimersByTimeAsync(VERSION_CHECK_RETRY_DELAY_MS)
      }

      expect(fake.version).toHaveBeenCalledTimes(VERSION_CHECK_MAX_ATTEMPTS)
      expect(fake.toasts).toEqual([{
        message: `Forge server plugin version unavailable (method not found) differs from TUI ${VERSION}; restart the OpenCode server`,
        variant: 'warning',
        duration: 10_000,
      }])
      cleanup()
    } finally {
      vi.useRealTimers()
    }
  })

  test('retries while the server is booting and stays quiet once the version matches', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout'] })
    try {
      const fake = createFakeV2TuiContext()
      fake.version.mockResolvedValueOnce({ error: 'bad request' })

      const cleanup = setupForgeTuiV2(fake.ctx)
      await vi.advanceTimersByTimeAsync(0)
      expect(fake.version).toHaveBeenCalledTimes(1)
      expect(fake.toasts).toEqual([])

      await vi.advanceTimersByTimeAsync(VERSION_CHECK_RETRY_DELAY_MS)
      expect(fake.version).toHaveBeenCalledTimes(2)
      expect(fake.toasts).toEqual([])
      cleanup()
    } finally {
      vi.useRealTimers()
    }
  })

  test('warns once the retry returns a differing version', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout'] })
    try {
      const fake = createFakeV2TuiContext()
      fake.version.mockResolvedValueOnce({ error: 'bad request' })
      fake.version.mockResolvedValueOnce({ version: '0.0.2' })

      const cleanup = setupForgeTuiV2(fake.ctx)
      await vi.advanceTimersByTimeAsync(VERSION_CHECK_RETRY_DELAY_MS)

      expect(fake.version).toHaveBeenCalledTimes(2)
      expect(fake.toasts).toEqual([{
        message: `Forge server plugin 0.0.2 differs from TUI ${VERSION}; restart the OpenCode server`,
        variant: 'warning',
        duration: 10_000,
      }])
      cleanup()
    } finally {
      vi.useRealTimers()
    }
  })

  test('stops retrying once the TUI is disposed', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout'] })
    try {
      const fake = createFakeV2TuiContext({ version: { error: 'bad request' } })

      const cleanup = setupForgeTuiV2(fake.ctx)
      await vi.advanceTimersByTimeAsync(0)
      expect(fake.version).toHaveBeenCalledTimes(1)

      cleanup()
      await vi.advanceTimersByTimeAsync(VERSION_CHECK_RETRY_DELAY_MS * (VERSION_CHECK_MAX_ATTEMPTS + 1))

      expect(fake.version).toHaveBeenCalledTimes(1)
      expect(fake.toasts).toEqual([])
    } finally {
      vi.useRealTimers()
    }
  })

  test('does not warn when the server version matches the TUI', async () => {
    const fake = createFakeV2TuiContext()

    const cleanup = setupForgeTuiV2(fake.ctx)
    await vi.waitFor(() => expect(fake.version).toHaveBeenCalledTimes(1))
    await new Promise((resolve) => setTimeout(resolve, 0))

    expect(fake.toasts).toEqual([])
    cleanup()
  })

  test('registers one execute-plan command that also covers pasting and restarting', () => {
    const fake = createFakeV2TuiContext({ options: { keybinds: { executePlan: '<leader>x' } } })

    const cleanup = setupForgeTuiV2(fake.ctx)

    for (const id of ['forge.plan.execute', 'forge.sandbox.toggleHost', 'forge.sandbox.buildImage']) {
      expect(findCommand(fake, id)).toMatchObject({ group: 'Forge', palette: true })
    }
    expect(() => findCommand(fake, 'forge.plan.executePasted')).toThrow()
    expect(() => findCommand(fake, 'forge.loop.restart')).toThrow()
    expect(findCommand(fake, 'forge.plan.execute').bind).toBe('<leader>x')
    cleanup()
  })

  test('omits empty keybinds so OpenCode does not reject the layer', () => {
    const fake = createFakeV2TuiContext()

    const cleanup = setupForgeTuiV2(fake.ctx)

    for (const id of ['forge.dashboard', 'forge.permissions.toggleAutoApprove']) {
      const command = findCommand(fake, id)
      expect('bind' in command).toBe(false)
      expect(command.bind).toBeUndefined()
    }
    expect(findCommand(fake, 'forge.permissions.toggleAutoApprove').title).toBe('/approve')
    expect(findCommand(fake, 'forge.plan.execute').bind).toBe('<leader>f')
    cleanup()
  })

  test('execute plan without a session falls back to restart and asks for a session when nothing is restartable', async () => {
    const fake = createFakeV2TuiContext()

    const cleanup = setupForgeTuiV2(fake.ctx)
    await findCommand(fake, 'forge.plan.execute').run?.()

    await vi.waitFor(() => expect(fake.toasts).toContainEqual(expect.objectContaining({ message: 'Open a session to execute a plan' })))
    cleanup()
  })

  test('execute plan opens the dialog without prompting when the session has no stored plan', async () => {
    const fake = createFakeV2TuiContext({ route: { type: 'session', sessionID: 'ses_architect' } })

    const cleanup = setupForgeTuiV2(fake.ctx)
    findCommand(fake, 'forge.plan.execute').run?.()

    const dialog = (fake.ctx.ui as unknown as { dialog: { show: ReturnType<typeof vi.fn> } }).dialog
    await vi.waitFor(() => expect(dialog.show).toHaveBeenCalledTimes(1))
    expect(fake.prompts).toEqual([])
    cleanup()
  })

  test('executes plans against the location the TUI currently shows', async () => {
    const projects: Record<string, string> = { '/work/a': 'proj-a', '/work/b': 'proj-b' }
    const fake = createFakeV2TuiContext({
      location: { directory: '/work/a' },
      route: { type: 'session', sessionID: 'ses_a' },
    })
    fake.locationGet.mockImplementation(async (input) => ({
      project: { id: projects[input?.location?.directory ?? ''] ?? 'unknown' },
    }))

    const cleanup = setupForgeTuiV2(fake.ctx)
    try {
      await findCommand(fake, 'forge.plan.execute').run?.()
      await vi.waitFor(() => expect(fake.sessionPlan).toHaveBeenCalledWith(
        { sessionId: 'ses_a' },
        { location: { directory: '/work/a' } },
      ))

      fake.setLocation({ directory: '/work/b' })
      fake.setRoute({ type: 'session', sessionID: 'ses_b' })
      await findCommand(fake, 'forge.plan.execute').run?.()
      await vi.waitFor(() => expect(fake.sessionPlan).toHaveBeenCalledWith(
        { sessionId: 'ses_b' },
        { location: { directory: '/work/b' } },
      ))
    } finally {
      cleanup()
    }
  })

  test('follows a loop rotation inside the viewed worktree, but not subagents or non-loop sessions', async () => {
    const worktree = join(forgeWorktreesRoot(resolveForgeDataDir()), 'loop-a')
    const fake = createFakeV2TuiContext({
      route: { type: 'session', sessionID: 'ses_code' },
      sessions: [{ id: 'ses_code', location: { directory: worktree } }],
    })

    const cleanup = setupForgeTuiV2(fake.ctx)
    fake.emit('session.created', { sessionID: 'ses_task', parentID: 'ses_code', location: { directory: worktree } })
    fake.emit('session.created', { sessionID: 'ses_other', location: { directory: '/test/project' } })
    await new Promise((resolve) => setTimeout(resolve, 0))
    expect(fake.navigations).toEqual([])

    fake.emit('session.created', { sessionID: 'ses_audit', location: { directory: worktree } })
    await vi.waitFor(() => expect(fake.navigations).toEqual([{ type: 'session', sessionID: 'ses_audit' }]))

    cleanup()
    expect(fake.dataHandlers.get('session.created')).toEqual([])
  })

  test('shares one worktrees lookup between startup cleanup and session follow', async () => {
    const worktree = join(forgeWorktreesRoot(resolveForgeDataDir()), 'loop-a')
    const fake = createFakeV2TuiContext({
      route: { type: 'session', sessionID: 'ses_code' },
      sessions: [{ id: 'ses_code', location: { directory: worktree } }],
    })

    const cleanup = setupForgeTuiV2(fake.ctx)
    await vi.waitFor(() => expect(fake.worktrees).toHaveBeenCalledTimes(1))

    fake.emit('session.created', { sessionID: 'ses_audit', location: { directory: worktree } })
    await vi.waitFor(() => expect(fake.navigations).toEqual([{ type: 'session', sessionID: 'ses_audit' }]))
    expect(fake.worktrees).toHaveBeenCalledTimes(1)

    cleanup()
  })

  test('negative-caches a failed worktrees lookup within the retry window', async () => {
    const worktree = join(forgeWorktreesRoot(resolveForgeDataDir()), 'loop-a')
    const fake = createFakeV2TuiContext({
      route: { type: 'session', sessionID: 'ses_code' },
      sessions: [{ id: 'ses_code', location: { directory: worktree } }],
    })
    fake.worktrees.mockResolvedValue({ error: 'rpc down' })

    const cleanup = setupForgeTuiV2(fake.ctx)
    await vi.waitFor(() => expect(fake.worktrees).toHaveBeenCalledTimes(1))
    await new Promise((resolve) => setTimeout(resolve, 0))

    fake.emit('session.created', { sessionID: 'ses_audit', location: { directory: worktree } })
    await new Promise((resolve) => setTimeout(resolve, 0))

    expect(fake.worktrees).toHaveBeenCalledTimes(1)
    expect(fake.navigations).toEqual([])

    cleanup()
  })

  test('re-fetches worktrees fresh before deleting an orphaned session', async () => {
    const root = forgeWorktreesRoot(resolveForgeDataDir())
    const spawned = join(root, 'spawned-loop')
    const fake = createFakeV2TuiContext()
    fake.sessionList.mockResolvedValue({ data: [{ id: 'ses_spawned', location: { directory: spawned } }], cursor: {} })
    fake.worktrees
      .mockResolvedValueOnce({ root, dirs: [] })
      .mockResolvedValue({ root, dirs: [spawned] })

    const cleanup = setupForgeTuiV2(fake.ctx)

    await vi.waitFor(() => expect(fake.worktrees).toHaveBeenCalledTimes(2))
    expect(fake.sessionRemove).not.toHaveBeenCalled()
    cleanup()
  })

  test('resolves the project id from the current location directory', async () => {
    const fake = createFakeV2TuiContext({
      location: { directory: '/work/project', workspaceID: 'ws-1' },
    })

    await expect(resolveV2TuiProjectId(fake.ctx)).resolves.toBe('proj-1')
    expect(fake.locationGet).toHaveBeenCalledWith({ location: { directory: '/work/project' } })
  })

  test('falls back to the default location when context.location is absent', async () => {
    const fake = createFakeV2TuiContext({ defaultDirectory: '/work/default' })

    await expect(resolveV2TuiProjectId(fake.ctx)).resolves.toBe('proj-1')
    expect(fake.locationGet).toHaveBeenCalledWith({ location: { directory: '/work/default' } })
  })

  test('returns null when the location lookup fails', async () => {
    const fake = createFakeV2TuiContext({
      locationGet: async () => {
        throw new Error('location unavailable')
      },
    })

    await expect(resolveV2TuiProjectId(fake.ctx)).resolves.toBeNull()
  })

  test('returns null when the default location cannot be read', async () => {
    const fake = createFakeV2TuiContext({ defaultDirectoryThrows: true })

    await expect(resolveV2TuiProjectId(fake.ctx)).resolves.toBeNull()
    expect(fake.locationGet).not.toHaveBeenCalled()
  })
})

describe('resolveTuiOptions', () => {
  test('uses defaults when no layer supplies a value', () => {
    expect(resolveTuiOptions(undefined)).toEqual({
      sidebar: true,
      showVersion: true,
      keybinds: { executePlan: '<leader>f', dashboard: '', toggleHostSandbox: '', sandboxSettings: '', toggleAutoApprove: '' },
    })
  })

  test('applies the forge config layer alone', () => {
    const opts = resolveTuiOptions({
      sidebar: false,
      showVersion: false,
      keybinds: { dashboard: '<leader>d' },
    })

    expect(opts.sidebar).toBe(false)
    expect(opts.showVersion).toBe(false)
    expect(opts.keybinds.dashboard).toBe('<leader>d')
    expect(opts.keybinds.executePlan).toBe('<leader>f')
  })

  test('applies the plugin options layer alone', () => {
    const opts = resolveTuiOptions(undefined, { sidebar: false })

    expect(opts.sidebar).toBe(false)
    expect(opts.showVersion).toBe(true)
    expect(opts.keybinds).toEqual({ executePlan: '<leader>f', dashboard: '', toggleHostSandbox: '', sandboxSettings: '', toggleAutoApprove: '' })
  })

  test('later layers win and keybinds merge key by key', () => {
    const opts = resolveTuiOptions(
      { sidebar: true, showVersion: true, keybinds: { executePlan: '<leader>c', dashboard: '<leader>d' } },
      { sidebar: false, showVersion: false, keybinds: { dashboard: '<leader>D' } },
    )

    expect(opts.sidebar).toBe(false)
    expect(opts.showVersion).toBe(false)
    expect(opts.keybinds).toEqual({
      executePlan: '<leader>c',
      dashboard: '<leader>D',
      toggleHostSandbox: '',
      sandboxSettings: '',
      toggleAutoApprove: '',
    })
  })
})

describe('formatForgeTitle', () => {
  test('includes the version only when requested', () => {
    expect(formatForgeTitle(true)).toBe(`Forge v${VERSION}`)
    expect(formatForgeTitle(false)).toBe('Forge')
  })
})
