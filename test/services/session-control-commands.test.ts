import { describe, test, expect, vi } from 'vitest'
import {
  createSessionControlCommands,
  SANDBOX_COMMAND_RECONCILE_TIMEOUT_MS,
  type ActiveLoopSummary,
  type SessionControlCommandsDeps,
} from '../../src/services/session-control-commands'
import {
  FORGE_HOST_SANDBOX_DISABLED_ERROR,
  type ForgeAutoApproveState,
  type ForgeHostSandboxState,
} from '../../src/host/forge-rpc'
import type {
  SessionSandboxAppliedState,
  SessionSandboxControllerState,
  SessionSandboxDesiredState,
} from '../../src/storage/session-sandbox-state'

const SESSION = 'ses-1'
const PARENT = 'ses-parent'

function baseState(overrides: Partial<ForgeHostSandboxState> = {}): ForgeHostSandboxState {
  return {
    configEnabled: true,
    hostSessionsDefault: false,
    desired: null,
    applied: null,
    controller: null,
    ...overrides,
  }
}

function desired(
  revision: string,
  sessions: Record<string, boolean> = {},
  defaultEnabled?: boolean,
): SessionSandboxDesiredState {
  const state: SessionSandboxDesiredState = { version: 2, revision, sessions, requestedAt: 1 }
  if (defaultEnabled !== undefined) state.defaultEnabled = defaultEnabled
  return state
}

function applied(revision: string, running: boolean, error: string | null = null): SessionSandboxAppliedState {
  return { version: 2, revision, running, error, appliedAt: 1 }
}

function controller(revision: string | null, phase: SessionSandboxControllerState['phase']): SessionSandboxControllerState {
  return { version: 1, phase, revision }
}

function createDeps(overrides: Partial<SessionControlCommandsDeps> = {}): SessionControlCommandsDeps {
  return {
    getHostSandboxState: () => baseState(),
    requestHostSandbox: () => ({ revision: 'rev-next' }),
    reconcileHostSandbox: async () => {},
    getParentSessionId: async () => null,
    resolveActiveLoopForSession: async () => null,
    getSessionAutoApproveState: async () => ({ enabled: false, inherited: false }),
    setSessionAutoApprove: async (_sessionId, enabled) => ({ enabled, inherited: false }),
    getLoopStatus: async () => ({ ok: true, summary: 'No loops found.', message: 'No loops found.' }),
    ...overrides,
  }
}

function commands(deps: SessionControlCommandsDeps = createDeps()) {
  return createSessionControlCommands(deps)
}

describe('SANDBOX_COMMAND_RECONCILE_TIMEOUT_MS', () => {
  test('is fifteen seconds', () => {
    expect(SANDBOX_COMMAND_RECONCILE_TIMEOUT_MS).toBe(15_000)
  })
})

describe('runSandboxCommand argument parsing', () => {
  test.each([
    ['', 'toggle'],
    ['   ', 'toggle'],
    ['toggle', 'toggle'],
    ['TOGGLE', 'toggle'],
    ['on', 'on'],
    ['enable', 'on'],
    ['true', 'on'],
    ['off', 'off'],
    ['disable', 'off'],
    ['false', 'off'],
    ['status', 'status'],
    ['info', 'status'],
  ])('parses "%s" as a valid action', async (args, action) => {
    const deps = createDeps({ resolveActiveLoopForSession: async () => ({ loopName: 'loop-a', sandbox: false }) })
    const outcome = await commands(deps).runSandboxCommand(SESSION, args)
    if (action === 'status') {
      expect(outcome.summary).toBe('Sandbox is off (loop loop-a)')
    } else {
      expect(outcome.ok).toBe(false)
      expect(outcome.summary).toBe('Sandbox controlled by loop loop-a')
    }
  })

  test('rejects an invalid argument with usage text', async () => {
    const outcome = await commands().runSandboxCommand(SESSION, '  maybe  ')
    expect(outcome).toEqual({
      ok: false,
      summary: '/sandbox: invalid argument',
      message: 'Invalid argument "maybe". Usage: /sandbox [on|off|toggle|status]',
    })
  })

  test('rejects multiple tokens', async () => {
    const outcome = await commands().runSandboxCommand(SESSION, 'on off')
    expect(outcome.ok).toBe(false)
    expect(outcome.summary).toBe('/sandbox: invalid argument')
  })
})

describe('runSandboxCommand loop handling', () => {
  test('reports loop status when the loop sandbox is on', async () => {
    const outcome = await commands(
      createDeps({ resolveActiveLoopForSession: async () => ({ loopName: 'loop-a', sandbox: true }) }),
    ).runSandboxCommand(SESSION, 'status')
    expect(outcome).toEqual({
      ok: true,
      summary: 'Sandbox is on (loop loop-a)',
      message:
        'Sandbox is on for this session. This session belongs to active loop "loop-a", so its sandbox is controlled by the loop configuration.',
    })
  })

  test('refuses toggling when the session belongs to a loop', async () => {
    const outcome = await commands(
      createDeps({ resolveActiveLoopForSession: async () => ({ loopName: 'loop-a', sandbox: false }) }),
    ).runSandboxCommand(SESSION, 'on')
    expect(outcome).toEqual({
      ok: false,
      summary: 'Sandbox controlled by loop loop-a',
      message:
        'Cannot toggle the host-session sandbox here: this session belongs to active loop "loop-a" (loop sandbox is currently off).',
    })
  })

  test('reports unavailable when loop lookup throws', async () => {
    const outcome = await commands(
      createDeps({
        resolveActiveLoopForSession: async () => {
          throw new Error('loop service down')
        },
      }),
    ).runSandboxCommand(SESSION, 'status')
    expect(outcome).toEqual({
      ok: false,
      summary: 'Sandbox unavailable',
      message: 'Could not verify whether this session is in a loop: loop service down',
    })
  })
})

