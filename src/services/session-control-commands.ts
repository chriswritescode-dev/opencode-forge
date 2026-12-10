import {
  FORGE_HOST_SANDBOX_DISABLED_ERROR,
  type ForgeAutoApproveState,
  type ForgeHostSandboxSetInput,
  type ForgeHostSandboxSetOutput,
  type ForgeHostSandboxState,
  type ForgeHostSandboxStateOutput,
} from '../host/forge-rpc'
import { SESSION_AUTO_APPROVE_TTL_MS } from '../storage/repos/session-auto-approve-repo'
import { isHostSandboxWanted } from '../storage/session-sandbox-state'
import { errorMessage } from '../utils/error-message'
import { findSessionAncestor, tolerateUndeterminedParent } from '../utils/session-ancestry'

export const SANDBOX_COMMAND_RECONCILE_TIMEOUT_MS = 15_000

export interface SessionCommandOutcome {
  ok: boolean
  summary: string
  message: string
  presentation?: 'confirm' | 'report'
}

export interface ActiveLoopSummary {
  loopName: string
  sandbox: boolean
}

export interface LoopStatusCommandInput {
  name?: string
  restart?: boolean
  force?: boolean
}

export interface SessionControlCommandsDeps {
  getHostSandboxState(): ForgeHostSandboxStateOutput
  requestHostSandbox(request: ForgeHostSandboxSetInput): ForgeHostSandboxSetOutput
  reconcileHostSandbox(): Promise<void>
  getParentSessionId(sessionId: string): Promise<string | null>
  resolveActiveLoopForSession(sessionId: string): Promise<ActiveLoopSummary | null>
  getSessionAutoApproveState(sessionId: string): Promise<ForgeAutoApproveState>
  setSessionAutoApprove(sessionId: string, enabled: boolean): Promise<ForgeAutoApproveState>
  getLoopStatus(input: LoopStatusCommandInput, sessionId: string): Promise<string>
  reconcileTimeoutMs?: number
}

export interface SessionControlCommands {
  runSandboxCommand(sessionID: string, rawArgs: string): Promise<SessionCommandOutcome>
  runAutoApproveCommand(sessionID: string, rawArgs: string): Promise<SessionCommandOutcome>
  runLoopStatusCommand(sessionID: string, rawArgs: string): Promise<SessionCommandOutcome>
}

type ToggleAction = 'toggle' | 'on' | 'off' | 'status'

type ParseResult = { action: ToggleAction } | { invalid: SessionCommandOutcome }

interface SandboxWanted {
  wanted: boolean
  source: 'session' | 'inherited' | 'default'
  ownerId?: string
}

type SandboxRuntimeStatus = 'off' | 'starting' | 'running' | 'failed' | 'pending'

interface SandboxRuntime {
  status: SandboxRuntimeStatus
  error?: string
}

const TTL_DAYS = Math.round(SESSION_AUTO_APPROVE_TTL_MS / (24 * 60 * 60 * 1000))

function parseToggleAction(command: string, rawArgs: string): ParseResult {
  const trimmed = rawArgs.trim()
  const tokens = trimmed.split(/\s+/).filter((token) => token.length > 0)
  if (tokens.length === 0) return { action: 'toggle' }
  if (tokens.length === 1) {
    const token = tokens[0].toLowerCase()
    if (token === 'toggle') return { action: 'toggle' }
    if (token === 'on' || token === 'enable' || token === 'true') return { action: 'on' }
    if (token === 'off' || token === 'disable' || token === 'false') return { action: 'off' }
    if (token === 'status' || token === 'info') return { action: 'status' }
  }
  return {
    invalid: {
      ok: false,
      summary: `/${command}: invalid argument`,
      message: `Invalid argument "${trimmed}". Usage: /${command} [on|off|toggle|status]`,
    },
  }
}

type LoopStatusInvalidReason = 'missing-name' | 'force-without-restart' | 'invalid'

type LoopStatusParseResult =
  | { kind: 'ok'; input: LoopStatusCommandInput }
  | { kind: 'invalid'; reason: LoopStatusInvalidReason }

