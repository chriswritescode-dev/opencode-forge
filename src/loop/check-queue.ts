import { processShared, projectLoopKey } from '../utils/process-shared'
import type { BackgroundJob, PendingBackgroundWork } from './idle-gate'

export interface LoopCheckQueueActive {
  ticketId: number
  sessionId: string
  agentLabel: string
  command: string
  cwd: string
  startedAt: number
  background: boolean
  cancelled?: boolean
  abortController?: AbortController
}

export interface LoopCheckQueueItem {
  ticketId: number
  sessionId: string
  agentLabel: string
  command: string
  cwd: string
  timeoutMs: number
  enqueuedAt: number
  abortController: AbortController
  execute: (signal: AbortSignal) => Promise<string>
  deliver: (resultText: string) => Promise<void>
}

export interface LoopCheckQueueState {
  active: LoopCheckQueueActive | null
  queue: LoopCheckQueueItem[]
  nextTicketId: number
  draining: boolean
}

declare module '../utils/process-shared' {
  interface ForgeSharedRegistries {
    'loop-check-queue.v1': Map<string, LoopCheckQueueState>
  }
}

function queueStore(): Map<string, LoopCheckQueueState> {
  return processShared('loop-check-queue.v1', () => new Map())
}

export function resetLoopCheckQueue(): void {
  const store = queueStore()
  for (const state of store.values()) {
    for (const item of state.queue) item.abortController.abort()
    state.active?.abortController?.abort()
  }
  store.clear()
}

export interface LoopCheckQueueRequest {
  projectId: string
  loopName: string
  sessionId: string
  agentLabel: string
  command: string
  cwd: string
  timeoutMs: number
  signal?: AbortSignal
  execute: (signal: AbortSignal | undefined, background: boolean) => Promise<string>
  deliver: (resultText: string, ticketId: number) => Promise<void>
}

function elapsedSeconds(startedAt: number, now: number): string {
  return (Math.max(0, now - startedAt) / 1000).toFixed(1)
}

function busyLine(active: LoopCheckQueueActive | null, requesterSessionId: string, now: number): string {
  if (!active) return 'loop-check is busy: finishing an earlier queued check.'
  if (active.cancelled) return 'loop-check is busy: waiting for a cancelled check to stop.'
  const elapsed = elapsedSeconds(active.startedAt, now)
  const who = active.sessionId === requesterSessionId
    ? `your check (${active.agentLabel})`
    : active.agentLabel
  return `loop-check is busy: ${who} is running \`${active.command}\` (cwd ${active.cwd}, ${elapsed}s elapsed).`
}

function cleanupEntry(key: string, state: LoopCheckQueueState): void {
  const store = queueStore()
  if (store.get(key) !== state) return
  if (state.active === null && state.queue.length === 0) store.delete(key)
}

async function drainNext(key: string): Promise<void> {
  const store = queueStore()
  const state = store.get(key)
  if (!state || state.draining || state.active !== null) return
  state.draining = true
  try {
    while (state.queue.length > 0) {
      if (store.get(key) !== state) return
      const item = state.queue.shift()
      if (!item) break
      if (item.abortController.signal.aborted) continue
      state.active = {
        ticketId: item.ticketId,
        sessionId: item.sessionId,
        agentLabel: item.agentLabel,
        command: item.command,
        cwd: item.cwd,
        startedAt: Date.now(),
        background: true,
        abortController: item.abortController,
      }
      let resultText: string
      try {
        resultText = await item.execute(item.abortController.signal)
      } catch (err) {
        resultText = `Background loop-check #${item.ticketId} failed: ${err instanceof Error ? err.message : String(err)}`
      }
      if (!item.abortController.signal.aborted && !state.active?.cancelled && store.get(key) === state) {
        try {
          await item.deliver(resultText)
        } catch {
        }
      }
      if (state.active?.ticketId === item.ticketId) state.active = null
    }
  } finally {
    state.draining = false
    if (store.get(key) === state && state.active === null) {
      if (state.queue.length > 0) {
        void drainNext(key)
      } else {
        cleanupEntry(key, state)
      }
    }
  }
}