describe('runSandboxCommand host state guards', () => {
  test('reports an unavailable host state', async () => {
    const outcome = await commands(createDeps({ getHostSandboxState: () => ({ error: 'db locked' }) })).runSandboxCommand(
      SESSION,
      'status',
    )
    expect(outcome).toEqual({ ok: false, summary: 'Sandbox unavailable', message: 'Sandbox unavailable: db locked' })
  })

  test('reports disabled config', async () => {
    const outcome = await commands(
      createDeps({ getHostSandboxState: () => baseState({ configEnabled: false }) }),
    ).runSandboxCommand(SESSION, 'on')
    expect(outcome).toEqual({
      ok: false,
      summary: 'Sandbox disabled in config',
      message: FORGE_HOST_SANDBOX_DISABLED_ERROR,
    })
  })
})

describe('runSandboxCommand status', () => {
  test('off by default', async () => {
    const outcome = await commands().runSandboxCommand(SESSION, 'status')
    expect(outcome.ok).toBe(true)
    expect(outcome.summary).toBe('Sandbox is off')
    expect(outcome.message).toContain('project default')
  })

  test('on and running for the session', async () => {
    const state = baseState({
      desired: desired('r1', { [SESSION]: true }),
      applied: applied('r1', true),
      controller: controller('r1', 'ready'),
    })
    const outcome = await commands(createDeps({ getHostSandboxState: () => state })).runSandboxCommand(SESSION, 'status')
    expect(outcome.summary).toBe('Sandbox is on (running)')
    expect(outcome.message).toBe('Sandbox is on for this session (running).')
  })

  test('on and starting', async () => {
    const state = baseState({
      desired: desired('r1', { [SESSION]: true }),
      controller: controller('r1', 'loading'),
    })
    const outcome = await commands(createDeps({ getHostSandboxState: () => state })).runSandboxCommand(SESSION, 'status')
    expect(outcome.summary).toBe('Sandbox is on (starting)')
  })

  test('on and pending when nothing is applied', async () => {
    const state = baseState({ desired: desired('r1', { [SESSION]: true }) })
    const outcome = await commands(createDeps({ getHostSandboxState: () => state })).runSandboxCommand(SESSION, 'status')
    expect(outcome.summary).toBe('Sandbox is on (pending)')
  })

  test('on and failed includes the error', async () => {
    const state = baseState({
      desired: desired('r1', { [SESSION]: true }),
      applied: applied('r1', false, 'container broke'),
    })
    const outcome = await commands(createDeps({ getHostSandboxState: () => state })).runSandboxCommand(SESSION, 'status')
    expect(outcome.summary).toBe('Sandbox is on (failed: container broke)')
    expect(outcome.message).toContain('failed: container broke')
  })

  test('inherited from an ancestor session', async () => {
    const state = baseState({ desired: desired('r1', { [PARENT]: true }), applied: applied('r1', true) })
    const deps = createDeps({
      getHostSandboxState: () => state,
      getParentSessionId: async (sessionId) => (sessionId === SESSION ? PARENT : null),
    })
    const outcome = await commands(deps).runSandboxCommand(SESSION, 'status')
    expect(outcome.summary).toBe('Sandbox is on (running)')
    expect(outcome.message).toContain(`inherited from parent session ${PARENT}`)
  })

  test('on from the project default', async () => {
    const state = baseState({ hostSessionsDefault: true })
    const outcome = await commands(createDeps({ getHostSandboxState: () => state })).runSandboxCommand(SESSION, 'status')
    expect(outcome.summary).toBe('Sandbox is on (pending)')
    expect(outcome.message).toContain('project default')
  })
})

