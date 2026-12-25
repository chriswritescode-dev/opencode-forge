import { describe, it, expect, vi } from 'vitest'
import { createLoopWatchdog } from '../src/hooks/watchdog'
import type { ActiveToolCall } from '../src/loop/idle-gate'
import type { LoopState } from '../src/loop/state'
import { createFakeForgeClient } from './helpers/fake-client'
import { makeLoopState } from './helpers/loop-fixtures'
import { createCapturingLogger } from './helpers/logger'

const WATCHDOG_STATE_DEFAULTS = {
  sessionId: 'coding-session',
  worktreeDir: '/tmp/test-worktree',
  maxIterations: 0,
}

function wait(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms))
}

function createMockLoopService(overrides?: {
  getActiveState?: () => LoopState | null
  resolveLoopName?: (sessionId: string) => string | null
  getBusyStallTimeoutMs?: () => number
  getStallTimeoutMs?: () => number
}) {
  return {
    getActiveState: overrides?.getActiveState ?? (() => makeLoopState(WATCHDOG_STATE_DEFAULTS)),
    getStallTimeoutMs: overrides?.getStallTimeoutMs ?? (() => 10),
    getMaxConsecutiveStalls: () => 3,
    getBusyStallTimeoutMs: overrides?.getBusyStallTimeoutMs ?? (() => 900_000),
    resolveLoopName: overrides?.resolveLoopName ?? ((sessionId: string) =>
      sessionId === 'coding-session' || sessionId === 'audit-session' ? 'test-loop' : null),
  }
}

function createMockClient(statusImpl: () => Promise<any>) {
  return createFakeForgeClient({ session: { status: statusImpl } }).client
}