export async function runOrQueueLoopCheck(request: LoopCheckQueueRequest): Promise<string> {
  const key = projectLoopKey(request.projectId, request.loopName)
  const store = queueStore()
  let state = store.get(key)
  if (!state) {
    state = { active: null, queue: [], nextTicketId: 1, draining: false }
    store.set(key, state)
  }
  const now = Date.now()
  const active = state.active
  if (active === null && !state.draining) {
    const ticketId = state.nextTicketId++
    const abortController = new AbortController()
    const forwardAbort = () => abortController.abort()
    if (request.signal) {
      if (request.signal.aborted) abortController.abort()
      else request.signal.addEventListener('abort', forwardAbort, { once: true })
    }
    state.active = {
      ticketId,
      sessionId: request.sessionId,
      agentLabel: request.agentLabel,
      command: request.command,
      cwd: request.cwd,
      startedAt: now,
      background: false,
      abortController,
    }
    try {
      return await request.execute(abortController.signal, false)
    } finally {
      request.signal?.removeEventListener('abort', forwardAbort)
      if (state.active?.ticketId === ticketId) state.active = null
      if (store.get(key) === state) {
        if (state.queue.length > 0) {
          void drainNext(key)
        } else if (state.active === null) {
          cleanupEntry(key, state)
        }
      }
    }
  }
  if (active !== null && !active.cancelled && active.sessionId === request.sessionId && active.command === request.command && active.cwd === request.cwd) {
    return [
      busyLine(active, request.sessionId, now),
      `This exact check is already running as ticket #${active.ticketId}; wait for its result instead of starting another.`,
    ].join('\n')
  }
  const pendingQueued = state.queue.filter((item) => !item.abortController.signal.aborted)
  const duplicate = pendingQueued.find(
    (item) => item.sessionId === request.sessionId && item.command === request.command && item.cwd === request.cwd,
  )
  if (duplicate) {
    const position = pendingQueued.indexOf(duplicate) + 1
    return [
      busyLine(active, request.sessionId, now),
      `This exact check is already queued in the background at position #${position} (ticket #${duplicate.ticketId}) and will deliver automatically when finished.`,
    ].join('\n')
  }
  const abortController = new AbortController()
  const ticketId = state.nextTicketId++
  state.queue.push({
    ticketId,
    sessionId: request.sessionId,
    agentLabel: request.agentLabel,
    command: request.command,
    cwd: request.cwd,
    timeoutMs: request.timeoutMs,
    enqueuedAt: now,
    abortController,
    execute: (signal) => request.execute(signal, true),
    deliver: (resultText) => request.deliver(resultText, ticketId),
  })
  const position = pendingQueued.length + 1
  return [
    busyLine(active, request.sessionId, now),
    `Queued your check \`${request.command}\` (cwd ${request.cwd}) in the background (ticket #${ticketId}, position #${position} in queue). It will run automatically after earlier checks finish, and the result will be delivered to this session automatically. Continue other work or end your turn and wait for the result.`,
  ].join('\n')
}

export interface LoopCheckQueueActiveStatus {
  ticketId: number
  sessionId: string
  agentLabel: string
  command: string
  cwd: string
  elapsedMs: number
  background: boolean
}

export interface LoopCheckQueueQueuedStatus {
  ticketId: number
  sessionId: string
  agentLabel: string
  command: string
  cwd: string
  position: number
}

export interface LoopCheckQueueStatus {
  active: LoopCheckQueueActiveStatus | null
  queued: LoopCheckQueueQueuedStatus[]
}