describe('runSandboxCommand toggling', () => {
  test('already on is a no-op', async () => {
    const requestHostSandbox = vi.fn()
    const state = baseState({
      desired: desired('r1', { [SESSION]: true }),
      applied: applied('r1', true),
    })
    const outcome = await commands(
      createDeps({ getHostSandboxState: () => state, requestHostSandbox }),
    ).runSandboxCommand(SESSION, 'on')
    expect(outcome).toEqual({
      ok: true,
      summary: 'Sandbox already on',
      message: 'Sandbox is already on and running for this session.',
    })
    expect(requestHostSandbox).not.toHaveBeenCalled()
  })

  test('already off is a no-op when nothing is wanted', async () => {
    const requestHostSandbox = vi.fn()
    const state = baseState({ desired: desired('r1', { [SESSION]: false }), applied: applied('r1', false) })
    const outcome = await commands(
      createDeps({ getHostSandboxState: () => state, requestHostSandbox }),
    ).runSandboxCommand(SESSION, 'off')
    expect(outcome).toEqual({
      ok: true,
      summary: 'Sandbox already off',
      message: 'Sandbox is already off for this session.',
    })
    expect(requestHostSandbox).not.toHaveBeenCalled()
  })

  test('reports a request error', async () => {
    const outcome = await commands(createDeps({ requestHostSandbox: () => ({ error: 'nope' }) })).runSandboxCommand(
      SESSION,
      'on',
    )
    expect(outcome).toEqual({
      ok: false,
      summary: 'Sandbox toggle failed',
      message: 'Sandbox toggle failed: nope',
    })
  })

  test('turning on succeeds once applied running', async () => {
    const requestHostSandbox = vi.fn(() => ({ revision: 'rev-next' }))
    let state = baseState()
    const deps = createDeps({
      getHostSandboxState: () => state,
      requestHostSandbox,
      reconcileHostSandbox: async () => {
        state = baseState({ desired: desired('rev-next', { [SESSION]: true }), applied: applied('rev-next', true) })
      },
    })
    const outcome = await commands(deps).runSandboxCommand(SESSION, 'toggle')
    expect(requestHostSandbox).toHaveBeenCalledWith({ sessionId: SESSION, enabled: true })
    expect(outcome.ok).toBe(true)
    expect(outcome.summary).toBe('Sandbox turned on')
    expect(outcome.message).toContain('Sandbox is now on for this session.')
  })

  test('turning on reports a superseded revision', async () => {
    let state = baseState()
    const deps = createDeps({
      getHostSandboxState: () => state,
      requestHostSandbox: () => ({ revision: 'rev-next' }),
      reconcileHostSandbox: async () => {
        state = baseState({ desired: desired('rev-newer', { [SESSION]: true }) })
      },
    })
    const outcome = await commands(deps).runSandboxCommand(SESSION, 'on')
    expect(outcome).toEqual({
      ok: true,
      summary: 'Sandbox updated',
      message: 'Sandbox preference was updated, but a newer sandbox change superseded it.',
    })
  })

  test('turning on reports a start failure', async () => {
    let state = baseState()
    const deps = createDeps({
      getHostSandboxState: () => state,
      requestHostSandbox: () => ({ revision: 'rev-next' }),
      reconcileHostSandbox: async () => {
        state = baseState({ desired: desired('rev-next', { [SESSION]: true }), applied: applied('rev-next', false, 'boom') })
      },
    })
    const outcome = await commands(deps).runSandboxCommand(SESSION, 'on')
    expect(outcome.ok).toBe(false)
    expect(outcome.summary).toBe('Sandbox failed to start')
    expect(outcome.message).toContain('Sandbox failed to start: boom.')
  })

  test('turning on reports a reconcile error', async () => {
    let state = baseState()
    const deps = createDeps({
      getHostSandboxState: () => state,
      requestHostSandbox: () => ({ revision: 'rev-next' }),
      reconcileHostSandbox: async () => {
        state = baseState({ desired: desired('rev-next', { [SESSION]: true }) })
        throw new Error('reconcile boom')
      },
    })
    const outcome = await commands(deps).runSandboxCommand(SESSION, 'on')
    expect(outcome.ok).toBe(false)
    expect(outcome.summary).toBe('Sandbox toggle failed')
    expect(outcome.message).toContain('Sandbox toggle failed: reconcile boom.')
  })

  test('turning on reports not confirmed when nothing applied', async () => {
    let state = baseState()
    const deps = createDeps({
      getHostSandboxState: () => state,
      requestHostSandbox: () => ({ revision: 'rev-next' }),
      reconcileHostSandbox: async () => {
        state = baseState({ desired: desired('rev-next', { [SESSION]: true }) })
      },
    })
    const outcome = await commands(deps).runSandboxCommand(SESSION, 'on')
    expect(outcome).toEqual({
      ok: false,
      summary: 'Sandbox not confirmed',
      message: 'Sandbox preference was saved, but the sandbox did not confirm running. Run /sandbox status to check.',
    })
  })

  test('turning on surfaces a fresh host state error', async () => {
    const getHostSandboxState = vi
      .fn()
      .mockReturnValueOnce(baseState())
      .mockReturnValue({ error: 'after boom' })
    const deps = createDeps({ getHostSandboxState, requestHostSandbox: () => ({ revision: 'rev-next' }) })
    const outcome = await commands(deps).runSandboxCommand(SESSION, 'on')
    expect(outcome).toEqual({
      ok: false,
      summary: 'Sandbox toggle failed',
      message: 'Sandbox toggle failed: after boom',
    })
  })

  test('turning on reports a timeout as still starting', async () => {
    const deps = createDeps({
      getHostSandboxState: () => baseState(),
      requestHostSandbox: () => ({ revision: 'rev-next' }),
      reconcileHostSandbox: () => new Promise<void>(() => {}),
      reconcileTimeoutMs: 5,
    })
    const outcome = await commands(deps).runSandboxCommand(SESSION, 'on')
    expect(outcome.ok).toBe(false)
    expect(outcome.summary).toBe('Sandbox still starting')
    expect(outcome.message).toContain('still starting in the background')
    expect(outcome.message).not.toContain('/sandbox off then /sandbox on')
  })

  test('turning off reports a timeout as still stopping', async () => {
    let state = baseState({ desired: desired('r1', { [SESSION]: true }), applied: applied('r1', true) })
    const deps = createDeps({
      getHostSandboxState: () => state,
      requestHostSandbox: () => {
        state = baseState({ desired: desired('rev-next', { [SESSION]: false }), applied: applied('r1', true) })
        return { revision: 'rev-next' }
      },
      reconcileHostSandbox: () => new Promise<void>(() => {}),
      reconcileTimeoutMs: 5,
    })
    const outcome = await commands(deps).runSandboxCommand(SESSION, 'off')
    expect(outcome.ok).toBe(false)
    expect(outcome.summary).toBe('Sandbox off (still stopping)')
    expect(outcome.message).toContain('still finishing in the background')
  })

  test('turning off succeeds once the sandbox is stopped', async () => {
    let state = baseState({ desired: desired('r1', { [SESSION]: true }), applied: applied('r1', true) })
    const deps = createDeps({
      getHostSandboxState: () => state,
      requestHostSandbox: () => ({ revision: 'rev-next' }),
      reconcileHostSandbox: async () => {
        state = baseState({ desired: desired('rev-next', { [SESSION]: false }), applied: applied('rev-next', false) })
      },
    })
    const outcome = await commands(deps).runSandboxCommand(SESSION, 'off')
    expect(outcome.ok).toBe(true)
    expect(outcome.summary).toBe('Sandbox turned off')
    expect(outcome.message).toContain('Sandbox is now off for this session; its agent shell, glob, and grep calls run on the host.')
  })

  test('turning off reports a stop error', async () => {
    let state = baseState({ desired: desired('r1', { [SESSION]: true }), applied: applied('r1', true) })
    const deps = createDeps({
      getHostSandboxState: () => state,
      requestHostSandbox: () => ({ revision: 'rev-next' }),
      reconcileHostSandbox: async () => {
        state = baseState({
          desired: desired('rev-next', { [SESSION]: false }),
          applied: applied('rev-next', true, 'stop failed'),
        })
      },
    })
    const outcome = await commands(deps).runSandboxCommand(SESSION, 'off')
    expect(outcome.ok).toBe(false)
    expect(outcome.summary).toBe('Sandbox off (stop error)')
    expect(outcome.message).toContain('stopping the sandbox container failed: stop failed.')
  })

  test('turning off reports a pending stop on reconcile error', async () => {
    let state = baseState({ desired: desired('r1', { [SESSION]: true }), applied: applied('r1', true) })
    const deps = createDeps({
      getHostSandboxState: () => state,
      requestHostSandbox: () => ({ revision: 'rev-next' }),
      reconcileHostSandbox: async () => {
        state = baseState({ desired: desired('rev-next', { [SESSION]: false }) })
        throw new Error('reconcile boom')
      },
    })
    const outcome = await commands(deps).runSandboxCommand(SESSION, 'off')
    expect(outcome.ok).toBe(false)
    expect(outcome.summary).toBe('Sandbox off (pending stop)')
    expect(outcome.message).toContain('reconciliation did not finish (reconcile boom)')
  })

  test('turning off reports a superseded revision', async () => {
    let state = baseState({ desired: desired('r1', { [SESSION]: true }), applied: applied('r1', true) })
    const deps = createDeps({
      getHostSandboxState: () => state,
      requestHostSandbox: () => ({ revision: 'rev-next' }),
      reconcileHostSandbox: async () => {
        state = baseState({ desired: desired('rev-newer', { [SESSION]: false }) })
      },
    })
    const outcome = await commands(deps).runSandboxCommand(SESSION, 'off')
    expect(outcome.ok).toBe(true)
    expect(outcome.summary).toBe('Sandbox updated')
  })
})