describe('createLoopWatchdog', () => {
  it('resets while current session remains busy', async () => {
    const stateRef = { current: makeLoopState(WATCHDOG_STATE_DEFAULTS) }
    const recoverCalls: unknown[] = []
    const terminateCalls: unknown[] = []

    const { logger } = createCapturingLogger()
    const watchdog = createLoopWatchdog({
      loopService: {
        ...createMockLoopService({
          getActiveState: () => stateRef.current,
        }),
      },
      client: createMockClient(async () => ({ 'coding-session': { type: 'busy', message: 'working' } })),
      logger,
      nudge: vi.fn(),
      nudgeBackground: vi.fn(),
      recover: async (_ln, _s, ctx) => {
        recoverCalls.push(ctx)
      },
      terminate: async (ln, _s, reason) => {
        terminateCalls.push(reason)
        watchdog.stop(ln)
      },
    })

    const loopName = 'test-loop'
    watchdog.start(loopName)
    await wait(60)

    expect(recoverCalls.length).toBe(0)
    expect(terminateCalls.length).toBe(0)
    expect(watchdog.getStallInfo(loopName)?.consecutiveStalls).toBe(0)

    watchdog.stop(loopName)
  })

  it('treats busy child/subagent sessions as loop being busy', async () => {
    const stateRef = { current: makeLoopState({ ...WATCHDOG_STATE_DEFAULTS, sessionId: 'coding-session' }) }
    const recoverCalls: unknown[] = []
    const terminateCalls: unknown[] = []

    const { logger } = createCapturingLogger()
    const watchdog = createLoopWatchdog({
      loopService: {
        ...createMockLoopService({
          getActiveState: () => stateRef.current,
        }),
      },
      client: createMockClient(async () => ({
        'coding-session': { type: 'idle' },
        'audit-session': { type: 'busy' },
      })),
      logger,
      nudge: vi.fn(),
      nudgeBackground: vi.fn(),
      recover: async (_ln, _s, ctx) => {
        recoverCalls.push(ctx)
      },
      terminate: async (ln, _s, reason) => {
        terminateCalls.push(reason)
        watchdog.stop(ln)
      },
    })

    const loopName = 'test-loop'
    watchdog.start(loopName)
    await wait(60)

    // Both sessions belong to 'test-loop' -> audit being busy counts as loop busy
    expect(recoverCalls.length).toBe(0)
    expect(terminateCalls.length).toBe(0)
    expect(watchdog.getStallInfo(loopName)?.consecutiveStalls).toBe(0)

    watchdog.stop(loopName)
  })

  it('does NOT treat busy session from another loop as this loop being busy', async () => {
    const stateRef = { current: makeLoopState({ ...WATCHDOG_STATE_DEFAULTS, sessionId: 'coding-session' }) }
    const recoverCalls: unknown[] = []
    const terminateCalls: unknown[] = []

    const { logger } = createCapturingLogger()
    const watchdog = createLoopWatchdog({
      loopService: {
        ...createMockLoopService({
          getActiveState: () => stateRef.current,
          resolveLoopName: (sessionId) =>
            sessionId === 'coding-session' ? 'test-loop' : null,
        }),
      },
      client: createMockClient(async () => ({
        'coding-session': { type: 'idle' },
        'unrelated-session': { type: 'busy' },
      })),
      logger,
      nudge: vi.fn(),
      nudgeBackground: vi.fn(),
      recover: async (_ln, _s, ctx) => {
        recoverCalls.push(ctx)
      },
      terminate: async (ln, _s, reason) => {
        terminateCalls.push(reason)
        watchdog.stop(ln)
      },
    })

    const loopName = 'test-loop'
    watchdog.start(loopName)
    await wait(70)

    // unrelated-session belongs to no loop -> this loop should stall
    expect(recoverCalls.length).toBeGreaterThanOrEqual(1)
    expect((recoverCalls[recoverCalls.length - 1] as { reason: string }).reason).toBe('non_busy_status')

    watchdog.stop(loopName)
  })

  it('resets activity for generic retry without usage-limit message', async () => {
    const stateRef = { current: makeLoopState(WATCHDOG_STATE_DEFAULTS) }
    const recoverCalls: unknown[] = []
    const terminateCalls: unknown[] = []

    const { logger } = createCapturingLogger()
    const watchdog = createLoopWatchdog({
      loopService: {
        ...createMockLoopService({
          getActiveState: () => stateRef.current,
        }),
      },
      client: createMockClient(async () => ({
        'coding-session': { type: 'retry', message: 'retrying request', attempt: 1, next: 1000 },
      })),
      logger,
      nudge: vi.fn(),
      nudgeBackground: vi.fn(),
      recover: async (_ln, _s, ctx) => {
        recoverCalls.push(ctx)
      },
      terminate: async (_ln, _s, reason) => {
        terminateCalls.push(reason)
      },
    })

    const loopName = 'test-loop'
    watchdog.start(loopName)
    await wait(70)

    expect(recoverCalls.length).toBe(0)
    expect(terminateCalls.length).toBe(0)
    expect(watchdog.getStallInfo(loopName)?.consecutiveStalls).toBe(0)

    watchdog.stop(loopName)
  })

  it('treats a provider-limit retry snapshot as waiting without terminating or recovering', async () => {
    const stateRef = { current: makeLoopState(WATCHDOG_STATE_DEFAULTS) }
    const recoverCalls: unknown[] = []
    const terminateCalls: unknown[] = []

    const { logger } = createCapturingLogger()
    const watchdog = createLoopWatchdog({
      loopService: {
        ...createMockLoopService({
          getActiveState: () => stateRef.current,
        }),
      },
      client: createMockClient(async () => ({
        'coding-session': { type: 'retry', attempt: 3, message: 'usage limit reached' },
      })),
      logger,
      nudge: vi.fn(),
      nudgeBackground: vi.fn(),
      recover: async (_ln, _s, ctx) => {
        recoverCalls.push(ctx)
      },
      terminate: async (ln, _s, reason) => {
        terminateCalls.push(reason)
        watchdog.stop(ln)
      },
    })

    const loopName = 'test-loop'
    watchdog.start(loopName)
    await wait(60)

    expect(terminateCalls.length).toBe(0)
    expect(recoverCalls.length).toBe(0)
    expect(watchdog.getStallInfo(loopName)?.consecutiveStalls).toBe(0)

    watchdog.stop(loopName)
  })

  it('does not terminate a provider-limit retry when the active state snapshot changes', async () => {
    const newState = makeLoopState({ ...WATCHDOG_STATE_DEFAULTS, sessionId: 'new-session' })
    const terminateCalls: unknown[] = []

    const { logger } = createCapturingLogger()
    const watchdog = createLoopWatchdog({
      loopService: {
        ...createMockLoopService({
          getActiveState: () => newState,
        }),
      },
      client: createMockClient(async () => ({
        'coding-session': { type: 'retry', attempt: 1, message: 'usage limit reached' },
      })),
      logger,
      nudge: vi.fn(),
      nudgeBackground: vi.fn(),
      recover: async () => {},
      terminate: async (ln, _s, reason) => {
        terminateCalls.push(reason)
        watchdog.stop(ln)
      },
    })

    const loopName = 'test-loop'
    watchdog.start(loopName)
    await wait(60)

    expect(terminateCalls.length).toBe(0)
    expect(watchdog.getStallInfo(loopName)?.consecutiveStalls).toBe(0)

    watchdog.stop(loopName)
  })

  it('does not terminate when active state becomes null during async status poll', async () => {
    // Simulate the race: state is active when the poll starts, but becomes
    // inactive (cancelled/restarted) before the terminate call.
    let stateActive = true
    const getState = () => stateActive ? makeLoopState(WATCHDOG_STATE_DEFAULTS) : null
    const recoverCalls: unknown[] = []
    const terminateCalls: unknown[] = []

    const { logger } = createCapturingLogger()
    const watchdog = createLoopWatchdog({
      loopService: {
        ...createMockLoopService({
          getActiveState: getState,
        }),
      },
      client: createMockClient(async () => {
        // Flip the state to inactive during the async status poll
        stateActive = false
        return {
          'coding-session': { type: 'retry', attempt: 1, message: 'usage limit reached' },
        }
      }),
      logger,
      nudge: vi.fn(),
      nudgeBackground: vi.fn(),
      recover: async (_ln, _s, ctx) => {
        recoverCalls.push(ctx)
      },
      terminate: async (_ln, _s, reason) => {
        terminateCalls.push(reason)
        watchdog.stop(loopName)
      },
    })

    const loopName = 'test-loop'
    watchdog.start(loopName)
    await wait(60)

    // The watchdog should NOT terminate because the fresh-state check returned null
    expect(terminateCalls.length).toBe(0)
    expect(recoverCalls.length).toBe(0)

    watchdog.stop(loopName)
  })

  it('treats generic retry snapshot as activity (no stall, no recover)', async () => {
    const stateRef = { current: makeLoopState(WATCHDOG_STATE_DEFAULTS) }
    const recoverCalls: unknown[] = []
    const terminateCalls: unknown[] = []

    const { logger } = createCapturingLogger()
    const watchdog = createLoopWatchdog({
      loopService: {
        ...createMockLoopService({
          getActiveState: () => stateRef.current,
        }),
      },
      client: createMockClient(async () => ({
        'coding-session': { type: 'retry', message: 'overloaded, retrying' },
      })),
      logger,
      nudge: vi.fn(),
      nudgeBackground: vi.fn(),
      recover: async (_ln, _s, ctx) => {
        recoverCalls.push(ctx)
      },
      terminate: async (_ln, _s, reason) => {
        terminateCalls.push(reason)
      },
    })

    const loopName = 'test-loop'
    watchdog.start(loopName)
    await wait(60)

    expect(recoverCalls.length).toBe(0)
    expect(terminateCalls.length).toBe(0)
    expect(watchdog.getStallInfo(loopName)?.consecutiveStalls).toBe(0)

    watchdog.stop(loopName)
  })

  it('records status API failures and recovers only after the full busy timeout', async () => {
    const stateRef = { current: makeLoopState(WATCHDOG_STATE_DEFAULTS) }
    const recoverCalls: unknown[] = []
    const terminateCalls: unknown[] = []

    const { logger, logs } = createCapturingLogger()
    const watchdog = createLoopWatchdog({
      loopService: {
        ...createMockLoopService({
          getActiveState: () => stateRef.current,
          getStallTimeoutMs: () => 10,
          getBusyStallTimeoutMs: () => 15,
        }),
      },
      client: createMockClient(async () => {
        throw new Error('status api down')
      }),
      logger,
      statusRetryAttempts: 1,
      statusRetryBackoffMs: 1,
      nudge: vi.fn(),
      nudgeBackground: vi.fn(),
      recover: async (_ln, _s, ctx) => {
        recoverCalls.push(ctx)
      },
      terminate: async (ln, _s, reason) => {
        terminateCalls.push(reason)
        watchdog.stop(ln)
      },
    })

    const loopName = 'test-loop'
    vi.useFakeTimers()
    try {
      watchdog.start(loopName)
      await vi.advanceTimersByTimeAsync(12)
      expect(recoverCalls.length).toBe(0)
      expect(terminateCalls.length).toBe(0)

      await vi.advanceTimersByTimeAsync(120)
      expect(recoverCalls.length).toBeGreaterThanOrEqual(2)
      expect(terminateCalls.length).toBe(1)
      expect(terminateCalls[0]).toEqual({ kind: 'stall_timeout' })

      const lastRecovery = recoverCalls[recoverCalls.length - 1] as { reason: string; error: unknown }
      expect(lastRecovery.reason).toBe('status_error')
      expect((lastRecovery.error as Error).message).toBe('status api down')

      const errorLogs = logs.filter((l) => l.level === 'error' && l.message.includes('failed to check session status after retries'))
      expect(errorLogs.length).toBeGreaterThan(0)
    } finally {
      watchdog.stop(loopName)
      vi.useRealTimers()
    }
  })

  it('records falsy status API failures', async () => {
    const stateRef = { current: makeLoopState(WATCHDOG_STATE_DEFAULTS) }
    const recoverCalls: unknown[] = []
    const terminateCalls: unknown[] = []

    const { logger } = createCapturingLogger()
    const watchdog = createLoopWatchdog({
      loopService: {
        ...createMockLoopService({
          getActiveState: () => stateRef.current,
          getStallTimeoutMs: () => 10,
          getBusyStallTimeoutMs: () => 5,
        }),
      },
      client: createMockClient(async () => {
        throw ''
      }),
      logger,
      statusRetryAttempts: 1,
      statusRetryBackoffMs: 1,
      nudge: vi.fn(),
      nudgeBackground: vi.fn(),
      recover: async (_ln, _s, ctx) => {
        recoverCalls.push(ctx)
      },
      terminate: async (ln, _s, reason) => {
        terminateCalls.push(reason)
        watchdog.stop(ln)
      },
    })

    const loopName = 'test-loop'
    vi.useFakeTimers()
    try {
      watchdog.start(loopName)
      await vi.advanceTimersByTimeAsync(12)
      expect(watchdog.getStallInfo(loopName)?.lastReason).toBe('status_error')
      expect(typeof watchdog.getStallInfo(loopName)?.lastError).toBe('string')
    } finally {
      watchdog.stop(loopName)
      vi.useRealTimers()
    }
  })

  it('recordActivity resets stall count and clears reason', async () => {
    const stateRef = { current: makeLoopState(WATCHDOG_STATE_DEFAULTS) }
    const recoverCalls: unknown[] = []

    const { logger } = createCapturingLogger()
    const watchdog = createLoopWatchdog({
      loopService: {
        ...createMockLoopService({
          getActiveState: () => stateRef.current,
        }),
      },
      client: createMockClient(async () => ({ 'coding-session': { type: 'idle' } })),
      logger,
      nudge: vi.fn(),
      nudgeBackground: vi.fn(),
      recover: async (_ln, _s, ctx) => {
        recoverCalls.push(ctx)
      },
      terminate: async () => {},
    })

    const loopName = 'test-loop'
    watchdog.start(loopName)
    await wait(25)

    expect(watchdog.getStallInfo(loopName)?.consecutiveStalls).toBeGreaterThan(0)

    watchdog.recordActivity(loopName, 'tool-before:edit')
    expect(watchdog.getStallInfo(loopName)?.consecutiveStalls).toBe(0)
    expect(watchdog.getStallInfo(loopName)?.lastReason).toBeUndefined()

    watchdog.stop(loopName)
  })

  it('treats a provider-limit retry in auditing as waiting without moving any fallback or ending the loop', async () => {
    const stateRef = { current: makeLoopState({ ...WATCHDOG_STATE_DEFAULTS, phase: 'auditing', sessionId: 'audit-session' }) }
    const terminateCalls: unknown[] = []

    const { logger } = createCapturingLogger()
    const watchdog = createLoopWatchdog({
      loopService: {
        ...createMockLoopService({
          getActiveState: () => stateRef.current,
        }),
      },
      client: createMockClient(async () => ({
        'audit-session': { type: 'retry', attempt: 1, message: 'usage limit reached' },
      })),
      logger,
      nudge: vi.fn(),
      nudgeBackground: vi.fn(),
      recover: async () => {},
      terminate: async (ln, _s, reason) => {
        terminateCalls.push(reason)
        watchdog.stop(ln)
      },
    })

    const loopName = 'test-loop'
    watchdog.start(loopName)
    await wait(60)

    expect(terminateCalls.length).toBe(0)
    expect(watchdog.getStallInfo(loopName)?.consecutiveStalls).toBe(0)
    expect(stateRef.current.auditorFallbackIndex ?? 0).toBe(0)

    watchdog.stop(loopName)
  })

  it('treats repeated provider-limit retries as waiting without counting a stall', async () => {
    const stateRef = { current: makeLoopState({ ...WATCHDOG_STATE_DEFAULTS, phase: 'auditing', sessionId: 'audit-session' }) }
    const terminateCalls: unknown[] = []
    const recoverCalls: unknown[] = []

    const { logger } = createCapturingLogger()
    const watchdog = createLoopWatchdog({
      loopService: {
        ...createMockLoopService({
          getActiveState: () => stateRef.current,
          getStallTimeoutMs: () => 10,
        }),
      },
      client: createMockClient(async () => ({
        'audit-session': { type: 'retry', attempt: 2, message: 'usage limit reached' },
      })),
      logger,
      nudge: vi.fn(),
      nudgeBackground: vi.fn(),
      recover: async (_ln, _s, ctx) => {
        recoverCalls.push(ctx)
      },
      terminate: async (ln, _s, reason) => {
        terminateCalls.push(reason)
        watchdog.stop(ln)
      },
    })

    const loopName = 'test-loop'
    watchdog.start(loopName)
    await wait(80)

    expect(terminateCalls.length).toBe(0)
    expect(recoverCalls.length).toBe(0)
    expect(watchdog.getStallInfo(loopName)?.consecutiveStalls).toBe(0)

    watchdog.stop(loopName)
  })

  it('treats a provider-limit retry with no fallback configured as waiting', async () => {
    const stateRef = { current: makeLoopState({ ...WATCHDOG_STATE_DEFAULTS, phase: 'auditing', sessionId: 'audit-session' }) }
    const terminateCalls: unknown[] = []

    const { logger } = createCapturingLogger()
    const watchdog = createLoopWatchdog({
      loopService: {
        ...createMockLoopService({
          getActiveState: () => stateRef.current,
        }),
      },
      client: createMockClient(async () => ({
        'audit-session': { type: 'retry', attempt: 1, message: 'usage limit reached' },
      })),
      logger,
      nudge: vi.fn(),
      nudgeBackground: vi.fn(),
      recover: async () => {},
      terminate: async (ln, _s, reason) => {
        terminateCalls.push(reason)
        watchdog.stop(ln)
      },
    })

    const loopName = 'test-loop'
    watchdog.start(loopName)
    await wait(60)

    expect(terminateCalls.length).toBe(0)
    expect(watchdog.getStallInfo(loopName)?.consecutiveStalls).toBe(0)

    watchdog.stop(loopName)
  })

  it('treats a provider-limit retry in a post-action phase as waiting instead of terminating', async () => {
    const stateRef = { current: makeLoopState({ ...WATCHDOG_STATE_DEFAULTS, phase: 'post_action' }) }
    const terminateCalls: unknown[] = []

    const { logger } = createCapturingLogger()
    const watchdog = createLoopWatchdog({
      loopService: {
        ...createMockLoopService({
          getActiveState: () => stateRef.current,
        }),
      },
      client: createMockClient(async () => ({
        'coding-session': { type: 'retry', attempt: 1, message: 'usage limit reached' },
      })),
      logger,
      nudge: vi.fn(),
      nudgeBackground: vi.fn(),
      recover: async () => {},
      terminate: async (ln, _s, reason) => {
        terminateCalls.push(reason)
        watchdog.stop(ln)
      },
    })

    const loopName = 'test-loop'
    watchdog.start(loopName)
    await wait(60)

    expect(terminateCalls.length).toBe(0)
    expect(watchdog.getStallInfo(loopName)?.consecutiveStalls).toBe(0)

    watchdog.stop(loopName)
  })

  it('treats a child provider-limit retry as waiting without aborting or ending the loop', async () => {
    const stateRef = { current: makeLoopState(WATCHDOG_STATE_DEFAULTS) }
    const terminateCalls: unknown[] = []
    const { client, calls } = createFakeForgeClient({
      session: {
        status: async () => ({
          'coding-session': { type: 'busy', message: 'working' },
          'child-session': { type: 'retry', attempt: 1, message: 'usage limit reached' },
        }),
      },
    })

    const { logger } = createCapturingLogger()
    const watchdog = createLoopWatchdog({
      loopService: {
        ...createMockLoopService({
          getActiveState: () => stateRef.current,
          resolveLoopName: (sid: string) =>
            sid === 'coding-session' ? 'test-loop' : null,
        }),
      },
      client,
      logger,
      nudge: vi.fn(),
      nudgeBackground: vi.fn(),
      recover: async () => {},
      terminate: async (ln, _s, reason) => {
        terminateCalls.push(reason)
        watchdog.stop(ln)
      },
      resolveSessionLoopName: async (sid: string) => {
        if (sid === 'coding-session') return 'test-loop'
        if (sid === 'child-session') return 'test-loop'
        return null
      },
    })

    const loopName = 'test-loop'
    watchdog.start(loopName)
    await wait(60)

    expect(terminateCalls.length).toBe(0)
    expect(calls.filter(c => c.method === 'session.abort')).toHaveLength(0)
    expect(watchdog.getStallInfo(loopName)?.consecutiveStalls).toBe(0)

    watchdog.stop(loopName)
  })

  it('nudges a session stuck busy with no activity past busyStallTimeoutMs', async () => {
    const stateRef = { current: makeLoopState(WATCHDOG_STATE_DEFAULTS) }
    const nudgeCalls: unknown[] = []
    const recoverCalls: unknown[] = []
    const terminateCalls: unknown[] = []

    const { logger } = createCapturingLogger()
    const watchdog = createLoopWatchdog({
      loopService: {
        ...createMockLoopService({
          getActiveState: () => stateRef.current,
          getBusyStallTimeoutMs: () => 30,
        }),
      },
      client: createMockClient(async () => ({ 'coding-session': { type: 'busy', message: 'working' } })),
      logger,
      nudge: async (ln, _s, ctx) => {
        nudgeCalls.push(ctx)
        watchdog.stop(ln)
      },
      nudgeBackground: vi.fn(),
      recover: async (_ln, _s, ctx) => {
        recoverCalls.push(ctx)
      },
      terminate: async (ln, _s, reason) => {
        terminateCalls.push(reason)
        watchdog.stop(ln)
      },
    })

    const loopName = 'test-loop'
    watchdog.start(loopName)
    await wait(120)

    expect(nudgeCalls.length).toBe(1)
    expect(nudgeCalls[0]).toMatchObject({ reason: 'busy_no_progress', status: 'busy', stallCount: 1 })
    expect((nudgeCalls[0] as { elapsedMs: number }).elapsedMs).toBeGreaterThanOrEqual(30)
    expect(recoverCalls.length).toBe(0)
    expect(terminateCalls.length).toBe(0)

    watchdog.stop(loopName)
  })

  it('does not nudge while busy stays under busyStallTimeoutMs', async () => {
    const stateRef = { current: makeLoopState(WATCHDOG_STATE_DEFAULTS) }
    const nudgeCalls: unknown[] = []
    const recoverCalls: unknown[] = []

    const { logger } = createCapturingLogger()
    const watchdog = createLoopWatchdog({
      loopService: {
        ...createMockLoopService({
          getActiveState: () => stateRef.current,
          getBusyStallTimeoutMs: () => 10_000,
        }),
      },
      client: createMockClient(async () => ({ 'coding-session': { type: 'busy', message: 'working' } })),
      logger,
      nudge: async (_ln, _s, ctx) => {
        nudgeCalls.push(ctx)
      },
      nudgeBackground: vi.fn(),
      recover: async (_ln, _s, ctx) => {
        recoverCalls.push(ctx)
      },
      terminate: async () => {},
    })

    const loopName = 'test-loop'
    watchdog.start(loopName)
    await wait(120)

    expect(nudgeCalls.length).toBe(0)
    expect(recoverCalls.length).toBe(0)
    expect(watchdog.getStallInfo(loopName)?.consecutiveStalls).toBe(0)

    watchdog.stop(loopName)
  })

  it('recordActivity during a busy stretch resets the busy ceiling', async () => {
    const stateRef = { current: makeLoopState(WATCHDOG_STATE_DEFAULTS) }
    const nudgeCalls: unknown[] = []
    let recording = true

    const { logger } = createCapturingLogger()
    const watchdog = createLoopWatchdog({
      loopService: {
        ...createMockLoopService({
          getActiveState: () => stateRef.current,
          getBusyStallTimeoutMs: () => 30,
        }),
      },
      client: createMockClient(async () => {
        if (recording) watchdog.recordActivity('test-loop', 'tool-after:edit')
        return { 'coding-session': { type: 'busy', message: 'working' } }
      }),
      logger,
      nudge: async (_ln, _s, ctx) => {
        nudgeCalls.push(ctx)
      },
      nudgeBackground: vi.fn(),
      recover: async () => {},
      terminate: async () => {},
    })

    const loopName = 'test-loop'
    watchdog.start(loopName)
    await wait(150)

    // Real tool activity kept resetting the ceiling, so the busy stretch never matured
    expect(nudgeCalls.length).toBe(0)

    // Once activity stops, the same busy stream does mature into a nudge
    recording = false
    await wait(150)
    expect(nudgeCalls.length).toBeGreaterThanOrEqual(1)

    watchdog.stop(loopName)
  })

  it('streamed content (thinking) during a busy stretch resets the busy ceiling', async () => {
    const stateRef = { current: makeLoopState(WATCHDOG_STATE_DEFAULTS) }
    const nudgeCalls: unknown[] = []
    let streaming = true

    const { logger } = createCapturingLogger()
    const watchdog = createLoopWatchdog({
      loopService: {
        ...createMockLoopService({
          getActiveState: () => stateRef.current,
          getBusyStallTimeoutMs: () => 30,
        }),
      },
      client: createMockClient(async () => {
        if (streaming) watchdog.recordSessionContent('coding-session')
        return { 'coding-session': { type: 'busy', message: 'thinking' } }
      }),
      logger,
      nudge: async (_ln, _s, ctx) => {
        nudgeCalls.push(ctx)
      },
      nudgeBackground: vi.fn(),
      recover: async () => {},
      terminate: async () => {},
    })

    const loopName = 'test-loop'
    watchdog.start(loopName)
    await wait(150)

    // Reasoning deltas emit no tool calls, but they prove the stream is alive
    expect(nudgeCalls.length).toBe(0)

    // Once the stream goes quiet, the busy stretch matures into a nudge
    streaming = false
    await wait(150)
    expect(nudgeCalls.length).toBeGreaterThanOrEqual(1)

    watchdog.stop(loopName)
  })

  it('counts streamed content from a child session of the same loop', async () => {
    const stateRef = { current: makeLoopState(WATCHDOG_STATE_DEFAULTS) }
    const nudgeCalls: unknown[] = []
    let streaming = true

    const { logger } = createCapturingLogger()
    const watchdog = createLoopWatchdog({
      loopService: {
        ...createMockLoopService({
          getActiveState: () => stateRef.current,
          getBusyStallTimeoutMs: () => 30,
        }),
      },
      client: createMockClient(async () => {
        if (streaming) watchdog.recordSessionContent('audit-session')
        return {
          'coding-session': { type: 'busy' },
          'audit-session': { type: 'busy' },
        }
      }),
      logger,
      nudge: async (_ln, _s, ctx) => {
        nudgeCalls.push(ctx)
      },
      nudgeBackground: vi.fn(),
      recover: async () => {},
      terminate: async () => {},
    })

    const loopName = 'test-loop'
    watchdog.start(loopName)
    await wait(150)

    // A thinking subagent keeps the whole loop alive
    expect(nudgeCalls.length).toBe(0)

    streaming = false
    await wait(150)
    expect(nudgeCalls.length).toBeGreaterThanOrEqual(1)

    watchdog.stop(loopName)
  })

  it('honors a busyStallTimeoutMs lower than stallTimeoutMs instead of coarsening it', async () => {
    const stateRef = { current: makeLoopState(WATCHDOG_STATE_DEFAULTS) }
    const nudgeCalls: unknown[] = []

    const { logger } = createCapturingLogger()
    const watchdog = createLoopWatchdog({
      loopService: {
        ...createMockLoopService({
          getActiveState: () => stateRef.current,
          getBusyStallTimeoutMs: () => 20,
        }),
        // Deliberately coarser than the busy ceiling: polling must follow the finer of the two
        getStallTimeoutMs: () => 200,
      },
      client: createMockClient(async () => ({ 'coding-session': { type: 'busy' } })),
      logger,
      nudge: async (ln, _s, ctx) => {
        nudgeCalls.push(ctx)
        watchdog.stop(ln)
      },
      nudgeBackground: vi.fn(),
      recover: async () => {},
      terminate: async () => {},
    })

    const loopName = 'test-loop'
    watchdog.start(loopName)

    // Well under two stall timeouts: with stall-timeout-only polling this would still be 0
    await wait(320)

    expect(nudgeCalls.length).toBe(1)

    watchdog.stop(loopName)
  })

  it('ignores streamed content from a session outside the loop', async () => {
    const stateRef = { current: makeLoopState(WATCHDOG_STATE_DEFAULTS) }
    const nudgeCalls: unknown[] = []

    const { logger } = createCapturingLogger()
    const watchdog = createLoopWatchdog({
      loopService: {
        ...createMockLoopService({
          getActiveState: () => stateRef.current,
          getBusyStallTimeoutMs: () => 30,
        }),
      },
      client: createMockClient(async () => {
        watchdog.recordSessionContent('unrelated-session')
        return { 'coding-session': { type: 'busy' } }
      }),
      logger,
      nudge: async (ln, _s, ctx) => {
        nudgeCalls.push(ctx)
        watchdog.stop(ln)
      },
      nudgeBackground: vi.fn(),
      recover: async () => {},
      terminate: async () => {},
    })

    const loopName = 'test-loop'
    watchdog.start(loopName)
    await wait(120)

    expect(nudgeCalls.length).toBe(1)

    watchdog.stop(loopName)
  })

  it('disables nudging when busyStallTimeoutMs is 0', async () => {
    const stateRef = { current: makeLoopState(WATCHDOG_STATE_DEFAULTS) }
    const nudgeCalls: unknown[] = []
    const recoverCalls: unknown[] = []
    const terminateCalls: unknown[] = []

    const { logger } = createCapturingLogger()
    const watchdog = createLoopWatchdog({
      loopService: {
        ...createMockLoopService({
          getActiveState: () => stateRef.current,
          getBusyStallTimeoutMs: () => 0,
        }),
      },
      client: createMockClient(async () => ({ 'coding-session': { type: 'busy', message: 'working' } })),
      logger,
      nudge: async (_ln, _s, ctx) => {
        nudgeCalls.push(ctx)
      },
      nudgeBackground: vi.fn(),
      recover: async (_ln, _s, ctx) => {
        recoverCalls.push(ctx)
      },
      terminate: async (ln, _s, reason) => {
        terminateCalls.push(reason)
        watchdog.stop(ln)
      },
    })

    const loopName = 'test-loop'
    watchdog.start(loopName)
    await wait(150)

    expect(nudgeCalls.length).toBe(0)
    expect(recoverCalls.length).toBe(0)
    expect(terminateCalls.length).toBe(0)
    expect(watchdog.getStallInfo(loopName)?.consecutiveStalls).toBe(0)

    watchdog.stop(loopName)
  })

  it('escalates repeated busy_no_progress stalls to termination', async () => {
    const stateRef = { current: makeLoopState(WATCHDOG_STATE_DEFAULTS) }
    const nudgeCalls: unknown[] = []
    const recoverCalls: unknown[] = []
    const terminateCalls: unknown[] = []

    const { logger } = createCapturingLogger()
    const watchdog = createLoopWatchdog({
      loopService: {
        ...createMockLoopService({
          getActiveState: () => stateRef.current,
          getBusyStallTimeoutMs: () => 10,
        }),
      },
      client: createMockClient(async () => ({ 'coding-session': { type: 'busy', message: 'working' } })),
      logger,
      nudge: async (_ln, _s, ctx) => {
        nudgeCalls.push(ctx)
      },
      nudgeBackground: vi.fn(),
      recover: async (_ln, _s, ctx) => {
        recoverCalls.push(ctx)
      },
      terminate: async (ln, _s, reason) => {
        terminateCalls.push(reason)
        watchdog.stop(ln)
      },
    })

    const loopName = 'test-loop'
    watchdog.start(loopName)
    await wait(200)

    // maxConsecutiveStalls is 3: two nudges, then the third stall terminates
    expect(nudgeCalls.length).toBe(2)
    expect((nudgeCalls[0] as { stallCount: number }).stallCount).toBe(1)
    expect((nudgeCalls[1] as { stallCount: number }).stallCount).toBe(2)
    expect(recoverCalls.length).toBe(0)
    expect(terminateCalls).toEqual([{ kind: 'stall_timeout' }])

    watchdog.stop(loopName)
  })

  it('does not count a stall while the current session has a queued prompt', async () => {
    const stateRef = { current: makeLoopState(WATCHDOG_STATE_DEFAULTS) }
    const recoverCalls: unknown[] = []

    const { logger } = createCapturingLogger()
    const watchdog = createLoopWatchdog({
      loopService: {
        ...createMockLoopService({
          getActiveState: () => stateRef.current,
        }),
      },
      client: createMockClient(async () => ({ 'coding-session': { type: 'idle' } })),
      logger,
      nudge: vi.fn(),
      nudgeBackground: vi.fn(),
      recover: async (_ln, _s, ctx) => {
        recoverCalls.push(ctx)
      },
      terminate: async () => {},
      isPromptQueued: (sessionId) => sessionId === 'coding-session',
    })

    const loopName = 'test-loop'
    watchdog.start(loopName)
    await wait(80)

    expect(recoverCalls.length).toBe(0)
    expect(watchdog.getStallInfo(loopName)?.consecutiveStalls).toBe(0)

    watchdog.stop(loopName)
  })

  it('does not count a stall while the current session has background work below the busy ceiling', async () => {
    const stateRef = { current: makeLoopState(WATCHDOG_STATE_DEFAULTS) }
    const nudgeCalls: unknown[] = []
    const nudgeBackgroundCalls: unknown[] = []
    const recoverCalls: unknown[] = []

    const { logger } = createCapturingLogger()
    const watchdog = createLoopWatchdog({
      loopService: {
        ...createMockLoopService({
          getActiveState: () => stateRef.current,
          getBusyStallTimeoutMs: () => 500,
        }),
      },
      client: createMockClient(async () => ({ 'coding-session': { type: 'idle' } })),
      logger,
      nudge: async (_ln, _s, ctx) => {
        nudgeCalls.push(ctx)
      },
      nudgeBackground: async (_ln, _s, ctx) => {
        nudgeBackgroundCalls.push(ctx)
      },
      recover: async (_ln, _s, ctx) => {
        recoverCalls.push(ctx)
      },
      terminate: async () => {},
      getPendingBackgroundWork: (sessionId) => sessionId === 'coding-session'
        ? { recordedAt: Date.now(), jobs: [{ kind: 'shell', label: 'pnpm dev' }] }
        : null,
    })

    const loopName = 'test-loop'
    watchdog.start(loopName)
    await wait(80)

    expect(nudgeCalls.length).toBe(0)
    expect(nudgeBackgroundCalls.length).toBe(0)
    expect(recoverCalls.length).toBe(0)
    expect(watchdog.getStallInfo(loopName)?.consecutiveStalls).toBe(0)

    watchdog.stop(loopName)
  })

  it('nudges the background work past the busy ceiling instead of recovering or interrupting', async () => {
    const stateRef = { current: makeLoopState(WATCHDOG_STATE_DEFAULTS) }
    const nudgeCalls: unknown[] = []
    const nudgeBackgroundCalls: unknown[] = []
    const recoverCalls: unknown[] = []

    const { logger } = createCapturingLogger()
    const watchdog = createLoopWatchdog({
      loopService: {
        ...createMockLoopService({
          getActiveState: () => stateRef.current,
          getBusyStallTimeoutMs: () => 20,
        }),
      },
      client: createMockClient(async () => ({ 'coding-session': { type: 'idle' } })),
      logger,
      nudge: async (_ln, _s, ctx) => {
        nudgeCalls.push(ctx)
      },
      nudgeBackground: async (ln, _s, ctx) => {
        nudgeBackgroundCalls.push(ctx)
        watchdog.stop(ln)
      },
      recover: async (_ln, _s, ctx) => {
        recoverCalls.push(ctx)
      },
      terminate: async () => {},
      getPendingBackgroundWork: (sessionId) => sessionId === 'coding-session'
        ? { recordedAt: Date.now() - 100, jobs: [{ kind: 'shell', label: 'pnpm dev' }] }
        : null,
    })

    const loopName = 'test-loop'
    watchdog.start(loopName)
    await wait(120)

    expect(nudgeBackgroundCalls.length).toBe(1)
    expect(nudgeBackgroundCalls[0]).toMatchObject({ reason: 'background_no_progress', stallCount: 1 })
    expect((nudgeBackgroundCalls[0] as { elapsedMs: number }).elapsedMs).toBeGreaterThanOrEqual(20)
    expect(nudgeCalls.length).toBe(0)
    expect(recoverCalls.length).toBe(0)

    watchdog.stop(loopName)
  })

  it('never nudges background work when the busy ceiling is 0', async () => {
    const stateRef = { current: makeLoopState(WATCHDOG_STATE_DEFAULTS) }
    const nudgeBackgroundCalls: unknown[] = []
    const recoverCalls: unknown[] = []

    const { logger } = createCapturingLogger()
    const watchdog = createLoopWatchdog({
      loopService: {
        ...createMockLoopService({
          getActiveState: () => stateRef.current,
          getBusyStallTimeoutMs: () => 0,
        }),
      },
      client: createMockClient(async () => ({ 'coding-session': { type: 'idle' } })),
      logger,
      nudge: vi.fn(),
      nudgeBackground: async (_ln, _s, ctx) => {
        nudgeBackgroundCalls.push(ctx)
      },
      recover: async (_ln, _s, ctx) => {
        recoverCalls.push(ctx)
      },
      terminate: async () => {},
      getPendingBackgroundWork: (sessionId) => sessionId === 'coding-session'
        ? { recordedAt: Date.now() - 100, jobs: [{ kind: 'shell', label: 'pnpm dev' }] }
        : null,
    })

    const loopName = 'test-loop'
    watchdog.start(loopName)
    await wait(150)

    expect(nudgeBackgroundCalls.length).toBe(0)
    expect(recoverCalls.length).toBe(0)
    expect(watchdog.getStallInfo(loopName)?.consecutiveStalls).toBe(0)

    watchdog.stop(loopName)
  })

  it('lets a busy child session take the busy path while background work is pending', async () => {
    const stateRef = { current: makeLoopState(WATCHDOG_STATE_DEFAULTS) }
    const nudgeCalls: unknown[] = []
    const nudgeBackgroundCalls: unknown[] = []

    const { logger } = createCapturingLogger()
    const watchdog = createLoopWatchdog({
      loopService: {
        ...createMockLoopService({
          getActiveState: () => stateRef.current,
          getBusyStallTimeoutMs: () => 20,
        }),
      },
      client: createMockClient(async () => ({
        'coding-session': { type: 'idle' },
        'audit-session': { type: 'busy' },
      })),
      logger,
      nudge: async (_ln, _s, ctx) => {
        nudgeCalls.push(ctx)
      },
      nudgeBackground: async (_ln, _s, ctx) => {
        nudgeBackgroundCalls.push(ctx)
      },
      recover: vi.fn(),
      terminate: async () => {},
      getPendingBackgroundWork: () => ({ recordedAt: Date.now() - 100, jobs: [{ kind: 'shell', label: 'pnpm dev' }] }),
    })

    const loopName = 'test-loop'
    watchdog.start(loopName)
    await wait(120)

    expect(nudgeCalls.length).toBeGreaterThanOrEqual(1)
    expect(nudgeCalls[0]).toMatchObject({ reason: 'busy_no_progress' })
    expect(nudgeBackgroundCalls.length).toBe(0)

    watchdog.stop(loopName)
  })

  it('does not reset activity or the stall count while a prompt is queued', async () => {
    const stateRef = { current: makeLoopState(WATCHDOG_STATE_DEFAULTS) }
    const recoverCalls: unknown[] = []
    let queued = false

    const { logger } = createCapturingLogger()
    const watchdog = createLoopWatchdog({
      loopService: {
        ...createMockLoopService({
          getActiveState: () => stateRef.current,
          getStallTimeoutMs: () => 10,
        }),
      },
      client: createMockClient(async () => ({ 'coding-session': { type: 'idle' } })),
      logger,
      nudge: vi.fn(),
      nudgeBackground: vi.fn(),
      recover: async (_ln, _s, ctx) => {
        recoverCalls.push(ctx)
      },
      terminate: async () => {},
      isPromptQueued: () => queued,
    })

    const loopName = 'test-loop'
    vi.useFakeTimers()
    try {
      watchdog.start(loopName)
      await vi.advanceTimersByTimeAsync(12)
      expect(recoverCalls.length).toBe(1)
      expect(watchdog.getStallInfo(loopName)?.consecutiveStalls).toBe(1)

      queued = true
      await vi.advanceTimersByTimeAsync(50)
      expect(recoverCalls.length).toBe(1)
      expect(watchdog.getStallInfo(loopName)?.consecutiveStalls).toBe(1)

      queued = false
      await vi.advanceTimersByTimeAsync(12)
      expect(recoverCalls.length).toBe(2)
      expect(watchdog.getStallInfo(loopName)?.consecutiveStalls).toBe(2)
    } finally {
      watchdog.stop(loopName)
      vi.useRealTimers()
    }
  })

  it('counts a non-busy stall again once no prompt is queued', async () => {
    const stateRef = { current: makeLoopState(WATCHDOG_STATE_DEFAULTS) }
    const recoverCalls: unknown[] = []
    let queued = true

    const { logger } = createCapturingLogger()
    const watchdog = createLoopWatchdog({
      loopService: {
        ...createMockLoopService({
          getActiveState: () => stateRef.current,
        }),
      },
      client: createMockClient(async () => ({ 'coding-session': { type: 'idle' } })),
      logger,
      nudge: vi.fn(),
      nudgeBackground: vi.fn(),
      recover: async (_ln, _s, ctx) => {
        recoverCalls.push(ctx)
      },
      terminate: async () => {},
      isPromptQueued: () => queued,
    })

    const loopName = 'test-loop'
    watchdog.start(loopName)
    await wait(80)
    expect(recoverCalls.length).toBe(0)

    queued = false
    await wait(80)
    expect(recoverCalls.length).toBeGreaterThanOrEqual(1)

    watchdog.stop(loopName)
  })

  it('defers busy_no_progress for an active tool call with an explicit timeout and nudges after timeout plus grace', async () => {
    const stateRef = { current: makeLoopState(WATCHDOG_STATE_DEFAULTS) }
    const nudgeCalls: Array<{ reason: string; status?: string }> = []
    let activeCalls: ActiveToolCall[] = []

    const { logger } = createCapturingLogger()
    const watchdog = createLoopWatchdog({
      loopService: {
        ...createMockLoopService({
          getActiveState: () => stateRef.current,
          getBusyStallTimeoutMs: () => 1000,
        }),
      },
      client: createMockClient(async () => ({ 'coding-session': { type: 'busy', message: 'running tests' } })),
      logger,
      nudge: async (ln, _s, ctx) => {
        nudgeCalls.push(ctx)
        watchdog.stop(ln)
      },
      nudgeBackground: vi.fn(),
      recover: vi.fn(),
      terminate: vi.fn(),
      getActiveToolCalls: (sessionId) => sessionId === 'coding-session' ? activeCalls : [],
    })

    const loopName = 'test-loop'
    vi.useFakeTimers()
    try {
      const start = Date.now()
      activeCalls = [{ callId: 'call-1', tool: 'bash', startedAt: start, timeoutMs: 5000 }]
      watchdog.start(loopName)

      await vi.advanceTimersByTimeAsync(1100)
      expect(nudgeCalls.length).toBe(0)

      await vi.advanceTimersByTimeAsync(4400)
      expect(nudgeCalls.length).toBe(0)

      await vi.advanceTimersByTimeAsync(600)
      expect(nudgeCalls.length).toBe(1)
      expect(nudgeCalls[0]).toMatchObject({ reason: 'busy_no_progress', status: 'busy' })
    } finally {
      watchdog.stop(loopName)
      vi.useRealTimers()
    }
  })

  it('defers busy_no_progress for an untimed active tool call and nudges at the bounded backstop', async () => {
    const stateRef = { current: makeLoopState(WATCHDOG_STATE_DEFAULTS) }
    const nudgeCalls: Array<{ reason: string; status?: string }> = []
    let activeCalls: ActiveToolCall[] = []

    const { logger } = createCapturingLogger()
    const watchdog = createLoopWatchdog({
      loopService: {
        ...createMockLoopService({
          getActiveState: () => stateRef.current,
          getBusyStallTimeoutMs: () => 1000,
        }),
      },
      client: createMockClient(async () => ({ 'coding-session': { type: 'busy', message: 'running tests' } })),
      logger,
      nudge: async (ln, _s, ctx) => {
        nudgeCalls.push(ctx)
        watchdog.stop(ln)
      },
      nudgeBackground: vi.fn(),
      recover: vi.fn(),
      terminate: vi.fn(),
      getActiveToolCalls: (sessionId) => sessionId === 'coding-session' ? activeCalls : [],
    })

    const loopName = 'test-loop'
    vi.useFakeTimers()
    try {
      const start = Date.now()
      activeCalls = [{ callId: 'call-1', tool: 'bash', startedAt: start }]
      watchdog.start(loopName)

      await vi.advanceTimersByTimeAsync(3500)
      expect(nudgeCalls.length).toBe(0)

      await vi.advanceTimersByTimeAsync(600)
      expect(nudgeCalls.length).toBe(1)
      expect(nudgeCalls[0]).toMatchObject({ reason: 'busy_no_progress', status: 'busy' })
    } finally {
      watchdog.stop(loopName)
      vi.useRealTimers()
    }
  })

  it('defers busy_no_progress for an active tool call on a busy child session', async () => {
    const stateRef = { current: makeLoopState(WATCHDOG_STATE_DEFAULTS) }
    const nudgeCalls: Array<{ reason: string; status?: string }> = []
    let activeCalls: ActiveToolCall[] = []

    const { logger } = createCapturingLogger()
    const watchdog = createLoopWatchdog({
      loopService: {
        ...createMockLoopService({
          getActiveState: () => stateRef.current,
          getBusyStallTimeoutMs: () => 1000,
        }),
      },
      client: createMockClient(async () => ({
        'coding-session': { type: 'idle' },
        'audit-session': { type: 'busy', message: 'running tests' },
      })),
      logger,
      nudge: async (ln, _s, ctx) => {
        nudgeCalls.push(ctx)
        watchdog.stop(ln)
      },
      nudgeBackground: vi.fn(),
      recover: vi.fn(),
      terminate: vi.fn(),
      getActiveToolCalls: (sessionId) => sessionId === 'audit-session' ? activeCalls : [],
    })

    const loopName = 'test-loop'
    vi.useFakeTimers()
    try {
      const start = Date.now()
      activeCalls = [{ callId: 'call-audit', tool: 'shell', startedAt: start, timeoutMs: 5000 }]
      watchdog.start(loopName)

      await vi.advanceTimersByTimeAsync(5500)
      expect(nudgeCalls.length).toBe(0)

      await vi.advanceTimersByTimeAsync(600)
      expect(nudgeCalls.length).toBe(1)
      expect(nudgeCalls[0]).toMatchObject({ reason: 'busy_no_progress', status: 'busy' })
    } finally {
      watchdog.stop(loopName)
      vi.useRealTimers()
    }
  })

  it('stalls at busyStallTimeoutMs once an active tool call clears', async () => {
    const stateRef = { current: makeLoopState(WATCHDOG_STATE_DEFAULTS) }
    const nudgeCalls: Array<{ reason: string; status?: string }> = []
    let activeCalls: ActiveToolCall[] = []

    const { logger } = createCapturingLogger()
    const watchdog = createLoopWatchdog({
      loopService: {
        ...createMockLoopService({
          getActiveState: () => stateRef.current,
          getBusyStallTimeoutMs: () => 1000,
        }),
      },
      client: createMockClient(async () => ({ 'coding-session': { type: 'busy', message: 'running tests' } })),
      logger,
      nudge: async (ln, _s, ctx) => {
        nudgeCalls.push(ctx)
        watchdog.stop(ln)
      },
      nudgeBackground: vi.fn(),
      recover: vi.fn(),
      terminate: vi.fn(),
      getActiveToolCalls: (sessionId) => sessionId === 'coding-session' ? activeCalls : [],
    })

    const loopName = 'test-loop'
    vi.useFakeTimers()
    try {
      const start = Date.now()
      activeCalls = [{ callId: 'call-1', tool: 'bash', startedAt: start, timeoutMs: 30_000 }]
      watchdog.start(loopName)

      await vi.advanceTimersByTimeAsync(1100)
      expect(nudgeCalls.length).toBe(0)

      activeCalls = []
      await vi.advanceTimersByTimeAsync(100)
      expect(nudgeCalls.length).toBe(1)
      expect(nudgeCalls[0]).toMatchObject({ reason: 'busy_no_progress', status: 'busy' })
    } finally {
      watchdog.stop(loopName)
      vi.useRealTimers()
    }
  })

  it('stalls a wedged LLM turn with no active tool calls at busyStallTimeoutMs', async () => {
    const stateRef = { current: makeLoopState(WATCHDOG_STATE_DEFAULTS) }
    const nudgeCalls: Array<{ reason: string; status?: string; elapsedMs: number }> = []

    const { logger } = createCapturingLogger()
    const watchdog = createLoopWatchdog({
      loopService: {
        ...createMockLoopService({
          getActiveState: () => stateRef.current,
          getBusyStallTimeoutMs: () => 1000,
        }),
      },
      client: createMockClient(async () => ({ 'coding-session': { type: 'busy', message: 'thinking' } })),
      logger,
      nudge: async (ln, _s, ctx) => {
        nudgeCalls.push(ctx)
        watchdog.stop(ln)
      },
      nudgeBackground: vi.fn(),
      recover: vi.fn(),
      terminate: vi.fn(),
      getActiveToolCalls: () => [],
    })

    const loopName = 'test-loop'
    vi.useFakeTimers()
    try {
      watchdog.start(loopName)
      await vi.advanceTimersByTimeAsync(1100)
      expect(nudgeCalls.length).toBe(1)
      expect(nudgeCalls[0]).toMatchObject({ reason: 'busy_no_progress', status: 'busy' })
      expect(nudgeCalls[0]!.elapsedMs).toBeGreaterThanOrEqual(1000)
    } finally {
      watchdog.stop(loopName)
      vi.useRealTimers()
    }
  })

  it('never counts a status_error stall while a known loop session has an active tool call', async () => {
    const stateRef = { current: makeLoopState(WATCHDOG_STATE_DEFAULTS) }
    const recoverCalls: unknown[] = []
    const terminateCalls: unknown[] = []
    const activeCalls: ActiveToolCall[] = [{ callId: 'call-1', tool: 'bash', startedAt: Date.now() }]

    const { logger } = createCapturingLogger()
    const watchdog = createLoopWatchdog({
      loopService: {
        ...createMockLoopService({
          getActiveState: () => stateRef.current,
          getStallTimeoutMs: () => 10,
          getBusyStallTimeoutMs: () => 15,
        }),
      },
      client: createMockClient(async () => {
        throw new Error('status api down')
      }),
      logger,
      statusRetryAttempts: 1,
      statusRetryBackoffMs: 1,
      nudge: vi.fn(),
      nudgeBackground: vi.fn(),
      recover: async (_ln, _s, ctx) => {
        recoverCalls.push(ctx)
      },
      terminate: async (ln, _s, reason) => {
        terminateCalls.push(reason)
        watchdog.stop(ln)
      },
      getActiveToolCalls: (sessionId) => sessionId === 'coding-session' ? activeCalls : [],
    })

    const loopName = 'test-loop'
    vi.useFakeTimers()
    try {
      watchdog.start(loopName)
      await vi.advanceTimersByTimeAsync(200)
      expect(recoverCalls.length).toBe(0)
      expect(terminateCalls.length).toBe(0)
      expect(watchdog.getStallInfo(loopName)?.consecutiveStalls).toBe(0)
    } finally {
      watchdog.stop(loopName)
      vi.useRealTimers()
    }
  })

  it('resets consecutiveStalls when streamed session content arrives since the last stall', async () => {
    const stateRef = { current: makeLoopState(WATCHDOG_STATE_DEFAULTS) }
    const recoverCalls: Array<{ stallCount: number; reason: string }> = []

    const { logger } = createCapturingLogger()
    const watchdog = createLoopWatchdog({
      loopService: {
        ...createMockLoopService({
          getActiveState: () => stateRef.current,
          getStallTimeoutMs: () => 10,
          getBusyStallTimeoutMs: () => 0,
        }),
      },
      client: createMockClient(async () => ({ 'coding-session': { type: 'idle' } })),
      logger,
      nudge: vi.fn(),
      nudgeBackground: vi.fn(),
      recover: async (_ln, _s, ctx) => {
        recoverCalls.push({ stallCount: ctx.stallCount, reason: ctx.reason })
      },
      terminate: vi.fn(),
    })

    const loopName = 'test-loop'
    vi.useFakeTimers()
    try {
      watchdog.start(loopName)
      await vi.advanceTimersByTimeAsync(12)
      expect(recoverCalls).toHaveLength(1)
      expect(recoverCalls[0]!.stallCount).toBe(1)

      watchdog.recordSessionContent('coding-session')
      expect(watchdog.getStallInfo(loopName)?.consecutiveStalls).toBe(0)

      await vi.advanceTimersByTimeAsync(12)
      expect(recoverCalls).toHaveLength(2)
      expect(recoverCalls[1]!.stallCount).toBe(1)
    } finally {
      watchdog.stop(loopName)
      vi.useRealTimers()
    }
  })

  it('still terminates with stall_timeout after genuine inactivity', async () => {
    const stateRef = { current: makeLoopState(WATCHDOG_STATE_DEFAULTS) }
    const recoverCalls: unknown[] = []
    const terminateCalls: unknown[] = []

    const { logger } = createCapturingLogger()
    const watchdog = createLoopWatchdog({
      loopService: {
        ...createMockLoopService({
          getActiveState: () => stateRef.current,
          getStallTimeoutMs: () => 10,
          getBusyStallTimeoutMs: () => 0,
        }),
      },
      client: createMockClient(async () => ({ 'coding-session': { type: 'idle' } })),
      logger,
      nudge: vi.fn(),
      nudgeBackground: vi.fn(),
      recover: async (_ln, _s, ctx) => {
        recoverCalls.push(ctx)
      },
      terminate: async (ln, _s, reason) => {
        terminateCalls.push(reason)
        watchdog.stop(ln)
      },
    })

    const loopName = 'test-loop'
    vi.useFakeTimers()
    try {
      watchdog.start(loopName)
      await vi.advanceTimersByTimeAsync(80)
      expect(recoverCalls.length).toBeGreaterThanOrEqual(2)
      expect(terminateCalls).toEqual([{ kind: 'stall_timeout' }])
    } finally {
      watchdog.stop(loopName)
      vi.useRealTimers()
    }
  })
})