export function getLoopCheckQueueStatus(
  projectId: string,
  loopName: string,
  now = Date.now(),
): LoopCheckQueueStatus | null {
  const state = queueStore().get(projectLoopKey(projectId, loopName))
  if (!state) return null
  const activeState = state.active && !state.active.cancelled ? state.active : null
  const active = activeState
    ? {
        ticketId: activeState.ticketId,
        sessionId: activeState.sessionId,
        agentLabel: activeState.agentLabel,
        command: activeState.command,
        cwd: activeState.cwd,
        elapsedMs: Math.max(0, now - activeState.startedAt),
        background: activeState.background,
      }
    : null
  const pending = state.queue.filter((item) => !item.abortController.signal.aborted)
  const queued = pending.map((item, index) => ({
    ticketId: item.ticketId,
    sessionId: item.sessionId,
    agentLabel: item.agentLabel,
    command: item.command,
    cwd: item.cwd,
    position: index + 1,
  }))
  if (!active && queued.length === 0) return null
  return { active, queued }
}

export function hasPendingLoopChecks(projectId: string, loopName: string): boolean {
  const state = queueStore().get(projectLoopKey(projectId, loopName))
  if (!state) return false
  if (state.active?.background && !state.active.cancelled) return true
  return state.queue.some((item) => !item.abortController.signal.aborted)
}

export function listPendingLoopCheckLabels(projectId: string, loopName: string): string[] {
  const state = queueStore().get(projectLoopKey(projectId, loopName))
  if (!state) return []
  const labels: string[] = []
  if (state.active?.background && !state.active.cancelled) {
    labels.push(`\`${state.active.command}\` (${state.active.agentLabel}, ticket #${state.active.ticketId})`)
  }
  for (const item of state.queue) {
    if (item.abortController.signal.aborted) continue
    labels.push(`\`${item.command}\` (${item.agentLabel}, ticket #${item.ticketId})`)
  }
  return labels
}

export function hasPendingLoopChecksForSession(sessionId: string): boolean {
  for (const state of queueStore().values()) {
    if (state.active?.background && !state.active.cancelled && state.active.sessionId === sessionId) return true
    if (state.queue.some((item) => !item.abortController.signal.aborted && item.sessionId === sessionId)) return true
  }
  return false
}

export function getPendingLoopCheckBackgroundWork(sessionId: string): PendingBackgroundWork | null {
  let recordedAt: number | null = null
  const jobs: BackgroundJob[] = []
  for (const state of queueStore().values()) {
    if (state.active?.background && !state.active.cancelled && state.active.sessionId === sessionId) {
      jobs.push({
        kind: 'loop-check',
        label: `#${state.active.ticketId} ${state.active.command} (cwd ${state.active.cwd})`,
      })
      recordedAt = recordedAt === null ? state.active.startedAt : Math.max(recordedAt, state.active.startedAt)
    }
    for (const item of state.queue) {
      if (item.abortController.signal.aborted || item.sessionId !== sessionId) continue
      jobs.push({
        kind: 'loop-check',
        label: `queued #${item.ticketId} ${item.command} (cwd ${item.cwd})`,
      })
      recordedAt = recordedAt === null ? item.enqueuedAt : Math.max(recordedAt, item.enqueuedAt)
    }
  }
  if (recordedAt === null) return null
  return { recordedAt, jobs }
}

export function cancelLoopChecks(projectId: string, loopName: string): void {
  const store = queueStore()
  const key = projectLoopKey(projectId, loopName)
  const state = store.get(key)
  if (!state) return
  for (const item of state.queue) item.abortController.abort()
  state.queue.length = 0
  if (state.active !== null) {
    state.active.cancelled = true
    state.active.abortController?.abort()
    return
  }
  if (!state.draining) store.delete(key)
}

export function formatLoopCheckQueueStatus(status: LoopCheckQueueStatus): string {
  const lines: string[] = []
  if (status.active) {
    const active = status.active
    const kind = active.background ? 'background ' : ''
    const elapsed = (active.elapsedMs / 1000).toFixed(1)
    lines.push(
      `Loop-check running: ${kind}#${active.ticketId} \`${active.command}\` (cwd ${active.cwd}, ${active.agentLabel}, ${elapsed}s elapsed)`,
    )
  }
  for (const item of status.queued) {
    lines.push(
      `Loop-check queued #${item.position}: #${item.ticketId} \`${item.command}\` (cwd ${item.cwd}, ${item.agentLabel})`,
    )
  }
  return lines.join('\n')
}