function parseLoopStatusArgs(rawArgs: string): LoopStatusParseResult {
  const tokens = rawArgs
    .trim()
    .split(/\s+/)
    .filter((token) => token.length > 0)
  let name: string | undefined
  let restart = false
  let force = false
  for (const token of tokens) {
    const lower = token.toLowerCase()
    if (lower === 'restart' || lower === '--restart' || lower === 'restart=true') {
      restart = true
    } else if (lower === 'restart=false') {
      restart = false
    } else if (lower === 'force' || lower === '--force' || lower === 'force=true') {
      force = true
    } else if (lower === 'force=false') {
      force = false
    } else if (lower.startsWith('name=')) {
      const value = token.slice(5)
      if (value.length === 0 || name !== undefined) return { kind: 'invalid', reason: 'invalid' }
      name = value
    } else if (token.startsWith('--') || token.includes('=')) {
      return { kind: 'invalid', reason: 'invalid' }
    } else {
      if (name !== undefined) return { kind: 'invalid', reason: 'invalid' }
      name = token
    }
  }
  if (force && !restart) return { kind: 'invalid', reason: 'force-without-restart' }
  if (restart && !name) return { kind: 'invalid', reason: 'missing-name' }
  const input: LoopStatusCommandInput = {}
  if (name !== undefined) input.name = name
  if (restart) input.restart = true
  if (force) input.force = true
  return { kind: 'ok', input }
}

function loopStatusInvalidOutcome(reason: LoopStatusInvalidReason, trimmed: string): SessionCommandOutcome {
  if (reason === 'missing-name') {
    return {
      ok: false,
      summary: '/loop-status: missing loop name',
      message: 'Specify a loop name to restart. Usage: /loop-status <name> restart [force]',
    }
  }
  if (reason === 'force-without-restart') {
    return {
      ok: false,
      summary: '/loop-status: invalid argument',
      message: `Invalid arguments "${trimmed}". Use restart with force. Usage: /loop-status [name] [restart] [force]`,
    }
  }
  return {
    ok: false,
    summary: '/loop-status: invalid argument',
    message: `Invalid arguments "${trimmed}". Usage: /loop-status [name] [restart] [force]`,
  }
}

async function resolveSandboxWanted(
  state: ForgeHostSandboxState,
  sessionId: string,
  getParentSessionId: (sessionId: string) => Promise<string | null>,
): Promise<SandboxWanted> {
  const sessions = state.desired?.sessions
  if (sessions && Object.hasOwn(sessions, sessionId)) {
    return { wanted: sessions[sessionId], source: 'session' }
  }
  if (!sessions || Object.keys(sessions).length === 0) {
    return { wanted: state.hostSessionsDefault, source: 'default' }
  }
  const found = await tolerateUndeterminedParent(
    findSessionAncestor(sessionId, getParentSessionId, (ancestorId) => {
      if (Object.hasOwn(sessions, ancestorId)) {
        return { wanted: sessions[ancestorId], ownerId: ancestorId }
      }
      return null
    }),
  )
  if (found) return { wanted: found.wanted, source: 'inherited', ownerId: found.ownerId }
  return { wanted: state.hostSessionsDefault, source: 'default' }
}

function sandboxRuntime(state: ForgeHostSandboxState, wanted: boolean): SandboxRuntime {
  if (!wanted) return { status: 'off' }
  if (state.desired && state.controller?.revision === state.desired.revision && state.controller.phase === 'loading') {
    return { status: 'starting' }
  }
  if (
    state.desired &&
    state.applied?.revision === state.desired.revision &&
    state.applied.running &&
    state.applied.error === null
  ) {
    return { status: 'running' }
  }
  if (state.desired && state.applied?.revision === state.desired.revision && state.applied.error) {
    return { status: 'failed', error: state.applied.error }
  }
  return { status: 'pending' }
}

function sourceSuffix(resolution: SandboxWanted): string {
  if (resolution.source === 'inherited') return ` It is inherited from parent session ${resolution.ownerId}.`
  if (resolution.source === 'default') return ' It uses the project default.'
  return ''
}

function sandboxStatusOutcome(resolution: SandboxWanted, runtime: SandboxRuntime): SessionCommandOutcome {
  const suffix = sourceSuffix(resolution)
  if (!resolution.wanted) {
    return {
      ok: true,
      summary: 'Sandbox is off',
      message: `Sandbox is off for this session; its agent shell, glob, and grep calls run on the host.${suffix}`,
    }
  }
  const runtimeText = runtime.status === 'failed' ? `failed: ${runtime.error}` : runtime.status
  return {
    ok: true,
    summary: `Sandbox is on (${runtimeText})`,
    message: `Sandbox is on for this session (${runtimeText}).${suffix}`,
  }
}