describe('runSandboxCommand unexpected exceptions', () => {
  test('reports unavailable when the host state read throws', async () => {
    const outcome = await commands(
      createDeps({
        getHostSandboxState: () => {
          throw new Error('read exploded')
        },
      }),
    ).runSandboxCommand(SESSION, 'status')
    expect(outcome).toEqual({
      ok: false,
      summary: 'Sandbox unavailable',
      message: 'Sandbox unavailable: read exploded',
    })
  })

  test('reports unavailable when the parent lookup throws', async () => {
    const state = baseState({ desired: desired('r1', { [PARENT]: true }) })
    const outcome = await commands(
      createDeps({
        getHostSandboxState: () => state,
        getParentSessionId: async () => {
          throw new Error('parent lookup exploded')
        },
      }),
    ).runSandboxCommand(SESSION, 'status')
    expect(outcome).toEqual({
      ok: false,
      summary: 'Sandbox unavailable',
      message: 'Sandbox unavailable: parent lookup exploded',
    })
  })

  test('reports a toggle failure when the request throws', async () => {
    const outcome = await commands(
      createDeps({
        requestHostSandbox: () => {
          throw new Error('request exploded')
        },
      }),
    ).runSandboxCommand(SESSION, 'on')
    expect(outcome).toEqual({
      ok: false,
      summary: 'Sandbox toggle failed',
      message: 'Sandbox toggle failed: request exploded',
    })
  })

  test('reports a toggle failure when the post-reconcile read throws', async () => {
    const getHostSandboxState = vi
      .fn()
      .mockReturnValueOnce(baseState())
      .mockImplementation(() => {
        throw new Error('after boom')
      })
    const outcome = await commands(
      createDeps({ getHostSandboxState, requestHostSandbox: () => ({ revision: 'rev-next' }) }),
    ).runSandboxCommand(SESSION, 'on')
    expect(outcome).toEqual({
      ok: false,
      summary: 'Sandbox toggle failed',
      message: 'Sandbox toggle failed: after boom',
    })
  })
})

