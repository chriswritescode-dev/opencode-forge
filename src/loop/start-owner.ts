import { randomUUID } from 'node:crypto'
import { z } from 'zod'
import { hostname } from 'node:os'
import { MSB_DEFAULT_TIMEOUT } from '../sandbox/msb'
import { processShared, projectLoopKey } from '../utils/process-shared'
import { SNAPSHOT_TIMEOUT_MS } from './code-graph'

const ownerToken = processShared('start-owner.v1', () => randomUUID())
const startsInFlight = processShared('start-in-flight.v3', () => new Map<string, Map<string, number | undefined>>())

const errnoCodeSchema = z.looseObject({ code: z.string().optional() })

export const START_INTERRUPTED_BACKSTOP_MS = MSB_DEFAULT_TIMEOUT + SNAPSHOT_TIMEOUT_MS + 3 * 60_000

export function currentStartOwner(): string {
  return `${hostname()}:${process.pid}:${ownerToken}`
}

export function markStartInFlight(projectId: string, loopName: string): string {
  const key = projectLoopKey(projectId, loopName)
  const token = randomUUID()
  const tokens = startsInFlight.get(key)
  if (tokens) tokens.set(token, undefined)
  else startsInFlight.set(key, new Map<string, number | undefined>([[token, undefined]]))
  return token
}

export function clearStartInFlight(projectId: string, loopName: string, token: string): void {
  const key = projectLoopKey(projectId, loopName)
  const tokens = startsInFlight.get(key)
  if (!tokens) return
  tokens.delete(token)
  if (tokens.size === 0) startsInFlight.delete(key)
}

export function bindStartInFlightGeneration(projectId: string, loopName: string, token: string, startedAt: string | number): void {
  const tokens = startsInFlight.get(projectLoopKey(projectId, loopName))
  if (!tokens?.has(token)) return
  const ms = startedAtEpochMs(startedAt)
  if (ms !== null) tokens.set(token, ms)
}

export function clearStartInFlightForGeneration(projectId: string, loopName: string, startedAt: string | number): void {
  const ms = startedAtEpochMs(startedAt)
  if (ms === null) return
  const key = projectLoopKey(projectId, loopName)
  const tokens = startsInFlight.get(key)
  if (!tokens) return
  for (const [token, generationMs] of tokens) {
    if (generationMs === ms) tokens.delete(token)
  }
  if (tokens.size === 0) startsInFlight.delete(key)
}

export function isStartInFlight(projectId: string, loopName: string, startedAt?: string | number): boolean {
  const key = projectLoopKey(projectId, loopName)
  const tokens = startsInFlight.get(key)
  if (!tokens || tokens.size === 0) return false
  const targetMs = startedAt !== undefined ? startedAtEpochMs(startedAt) : null
  for (const [token, generationMs] of tokens) {
    if (generationMs === undefined) return true
    if (targetMs !== null && generationMs !== targetMs) {
      if (generationMs < targetMs) tokens.delete(token)
      continue
    }
    return true
  }
  if (tokens.size === 0) startsInFlight.delete(key)
  return false
}

export interface InterruptedStartRow {
  projectId: string
  loopName: string
  status: string
  firstPromptSentAt?: string | null
  startOwner?: string | null
  startedAt: string | number
}

export interface InterruptedStartOptions {
  now?: number
  isProcessAlive?: (pid: number) => boolean
}

interface ParsedStartOwner {
  host: string
  pid: number
  token: string
}

function parseStartOwner(owner: string): ParsedStartOwner | null {
  const tokenSeparator = owner.lastIndexOf(':')
  if (tokenSeparator < 0) return null
  const token = owner.slice(tokenSeparator + 1)
  const hostAndPid = owner.slice(0, tokenSeparator)
  const pidSeparator = hostAndPid.lastIndexOf(':')
  if (pidSeparator < 0) return null
  const host = hostAndPid.slice(0, pidSeparator)
  const pidText = hostAndPid.slice(pidSeparator + 1)
  if (!host || !token || !/^\d+$/.test(pidText)) return null
  const pid = Number(pidText)
  if (!Number.isInteger(pid) || pid <= 0) return null
  return { host, pid, token }
}

function defaultIsProcessAlive(pid: number): boolean {
  try {
    process.kill(pid, 0)
    return true
  } catch (err) {
    const parsed = errnoCodeSchema.safeParse(err)
    return parsed.success && parsed.data.code === 'EPERM'
  }
}

function startedAtEpochMs(startedAt: string | number): number | null {
  const parsed = new Date(startedAt).getTime()
  return Number.isFinite(parsed) ? parsed : null
}

export function isInterruptedStart(row: InterruptedStartRow, opts: InterruptedStartOptions = {}): boolean {
  if (row.status !== 'running') return false
  if (row.firstPromptSentAt != null) return false
  if (row.startOwner == null) return false
  const owner = parseStartOwner(row.startOwner)
  if (!owner) return false

  if (row.startOwner === currentStartOwner()) {
    return !isStartInFlight(row.projectId, row.loopName, row.startedAt)
  }

  const isProcessAlive = opts.isProcessAlive ?? defaultIsProcessAlive
  if (owner.host === hostname() && (owner.pid === process.pid || !isProcessAlive(owner.pid))) return true

  const startedMs = startedAtEpochMs(row.startedAt)
  if (startedMs === null) return false
  const now = opts.now ?? Date.now()
  return now - startedMs > START_INTERRUPTED_BACKSTOP_MS
}
