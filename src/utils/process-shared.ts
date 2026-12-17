import type { SessionStatusEntry } from '../client/port'
import type { ToolDefinition } from '../tools/tool'
import type { SandboxContext } from '../sandbox/context'
import type { SharedSessionSandboxController } from '../host/forge-core'
import type { ForgeTuiEventEmitter } from '../host/tui-events'
import type { ActiveToolCall, IdleGateStore } from '../loop/idle-gate'
import type { InFlightEntry } from '../loop/in-flight-guard'
import type { SandboxSecretProvider } from '../sandbox/secrets'
import type { SandboxTemplateBuildTracker } from '../sandbox/template'
import type { TeamBoardStore } from '../services/team-board'
import type { LRUCache } from './lru-cache'

export interface ForgeSharedRegistries {
  'idle-gate.v2': IdleGateStore
  'active-tool-calls.v1': Map<string, Map<string, ActiveToolCall>>
  'prompt-in-flight.v2': Map<string, InFlightEntry>
  'loop-state-locks.v1': Map<string, Promise<unknown>>
  'loop-internal-fallback-aborts.v1': Map<string, number>
  'loop-pause-aborts.v1': Map<string, number>
  'loop-pending-code-graph-snapshots.v1': Map<string, string>
  'session-sandbox-controllers.v1': Map<string, SharedSessionSandboxController>
  'tui-event-emitters.v1': Map<string, Set<ForgeTuiEventEmitter>>
  'v2-location-tools.v2': Map<string, Promise<Record<string, ToolDefinition>>>
  'pending-shell-sandboxes.v1': Map<string, SandboxContext>
  'v2-session-status.v1': LRUCache<SessionStatusEntry>
  'v2-deleted-sessions.v1': LRUCache<true>
  'loop-registry.v2': Map<string, Set<string>>
  'sandbox-secret-providers.v1': Map<string, SandboxSecretProvider>
  'sandbox-template-build.v1': SandboxTemplateBuildTracker
  'start-owner.v1': string
  'start-in-flight.v3': Map<string, Map<string, number | undefined>>
  'team-board.v7': TeamBoardStore
}

declare global {
  var __opencodeForgeShared: Partial<ForgeSharedRegistries> | undefined
}

export function processShared<K extends keyof ForgeSharedRegistries>(
  key: K,
  create: () => ForgeSharedRegistries[K],
): ForgeSharedRegistries[K] {
  const store = (globalThis.__opencodeForgeShared ??= {})
  const existing = store[key]
  if (existing !== undefined) return existing
  const created = create()
  store[key] = created
  return created
}

export function projectLoopKey(projectId: string, loopName: string): string {
  return `${projectId}\u0000${loopName}`
}