describe('runAutoApproveCommand argument parsing', () => {
  test('rejects an invalid argument with usage text', async () => {
    const outcome = await commands().runAutoApproveCommand(SESSION, 'wat')
    expect(outcome).toEqual({
      ok: false,
      summary: '/auto-approve: invalid argument',
      message: 'Invalid argument "wat". Usage: /auto-approve [on|off|toggle|status]',
    })
  })

  test('accepts enable as on', async () => {
    const setSessionAutoApprove = vi.fn(async (_sessionId: string, enabled: boolean) => ({ enabled, inherited: false }))
    const mutating = await commands(
      createDeps({
        getSessionAutoApproveState: async () => ({ enabled: false, inherited: false }),
        setSessionAutoApprove,
      }),
    ).runAutoApproveCommand(SESSION, 'enable')
    expect(mutating.ok).toBe(true)
    expect(setSessionAutoApprove).toHaveBeenCalledWith(SESSION, true)
  })
})

describe('runAutoApproveCommand status', () => {
  test('reports an unavailable state', async () => {
    const outcome = await commands(
      createDeps({ getSessionAutoApproveState: async () => ({ error: 'lookup failed' }) }),
    ).runAutoApproveCommand(SESSION, 'status')
    expect(outcome).toEqual({
      ok: false,
      summary: 'Auto-approve unavailable',
      message: 'Auto-approve unavailable: lookup failed',
    })
  })

  test('reports loop control', async () => {
    const outcome = await commands(
      createDeps({ resolveActiveLoopForSession: async () => ({ loopName: 'loop-a', sandbox: true }) }),
    ).runAutoApproveCommand(SESSION, 'status')
    expect(outcome).toEqual({
      ok: true,
      summary: 'Auto-approve is on (loop loop-a)',
      message:
        'Auto-approve is active because this session belongs to active loop "loop-a" (loop sessions auto-approve everything not denied).',
    })
  })

  test('falls back to session state when loop lookup throws', async () => {
    const outcome = await commands(
      createDeps({
        resolveActiveLoopForSession: async () => {
          throw new Error('loop down')
        },
        getSessionAutoApproveState: async () => ({ enabled: false, inherited: false }),
      }),
    ).runAutoApproveCommand(SESSION, 'status')
    expect(outcome).toEqual({
      ok: true,
      summary: 'Auto-approve is off',
      message: 'Auto-approve is off for this session.',
    })
  })

  test('reports inherited state', async () => {
    const outcome = await commands(
      createDeps({
        getSessionAutoApproveState: async () => ({ enabled: true, inherited: true, ownerSessionId: PARENT }),
      }),
    ).runAutoApproveCommand(SESSION, 'status')
    expect(outcome).toEqual({
      ok: true,
      summary: 'Auto-approve is on (inherited)',
      message: `Auto-approve is on for this session (inherited from parent session ${PARENT}).`,
    })
  })

  test('reports enabled with sandbox on', async () => {
    const state = baseState({
      hostSessionsDefault: true,
      desired: desired('r1', {}),
      applied: applied('r1', true),
    })
    const outcome = await commands(
      createDeps({
        getHostSandboxState: () => state,
        getSessionAutoApproveState: async () => ({ enabled: true, inherited: false }),
      }),
    ).runAutoApproveCommand(SESSION, 'status')
    expect(outcome).toEqual({
      ok: true,
      summary: 'Auto-approve is on',
      message: 'Auto-approve is on for this session and its subagents (host sandbox is on).',
    })
  })

  test('reports enabled with sandbox off', async () => {
    const outcome = await commands(
      createDeps({ getSessionAutoApproveState: async () => ({ enabled: true, inherited: false }) }),
    ).runAutoApproveCommand(SESSION, 'status')
    expect(outcome).toEqual({
      ok: true,
      summary: 'Auto-approve is on',
      message:
        'Auto-approve is on for this session and its subagents. Host sandbox is off: approved commands run directly on your machine.',
    })
  })

  test('reports enabled with sandbox config disabled as off', async () => {
    const outcome = await commands(
      createDeps({
        getHostSandboxState: () => baseState({ configEnabled: false }),
        getSessionAutoApproveState: async () => ({ enabled: true, inherited: false }),
      }),
    ).runAutoApproveCommand(SESSION, 'status')
    expect(outcome.message).toContain('Host sandbox is off')
  })

  test('reports off', async () => {
    const outcome = await commands().runAutoApproveCommand(SESSION, 'status')
    expect(outcome).toEqual({
      ok: true,
      summary: 'Auto-approve is off',
      message: 'Auto-approve is off for this session.',
    })
  })
})