async function safeActiveLoop(
  deps: SessionControlCommandsDeps,
  sessionId: string,
): Promise<ActiveLoopSummary | null> {
  try {
    return await deps.resolveActiveLoopForSession(sessionId)
  } catch {
    return null
  }
}

export function createSessionControlCommands(deps: SessionControlCommandsDeps): SessionControlCommands {
  const isSandboxedForWarning = async (sessionId: string): Promise<boolean> => {
    try {
      const state = deps.getHostSandboxState()
      if ('error' in state || !state.configEnabled) return false
      const resolution = await resolveSandboxWanted(state, sessionId, deps.getParentSessionId)
      return (
        resolution.wanted &&
        !!state.desired &&
        state.applied?.revision === state.desired.revision &&
        state.applied.running &&
        state.applied.error === null
      )
    } catch {
      return false
    }
  }

  const runSandboxCommand = async (sessionID: string, rawArgs: string): Promise<SessionCommandOutcome> => {
    const parsed = parseToggleAction('sandbox', rawArgs)
    if ('invalid' in parsed) return parsed.invalid
    const action = parsed.action

    let loop: ActiveLoopSummary | null
    try {
      loop = await deps.resolveActiveLoopForSession(sessionID)
    } catch (err) {
      return {
        ok: false,
        summary: 'Sandbox unavailable',
        message: 'Could not verify whether this session is in a loop: ' + errorMessage(err),
      }
    }

    if (loop) {
      const loopState = loop.sandbox ? 'on' : 'off'
      if (action === 'status') {
        return {
          ok: true,
          summary: `Sandbox is ${loopState} (loop ${loop.loopName})`,
          message: `Sandbox is ${loopState} for this session. This session belongs to active loop "${loop.loopName}", so its sandbox is controlled by the loop configuration.`,
        }
      }
      return {
        ok: false,
        summary: `Sandbox controlled by loop ${loop.loopName}`,
        message: `Cannot toggle the host-session sandbox here: this session belongs to active loop "${loop.loopName}" (loop sandbox is currently ${loopState}).`,
      }
    }

    let state: ForgeHostSandboxState
    let resolution: SandboxWanted
    try {
      const read = deps.getHostSandboxState()
      if ('error' in read) {
        return { ok: false, summary: 'Sandbox unavailable', message: `Sandbox unavailable: ${read.error}` }
      }
      if (!read.configEnabled) {
        return { ok: false, summary: 'Sandbox disabled in config', message: FORGE_HOST_SANDBOX_DISABLED_ERROR }
      }
      state = read
      resolution = await resolveSandboxWanted(read, sessionID, deps.getParentSessionId)
    } catch (err) {
      return { ok: false, summary: 'Sandbox unavailable', message: `Sandbox unavailable: ${errorMessage(err)}` }
    }
    const wanted = resolution.wanted
    const runtime = sandboxRuntime(state, wanted)

    if (action === 'status') return sandboxStatusOutcome(resolution, runtime)

    const next = action === 'toggle' ? !wanted : action === 'on'
    if (action === 'on' && wanted && runtime.status === 'running') {
      return { ok: true, summary: 'Sandbox already on', message: 'Sandbox is already on and running for this session.' }
    }
    if (action === 'off' && !wanted && (!state.desired || state.applied?.revision === state.desired.revision)) {
      return { ok: true, summary: 'Sandbox already off', message: 'Sandbox is already off for this session.' }
    }

    let requested: { revision: string }
    try {
      const request = deps.requestHostSandbox({ sessionId: sessionID, enabled: next })
      if ('error' in request) {
        return { ok: false, summary: 'Sandbox toggle failed', message: `Sandbox toggle failed: ${request.error}` }
      }
      requested = request
    } catch (err) {
      return { ok: false, summary: 'Sandbox toggle failed', message: `Sandbox toggle failed: ${errorMessage(err)}` }
    }

    let reconcileError: string | null = null
    const reconcile = deps.reconcileHostSandbox().catch((err) => {
      reconcileError = errorMessage(err)
    })
    const timeoutMs = deps.reconcileTimeoutMs ?? SANDBOX_COMMAND_RECONCILE_TIMEOUT_MS
    let timer: ReturnType<typeof setTimeout> | undefined
    const timeout = new Promise<void>((resolve) => {
      timer = setTimeout(() => {
        reconcileError = reconcileError ?? 'timed out waiting for sandbox reconciliation'
        resolve()
      }, timeoutMs)
    })
    try {
      await Promise.race([reconcile, timeout])
    } finally {
      if (timer !== undefined) clearTimeout(timer)
    }

    let after: ForgeHostSandboxState
    try {
      const read = deps.getHostSandboxState()
      if ('error' in read) {
        return { ok: false, summary: 'Sandbox toggle failed', message: `Sandbox toggle failed: ${read.error}` }
      }
      after = read
    } catch (err) {
      return { ok: false, summary: 'Sandbox toggle failed', message: `Sandbox toggle failed: ${errorMessage(err)}` }
    }

    if (next === true) {
      if (after.desired?.revision && after.desired.revision !== requested.revision) {
        return {
          ok: true,
          summary: 'Sandbox updated',
          message: 'Sandbox preference was updated, but a newer sandbox change superseded it.',
        }
      }
      if (after.applied?.revision === requested.revision && after.applied.error) {
        return {
          ok: false,
          summary: 'Sandbox failed to start',
          message: `Sandbox failed to start: ${after.applied.error}. Run /sandbox off then /sandbox on to retry.`,
        }
      }
      if (after.applied?.revision === requested.revision && after.applied.running) {
        return {
          ok: true,
          summary: 'Sandbox turned on',
          message:
            "Sandbox is now on for this session. Agent shell, glob, and grep calls run in the sandbox for this session's folder; commands you run yourself stay on the host.",
        }
      }
      if (reconcileError) {
        return {
          ok: false,
          summary: 'Sandbox toggle failed',
          message: `Sandbox toggle failed: ${reconcileError}. Run /sandbox off then /sandbox on to retry.`,
        }
      }
      return {
        ok: false,
        summary: 'Sandbox not confirmed',
        message: 'Sandbox preference was saved, but the sandbox did not confirm running. Run /sandbox status to check.',
      }
    }

    if (after.desired?.revision && after.desired.revision !== requested.revision) {
      return {
        ok: true,
        summary: 'Sandbox updated',
        message: 'Sandbox preference was updated, but a newer sandbox change superseded it.',
      }
    }
    if (
      after.applied?.revision === requested.revision &&
      after.applied.running &&
      after.applied.error &&
      !isHostSandboxWanted(after.desired, after.hostSessionsDefault)
    ) {
      return {
        ok: false,
        summary: 'Sandbox off (stop error)',
        message: `Sandbox is now off for this session so its calls run on the host, but stopping the sandbox container failed: ${after.applied.error}.`,
      }
    }
    if (reconcileError && after.applied?.revision !== requested.revision) {
      return {
        ok: false,
        summary: 'Sandbox off (pending stop)',
        message: `Sandbox is set to off for this session, but reconciliation did not finish (${reconcileError}). Run /sandbox status to check.`,
      }
    }
    return {
      ok: true,
      summary: 'Sandbox turned off',
      message:
        'Sandbox is now off for this session; its agent shell, glob, and grep calls run on the host. Other sessions keep the sandbox for their folder.',
    }
  }

  const runAutoApproveCommand = async (sessionID: string, rawArgs: string): Promise<SessionCommandOutcome> => {
    const parsed = parseToggleAction('auto-approve', rawArgs)
    if ('invalid' in parsed) return parsed.invalid
    const action = parsed.action

    let state: { enabled: boolean; ownerSessionId?: string; inherited: boolean }
    try {
      const read = await deps.getSessionAutoApproveState(sessionID)
      if ('error' in read) {
        return { ok: false, summary: 'Auto-approve unavailable', message: `Auto-approve unavailable: ${read.error}` }
      }
      state = read
    } catch (err) {
      return {
        ok: false,
        summary: 'Auto-approve unavailable',
        message: `Auto-approve unavailable: ${errorMessage(err)}`,
      }
    }

    if (action === 'status') {
      const loop = await safeActiveLoop(deps, sessionID)
      if (loop) {
        return {
          ok: true,
          summary: `Auto-approve is on (loop ${loop.loopName})`,
          message: `Auto-approve is active because this session belongs to active loop "${loop.loopName}" (loop sessions auto-approve everything not denied).`,
        }
      }
      if (state.enabled && state.inherited) {
        return {
          ok: true,
          summary: 'Auto-approve is on (inherited)',
          message: `Auto-approve is on for this session (inherited from parent session ${state.ownerSessionId}).`,
        }
      }
      if (state.enabled) {
        const sandboxed = await isSandboxedForWarning(sessionID)
        return {
          ok: true,
          summary: 'Auto-approve is on',
          message: sandboxed
            ? 'Auto-approve is on for this session and its subagents (host sandbox is on).'
            : 'Auto-approve is on for this session and its subagents. Host sandbox is off: approved commands run directly on your machine.',
        }
      }
      return { ok: true, summary: 'Auto-approve is off', message: 'Auto-approve is off for this session.' }
    }

    const next = action === 'toggle' ? !state.enabled : action === 'on'
    if (!next && state.enabled && state.inherited) {
      return {
        ok: false,
        summary: 'Auto-approve inherited',
        message: `Auto-approve is inherited from parent session ${state.ownerSessionId}; turn it off there.`,
      }
    }
    if (action === 'on' && state.enabled) {
      return {
        ok: true,
        summary: 'Auto-approve already on',
        message: state.inherited
          ? `Auto-approve is already on for this session (inherited from parent session ${state.ownerSessionId}).`
          : 'Auto-approve is already on for this session and its subagents.',
      }
    }
    if (action === 'off' && !state.enabled) {
      const loop = await safeActiveLoop(deps, sessionID)
      if (loop) {
        return {
          ok: false,
          summary: `Auto-approve controlled by loop ${loop.loopName}`,
          message: 'Loop sessions already auto-approve everything not denied.',
        }
      }
      return { ok: true, summary: 'Auto-approve already off', message: 'Auto-approve is already off for this session.' }
    }

    let result: { enabled: boolean; ownerSessionId?: string; inherited: boolean }
    try {
      const written = await deps.setSessionAutoApprove(sessionID, next)
      if ('error' in written) {
        return { ok: false, summary: 'Auto-approve unchanged', message: written.error }
      }
      result = written
    } catch (err) {
      return {
        ok: false,
        summary: 'Auto-approve unchanged',
        message: `Auto-approve toggle failed: ${errorMessage(err)}`,
      }
    }
    if (result.enabled !== next) {
      return {
        ok: false,
        summary: 'Auto-approve unchanged',
        message: `Auto-approve is still ${result.enabled ? 'on' : 'off'} for this session.`,
      }
    }
    if (!result.enabled) {
      return { ok: true, summary: 'Auto-approve turned off', message: 'Auto-approve is now disabled for this session.' }
    }
    const sandboxed = await isSandboxedForWarning(sessionID)
    const message = `Auto-approve is now enabled for this session and its subagents. Nothing will prompt: deny rules and autoApprove.deny rules are denied, everything else is allowed. Expires after ${TTL_DAYS} days idle.${
      sandboxed ? '' : ' Host sandbox is off: approved commands run directly on your machine.'
    }`
    return { ok: true, summary: 'Auto-approve turned on', message }
  }

  const runLoopStatusCommand = async (sessionID: string, rawArgs: string): Promise<SessionCommandOutcome> => {
    const parsed = parseLoopStatusArgs(rawArgs)
    if (parsed.kind === 'invalid') return loopStatusInvalidOutcome(parsed.reason, rawArgs.trim())

    let output: string
    try {
      output = await deps.getLoopStatus(parsed.input, sessionID)
    } catch (err) {
      return {
        ok: false,
        summary: 'Loop status failed',
        message: `Could not read loop status: ${errorMessage(err)}`,
      }
    }

    const firstLine = output
      .split('\n')
      .map((line) => line.trim())
      .find(Boolean) ?? 'Loop status'
    let ok = true
    let summary = firstLine

    if (parsed.input.restart) {
      if (output.startsWith('Restarted loop')) {
        ok = true
        summary = firstLine
      } else {
        ok = false
        summary = 'Loop restart failed'
      }
    } else if (parsed.input.name) {
      if (output.startsWith('Multiple loops match')) {
        ok = false
        summary = `Multiple loops match "${parsed.input.name}"`
      } else if (output.startsWith('No loop found')) {
        ok = false
        summary = `Loop "${parsed.input.name}" not found`
      } else {
        ok = true
        summary = `Loop status: ${parsed.input.name}`
      }
    }

    return { ok, summary, message: output, presentation: 'report' }
  }

  return { runSandboxCommand, runAutoApproveCommand, runLoopStatusCommand }
}
