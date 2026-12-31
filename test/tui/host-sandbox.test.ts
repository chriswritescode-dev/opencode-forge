import { afterEach, describe, expect, test, vi } from 'vitest'
import type {
  ForgeHostSandboxSetInput,
  ForgeHostSandboxSetOutput,
  ForgeHostSandboxState,
  ForgeHostSandboxStateOutput,
  ForgeToastInput,
} from '../../src/host/forge-rpc'
import { createHostSandboxToggle, STATE_READ_TIMEOUT_MS, STATE_RETRY_INITIAL_DELAY_MS, type HostSandboxToggle } from '../../src/tui/host-sandbox'
import { deriveSessionSandboxDisplayStatus } from '../../src/tui/session-sandbox-store'

describe('createHostSandboxToggle', () => {
  const toggles: HostSandboxToggle[] = []

  afterEach(() => {
    for (const toggle of toggles.splice(0)) toggle.dispose()
    vi.useRealTimers()
  })

  interface SetupOptions {
    sessionId: string | null
    configEnabled?: boolean
    hostSessionsDefault?: boolean
    readError?: string
    setError?: string
    sessions?: Record<string, boolean>
    defaultEnabled?: boolean
    parentSessionId?: string
    createSession?: () => Promise<string | null>
    openSession?: (sessionId: string) => void
    canCreateSession?: boolean
    setGate?: Promise<void>
  }

  function setup(options: SetupOptions) {
    const toasts: ForgeToastInput[] = []
    const calls: string[] = []
    let state: ForgeHostSandboxState = {
      configEnabled: options.configEnabled ?? true,
      hostSessionsDefault: options.hostSessionsDefault ?? true,
      desired: options.sessions !== undefined || options.defaultEnabled !== undefined
        ? {
            version: 2,
            revision: 'rev-0',
            sessions: { ...(options.sessions ?? {}) },
            requestedAt: 1,
            ...(options.defaultEnabled !== undefined ? { defaultEnabled: options.defaultEnabled } : {}),
          }
        : null,
      applied: null,
      controller: null,
    }
    let revision = 0
    let readsAtSetRequest = 0
    const readState = vi.fn(async (): Promise<ForgeHostSandboxStateOutput> =>
      options.readError ? { error: options.readError } : state)
    const setState = vi.fn(async (input: ForgeHostSandboxSetInput): Promise<ForgeHostSandboxSetOutput> => {
      calls.push('setState')
      if (options.setGate) await options.setGate
      readsAtSetRequest = readState.mock.calls.length
      if (options.setError) return { error: options.setError }
      const next = `rev-${++revision}`
      const current = state.desired
      const sessions = { ...(current?.sessions ?? {}) }
      if (input.enabled !== undefined) sessions[input.sessionId] = input.enabled
      const overrides = input.overrides ?? current?.overrides
      const defaultEnabled = input.enabled !== undefined ? input.enabled : current?.defaultEnabled
      state = {
        ...state,
        desired: {
          version: 2,
          revision: next,
          sessions,
          requestedAt: 1,
          ...(defaultEnabled !== undefined ? { defaultEnabled } : {}),
          ...(overrides ? { overrides } : {}),
        },
      }
      return { revision: next }
    })
    const createSessionOption = options.createSession
    const createSession = createSessionOption && vi.fn(async (): Promise<string | null> => {
      calls.push('createSession')
      return await createSessionOption()
    })
    const openSessionOption = options.openSession
    const openSession = openSessionOption && vi.fn((sessionId: string): void => {
      calls.push('openSession')
      openSessionOption(sessionId)
    })
    const toggle = createHostSandboxToggle({
      readState,
      setState,
      currentSessionId: () => options.sessionId,
      getParentSessionId: (id) => (id === options.sessionId ? options.parentSessionId : undefined),
      ...(createSession ? { createSession } : {}),
      ...(openSession ? { openSession } : {}),
      ...(options.canCreateSession !== undefined ? { canCreateSession: () => options.canCreateSession === true } : {}),
      toast: (input) => toasts.push(input),
    })
    toggles.push(toggle)

    const acknowledge = (outcome: { error?: string; running?: boolean } = {}): void => {
      const desired = state.desired
      if (!desired) return
      const wanted = state.hostSessionsDefault || Object.values(desired.sessions).some(Boolean)
      state = {
        ...state,
        applied: {
          version: 2,
          revision: desired.revision,
          running: outcome.running ?? wanted,
          error: outcome.error ?? null,
          appliedAt: 1,
        },
      }
    }

    const awaitInitialState = async (): Promise<void> => {
      await vi.waitFor(() => expect(toggle.preference()).not.toBeNull())
    }

    return { toasts, calls, toggle, readState, setState, createSession, openSession, acknowledge, awaitInitialState, readsAtSetRequest: () => readsAtSetRequest }
  }

  test('asks for a session when none is open', async () => {
    const { toasts, toggle } = setup({ sessionId: null })

    await toggle.toggle()

    expect(toasts).toEqual([{ message: 'Open a session first', variant: 'info', duration: 3000 }])
  })

  test('sandbox settings ask for a session instead of creating one', async () => {
    const { toasts, toggle, createSession } = setup({ sessionId: null, createSession: async () => 'ses_new' })

    await toggle.setOverrides({ allowLan: true })

    expect(createSession).not.toHaveBeenCalled()
    expect(toasts).toEqual([{ message: 'Open a session first', variant: 'info', duration: 3000 }])
  })

  test('asks for a session instead of creating one away from the new-session page', async () => {
    const { toasts, toggle, createSession, setState } = setup({
      sessionId: null,
      canCreateSession: false,
      createSession: async () => 'ses_new',
    })

    await toggle.toggle()

    expect(createSession).not.toHaveBeenCalled()
    expect(setState).not.toHaveBeenCalled()
    expect(toasts).toEqual([{ message: 'Open a session first', variant: 'info', duration: 3000 }])
  })

  test('creates and opens a session for the choice made before the first message', async () => {
    let releaseSet: () => void = () => {}
    const setGate = new Promise<void>((resolve) => { releaseSet = resolve })
    const { toasts, calls, toggle, setState, acknowledge, openSession } = setup({
      sessionId: null,
      setGate,
      createSession: async () => 'ses_new',
      openSession: () => {},
    })

    const pending = toggle.toggle()
    await vi.waitFor(() => expect(setState).toHaveBeenCalledTimes(1))

    expect(calls).toEqual(['createSession', 'setState'])
    expect(setState).toHaveBeenCalledWith({ sessionId: 'ses_new', enabled: false })
    expect(openSession).not.toHaveBeenCalled()

    releaseSet()
    await vi.waitFor(() => expect(openSession).toHaveBeenCalledWith('ses_new'))
    expect(calls).toEqual(['createSession', 'setState', 'openSession'])

    acknowledge()
    toggle.refresh()
    await pending

    expect(toasts.at(-1)).toMatchObject({
      variant: 'success',
      message: 'Sandbox off for this session; its agent shell, glob, and grep calls run on the host. Other sessions keep the sandbox for their folder.',
    })
  })

  test('creates and opens a session that joins the sandbox when the stored default is off', async () => {
    const { toasts, toggle, setState, acknowledge, openSession } = setup({
      sessionId: null,
      hostSessionsDefault: true,
      sessions: {},
      defaultEnabled: false,
      createSession: async () => 'ses_new',
      openSession: () => {},
    })

    const pending = toggle.toggle()
    await vi.waitFor(() => expect(setState).toHaveBeenCalledTimes(1))

    expect(setState).toHaveBeenCalledWith({ sessionId: 'ses_new', enabled: true })

    acknowledge()
    toggle.refresh()
    await pending

    expect(openSession).toHaveBeenCalledWith('ses_new')
    expect(toasts.at(-1)).toMatchObject({
      variant: 'success',
      message: 'Sandbox on for this session. Agent shell, glob, and grep calls run in the sandbox for this session\'s folder; commands you run yourself stay on the host.',
    })
  })

  test('does not create a session when the toggle cannot apply', async () => {
    const createSession = vi.fn(async () => 'ses_new')
    const disabled = setup({ sessionId: null, configEnabled: false, createSession })

    await disabled.toggle.toggle()

    expect(createSession).not.toHaveBeenCalled()
    expect(disabled.toasts.at(-1)).toMatchObject({
      message: 'Host sandbox is disabled by config (sandbox.enabled: false)',
      variant: 'warning',
    })

    const unavailable = setup({ sessionId: null, readError: 'rpc.unavailable', createSession })

    await unavailable.toggle.toggle()

    expect(createSession).not.toHaveBeenCalled()
    expect(unavailable.toasts.at(-1)?.message).toBe('Sandbox toggle unavailable: rpc.unavailable')
  })

  test('leaves the created session closed when the preference cannot be written', async () => {
    const { toasts, toggle, setState, openSession } = setup({
      sessionId: null,
      setError: 'rpc down',
      createSession: async () => 'ses_new',
      openSession: () => {},
    })

    await toggle.toggle()

    expect(setState).toHaveBeenCalledTimes(1)
    expect(openSession).not.toHaveBeenCalled()
    expect(toasts.at(-1)).toEqual({ message: 'Sandbox toggle failed: rpc down', variant: 'error', duration: 6000 })
  })

  test('reports a session creation failure without writing a preference', async () => {
    const { toasts, toggle, setState } = setup({ sessionId: null, createSession: async () => null })

    await toggle.toggle()

    expect(setState).not.toHaveBeenCalled()
    expect(toasts).toEqual([
      { message: 'Sandbox toggle failed: could not create a session', variant: 'error', duration: 6000 },
    ])
  })

  test('refuses to toggle when the server reports sandboxing disabled by config', async () => {
    const { toasts, toggle } = setup({ sessionId: 'ses_1', configEnabled: false })

    await toggle.toggle()

    expect(toasts[0]).toMatchObject({
      message: 'Host sandbox is disabled by config (sandbox.enabled: false)',
      variant: 'warning',
    })
    expect(toggle.preference()).toBeNull()
  })

  test('opts the session out of the host sandbox when the project default is on', async () => {
    const { toasts, toggle, setState, acknowledge } = setup({ sessionId: 'ses_1' })

    const pending = toggle.toggle()
    await vi.waitFor(() => expect(setState).toHaveBeenCalledTimes(1))
    acknowledge()
    toggle.refresh()
    await pending

    expect(setState).toHaveBeenCalledWith({ sessionId: 'ses_1', enabled: false })
    expect(toggle.preference()?.desired?.sessions).toEqual({ ses_1: false })
    expect(toasts.at(-1)).toMatchObject({
      variant: 'success',
      message: 'Sandbox off for this session; its agent shell, glob, and grep calls run on the host. Other sessions keep the sandbox for their folder.',
    })
  })

  test('joins the host sandbox when the project default is off', async () => {
    const { toasts, toggle, setState, acknowledge } = setup({ sessionId: 'ses_1', hostSessionsDefault: false })

    const pending = toggle.toggle()
    await vi.waitFor(() => expect(setState).toHaveBeenCalledTimes(1))
    acknowledge()
    toggle.refresh()
    await pending

    expect(setState).toHaveBeenCalledWith({ sessionId: 'ses_1', enabled: true })
    expect(toasts.at(-1)).toMatchObject({
      variant: 'success',
      message: 'Sandbox on for this session. Agent shell, glob, and grep calls run in the sandbox for this session\'s folder; commands you run yourself stay on the host.',
    })
  })

  test('opts an existing unpinned session in when the config default is off and the stored default is on', async () => {
    const { toggle, setState, acknowledge } = setup({
      sessionId: 'ses_1',
      hostSessionsDefault: false,
      sessions: {},
      defaultEnabled: true,
    })

    const pending = toggle.toggle()
    await vi.waitFor(() => expect(setState).toHaveBeenCalledTimes(1))
    acknowledge()
    toggle.refresh()
    await pending

    expect(setState).toHaveBeenCalledWith({ sessionId: 'ses_1', enabled: true })
  })

  test('opts an existing unpinned session out when the config default is on and the stored default is off', async () => {
    const { toggle, setState, acknowledge } = setup({
      sessionId: 'ses_1',
      hostSessionsDefault: true,
      sessions: {},
      defaultEnabled: false,
    })

    const pending = toggle.toggle()
    await vi.waitFor(() => expect(setState).toHaveBeenCalledTimes(1))
    acknowledge()
    toggle.refresh()
    await pending

    expect(setState).toHaveBeenCalledWith({ sessionId: 'ses_1', enabled: false })
  })

  test('a new session opts out when the stored default is on and the config default is off', async () => {
    const { toggle, setState, acknowledge, openSession } = setup({
      sessionId: null,
      hostSessionsDefault: false,
      sessions: {},
      defaultEnabled: true,
      createSession: async () => 'ses_new',
      openSession: () => {},
    })

    const pending = toggle.toggle()
    await vi.waitFor(() => expect(setState).toHaveBeenCalledTimes(1))

    expect(setState).toHaveBeenCalledWith({ sessionId: 'ses_new', enabled: false })

    acknowledge()
    toggle.refresh()
    await pending

    expect(openSession).toHaveBeenCalledWith('ses_new')
  })

  test('toggles a child of an opted-out parent back into the host sandbox', async () => {
    const { toasts, toggle, setState, acknowledge } = setup({
      sessionId: 'ses_child',
      hostSessionsDefault: true,
      sessions: { ses_parent: false },
      parentSessionId: 'ses_parent',
    })

    const pending = toggle.toggle()
    await vi.waitFor(() => expect(setState).toHaveBeenCalledTimes(1))
    acknowledge()
    toggle.refresh()
    await pending

    expect(setState).toHaveBeenCalledWith({ sessionId: 'ses_child', enabled: true })
    expect(toggle.preference()?.desired?.sessions).toEqual({ ses_parent: false, ses_child: true })
    expect(toasts.at(-1)).toMatchObject({
      variant: 'success',
      message: 'Sandbox on for this session. Agent shell, glob, and grep calls run in the sandbox for this session\'s folder; commands you run yourself stay on the host.',
    })
  })

  test('toggles back on after a session opted out', async () => {
    const { toggle, setState, acknowledge, awaitInitialState } = setup({ sessionId: 'ses_1' })
    await awaitInitialState()

    const off = toggle.toggle()
    await vi.waitFor(() => expect(setState).toHaveBeenCalledTimes(1))
    acknowledge()
    toggle.refresh()
    await off

    const on = toggle.toggle()
    await vi.waitFor(() => expect(setState).toHaveBeenCalledTimes(2))
    acknowledge()
    toggle.refresh()
    await on

    expect(setState).toHaveBeenLastCalledWith({ sessionId: 'ses_1', enabled: true })
    expect(toggle.preference()?.desired?.sessions).toEqual({ ses_1: true })
  })

  test('decides from the loaded preference without re-reading the server', async () => {
    const { toggle, readState, setState, awaitInitialState, readsAtSetRequest } = setup({ sessionId: 'ses_1' })
    await awaitInitialState()
    expect(readState).toHaveBeenCalledTimes(1)

    const pending = toggle.toggle()
    await vi.waitFor(() => expect(setState).toHaveBeenCalledTimes(1))

    expect(readsAtSetRequest()).toBe(1)
    toggle.dispose()
    await pending
  })

  test('times out when no event-triggered acknowledgement arrives', async () => {
    vi.useFakeTimers()
    const { toasts, toggle, setState } = setup({ sessionId: 'ses_1' })

    const pending = toggle.toggle()
    await vi.advanceTimersByTimeAsync(15_000)
    await pending

    expect(setState).toHaveBeenCalledTimes(1)
    expect(toasts.at(-1)?.message).toContain('Timed out waiting for sandbox acknowledgement')
  })

  test('a superseding toggle cancels the previous waiter without an error toast', async () => {
    const { toasts, toggle, setState, acknowledge, awaitInitialState } = setup({ sessionId: 'ses_1' })
    await awaitInitialState()

    const first = toggle.toggle()
    await vi.waitFor(() => expect(setState).toHaveBeenCalledTimes(1))
    const second = toggle.toggle()
    await vi.waitFor(() => expect(setState).toHaveBeenCalledTimes(2))
    acknowledge()
    toggle.refresh()
    await second
    await first

    expect(toasts.some((toast) => toast.variant === 'error')).toBe(false)
    expect(toggle.preference()?.desired?.sessions).toEqual({ ses_1: false })
  })

  test('acknowledges an opt-out even when the host sandbox reports an error', async () => {
    const { toasts, toggle, setState, acknowledge } = setup({ sessionId: 'ses_1' })

    const pending = toggle.toggle()
    await vi.waitFor(() => expect(setState).toHaveBeenCalledTimes(1))
    acknowledge({ error: 'msb failed to start' })
    toggle.refresh()
    await pending

    expect(toasts.some((toast) => toast.variant === 'error')).toBe(false)
    expect(toasts.at(-1)?.message).toContain('Sandbox off for this session')
  })

  test('rejects when joining the host sandbox fails to start', async () => {
    const { toasts, toggle, setState, acknowledge } = setup({ sessionId: 'ses_1', hostSessionsDefault: false })

    const pending = toggle.toggle()
    await vi.waitFor(() => expect(setState).toHaveBeenCalledTimes(1))
    acknowledge({ error: 'msb failed to start' })
    toggle.refresh()
    await pending

    expect(toasts.at(-1)).toMatchObject({ variant: 'error' })
    expect(toasts.at(-1)?.message).toContain('Sandbox toggle failed: msb failed to start')
  })

  test('setOverrides reports the host sandbox settings as applied', async () => {
    const { toasts, toggle, setState, acknowledge, awaitInitialState } = setup({ sessionId: 'ses_1' })
    await awaitInitialState()

    const change = toggle.setOverrides({ resources: { memory: '12g' }, allowLan: true })
    await vi.waitFor(() => expect(setState).toHaveBeenCalledTimes(1))
    acknowledge()
    toggle.refresh()
    await change

    expect(setState).toHaveBeenLastCalledWith({ sessionId: 'ses_1', overrides: { resources: { memory: '12g' }, allowLan: true } })
    expect(toggle.preference()?.desired).toMatchObject({ sessions: {}, overrides: { allowLan: true } })
    expect(toasts.at(-1)).toMatchObject({ variant: 'success', message: 'Host sandbox settings applied' })
  })

  test('setOverrides saves settings for the next host sandbox start when it is not running', async () => {
    const { toasts, toggle, setState, acknowledge, awaitInitialState } = setup({
      sessionId: 'ses_1',
      hostSessionsDefault: false,
    })
    await awaitInitialState()

    const change = toggle.setOverrides({ resources: { cpus: '6' } })
    await vi.waitFor(() => expect(setState).toHaveBeenCalledTimes(1))
    acknowledge()
    toggle.refresh()
    await change

    expect(toasts.at(-1)).toMatchObject({
      variant: 'success',
      message: 'Sandbox settings saved; they apply when a host-session sandbox next starts',
    })
  })

  test('a hung read does not block later refreshes', async () => {
    vi.useFakeTimers()
    const { toggle, readState } = setup({ sessionId: 's1', sessions: { s1: true } })
    await vi.advanceTimersByTimeAsync(0)
    const loaded = await readState()
    if ('error' in loaded || !loaded.desired) throw new Error('expected a desired state')
    readState.mockReturnValueOnce(new Promise(() => {}))
    toggle.refresh()
    readState.mockResolvedValue({
      ...loaded,
      applied: { version: 2, revision: loaded.desired.revision, running: true, error: null, appliedAt: 1 },
    })
    toggle.refresh()
    await vi.advanceTimersByTimeAsync(STATE_READ_TIMEOUT_MS)
    expect(deriveSessionSandboxDisplayStatus(toggle.preference(), 's1')).toBe('enabled')
  })

  test('stops retrying a failed read on success and on dispose', async () => {
    vi.useFakeTimers()
    const { toggle, readState } = setup({ sessionId: 's1' })
    await vi.advanceTimersByTimeAsync(0)
    readState.mockResolvedValueOnce({ error: 'location is starting' })
    toggle.refresh()
    await vi.advanceTimersByTimeAsync(STATE_RETRY_INITIAL_DELAY_MS)
    const reads = readState.mock.calls.length
    await vi.advanceTimersByTimeAsync(120_000)
    expect(readState).toHaveBeenCalledTimes(reads)
    readState.mockResolvedValue({ error: 'gone' })
    toggle.refresh()
    await vi.advanceTimersByTimeAsync(0)
    toggle.dispose()
    await vi.advanceTimersByTimeAsync(120_000)
    expect(readState).toHaveBeenCalledTimes(reads + 1)
  })

  test('recovers from a failed read when the project has no stored sandbox state', async () => {
    vi.useFakeTimers()
    const { toggle, readState } = setup({ sessionId: 's1', hostSessionsDefault: false })
    readState.mockResolvedValue({ error: 'location is starting' })
    toggle.refresh()
    await vi.advanceTimersByTimeAsync(0)
    expect(toggle.preference()?.unavailable).toBe(true)
    readState.mockResolvedValue({ configEnabled: true, hostSessionsDefault: false, desired: null, applied: null, controller: null })
    await vi.advanceTimersByTimeAsync(STATE_RETRY_INITIAL_DELAY_MS)
    expect(toggle.preference()?.unavailable).toBeUndefined()
  })

  test('surfaces a read error and keeps the preference unavailable', async () => {
    const { toasts, toggle } = setup({ sessionId: 'ses_1', readError: 'rpc.unavailable' })

    await toggle.toggle()

    expect(toasts.at(-1)?.message).toBe('Sandbox toggle unavailable: rpc.unavailable')
    expect(toggle.preference()).toMatchObject({ desired: null, applied: null, unavailable: true, hostSessionsDefault: false })
    expect(deriveSessionSandboxDisplayStatus(toggle.preference(), 'ses_1')).toBe('disabled')
  })
})