describe('runAutoApproveCommand toggling', () => {
  test('already on is a no-op', async () => {
    const setSessionAutoApprove = vi.fn()
    const outcome = await commands(
      createDeps({
        getSessionAutoApproveState: async () => ({ enabled: true, inherited: false }),
        setSessionAutoApprove,
      }),
    ).runAutoApproveCommand(SESSION, 'on')
    expect(outcome).toEqual({
      ok: true,
      summary: 'Auto-approve already on',
      message: 'Auto-approve is already on for this session and its subagents.',
    })
    expect(setSessionAutoApprove).not.toHaveBeenCalled()
  })

  test('already on inherited is a no-op', async () => {
    const outcome = await commands(
      createDeps({
        getSessionAutoApproveState: async () => ({ enabled: true, inherited: true, ownerSessionId: PARENT }),
      }),
    ).runAutoApproveCommand(SESSION, 'on')
    expect(outcome).toEqual({
      ok: true,
      summary: 'Auto-approve already on',
      message: `Auto-approve is already on for this session (inherited from parent session ${PARENT}).`,
    })
  })

  test('already off inside a loop is reported as loop controlled', async () => {
    const outcome = await commands(
      createDeps({
        resolveActiveLoopForSession: async () => ({ loopName: 'loop-a', sandbox: true }),
        getSessionAutoApproveState: async () => ({ enabled: false, inherited: false }),
      }),
    ).runAutoApproveCommand(SESSION, 'off')
    expect(outcome).toEqual({
      ok: false,
      summary: 'Auto-approve controlled by loop loop-a',
      message: 'Loop sessions already auto-approve everything not denied.',
    })
  })

  test('already off is a no-op', async () => {
    const outcome = await commands().runAutoApproveCommand(SESSION, 'off')
    expect(outcome).toEqual({
      ok: true,
      summary: 'Auto-approve already off',
      message: 'Auto-approve is already off for this session.',
    })
  })

  test('reports a set error', async () => {
    const outcome = await commands(
      createDeps({ setSessionAutoApprove: async () => ({ error: 'write failed' }) }),
    ).runAutoApproveCommand(SESSION, 'on')
    expect(outcome).toEqual({ ok: false, summary: 'Auto-approve unchanged', message: 'write failed' })
  })

  test.each(['off', 'toggle'])('refuses %s when auto-approve is inherited', async (args) => {
    const setSessionAutoApprove = vi.fn()
    const outcome = await commands(
      createDeps({
        getSessionAutoApproveState: async () => ({ enabled: true, inherited: true, ownerSessionId: PARENT }),
        setSessionAutoApprove,
      }),
    ).runAutoApproveCommand(SESSION, args)
    expect(outcome).toEqual({
      ok: false,
      summary: 'Auto-approve inherited',
      message: `Auto-approve is inherited from parent session ${PARENT}; turn it off there.`,
    })
    expect(setSessionAutoApprove).not.toHaveBeenCalled()
  })

  test('reports unchanged when a concurrent change keeps it on', async () => {
    const outcome = await commands(
      createDeps({
        getSessionAutoApproveState: async () => ({ enabled: true, inherited: false }),
        setSessionAutoApprove: async () => ({ enabled: true, inherited: true, ownerSessionId: 'ses_parent' }),
      }),
    ).runAutoApproveCommand(SESSION, 'off')
    expect(outcome).toEqual({
      ok: false,
      summary: 'Auto-approve unchanged',
      message: 'Auto-approve is still on for this session.',
    })
  })

  test('reports unchanged when enabling does not take effect', async () => {
    const outcome = await commands(
      createDeps({
        getSessionAutoApproveState: async () => ({ enabled: false, inherited: false }),
        setSessionAutoApprove: async () => ({ enabled: false, inherited: false }),
      }),
    ).runAutoApproveCommand(SESSION, 'on')
    expect(outcome).toEqual({
      ok: false,
      summary: 'Auto-approve unchanged',
      message: 'Auto-approve is still off for this session.',
    })
  })

  test('turning off disables auto-approve', async () => {
    const setSessionAutoApprove = vi.fn(async () => ({ enabled: false, inherited: false }))
    const outcome = await commands(
      createDeps({
        getSessionAutoApproveState: async () => ({ enabled: true, inherited: false }),
        setSessionAutoApprove,
      }),
    ).runAutoApproveCommand(SESSION, 'off')
    expect(setSessionAutoApprove).toHaveBeenCalledWith(SESSION, false)
    expect(outcome).toEqual({
      ok: true,
      summary: 'Auto-approve turned off',
      message: 'Auto-approve is now disabled for this session.',
    })
  })

  test('turning on includes expiry and sandbox notice when sandboxed', async () => {
    const state = baseState({
      hostSessionsDefault: true,
      desired: desired('r1', {}),
      applied: applied('r1', true),
    })
    const outcome = await commands(
      createDeps({
        getHostSandboxState: () => state,
        getSessionAutoApproveState: async () => ({ enabled: false, inherited: false }),
        setSessionAutoApprove: async () => ({ enabled: true, inherited: false }),
      }),
    ).runAutoApproveCommand(SESSION, 'toggle')
    expect(outcome.ok).toBe(true)
    expect(outcome.summary).toBe('Auto-approve turned on')
    expect(outcome.message).toBe(
      'Auto-approve is now enabled for this session and its subagents. Nothing will prompt: deny rules and autoApprove.deny rules are denied, everything else is allowed. Expires after 15 days idle.',
    )
  })

  test('turning on warns when the host sandbox is off', async () => {
    const outcome = await commands(
      createDeps({
        getHostSandboxState: () => baseState(),
        getSessionAutoApproveState: async () => ({ enabled: false, inherited: false }),
        setSessionAutoApprove: async () => ({ enabled: true, inherited: false }),
      }),
    ).runAutoApproveCommand(SESSION, 'on')
    expect(outcome.message).toContain(
      'Host sandbox is off: approved commands run directly on your machine.',
    )
  })

  test('turning off with toggle uses the current state', async () => {
    const setSessionAutoApprove = vi.fn(async (_sessionId: string, enabled: boolean) => ({ enabled, inherited: false }))
    const outcome = await commands(
      createDeps({
        getSessionAutoApproveState: async () => ({ enabled: true, inherited: false }),
        setSessionAutoApprove,
      }),
    ).runAutoApproveCommand(SESSION, '')
    expect(setSessionAutoApprove).toHaveBeenCalledWith(SESSION, false)
    expect(outcome.summary).toBe('Auto-approve turned off')
  })
})

describe('runAutoApproveCommand unexpected exceptions', () => {
  test('reports unavailable when the state read throws', async () => {
    const outcome = await commands(
      createDeps({
        getSessionAutoApproveState: async () => {
          throw new Error('lookup exploded')
        },
      }),
    ).runAutoApproveCommand(SESSION, 'status')
    expect(outcome).toEqual({
      ok: false,
      summary: 'Auto-approve unavailable',
      message: 'Auto-approve unavailable: lookup exploded',
    })
  })

  test('reports unchanged when the set throws', async () => {
    const outcome = await commands(
      createDeps({
        setSessionAutoApprove: async () => {
          throw new Error('write exploded')
        },
      }),
    ).runAutoApproveCommand(SESSION, 'on')
    expect(outcome).toEqual({
      ok: false,
      summary: 'Auto-approve unchanged',
      message: 'Auto-approve toggle failed: write exploded',
    })
  })
})

describe('active loop summaries are passed through untouched', () => {
  test('sandbox command reads loop sandbox flag', async () => {
    const loop: ActiveLoopSummary = { loopName: 'loop-b', sandbox: true }
    const outcome = await commands(createDeps({ resolveActiveLoopForSession: async () => loop })).runSandboxCommand(
      SESSION,
      'status',
    )
    expect(outcome.summary).toBe('Sandbox is on (loop loop-b)')
  })
})

describe('auto-approve set state type', () => {
  test('enabled result type is respected', async () => {
    const nextState: ForgeAutoApproveState = { enabled: true, inherited: false }
    const outcome = await commands(
      createDeps({
        getSessionAutoApproveState: async () => ({ enabled: false, inherited: false }),
        setSessionAutoApprove: async () => nextState,
      }),
    ).runAutoApproveCommand(SESSION, 'on')
    expect(outcome.ok).toBe(true)
  })
})

describe('runLoopStatusCommand listing', () => {
  test('no args reports the first line and the full output', async () => {
    const output = 'Active Loops (1)\n- my-loop (running)'
    const getLoopStatus = vi.fn(async () => ({ ok: true, summary: 'Active Loops (1)', message: output }))
    const outcome = await commands(createDeps({ getLoopStatus })).runLoopStatusCommand(SESSION, '   ')
    expect(getLoopStatus).toHaveBeenCalledWith({}, SESSION)
    expect(outcome).toEqual({ ok: true, summary: 'Active Loops (1)', message: output, presentation: 'report' })
  })

  test('no args reports no loops', async () => {
    const outcome = await commands().runLoopStatusCommand(SESSION, '')
    expect(outcome).toEqual({
      ok: true,
      summary: 'No loops found.',
      message: 'No loops found.',
      presentation: 'report',
    })
  })

  test('a positional name reports that loop', async () => {
    const output = 'Loop "my-loop" is running.\nSections: 2'
    const getLoopStatus = vi.fn(async () => ({ ok: true, summary: 'Loop status: my-loop', message: output }))
    const outcome = await commands(createDeps({ getLoopStatus })).runLoopStatusCommand(SESSION, 'my-loop')
    expect(getLoopStatus).toHaveBeenCalledWith({ name: 'my-loop' }, SESSION)
    expect(outcome).toEqual({ ok: true, summary: 'Loop status: my-loop', message: output, presentation: 'report' })
  })

  test('a missing loop reports not found', async () => {
    const output = 'No loop found for loop "ghost".'
    const outcome = await commands(
      createDeps({ getLoopStatus: async () => ({ ok: false, summary: 'Loop "ghost" not found', message: output }) }),
    ).runLoopStatusCommand(SESSION, 'ghost')
    expect(outcome).toEqual({
      ok: false,
      summary: 'Loop "ghost" not found',
      message: output,
      presentation: 'report',
    })
  })

  test('an ambiguous name reports multiple matches', async () => {
    const output = 'Multiple loops match "loop": loop-a, loop-b.'
    const outcome = await commands(
      createDeps({ getLoopStatus: async () => ({ ok: false, summary: 'Multiple loops match "loop"', message: output }) }),
    ).runLoopStatusCommand(SESSION, 'loop')
    expect(outcome).toEqual({
      ok: false,
      summary: 'Multiple loops match "loop"',
      message: output,
      presentation: 'report',
    })
  })
})

describe('runLoopStatusCommand restart arguments', () => {
  test.each([
    ['my-loop restart', { name: 'my-loop', restart: true }],
    ['restart my-loop', { name: 'my-loop', restart: true }],
    ['my-loop --restart', { name: 'my-loop', restart: true }],
    ['name=my-loop restart=true', { name: 'my-loop', restart: true }],
    ['my-loop restart force', { name: 'my-loop', restart: true, force: true }],
    ['my-loop --restart --force', { name: 'my-loop', restart: true, force: true }],
    ['name=my-loop restart=true force=true', { name: 'my-loop', restart: true, force: true }],
  ])('parses "%s"', async (args, input) => {
    const getLoopStatus = vi.fn(async () => ({ ok: true, summary: 'Restarted loop "my-loop"', message: 'Restarted loop "my-loop"' }))
    const outcome = await commands(createDeps({ getLoopStatus })).runLoopStatusCommand(SESSION, args)
    expect(getLoopStatus).toHaveBeenCalledWith(input, SESSION)
    expect(outcome.ok).toBe(true)
    expect(outcome.presentation).toBe('report')
  })

  test('name=restart is a literal loop name, not a restart flag', async () => {
    const getLoopStatus = vi.fn(async () => ({ ok: true, summary: 'Loop status: restart', message: 'Loop "restart" is running.' }))
    const outcome = await commands(createDeps({ getLoopStatus })).runLoopStatusCommand(SESSION, 'name=restart')
    expect(getLoopStatus).toHaveBeenCalledWith({ name: 'restart' }, SESSION)
    expect(outcome.summary).toBe('Loop status: restart')
  })

  test('restart=false keeps the loop in status mode', async () => {
    const getLoopStatus = vi.fn(async () => ({ ok: true, summary: 'Loop status: my-loop', message: 'Loop "my-loop" is running.' }))
    const outcome = await commands(createDeps({ getLoopStatus })).runLoopStatusCommand(SESSION, 'my-loop restart=false')
    expect(getLoopStatus).toHaveBeenCalledWith({ name: 'my-loop' }, SESSION)
    expect(outcome.summary).toBe('Loop status: my-loop')
  })
})

describe('runLoopStatusCommand restart results', () => {
  test('a successful restart uses the runner summary', async () => {
    const output = 'Restarted loop "my-loop"\nNext section: 2'
    const outcome = await commands(
      createDeps({ getLoopStatus: async () => ({ ok: true, summary: 'Restarted loop "my-loop"', message: output }) }),
    ).runLoopStatusCommand(SESSION, 'my-loop restart')
    expect(outcome).toEqual({
      ok: true,
      summary: 'Restarted loop "my-loop"',
      message: output,
      presentation: 'report',
    })
  })

  test('a failed restart keeps the output and reports failure', async () => {
    const output = 'Cannot restart loop "my-loop": it is already completed.'
    const outcome = await commands(
      createDeps({ getLoopStatus: async () => ({ ok: false, summary: 'Loop restart failed', message: output }) }),
    ).runLoopStatusCommand(SESSION, 'my-loop restart')
    expect(outcome).toEqual({
      ok: false,
      summary: 'Loop restart failed',
      message: output,
      presentation: 'report',
    })
  })
})

describe('runLoopStatusCommand errors', () => {
  test('restart without a name is rejected', async () => {
    const getLoopStatus = vi.fn()
    const outcome = await commands(createDeps({ getLoopStatus })).runLoopStatusCommand(SESSION, 'restart')
    expect(outcome).toEqual({
      ok: false,
      summary: '/loop-status: missing loop name',
      message: 'Specify a loop name to restart. Usage: /loop-status <name> restart [force]',
    })
    expect(getLoopStatus).not.toHaveBeenCalled()
  })

  test.each([
    ['my-loop force', 'Invalid arguments "my-loop force". Use restart with force. Usage: /loop-status [name] [restart] [force]'],
    ['foo bar', 'Invalid arguments "foo bar". Usage: /loop-status [name] [restart] [force]'],
    ['--wat', 'Invalid arguments "--wat". Usage: /loop-status [name] [restart] [force]'],
    ['foo=bar', 'Invalid arguments "foo=bar". Usage: /loop-status [name] [restart] [force]'],
    ['name=', 'Invalid arguments "name=". Usage: /loop-status [name] [restart] [force]'],
    ['name=foo bar', 'Invalid arguments "name=foo bar". Usage: /loop-status [name] [restart] [force]'],
  ])('rejects "%s"', async (args, message) => {
    const getLoopStatus = vi.fn()
    const outcome = await commands(createDeps({ getLoopStatus })).runLoopStatusCommand(SESSION, args)
    expect(outcome).toEqual({ ok: false, summary: '/loop-status: invalid argument', message })
    expect(getLoopStatus).not.toHaveBeenCalled()
  })

  test('surfaces a thrown error from getLoopStatus', async () => {
    const outcome = await commands(
      createDeps({
        getLoopStatus: async () => {
          throw new Error('loop db down')
        },
      }),
    ).runLoopStatusCommand(SESSION, '')
    expect(outcome).toEqual({
      ok: false,
      summary: 'Loop status failed',
      message: 'Could not read loop status: loop db down',
    })
  })
})
