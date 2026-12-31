import { existsSync } from 'fs'
import type { ForgeClient, ForgeEvent, SessionPromptAsyncParams, SessionStatus } from '../client/port'
import type { LoopChangeNotifier, LoopService } from './service'
import { createLoopService, MAX_RETRIES } from './service'
import { generateUniqueName } from './name-uniqueness'
import type { LoopState } from './state'
import { transitionSectionIndex } from './state'
import type { Logger, PluginConfig, LoopConfig } from '../types'
import type { LoopsRepo, LoopRow } from '../storage/repos/loops-repo'
import type { PlansRepo } from '../storage/repos/plans-repo'
import type { ReviewFindingsRepo, ReviewFindingRow } from '../storage/repos/review-findings-repo'
import type { SectionPlansRepo } from '../storage/repos/section-plans-repo'
import type { LoopSessionUsageRepo } from '../storage/repos/loop-session-usage-repo'
import type { LoopTransitionsRepo } from '../storage/repos/loop-transitions-repo'
import type { PlanAmendmentsRepo } from '../storage/repos/plan-amendments-repo'
import { didAmendmentEditSection } from '../storage/repos/plan-amendments-repo'
import type { LoopAttemptsRepo } from '../storage/repos/loop-attempts-repo'
import type { LoopChecksRepo } from '../storage/repos/loop-checks-repo'
import { activeLoopSessions, createLoopWatchdog, type LoopWatchdogStallInfo, type LoopWatchdogRecoveryContext } from '../hooks/watchdog'
import { resolveLoopAuditorChoice, buildAuditorModelChain, buildExecutionModelChain, nextAuditorFallbackIndex, usesAuditorModel, usageRoleForPhase, resolveLoopExecutionAgent, resolveLoopAuditorAgent, resolveLoopPostActionAgent, type AuditorModelChoice } from '../utils/loop-helpers'
import { parseModelString } from '../utils/model-fallback'
import type { createSandboxManager } from '../sandbox/manager'
import { canonicalizePath } from '../sandbox/path'
import { resolveSandboxExecutableContext } from '../sandbox/executable-modes'
import { buildPermissionRulesetForPhase, isCodeGraphEnabled, LOOP_COMPLETE_TOOL_NAME, LOOP_HANDOFF_TOOL_NAME, LOOP_PHASE_TOOL_NAMES, type LoopPermissionRulesetOptions, type LoopPhaseToolName } from '../constants/loop'
import { resolveLoopPermissionOptionsForWorkspace } from '../utils/loop-permission-options'
import { createLoopSessionWithWorkspace, deleteSessionBestEffort } from '../utils/loop-session'
import { createAuditSession, promptAuditSession } from '../utils/audit-session'
import { formatLoopSessionTitle, formatPostActionSessionTitle } from '../utils/session-titles'
import { clearActiveToolCallsForSession, clearPromptPending, getActiveToolCalls, getPendingBackgroundWork, hasPendingBackgroundWork, isAwaitingBusy, isAwaitingBusyExpired, isPromptQueued, recordSuppressedIdle, type PendingBackgroundWork } from './idle-gate'
import {
  clearPromptInFlight,
  clearPromptInFlightBySession,
  withInFlightGuard,
  ConcurrentPromptError,
} from './in-flight-guard'
import type { TerminationReason } from './termination'
import { terminationStatusFor, terminationReasonToString } from './termination'
import { nextTransition } from './transitions'
import { createUsageCapture } from './runtime-usage'
import type { UsageRole } from './token-usage'
import { createPromptDispatch } from './runtime-prompt'
import { createWorkspaceLifecycle, isWorkspaceNotFoundError } from './runtime-workspace'
import { loopRegistry } from '../utils/loop-registry'
import { processShared, projectLoopKey } from '../utils/process-shared'
import { findSessionAncestor, tolerateUndeterminedParent } from '../utils/session-ancestry'
import {
  attemptCodeGraphReportPath,
  createCodeGraphSnapshotter,
  resolveLoopCodeGraphTarget,
  sectionCodeGraphReportPath,
  type CodeGraphTarget,
} from './code-graph'
import { computeWorktreeState, listSnapshotChangedRanges } from '../utils/audit-snapshot'
import { toWorktreeCwd, validateCheckClaims } from './checks'
import { cancelLoopChecks, getPendingLoopCheckBackgroundWork, hasPendingLoopChecksForSession, listPendingLoopCheckLabels } from './check-queue'
import { extractSectionFiles } from '../utils/plan-structure'
import { clearStartInFlightForGeneration, isInterruptedStart } from './start-owner'

import { classifyProviderLimit, extractErrorSignal, shouldMoveToNextProviderModel, type ProviderErrorSignal } from './provider-limit'
import { resolvePostActionConfig } from './post-action-config'
import type { GitService } from '../utils/git-service'
import { commitWorktreeChanges } from '../workspace/worktree-commit'
import { truncateAtWordBoundary } from '../utils/format'
import { buildBackgroundStallPrompt, buildHandoffNudgePrompt, buildLoopResumePrompt, buildModelSwitchPrompt } from './prompts'
import { formatCoderHandoff, formatPostActionReport, formatPostActionSummary, formatReviewResult, formatSectionSummary, handoffCompletionKey, handoffRoleForPhase, parseHandoffWriteInput, type HandoffArgs, type LoopHandoffRecordFor, type LoopHandoffRole } from './handoff'
import { z, type ZodError } from 'zod'

export interface LoopEvent {
  type: string
  properties?: ForgeEvent['properties']
}

export type OnTerminatedCallback = (state: LoopState, reason: TerminationReason) => Promise<void>

export interface LoopRuntimeDeps {
  loopsRepo: LoopsRepo
  plansRepo: PlansRepo
  reviewFindingsRepo: ReviewFindingsRepo
  projectId: string
  client: ForgeClient
  logger: Logger
  getConfig: () => PluginConfig
  sandboxManager?: ReturnType<typeof createSandboxManager>
  dataDir?: string
  onTerminated?: OnTerminatedCallback
  notify?: LoopChangeNotifier
  loopConfig?: LoopConfig
  sectionPlansRepo?: SectionPlansRepo
  loopSessionUsageRepo?: LoopSessionUsageRepo
  loopTransitionsRepo?: LoopTransitionsRepo
  planAmendmentsRepo?: PlanAmendmentsRepo
  loopAttemptsRepo?: LoopAttemptsRepo
  loopChecksRepo?: LoopChecksRepo
  loopService?: LoopService
  gitService?: GitService
  getParentSessionId?: (sessionId: string) => Promise<string | null>
  directory?: string
}

export interface StartLoopInput {
  state: LoopState
}

export type HandoffRecordingResult = { ok: true; replaced: boolean } | { ok: false; error: string }

export type LoopPauseOutcome =
  | { kind: 'paused' }
  | { kind: 'unchanged' }
  | { kind: 'not_found' }
  | { kind: 'ended'; status: LoopRow['status'] }
  | { kind: 'in_transition' }
  | { kind: 'failed'; message: string }

export type LoopResumeOutcome =
  | { kind: 'resumed'; sessionId: string }
  | { kind: 'unchanged'; sessionId: string }
  | { kind: 'not_found' }
  | { kind: 'ended'; status: LoopRow['status'] }
  | { kind: 'failed'; message: string }

export interface HandoffRecordingInput {
  sessionId: string
  tool: LoopPhaseToolName
  args: HandoffArgs
  signal?: AbortSignal
}

export interface Loop {
  tick(event: LoopEvent): Promise<void>
  start(input: StartLoopInput): void
  cancel(name: string): Promise<void>
  pause(name: string): Promise<LoopPauseOutcome>
  resume(name: string): Promise<LoopResumeOutcome>
  inspect(name: string): LoopState | null
  listActive(): LoopState[]
  listRecent(): LoopState[]
  findMatchByName(name: string): { match: LoopState | null; candidates: LoopState[] }
  hasOutstandingFindings(loopName?: string, severity?: 'bug' | 'warning'): boolean
  terminateAll(): Promise<void>
  terminate(name: string, reason: TerminationReason): Promise<boolean>
  cancelBySessionId(sessionId: string): Promise<boolean>
  runExclusive<T>(name: string, fn: () => Promise<T>): Promise<T>
  clearLoopTimers(name: string): Promise<void>
  clearAllRetryTimeouts(): void
  recordActivity(name: string, source?: string): void
  snapshotSectionCodeGraph(state: LoopState): Promise<void>
  holdUntilFirstPrompt(state: LoopState): () => void
  startWatchdog(name: string): void
  superviseOwnedLoops(): string[]
  reconcileInterruptedStarts(): Promise<string[]>
  getStallInfo(name: string): LoopWatchdogStallInfo | null
  restart(name: string, params: { newState: LoopState; newSessionId: string }): void
  generateUniqueLoopName(baseName: string, isTaken?: (name: string) => boolean): string
  setPhase(name: string, phase: LoopState['phase']): void
  registerSessionReverseIndex(sessionId: string, loopName: string): void
  unregisterSessionReverseIndex(sessionId: string): void
  setParentSessionLookup(lookup: (sessionId: string) => Promise<string | null>): void
  service: LoopService
  recordHandoff(input: HandoffRecordingInput): Promise<HandoffRecordingResult>
  handleAuditorProviderLimit(loopName: string, limitReason: string, opts?: { eventSessionId?: string; eventType?: 'status' | 'error' }): Promise<boolean>
  handleProviderRetry(input: {
    sessionId: string
    agent: string
    model: { providerID: string; modelID: string }
    error: ProviderErrorSignal
    willRetry: boolean
    attempt: number
  }): Promise<{ model?: { providerID: string; modelID: string }; variant?: string; delayMs: number } | null>
}

export { isWorkspaceNotFoundError } from './runtime-workspace'

const messagePartUpdatedPropertiesSchema = z.object({
  sessionID: z.string().optional(),
  part: z.object({ sessionID: z.string().optional() }).optional(),
})

const sessionErrorPropertiesSchema = z.looseObject({
  sessionID: z.string().min(1),
  error: z.looseObject({
    name: z.string().optional().catch(undefined),
    data: z.looseObject({
      message: z.string().optional().catch(undefined),
      statusCode: z.number().optional().catch(undefined),
    }).optional().catch(undefined),
  }).optional().catch(undefined),
})

const sessionStatusPropertiesSchema = z.looseObject({
  sessionID: z.string().min(1),
  status: z.looseObject({
    type: z.string().optional().catch(undefined),
    attempt: z.number().optional().catch(undefined),
    message: z.string().optional().catch(undefined),
  }).optional().catch(undefined),
})

const STATE_LOCKS_SHARED_KEY = 'loop-state-locks.v1'
const INTERNAL_FALLBACK_ABORTS_SHARED_KEY = 'loop-internal-fallback-aborts.v1'
const PAUSE_ABORTS_SHARED_KEY = 'loop-pause-aborts.v1'
const PAUSE_ABORT_MARKER_TTL_MS = 10_000
const PENDING_CODE_GRAPH_SNAPSHOTS_SHARED_KEY = 'loop-pending-code-graph-snapshots.v1'
const CODE_GRAPH_HEARTBEAT_MS = 20_000
const PAUSE_TRANSITION_WAIT_MS = 15_000

export function __resetLoopRuntimeSharedState(): void {
  processShared(STATE_LOCKS_SHARED_KEY, () => new Map()).clear()
  processShared(INTERNAL_FALLBACK_ABORTS_SHARED_KEY, () => new Map()).clear()
  processShared(PAUSE_ABORTS_SHARED_KEY, () => new Map()).clear()
  processShared(PENDING_CODE_GRAPH_SNAPSHOTS_SHARED_KEY, () => new Map()).clear()
}

export function createLoop(deps: LoopRuntimeDeps): Loop {
  const { loopsRepo, plansRepo, reviewFindingsRepo, projectId, client, logger, getConfig, onTerminated, notify, loopConfig, sectionPlansRepo, loopSessionUsageRepo, loopTransitionsRepo, planAmendmentsRepo, gitService } = deps

  const loopService = deps.loopService ?? createLoopService(
    loopsRepo, plansRepo, reviewFindingsRepo, projectId, logger, loopConfig, notify, sectionPlansRepo, loopTransitionsRepo, planAmendmentsRepo, runExclusive, deps.loopAttemptsRepo,
    isCodeGraphEnabled(getConfig()), deps.sandboxManager,
  )
  let getParentSessionId = deps.getParentSessionId

  const { getFallbackModelForSession, captureLoopSessionUsage } = createUsageCapture({ client, logger, getConfig, getLoopExecutionModel: (loopName) => loopService.getAnyState(loopName)?.executionModel, projectId, loopSessionUsageRepo })

  const { sendPromptWithFallback, getLastAssistantInfo } = createPromptDispatch({ client, logger, getConfig, loopService, projectId })

  const retryTimeouts = new Map<string, NodeJS.Timeout>()
  const providerWaitLoops = new Set<string>()
  const pendingReviewStarts = new Set<string>()
  const handoffDeferTimers = new Map<string, NodeJS.Timeout>()
  const handoffNudges = new Map<string, HandoffNudgeState>()

  type ProviderChainKind = 'auditor' | 'execution'

  interface ProviderRefusalState {
    refused: Set<string>
    backoffMs: number
    waitUntil: number
  }
  const PROVIDER_WAIT_INITIAL_MS = 60_000
  const PROVIDER_WAIT_MAX_MS = 300_000
  const providerRefusalStates = new Map<string, ProviderRefusalState>()

  function providerRefusalKey(loopName: string, kind: ProviderChainKind): string {
    return `${loopName}\u0000${kind}`
  }

  function getProviderRefusalState(loopName: string, kind: ProviderChainKind): ProviderRefusalState {
    const key = providerRefusalKey(loopName, kind)
    let state = providerRefusalStates.get(key)
    if (!state) {
      state = { refused: new Set(), backoffMs: PROVIDER_WAIT_INITIAL_MS, waitUntil: 0 }
      providerRefusalStates.set(key, state)
    }
    return state
  }

  function resetProviderRefusalState(loopName: string, kind: ProviderChainKind): void {
    providerRefusalStates.delete(providerRefusalKey(loopName, kind))
  }

  function clearProviderRefusalStateForLoop(loopName: string): void {
    const prefix = `${loopName}\u0000`
    for (const key of providerRefusalStates.keys()) {
      if (key.startsWith(prefix)) providerRefusalStates.delete(key)
    }
  }

  function takeProviderWaitDelay(loopName: string, kind: ProviderChainKind): number {
    const state = getProviderRefusalState(loopName, kind)
    const remainingMs = state.waitUntil - Date.now()
    if (remainingMs > 0) return remainingMs
    const delayMs = state.backoffMs
    state.waitUntil = Date.now() + delayMs
    state.backoffMs = Math.min(state.backoffMs * 2, PROVIDER_WAIT_MAX_MS)
    state.refused.clear()
    return delayMs
  }

  function clearRetryTimeout(loopName: string): void {
    const timeout = retryTimeouts.get(loopName)
    if (timeout) {
      clearTimeout(timeout)
      retryTimeouts.delete(loopName)
    }
    providerWaitLoops.delete(loopName)
  }

  function modelKey(model: { providerID: string; modelID: string } | undefined): string | undefined {
    return model ? `${model.providerID}/${model.modelID}` : undefined
  }

  function buildPostActionModelChain(config: PluginConfig, state: LoopState): AuditorModelChoice[] {
    const postCfg = resolvePostActionConfig(config, state)
    const configured = postCfg.model ? parseModelString(postCfg.model) : undefined
    const auditorChain = buildAuditorModelChain(config, state)
    if (!configured) return auditorChain
    const seen = new Set<string>()
    const configuredKey = modelKey(configured)
    if (configuredKey) seen.add(configuredKey)
    return [
      { model: configured, variant: postCfg.variant, source: 'postAction' },
      ...auditorChain.filter((entry) => {
        const key = modelKey(entry.model)
        if (!key || seen.has(key)) return false
        seen.add(key)
        return true
      }),
    ]
  }

  function advanceRetryChainIndex(loopName: string, kind: ProviderChainKind, from: number, to: number): number | null {
    return kind === 'execution'
      ? loopService.advanceExecutionFallbackIndex(loopName, from, to)
      : loopService.advanceAuditorFallbackIndex(loopName, from, to)
  }

  function resetRetryChainState(loopName: string, kind: ProviderChainKind): void {
    if (kind === 'execution') loopService.resetExecutionFallbackIndex(loopName)
    else loopService.resetAuditorFallbackIndex(loopName)
    resetProviderRefusalState(loopName, kind)
  }

  const stateLocks = processShared(STATE_LOCKS_SHARED_KEY, () => new Map())

  function stateLockKey(loopName: string): string {
    return projectLoopKey(projectId, loopName)
  }

  async function commitSectionCheckpoint(state: LoopState, idx: number): Promise<void> {
    if (!gitService) return
    if (!state.worktree || !state.worktreeDir) return
    const title = loopService.getSectionPlan(state, idx)?.title.trim() ?? ''
    const message = truncateAtWordBoundary(title, 72) || `Section ${idx + 1}`
    const outcome = await commitWorktreeChanges(
      gitService,
      logger,
      state.worktreeDir,
      message,
      resolveSandboxExecutableContext(deps.sandboxManager, state),
    )
    if (outcome === 'failed') {
      logger.log(`Loop: section checkpoint commit failed for ${state.loopName ?? 'unknown'}; the final review will see the accumulated diff`)
    } else if (outcome === 'committed') {
      logger.log(`Loop: committed section checkpoint "${message}" for ${state.loopName ?? 'unknown'}`)
    }
    try {
      const head = gitService.revParseHead(state.worktreeDir)
      const sha = head.ok ? head.stdout.trim() : ''
      if (!sha) {
        logger.log(`Loop: could not record the section checkpoint commit for ${state.loopName ?? 'unknown'}: ${head.stderr.trim() || 'unknown error'}`)
        return
      }
      loopService.setSectionCheckpointCommit(state.loopName, idx, sha)
    } catch (err) {
      logger.log(`Loop: could not record the section checkpoint commit for ${state.loopName ?? 'unknown'}: ${err instanceof Error ? err.message : String(err)}`)
    }
  }

  const instanceDirectory = deps.directory ? canonicalizePath(deps.directory) : null

  function ownsLoopWorktree(worktreeDir: string): boolean {
    if (instanceDirectory === null) return true
    return canonicalizePath(worktreeDir) === instanceDirectory
  }

  function resolveLoopPermissionOptionsForLoop(
    state: Pick<LoopState, 'workspaceId'>,
  ): Promise<LoopPermissionRulesetOptions> {
    return resolveLoopPermissionOptionsForWorkspace(client, getConfig(), state.workspaceId)
  }

  const internalFallbackAborts = processShared(INTERNAL_FALLBACK_ABORTS_SHARED_KEY, () => new Map())

  function consumeInternalFallbackAbort(sessionId: string): boolean {
    const outstanding = internalFallbackAborts.get(sessionId)
    if (outstanding === undefined || outstanding <= 0) return false
    if (outstanding === 1) internalFallbackAborts.delete(sessionId)
    else internalFallbackAborts.set(sessionId, outstanding - 1)
    return true
  }

  const pauseAborts = processShared(PAUSE_ABORTS_SHARED_KEY, () => new Map<string, number>())

  function consumePauseAbort(sessionId: string): boolean {
    const expiresAt = pauseAborts.get(sessionId)
    if (expiresAt === undefined) return false
    pauseAborts.delete(sessionId)
    return Date.now() <= expiresAt
  }

  const coalescedLimitSessions = new Map<string, string>()

  const AUDITOR_FALLBACK_SETTLE_MS = 250
  const MAX_HANDOFF_NUDGES = 3

  interface HandoffNudgeState {
    sessionId: string
    phase: LoopState['phase']
    iteration: number
    count: number
  }

  interface RetainedSessionMeta {
    sessionId: string
    role: UsageRole
    fallbackModel: string | undefined
    directory: string
  }
  const loopRetainedSessions = new Map<string, RetainedSessionMeta[]>()
  const SESSION_RETENTION = 0
  const sessionToLoop = new Map<string, string>()
  const terminatingLoops = new Set<string>()
  function withStateLock<T>(loopName: string, fn: () => Promise<T>): Promise<T> {
    const key = stateLockKey(loopName)
    const prev = stateLocks.get(key) ?? Promise.resolve()
    const nextPromise = prev.catch(() => undefined).then(() => fn())
    stateLocks.set(key, nextPromise)
    void nextPromise.finally(() => {
    if (stateLocks.get(key) === nextPromise) {
      stateLocks.delete(key)
    }
  }).catch(() => undefined)
  return nextPromise
}

  type TransitionLogEntry = {
    eventType: string
    transitionKind: string
    fromPhase: LoopState['phase']
    toPhase: LoopState['phase'] | null
  }

  function recordTransitionEntry(
    loopName: string,
    state: LoopState,
    entry: TransitionLogEntry,
    overrideIter?: number,
    overrideSection?: number | null,
  ): void {
    loopService.recordTransition(loopName, {
      eventType: entry.eventType,
      transitionKind: entry.transitionKind,
      fromPhase: entry.fromPhase,
      toPhase: entry.toPhase,
      iteration: overrideIter ?? state.iteration ?? 0,
      sectionIndex: overrideSection ?? transitionSectionIndex(state),
    })
  }

  async function resolveSessionLoopName(sessionId: string, strict = false): Promise<string | null> {
    const direct = loopService.resolveLoopName(sessionId)
    if (direct) return direct

    const fromReverse = sessionToLoop.get(sessionId)
    if (fromReverse) return fromReverse

    if (!getParentSessionId) {
      if (strict) throw new Error('Session ancestry lookup is unavailable')
      return null
    }

    const resolution = findSessionAncestor(sessionId, getParentSessionId, (parentId) => {
      const parentLoop = loopService.resolveLoopName(parentId)
      if (parentLoop) return parentLoop
      return sessionToLoop.get(parentId) ?? null
    })
    return strict ? resolution : tolerateUndeterminedParent(resolution)
  }

  async function fetchSessionStatuses(directory: string): Promise<SessionStatus | null> {
    const statuses = await client.session.status({ directory })
    return statuses ?? null
  }

  async function findBusyLoopSessions(state: LoopState): Promise<string[]> {
    const statuses = await fetchSessionStatuses(state.worktreeDir)
    if (!statuses) throw new Error('Session status is unavailable')
    const active = await activeLoopSessions(statuses, state.loopName, sessionId => tolerateUndeterminedParent(resolveSessionLoopName(sessionId, true)))
    return active.map(([sessionId]) => sessionId)
  }

  async function findBusyChildSessions(state: LoopState): Promise<string[]> {
    const busy = await findBusyLoopSessions(state)
    return busy.filter((sessionId) => sessionId !== state.sessionId)
  }

  async function findBusyDirectChildren(state: LoopState): Promise<string[] | null> {
    try {
      const children = await client.session.children({ sessionID: state.sessionId, directory: state.worktreeDir })
      if (children.length === 0) return []
      const statuses = await fetchSessionStatuses(state.worktreeDir)
      if (!statuses) return null
      return children
        .map((child) => child.id)
        .filter((sessionId) => statuses[sessionId]?.type === 'busy' || statuses[sessionId]?.type === 'retry')
    } catch (err) {
      logger.log(`Loop: could not list remaining child sessions for ${state.loopName ?? 'unknown'}: ${err instanceof Error ? err.message : String(err)}`)
      return null
    }
  }

  async function abortLoopSessionTree(state: LoopState, childSessions: string[]): Promise<void> {
    let remaining: string[] | null = childSessions
    for (let round = 0; round < MAX_RETRIES; round++) {
      await abortChildSessions(state, remaining ?? [])
      cancelLoopChecks(projectId, state.loopName)
      try {
        await client.session.abort({ sessionID: state.sessionId, directory: state.worktreeDir })
      } catch (err) {
        if (round === 0) throw err
        logger.log(`Loop: could not abort session ${state.sessionId} again for ${state.loopName ?? 'unknown'}: ${err instanceof Error ? err.message : String(err)}`)
      }
      remaining = await findBusyDirectChildren(state)
      if (remaining?.length === 0) return
      if (remaining === null) await new Promise((resolve) => setTimeout(resolve, 250))
    }
    logger.error(`Loop: child sessions may still be running after ${String(MAX_RETRIES)} aborts for ${state.loopName ?? 'unknown'}: ${remaining?.join(', ') ?? 'their status is unavailable'}`)
  }

  async function abortChildSessions(state: LoopState, childSessions: string[]): Promise<void> {
    for (const childSessionId of childSessions) {
      try {
        await client.session.abort({ sessionID: childSessionId, directory: state.worktreeDir })
      } catch (err) {
        logger.log(`Loop: could not abort child session ${childSessionId} for ${state.loopName ?? 'unknown'}: ${err instanceof Error ? err.message : String(err)}`)
      }
    }
    if (childSessions.length > 0) {
      const pending = new Set(childSessions)
      const deadline = Date.now() + 3000
      while (pending.size > 0) {
        let statuses: SessionStatus | null
        try {
          statuses = await fetchSessionStatuses(state.worktreeDir)
        } catch (err) {
          logger.log(`Loop: could not poll child session statuses for ${state.loopName ?? 'unknown'}: ${err instanceof Error ? err.message : String(err)}`)
          break
        }
        if (!statuses) break
        for (const childSessionId of pending) {
          const status = statuses[childSessionId]
          if (!status || (status.type !== 'busy' && status.type !== 'retry')) pending.delete(childSessionId)
        }
        if (pending.size === 0 || Date.now() >= deadline) break
        await new Promise((resolve) => setTimeout(resolve, 100))
      }
      await new Promise((resolve) => setTimeout(resolve, 250))
    }
  }

  function clearHandoffDeferTimer(loopName: string): void {
    const pending = handoffDeferTimers.get(loopName)
    if (!pending) return
    clearTimeout(pending)
    handoffDeferTimers.delete(loopName)
  }

  async function deferWhileLoopSessionsBusy(state: LoopState): Promise<boolean> {
    const loopName = state.loopName
    let reason: string | null = null
    try {
      const busySessions = await findBusyLoopSessions(state)
      if (busySessions.length > 0) reason = `Loop sessions are still busy or retrying: ${busySessions.join(', ')}`
      else if (isPromptQueued(state.sessionId)) reason = 'A prompt is still queued in the session inbox'
    } catch (err) {
      reason = err instanceof Error ? err.message : String(err)
    }
    const fresh = loopService.getActiveState(loopName)
    if (!fresh || fresh.sessionId !== state.sessionId || fresh.phase !== state.phase) return true
    if (!reason) {
      clearHandoffDeferTimer(loopName)
      return false
    }
    logger.debug(`Loop: deferring ${state.phase} handoff for ${loopName}: ${reason}`)
    const pending = handoffDeferTimers.get(loopName)
    if (pending) clearTimeout(pending)
    const timer = setTimeout(() => {
      handoffDeferTimers.delete(loopName)
      void withStateLock(loopName, async () => {
        const current = loopService.getActiveState(loopName)
        if (!current || current.sessionId !== state.sessionId || current.phase !== state.phase) return
        try {
          await phaseRunners[current.phase](loopName, current)
        } catch (err) {
          await handlePromptError(loopName, current, 'handoff retry failed', err)
        }
      })
    }, 1500)
    handoffDeferTimers.set(loopName, timer)
    return true
  }

  const NOT_CURRENT_SESSION_ERROR = 'Not the current session of an active loop; only the loop\'s current coder, auditor or post-action session may call this tool.'

  function formatHandoffValidationError(error: ZodError): string {
    const details = error.issues.map((issue) => {
      const path = issue.path.join('.')
      return path ? `${path}: ${issue.message}` : issue.message
    })
    return `Invalid handoff payload: ${details.join('; ')}`
  }

  async function recordHandoff(input: HandoffRecordingInput): Promise<HandoffRecordingResult> {
    const active = loopService.resolveActiveLoopForSession(input.sessionId)
    if (!active) return { ok: false, error: NOT_CURRENT_SESSION_ERROR }

    return withStateLock(active.loopName, async () => {
      const state = loopService.resolveActiveLoopForSession(input.sessionId)
      if (!state) return { ok: false, error: NOT_CURRENT_SESSION_ERROR }

      const role = handoffRoleForPhase(state.phase)
      if (!role) return { ok: false, error: `No handoff is accepted while the loop is in phase "${state.phase}".` }
      if (input.tool === LOOP_HANDOFF_TOOL_NAME && role === 'post_action') {
        return { ok: false, error: `In post-action, call ${LOOP_COMPLETE_TOOL_NAME} instead.` }
      }
      if (input.tool === LOOP_COMPLETE_TOOL_NAME && role !== 'post_action') {
        return { ok: false, error: `${LOOP_COMPLETE_TOOL_NAME} is only for the post-action session; call ${LOOP_HANDOFF_TOOL_NAME}.` }
      }

      let busyChildren: string[]
      try {
        busyChildren = await findBusyChildSessions(state)
      } catch (err) {
        return { ok: false, error: `Could not check subagent sessions: ${err instanceof Error ? err.message : String(err)}` }
      }
      if (busyChildren.length > 0) {
        return { ok: false, error: `Wait for these subagent sessions to finish, then call the tool again: ${busyChildren.join(', ')}` }
      }

      const pendingChecks = listPendingLoopCheckLabels(projectId, state.loopName)
      if (pendingChecks.length > 0) {
        return { ok: false, error: `Wait for these background loop-check runs to finish, then call the tool again: ${pendingChecks.join(', ')}` }
      }

      const parsed = parseHandoffWriteInput(role, {
        loopName: state.loopName,
        sessionId: input.sessionId,
        phase: state.phase,
        sectionIndex: state.totalSections > 0 ? state.currentSectionIndex : null,
        iteration: state.iteration,
      }, input.args)
      if (!parsed.ok) return { ok: false, error: formatHandoffValidationError(parsed.error) }

      if (parsed.input.role === 'coder') {
        const payload = parsed.input.payload
        const problems: string[] = []
        if (deps.loopChecksRepo) {
          const checksRepo = deps.loopChecksRepo
          const currentState = await computeWorktreeState(state.worktreeDir, logger).catch((err) => {
            logger.log(`Loop: could not compute worktree state for handoff validation in ${state.loopName}: ${err instanceof Error ? err.message : String(err)}`)
            return null
          })
          const verification = payload.verification.map((entry) => ({
            ...entry,
            cwd: toWorktreeCwd(state.worktreeDir, entry.cwd),
          }))
          problems.push(...validateCheckClaims({
            verification,
            deviations: payload.deviations,
            requiredCommands: loopService.getRequiredChecks(state),
            currentState,
            findLatest: (command, cwd) => {
              const row = checksRepo.latest(projectId, state.loopName, command, cwd)
              return row ? { exitCode: row.exitCode, stateBefore: row.stateBefore, stateAfter: row.stateAfter } : null
            },
          }))
        }
        if (loopService.isCurrentSectionOpen(state)) {
          const currentSectionAmended = loopService.getPlanAmendments(state).some(a => a.appliedAtSection === state.currentSectionIndex && didAmendmentEditSection(a, state.currentSectionIndex))
          if (currentSectionAmended && payload.deviations.length === 0) {
            problems.push("This section's plan was amended; record the change and its reason in deviations.")
          }
        }
        if (problems.length > 0) {
          return { ok: false, error: `Handoff rejected:\n${problems.map((problem) => `- ${problem}`).join('\n')}` }
        }
      }

      if (input.signal?.aborted) {
        return { ok: false, error: 'The tool call was aborted; no handoff was recorded.' }
      }

      const record = loopService.recordPendingHandoff(parsed.input)
      watchdog.recordActivity(state.loopName, 'handoff-recorded')
      return { ok: true, replaced: record.replaced }
    })
  }

  async function sendLoopTurnPrompt(
    loopName: string,
    state: LoopState,
    role: LoopHandoffRole,
    promptText: string,
    errorContext: string,
  ): Promise<void> {
    if (role === 'post_action') {
      const { error } = await sendPostActionPrompt(loopName, state.sessionId, promptText)
      if (error) {
        await handlePromptError(loopName, state, `failed to send ${errorContext}`, error)
      }
      return
    }

    const choice = resolveLoopAuditorChoice(getConfig(), loopService, loopName, logger)
    const isAuditor = role === 'auditor'
    await sendPromptWithRetryRecovery({
      loopName,
      sessionId: state.sessionId,
      promptText,
      agent: isAuditor ? resolveLoopAuditorAgent(getConfig(), state) : resolveLoopExecutionAgent(getConfig(), state),
      role: 'auditor',
      model: choice.model,
      variant: choice.variant,
      errorContext,
      errorState: state,
      isRetryValid: (fresh) => fresh.sessionId === state.sessionId && fresh.phase === state.phase,
    })
  }

  async function nudgeForMissingHandoff(
    loopName: string,
    state: LoopState,
    lastMessageRole: string,
    phasePrompt: () => string,
  ): Promise<void> {
    const role = handoffRoleForPhase(state.phase)
    if (!role) return

    if (hasPendingBackgroundWork(state.sessionId)) {
      logger.log(`Loop: ${state.phase} turn ended without a handoff for ${loopName}; skipping the nudge because the session's background work will wake it`)
      return
    }
    if (hasPendingLoopChecksForSession(state.sessionId)) {
      logger.log(`Loop: ${state.phase} turn ended without a handoff for ${loopName}; skipping the nudge because queued loop-check results will wake it`)
      return
    }

    const owner = { sessionId: state.sessionId, phase: state.phase, iteration: state.iteration }
    const stored = handoffNudges.get(loopName)
    const nudges = stored
      && stored.sessionId === owner.sessionId
      && stored.phase === owner.phase
      && stored.iteration === owner.iteration
      ? stored.count
      : 0
    if (nudges >= MAX_HANDOFF_NUDGES) {
      logger.error(`Loop: ${state.phase} turn ended without a handoff after ${nudges} nudges for ${loopName}`)
      if (await deferWhileLoopSessionsBusy(state)) return
      const trans = nextTransition(state, { type: 'handoff-missing' })
      if (trans.kind !== 'terminate') return
      await terminateLoop(loopName, state, trans.reason)
      return
    }

    handoffNudges.set(loopName, { ...owner, count: nudges + 1 })
    const unanswered = lastMessageRole === 'none' || lastMessageRole === 'user'
    const promptText = unanswered ? phasePrompt() : buildHandoffNudgePrompt(role)
    logger.log(`Loop: ${state.phase} turn ended without a handoff for ${loopName}; sending ${unanswered ? 'the full phase prompt' : 'a handoff nudge'} (${nudges + 1}/${MAX_HANDOFF_NUDGES})`)

    await sendLoopTurnPrompt(loopName, state, role, promptText, 'handoff nudge')
  }

  function reportUnappliedPendingHandoff(loopName: string, sessionId: string, expectedRole: LoopHandoffRole): void {
    const pending = loopService.getPendingHandoff(loopName)
    if (!pending || pending.sessionId !== sessionId || pending.role === expectedRole) return
    logger.error(
      `Loop: pending ${pending.role} handoff for session ${sessionId} in ${loopName} does not match the ${expectedRole} phase; leaving it pending`,
    )
  }

  const { detachFromWorkspace, recoverFromMissingWorkspace, ensureWorkspaceForLoop } = createWorkspaceLifecycle({ client, logger, loopService })

  function activateLoopSession(loopName: string, previousSessionId: string | null, newSessionId: string): void {
    clearPromptPending(projectId, loopName, logger)
    clearRetryTimeout(loopName)
    clearHandoffDeferTimer(loopName)
    handoffNudges.delete(loopName)
    if (previousSessionId && previousSessionId !== newSessionId) {
      cancelLoopChecks(projectId, loopName)
    }
    loopService.registerLoopSession(newSessionId, loopName)
    sessionToLoop.set(newSessionId, loopName)
    if (previousSessionId) sessionToLoop.set(previousSessionId, loopName)
    watchdog.stop(loopName)
    watchdog.start(loopName)
  }

  function replaceLoopSession(
    loopName: string,
    update: Parameters<LoopService['replaceSession']>[1],
  ): void {
    const prior = loopService.getActiveState(loopName)
    loopService.replaceSession(loopName, update)
    if (prior && prior.phase !== update.phase) handoffNudges.delete(loopName)
  }

  async function rotateSession(
    loopName: string,
    state: LoopState,
    titleContext?: { iteration?: number; currentSectionIndex?: number },
    options?: { keepPreviousSession?: boolean },
  ): Promise<string> {
    const oldSessionId = state.sessionId
    const sessionDir = state.worktreeDir

    logger.log(
      `Loop: [perm-diag] rotate loop=${loopName} state.worktree=${String(state.worktree)} state.sandbox=${String(state.sandbox)}`
    )

    const ensured = await ensureWorkspaceForLoop(loopName, state, 'during session rotation')
    const permissionRuleset = buildPermissionRulesetForPhase('coding', await resolveLoopPermissionOptionsForLoop(state))

    const createResult = await createLoopSessionWithWorkspace({
      client: client,
      title: formatLoopSessionTitle(state.loopName, {
        iteration: titleContext?.iteration ?? state.iteration ?? 0,
        currentSectionIndex: titleContext?.currentSectionIndex ?? state.currentSectionIndex ?? 0,
        totalSections: state.totalSections ?? 0,
      }),
      directory: sessionDir,
      permission: permissionRuleset,
      workspaceId: ensured.workspaceId ?? state.workspaceId,
      loopName: loopName,
      logPrefix: 'Loop',
      logger,
    })

    if (!createResult) {
      throw new Error('Failed to create new session.')
    }

    const newSessionId = createResult.sessionId

    if (createResult.bindFailed) {
      detachFromWorkspace(loopName, state, 'during session rotation')
    }

    activateLoopSession(loopName, oldSessionId, newSessionId)

    if (!options?.keepPreviousSession) {
      void scheduleSessionDelete({ loopName, sessionId: oldSessionId, directory: sessionDir, context: 'after session rotation', phase: state.phase, state })
    }

    logger.log(`Loop: rotated session ${oldSessionId} → ${newSessionId}`)

    return newSessionId
  }

  async function detectAndHandleAssistantError(
    loopName: string,
    currentState: LoopState,
    assistantError: string | null,
    phase: string,
    errorSignal?: { name?: string; message?: string; statusCode?: number } | null,
  ): Promise<{ assistantErrorDetected: boolean; currentState: LoopState } | null> {
    const limitReason = classifyProviderLimit(errorSignal ?? {})
    if (!assistantError && !limitReason) {
      return { assistantErrorDetected: false, currentState }
    }

    const errorLabel = assistantError ?? limitReason ?? 'provider error'
    logger.error(`Loop: assistant error detected in ${phase} phase: ${errorLabel}`)

    let failedLimitCause: unknown
    if (limitReason) {
      logger.error(`Loop: provider limit detected in ${phase} assistant error for ${loopName}: ${limitReason}`)
      const result = await handleAuditorProviderLimitWithResult(loopName, limitReason)
      if (result.handled) return null
      failedLimitCause = result.error
      logger.error(`Loop: provider limit fallback failed in ${phase} phase for ${loopName}`, failedLimitCause)
    }

    const isModelError = limitReason !== null || /provider|auth|model|api\s*error/i.test(errorLabel)
    if (isModelError) {
      if (await deferWhileLoopSessionsBusy(currentState)) return null
      const freshState = loopService.getActiveState(loopName)
      if (!freshState?.active) return null
      const currentCount = freshState.errorCount ?? 0
      if (currentCount >= MAX_RETRIES) {
        logger.error(`Loop: assistant error budget exhausted (${currentCount}/${MAX_RETRIES}) in ${phase} phase for ${loopName}; stopping immediate retries`, failedLimitCause)
        return null
      }
      const nextErrorCount = loopService.incrementError(loopName)
      if (nextErrorCount >= MAX_RETRIES) {
        logger.error(`Loop: assistant error counted (error ${nextErrorCount}/${MAX_RETRIES}), stopping immediate retries for ${loopName}; leaving recovery to the watchdog`)
        return null
      }
      logger.log(`Loop: assistant error counted (error ${nextErrorCount}/${MAX_RETRIES}), will retry`)
      return { assistantErrorDetected: true, currentState: loopService.getActiveState(loopName) ?? freshState }
    }

    return { assistantErrorDetected: true, currentState }
  }

  async function finishLoop(loopName: string, state: LoopState, reason: TerminationReason): Promise<void> {
    if (reason.kind === 'completed' && await enterPostActionPhase(loopName, state)) {
      return
    }
    await terminateLoop(loopName, state, reason)
  }

  async function nextIterationOrTerminate(
    loopName: string,
    state: LoopState,
    onTerminate?: (reason: TerminationReason) => Promise<void>,
  ): Promise<number | null> {
    const nextIter = (state.iteration ?? 0) + 1
    if ((state.maxIterations ?? 0) > 0 && nextIter > state.maxIterations) {
      logger.log(`Loop: max iterations reached (${nextIter}/${state.maxIterations}), terminating`)
      const trans = nextTransition(state, { type: 'iteration-cap' })
      if (trans.kind === 'terminate') {
        if (onTerminate) await onTerminate(trans.reason)
        else await terminateLoop(loopName, state, trans.reason)
      }
      return null
    }
    return nextIter
  }

  async function enterPostActionPhase(loopName: string, currentState: LoopState): Promise<boolean> {
    if (currentState.phase === 'post_action') return false
    const cfg = resolvePostActionConfig(getConfig())
    if (!cfg.enabled) return false
    if (!currentState.worktreeDir) return false

    const ensured = await ensureWorkspaceForLoop(loopName, currentState, 'before post-action creation')
    const permission = buildPermissionRulesetForPhase('post_action', await resolveLoopPermissionOptionsForLoop(currentState))
    const created = await createLoopSessionWithWorkspace({
      client,
      title: formatPostActionSessionTitle(loopName),
      directory: currentState.worktreeDir,
      permission,
      workspaceId: ensured.workspaceId ?? currentState.workspaceId,
      loopName,
      logPrefix: `loop ${loopName} post-action`,
      logger,
    })
    if (!created) {
      logger.error(`Loop: post-action session creation failed for ${loopName}, completing without action`)
      return false
    }

    loopService.registerLoopSession(created.sessionId, loopName)
    sessionToLoop.set(created.sessionId, loopName)

    const prompt = loopService.buildPostActionPrompt(currentState, { skill: cfg.skill, prompt: cfg.prompt })
    loopService.setPhaseAndResetError(loopName, 'post_action')
    sessionToLoop.set(currentState.sessionId, loopName)
    replaceLoopSession(loopName, { newSessionId: created.sessionId, phase: 'post_action' })

    loopService.recordTransition(loopName, {
      eventType: 'auditor-handoff',
      transitionKind: 'phase',
      fromPhase: currentState.phase,
      toPhase: 'post_action',
      iteration: currentState.iteration ?? 0,
      sectionIndex: transitionSectionIndex(currentState),
    })

    void scheduleSessionDelete({ loopName, sessionId: currentState.sessionId, directory: currentState.worktreeDir, context: 'after post-action creation', phase: currentState.phase, state: currentState })

    const { error } = await sendPostActionPrompt(loopName, created.sessionId, prompt)
    if (error) {
      const targetState = loopService.getActiveState(loopName) ?? currentState
      logger.error(`Loop: failed to send post-action prompt for ${loopName}, completing without action`, error)
      await terminateLoop(loopName, targetState, { kind: 'completed' })
      return true
    }
    watchdog.recordActivity(loopName, 'post-action-prompt-sent')
    return true
  }

  function sendPostActionPrompt(loopName: string, sessionId: string, promptText: string) {
    const state = loopService.getActiveState(loopName)
    const cfg = resolvePostActionConfig(getConfig(), state)
    const auditorChoice = resolveLoopAuditorChoice(getConfig(), loopService, loopName)
    const configuredModel = cfg.model ? parseModelString(cfg.model) : undefined
    return sendPromptWithFallback({
      loopName,
      sessionId,
      promptText,
      agent: resolveLoopPostActionAgent(getConfig(), state),
      role: 'code',
      model: configuredModel ?? auditorChoice.model,
      fallbackModel: configuredModel ? auditorChoice.model : undefined,
      variant: configuredModel ? cfg.variant : auditorChoice.variant,
      fallbackVariant: configuredModel ? auditorChoice.variant : undefined,
    })
  }

  function bumpDirtyAuditRecurrence(loopName: string, bugFindings: ReviewFindingRow[]): void {
    loopService.bumpFindingRecurrence(loopName, bugFindings)
  }

  function resetErrorCountIfNeeded(loopName: string, currentState: LoopState, assistantErrorDetected: boolean, phase: string): LoopState {
    if (!assistantErrorDetected && currentState.errorCount && currentState.errorCount > 0) {
      loopService.resetError(loopName)
      logger.log(`Loop: resetting error count after successful retry in ${phase} phase`)
      return loopService.getActiveState(loopName)!
    }
    return currentState
  }

  async function launchLeadSession(
    loopName: string,
    fromState: LoopState,
    updates: { iteration: number; currentSectionIndex: number; auditCount?: number; lastAuditResult?: string },
    buildPrompt: (state: LoopState) => string,
    errorContext: string,
    transition?: TransitionLogEntry,
  ): Promise<void> {
    let activeSessionId = fromState.sessionId
    try {
      activeSessionId = await rotateSession(loopName, fromState, {
        iteration: updates.iteration,
        currentSectionIndex: updates.currentSectionIndex,
      })
    } catch (err) {
      logger.error(`Loop: session rotation failed, continuing with existing session`, err)
    }

    replaceLoopSession(loopName, {
      newSessionId: activeSessionId,
      phase: 'coding',
      iteration: updates.iteration,
      resetError: fromState.errorCount > 0,
      auditCount: updates.auditCount,
      lastAuditResult: updates.lastAuditResult ?? null,
    })

    if (transition) {
      recordTransitionEntry(loopName, fromState, transition)
    }

    logger.log(`Loop iteration ${updates.iteration} for session ${activeSessionId}`)

    const freshState = loopService.getActiveState(loopName) ?? {
      ...fromState,
      phase: 'coding' as const,
      iteration: updates.iteration,
      currentSectionIndex: updates.currentSectionIndex,
    }
    const choice = resolveLoopAuditorChoice(getConfig(), loopService, loopName, logger)
    const { sent, usedModel } = await sendPromptWithRetryRecovery({
      loopName,
      sessionId: activeSessionId,
      promptText: buildPrompt(freshState),
      agent: resolveLoopExecutionAgent(getConfig(), freshState),
      role: 'auditor',
      model: choice.model,
      variant: choice.variant,
      errorContext,
      sendErrorContext: `failed to send continuation prompt ${errorContext}`,
      errorState: fromState,
      activityTag: 'phase-activity',
    })
    if (!sent) return
    if (usedModel) {
      logger.log(`${errorContext} using model: ${usedModel.providerID}/${usedModel.modelID}`)
    } else {
      logger.log(`${errorContext} using default model (fallback)`)
    }
  }

  function buildPhasePromptForCurrentState(state: LoopState): string {
    if (state.phase === 'coding') return loopService.buildLeadPrompt(state)
    if (state.phase === 'auditing') return loopService.buildReviewPrompt(state)
    const cfg = resolvePostActionConfig(getConfig())
    return loopService.buildPostActionPrompt(state, { skill: cfg.skill, prompt: cfg.prompt })
  }

  async function scheduleSessionDelete(input: {
    loopName: string
    sessionId: string
    directory: string
    context: string
    phase?: LoopState['phase']
    state?: LoopState
  }): Promise<void> {
    const { loopName, sessionId, directory, context, phase, state } = input
    const queue = loopRetainedSessions.get(loopName) ?? []
    
    if (queue.some(entry => entry.sessionId === sessionId)) return
    
    const role = usageRoleForPhase(phase)
    const fallbackModel = phase && state ? getFallbackModelForSession(state, phase) : undefined
    
    queue.push({ sessionId, role, fallbackModel, directory })
    loopRetainedSessions.set(loopName, queue)
    logger.debug(`Loop: queued session ${sessionId} for retention (loop=${loopName}, context=${context}, queue=${queue.length})`)

    while (queue.length > SESSION_RETENTION) {
      const oldest = queue.shift()!
      logger.log(`Loop: trimming session ${oldest.sessionId} (loop=${loopName}, retention=${SESSION_RETENTION})`)
      
      await captureLoopSessionUsage({
        loopName,
        sessionId: oldest.sessionId,
        directory: oldest.directory,
        role: oldest.role,
        fallbackModel: oldest.fallbackModel,
      })
      
      void deleteSessionBestEffort(
        client,
        { sessionID: oldest.sessionId, directory: oldest.directory },
        logger,
        `Loop: failed to delete trimmed session ${oldest.sessionId} (loop=${loopName})`,
      )
    }
  }

  async function terminateLoop(loopName: string, state: LoopState, reason: TerminationReason, summary?: string): Promise<void> {
    if (terminatingLoops.has(loopName)) {
      logger.debug(`Loop: terminateLoop called for already-terminating loop ${loopName}, skipping`)
      return
    }
    terminatingLoops.add(loopName)

    try {
    const current = loopService.getAnyState(loopName)
    if (!current || (current.status !== 'running' && current.status !== 'paused')) {
      logger.debug(`Loop: terminateLoop called for already-terminated loop ${loopName}, skipping`)
      return
    }
    state = current

    const sessionId = state.sessionId
    watchdog.stop(loopName)
    loopRegistry.remove(projectId, loopName)

    clearRetryTimeout(loopName)
    clearProviderRefusalStateForLoop(loopName)
    pendingReviewStarts.delete(loopName)
    cancelLoopChecks(projectId, loopName)

    clearHandoffDeferTimer(loopName)
    handoffNudges.delete(loopName)
    loopService.discardPendingHandoff(loopName)
    coalescedLimitSessions.delete(loopName)
    clearPromptPending(projectId, loopName, logger)
    clearPromptInFlight(projectId, loopName)
    clearStartInFlightForGeneration(projectId, loopName, state.startedAt)

    const retained = loopRetainedSessions.get(loopName)
    if (retained) {
      for (const entry of retained) {
        if (entry.sessionId === sessionId) continue
        await captureLoopSessionUsage({
          loopName,
          sessionId: entry.sessionId,
          directory: entry.directory,
          role: entry.role,
          fallbackModel: entry.fallbackModel,
        }).catch((cause: unknown) => {
          logger.error(`Loop: failed to capture usage for retained session ${entry.sessionId} on terminate (loop=${loopName})`, cause)
        })
        void deleteSessionBestEffort(
          client,
          { sessionID: entry.sessionId, directory: entry.directory },
          logger,
          `Loop: failed to delete retained session ${entry.sessionId} on terminate (loop=${loopName})`,
        )
      }
      loopRetainedSessions.delete(loopName)
    }

    let busyChildSessions: string[] = []
    try {
      busyChildSessions = await findBusyChildSessions(state)
    } catch (err) {
      logger.log(`Loop: could not list child sessions while terminating ${loopName}: ${err instanceof Error ? err.message : String(err)}`)
    }

    for (const [sid, ln] of sessionToLoop) {
      if (ln === loopName) {
        sessionToLoop.delete(sid)
        internalFallbackAborts.delete(sid)
        pauseAborts.delete(sid)
      }
    }
    internalFallbackAborts.delete(sessionId)
    pauseAborts.delete(sessionId)
    sessionToLoop.delete(sessionId)

    const fallbackModel = getFallbackModelForSession(state, state.phase)
    const role = usageRoleForPhase(state.phase)
    await captureLoopSessionUsage({
      loopName,
      sessionId: state.sessionId,
      directory: state.worktreeDir,
      role,
      fallbackModel,
    })

    const now = Date.now()
    loopService.terminate(loopName, {
      status: terminationStatusFor(reason),
      reason: terminationReasonToString(reason),
      completedAt: now,
      summary,
    })

    loopService.recordTerminalTransition(loopName, {
      reason,
      fromPhase: state.phase,
      iteration: state.iteration ?? 0,
      sectionIndex: transitionSectionIndex(state),
    })

    try {
      await abortLoopSessionTree(state, busyChildSessions)
    } catch {
    }

    logger.log(`Loop terminated: reason="${terminationReasonToString(reason)}", loop="${state.loopName}", iteration=${state.iteration}`)

    logger.debug(`Loop: terminateLoop reason=${terminationReasonToString(reason)} worktree=${!!state.worktree} logEligible=${reason.kind === 'completed' && !!state.worktree}`)

    try {
      if (onTerminated) {
        await onTerminated(state, reason)
      }
    } finally {
      notify?.('settled', loopName, { projectDir: state.projectDir, worktreeDir: state.worktreeDir })
    }
    } finally {
      terminatingLoops.delete(loopName)
    }
  }

  async function abortForInternalResend(loopName: string, sessionId: string): Promise<void> {
    loopService.discardPendingHandoff(loopName)
    try {
      await client.session.abort({ sessionID: sessionId })
      internalFallbackAborts.set(sessionId, (internalFallbackAborts.get(sessionId) ?? 0) + 1)
    } catch {
    }
    await new Promise((r) => setTimeout(r, AUDITOR_FALLBACK_SETTLE_MS))

    clearPromptPending(projectId, loopName, logger)
    clearPromptInFlight(projectId, loopName)
  }

  async function resendPromptWithModel(loopName: string, state: LoopState): Promise<{ error?: unknown }> {
    await abortForInternalResend(loopName, state.sessionId)

    const phasePrompt = state.phase === 'coding' ? loopService.buildLeadPrompt(state) : loopService.buildReviewPrompt(state)
    const promptText = buildModelSwitchPrompt(phasePrompt)
    const choice = resolveLoopAuditorChoice(getConfig(), loopService, loopName, logger)
    const { error } = await sendPromptWithFallback({
      loopName,
      sessionId: state.sessionId,
      promptText,
      agent: state.phase === 'coding' ? resolveLoopExecutionAgent(getConfig(), state) : resolveLoopAuditorAgent(getConfig(), state),
      role: 'auditor',
      model: choice.model,
      variant: choice.variant,
    })
    if (!error) {
      watchdog.recordActivity(loopName, 'model-fallback')
    }
    return { error }
  }

  type AuditorFallbackOutcome =
    | { kind: 'advanced' }
    | { kind: 'concurrent' }
    | { kind: 'exhausted' }
    | { kind: 'failed'; error: unknown }

  type ProviderLimitResult =
    | { handled: true }
    | { handled: false; error: unknown }

  async function advanceAuditorFallback(
    loopName: string,
    state: LoopState,
    reason: string,
  ): Promise<AuditorFallbackOutcome> {
    const chain = buildAuditorModelChain(getConfig(), state)
    let from = state.auditorFallbackIndex ?? 0
    let current: LoopState = state
    const refusalState = getProviderRefusalState(loopName, 'auditor')
    const initialKey = modelKey(chain[Math.min(Math.max(from, 0), chain.length - 1)]?.model)
    if (initialKey) refusalState.refused.add(initialKey)
    while (true) {
      const next = nextAuditorFallbackIndex(chain, from)
      if (next === null) {
        logger.error(`Loop: model fallback chain exhausted for ${loopName} (${reason})`)
        return { kind: 'exhausted' }
      }

      const committed = loopService.advanceAuditorFallbackIndex(loopName, from, next)
      if (committed === null) {
        logger.log(`Loop: model fallback already advanced for ${loopName}, skipping re-dispatch`)
        return { kind: 'concurrent' }
      }

      coalescedLimitSessions.set(loopName, state.sessionId)

      current = { ...current, auditorFallbackIndex: committed }
      if (!current.active || !usesAuditorModel(current.phase)) return { kind: 'concurrent' }

      logger.log(`Loop: model fallback for ${loopName} (${reason}) → fallback #${committed}`)

      const choice = chain[Math.min(Math.max(committed, 0), chain.length - 1)]
      const { error } = await resendPromptWithModel(loopName, current)
      if (!error) return { kind: 'advanced' }
      if (error instanceof ConcurrentPromptError) return { kind: 'concurrent' }

      if (classifyProviderLimit(extractErrorSignal(error)) !== null) {
        const failedKey = modelKey(choice?.model)
        if (failedKey) refusalState.refused.add(failedKey)
        const rechecked = loopService.getActiveState(loopName)
        if (!rechecked?.active) return { kind: 'concurrent' }
        current = rechecked
        from = next
        continue
      }

      logger.error(`Loop: model fallback re-dispatch failed for ${loopName}`, error)
      return { kind: 'failed', error }
    }
  }

  function buildProviderResendRetryFn(loopName: string): () => Promise<void> {
    return async () => {
      const current = loopService.getActiveState(loopName)
      if (!current?.active || !usesAuditorModel(current.phase)) return
      const { error } = await resendPromptWithModel(loopName, current)
      if (error) throw error
    }
  }

  function scheduleAuditorFallbackFromStart(loopName: string, state: LoopState, limitReason: string): void {
    const fromIndex = state.auditorFallbackIndex ?? 0
    if (fromIndex !== 0) {
      const committed = loopService.advanceAuditorFallbackIndex(loopName, fromIndex, 0)
      if (committed === null) {
        logger.log(`Loop: auditor fallback index for ${loopName} moved before wrap; resending on the current choice`)
      }
    }
    const delayMs = takeProviderWaitDelay(loopName, 'auditor')
    clearRetryTimeout(loopName)
    providerWaitLoops.add(loopName)
    watchdog.recordActivity(loopName, 'provider-limit-wait')
    const timeout = setTimeout(() => {
      retryTimeouts.delete(loopName)
      void withStateLock(loopName, async () => {
        let fresh: LoopState | null = null
        try {
          fresh = loopService.getActiveState(loopName)
          if (!fresh?.active || !usesAuditorModel(fresh.phase)) {
            providerWaitLoops.delete(loopName)
            return
          }
          logger.log(`Loop: resending ${fresh.phase} prompt for ${loopName} from the first model after ${delayMs}ms provider wait`)
          const { error } = await resendPromptWithModel(loopName, fresh)
          providerWaitLoops.delete(loopName)
          if (!error) return
          if (error instanceof ConcurrentPromptError) return
          await handlePromptError(loopName, fresh, 'provider wait resend', error, buildProviderResendRetryFn(loopName))
        } catch (err) {
          providerWaitLoops.delete(loopName)
          if (fresh?.active) {
            await handlePromptError(loopName, fresh, 'provider wait resend', err, buildProviderResendRetryFn(loopName))
          } else {
            logger.error(`Loop: provider wait resend failed for ${loopName}`, err)
          }
        }
      }).catch((err) => {
        providerWaitLoops.delete(loopName)
        logger.error(`Loop: provider wait resend failed for ${loopName}`, err)
      })
    }, delayMs)
    retryTimeouts.set(loopName, timeout)
    logger.log(`Loop: auditor fallback chain exhausted for ${loopName} (${limitReason}), waiting ${delayMs}ms before retrying from model #0`)
  }

  async function handleAuditorProviderLimitWithResult(
    loopName: string,
    limitReason: string,
    opts?: { eventSessionId?: string; eventType?: 'status' | 'error' },
  ): Promise<ProviderLimitResult> {
    const state = loopService.getActiveState(loopName)
    if (!state?.active || !usesAuditorModel(state.phase)) return { handled: false, error: new Error(limitReason) }
    if (opts?.eventSessionId && opts.eventSessionId !== state.sessionId) return { handled: false, error: new Error(limitReason) }
    if (providerWaitLoops.has(loopName)) {
      logger.log(`Loop: provider wait already pending for ${loopName} (${limitReason}), keeping it`)
      return { handled: true }
    }

    if (opts?.eventType === 'error' || opts?.eventType === 'status') {
      if (coalescedLimitSessions.get(loopName) === state.sessionId) {
        logger.log(`Loop: coalescing duplicate auditor provider limit for ${loopName} (${limitReason})`)
        return { handled: true }
      }
    }

    const outcome = await advanceAuditorFallback(loopName, state, limitReason)
    if (outcome.kind === 'exhausted') {
      const fresh = loopService.getActiveState(loopName) ?? state
      scheduleAuditorFallbackFromStart(loopName, fresh, limitReason)
      return { handled: true }
    }
    if (outcome.kind === 'failed') return { handled: false, error: outcome.error }
    return { handled: true }
  }

  async function handleAuditorProviderLimit(
    loopName: string,
    limitReason: string,
    opts?: { eventSessionId?: string; eventType?: 'status' | 'error' },
  ): Promise<boolean> {
    const result = await handleAuditorProviderLimitWithResult(loopName, limitReason, opts)
    return result.handled
  }

  async function handlePromptFailure(
    loopName: string,
    currentState: LoopState,
    context: string,
    cause: unknown,
    retryFn: (() => Promise<void>) | undefined,
    handleProviderLimit: boolean,
  ): Promise<void> {
    if (cause instanceof ConcurrentPromptError) {
      logger.log(`Loop: ${context} — rejected as concurrent prompt (prior guard active), skipping retry`)
      return
    }

    let failureContext = context
    let failureCause: unknown = cause
    if (handleProviderLimit) {
      const signal = extractErrorSignal(cause)
      const limitReason = classifyProviderLimit(signal)
      if (limitReason) {
        const result = await handleAuditorProviderLimitWithResult(loopName, limitReason)
        if (result.handled) return
        failureCause = result.error
        failureContext = `${context} — provider limit fallback failed`
        logger.error(`Loop: ${failureContext} for ${loopName}`, failureCause)
      }
    }

    if (await deferWhileLoopSessionsBusy(currentState)) return
    const freshState = loopService.getActiveState(loopName)
    if (!freshState?.active) return
    const currentCount = freshState.errorCount ?? 0
    if (currentCount >= MAX_RETRIES) {
      logger.error(`Loop: ${failureContext} (${currentCount}/${MAX_RETRIES}), stopping immediate retries for ${loopName}; leaving recovery to the watchdog`, failureCause)
      return
    }
    const nextErrorCount = loopService.incrementError(loopName)
    if (nextErrorCount < MAX_RETRIES) {
      logger.error(`Loop: ${failureContext} (attempt ${nextErrorCount}/${MAX_RETRIES}), will retry`, failureCause)
      if (retryFn) {
        clearRetryTimeout(loopName)
        const retryTimeout = setTimeout(() => {
          void withStateLock(loopName, async () => {
            const retryState = loopService.getActiveState(loopName)
            if (!retryState?.active) {
              logger.log(`Loop: loop cancelled, skipping retry`)
              retryTimeouts.delete(loopName)
              return
            }
            try {
              await retryFn()
            } catch (retryErr) {
              await handlePromptError(loopName, retryState, context, retryErr, retryFn)
            }
          })
        }, 2000)
        retryTimeouts.set(loopName, retryTimeout)
      }
    } else {
      logger.error(`Loop: ${failureContext} (${nextErrorCount}/${MAX_RETRIES}), stopping immediate retries for ${loopName}; leaving recovery to the watchdog`, failureCause)
    }
  }

  async function handlePromptError(loopName: string, _state: LoopState, context: string, cause: unknown, retryFn?: () => Promise<void>): Promise<void> {
    if (cause instanceof ConcurrentPromptError) {
      logger.log(`Loop: ${context} — rejected as concurrent prompt (prior guard active), skipping retry`)
      return
    }

    const currentState = loopService.getActiveState(loopName)
    if (!currentState?.active) {
      logger.log(`Loop: loop ${loopName} already terminated, ignoring error: ${context}`)
      return
    }

    await handlePromptFailure(loopName, currentState, context, cause, retryFn, true)
  }

  interface PromptRetryOptions {
    loopName: string
    sessionId: string
    agent: string
    role?: 'code' | 'auditor'
    errorContext: string
    isRetryValid?: (fresh: LoopState) => boolean
    send?: (fresh: LoopState) => Promise<void>
    promptText?: string
  }

  function buildPromptRetryFn(opts: PromptRetryOptions): () => Promise<void> {
    const defaultSend = async (freshState: LoopState): Promise<void> => {
      try {
        const params: SessionPromptAsyncParams = {
          sessionID: opts.sessionId,
          directory: freshState.worktreeDir,
          agent: opts.agent,
          parts: [{ type: 'text', text: opts.promptText ?? '' }],
        }
        if (freshState.workspaceId) params.workspace = freshState.workspaceId
        await client.session.promptAsync(params)
      } catch (err) {
        await handlePromptError(opts.loopName, freshState, `retry failed ${opts.errorContext}`, err)
      }
    }
    const send = opts.send ?? defaultSend
    return async () => {
      const freshState = loopService.getActiveState(opts.loopName)
      if (!freshState?.active || (opts.isRetryValid && !opts.isRetryValid(freshState))) throw new Error('loop_cancelled')
      try {
        await withInFlightGuard(projectId, opts.loopName, opts.sessionId, opts.agent, logger, () => send(freshState))
      } catch (err) {
        if (err instanceof ConcurrentPromptError) {
          logger.log(`Loop: ${opts.errorContext} — retry rejected as concurrent prompt (prior guard active), skipping`)
          return
        }
        throw err
      }
    }
  }

  interface SendPromptWithRetryRecoveryOptions extends PromptRetryOptions {
    promptText: string
    model?: Parameters<typeof sendPromptWithFallback>[0]['model']
    fallbackModel?: Parameters<typeof sendPromptWithFallback>[0]['fallbackModel']
    variant?: string
    fallbackVariant?: string
    errorState: LoopState
    sendErrorContext?: string
    activityTag?: string
    onSendError?: () => void
  }

  async function sendPromptWithRetryRecovery(
    opts: SendPromptWithRetryRecoveryOptions,
  ): Promise<{ sent: boolean; usedModel?: Awaited<ReturnType<typeof sendPromptWithFallback>>['usedModel'] }> {
    const { error, usedModel } = await sendPromptWithFallback({
      loopName: opts.loopName,
      sessionId: opts.sessionId,
      promptText: opts.promptText,
      agent: opts.agent,
      role: opts.role,
      model: opts.model,
      fallbackModel: opts.fallbackModel,
      variant: opts.variant,
      fallbackVariant: opts.fallbackVariant,
    })
    if (error) {
      opts.onSendError?.()
      const context = opts.sendErrorContext ?? `failed to send ${opts.errorContext}`
      logger.error(`Loop: ${context} for ${opts.loopName}`, error)
      await handlePromptError(opts.loopName, opts.errorState, context, error, buildPromptRetryFn(opts))
      return { sent: false }
    }
    if (opts.activityTag) watchdog.recordActivity(opts.loopName, opts.activityTag)
    return { sent: true, usedModel }
  }

  async function recoverWatchdogStall(
    loopName: string,
    _state: LoopState,
    context: LoopWatchdogRecoveryContext,
  ): Promise<void> {
    await withStateLock(loopName, async () => {
      const freshState = loopService.getActiveState(loopName)
      if (!freshState?.active) return
      if ((freshState.errorCount ?? 0) > 0) {
        loopService.resetError(loopName)
        logger.log(`Loop: reset error budget before watchdog recovery for ${loopName}`)
      }

      try {
        await phaseRunners[freshState.phase](loopName, freshState)
      } catch (err) {
        await handlePromptError(loopName, freshState, `watchdog recovery in ${freshState.phase} phase (${context.reason})`, err)
      }
    })
  }

  async function nudgeStuckSession(
    loopName: string,
    _state: LoopState,
    context: LoopWatchdogRecoveryContext,
  ): Promise<void> {
    await withStateLock(loopName, async () => {
      const fresh = loopService.getActiveState(loopName)
      if (!fresh?.active) return

      logger.error(`Loop: nudging wedged session ${fresh.sessionId} for ${loopName} (phase=${fresh.phase}, busy=${context.elapsedMs}ms, stall #${context.stallCount})`)

      try {
        await abortForInternalResend(loopName, fresh.sessionId)

        const cfg = getConfig()
        if (fresh.phase === 'post_action') {
          const postCfg = resolvePostActionConfig(cfg, fresh)
          const auditorChoice = resolveLoopAuditorChoice(cfg, loopService, loopName, logger)
          const configuredModel = postCfg.model ? parseModelString(postCfg.model) : undefined
          await sendPromptWithRetryRecovery({
            loopName,
            sessionId: fresh.sessionId,
            promptText: 'Continue where you left off.',
            agent: postCfg.agent,
            role: 'code',
            model: configuredModel ?? auditorChoice.model,
            fallbackModel: configuredModel ? auditorChoice.model : undefined,
            variant: configuredModel ? postCfg.variant : auditorChoice.variant,
            fallbackVariant: configuredModel ? auditorChoice.variant : undefined,
            errorContext: 'busy-stall continue nudge',
            errorState: fresh,
          })
        } else {
          const choice = resolveLoopAuditorChoice(cfg, loopService, loopName, logger)
          await sendPromptWithRetryRecovery({
            loopName,
            sessionId: fresh.sessionId,
            promptText: 'Continue where you left off.',
            agent: fresh.phase === 'auditing' ? resolveLoopAuditorAgent(cfg, fresh) : resolveLoopExecutionAgent(cfg, fresh),
            role: 'auditor',
            model: choice.model,
            variant: choice.variant,
            errorContext: 'busy-stall continue nudge',
            errorState: fresh,
          })
        }
      } catch (err) {
        await handlePromptError(loopName, fresh, 'busy-stall continue nudge', err)
      }
    })
  }

  const getCombinedPendingBackgroundWork = (sessionId: string): PendingBackgroundWork | null => {
    const idleBackground = getPendingBackgroundWork(sessionId)
    const checkBackground = getPendingLoopCheckBackgroundWork(sessionId)
    if (!idleBackground) return checkBackground
    if (!checkBackground) return idleBackground
    return {
      recordedAt: Math.max(idleBackground.recordedAt, checkBackground.recordedAt),
      jobs: [...idleBackground.jobs, ...checkBackground.jobs],
    }
  }

  async function nudgeBackground(
    loopName: string,
    _state: LoopState,
    context: LoopWatchdogRecoveryContext,
  ): Promise<void> {
    await withStateLock(loopName, async () => {
      const fresh = loopService.getActiveState(loopName)
      if (!fresh?.active) return
      const pending = getCombinedPendingBackgroundWork(fresh.sessionId)
      if (!pending) return
      const role = handoffRoleForPhase(fresh.phase)
      if (!role) return

      logger.error(`Loop: background work for ${loopName} showed no progress for ${context.elapsedMs}ms (stall #${context.stallCount}); prompting session ${fresh.sessionId}`)

      try {
        await sendLoopTurnPrompt(
          loopName,
          fresh,
          role,
          buildBackgroundStallPrompt(role, pending.jobs, context.elapsedMs),
          'background-stall nudge',
        )
      } catch (err) {
        await handlePromptError(loopName, fresh, 'background-stall nudge', err)
      }
    })
  }

  async function tryTerminateLoop(loopName: string, _state: LoopState, reason: TerminationReason): Promise<void> {
    await withStateLock(loopName, async () => {
      const fresh = loopService.getActiveState(loopName)
      if (!fresh?.active) return
      await terminateLoop(loopName, fresh, reason)
    })
  }

  const watchdog = createLoopWatchdog({
    loopService,
    client,
    logger,
    recover: recoverWatchdogStall,
    nudge: nudgeStuckSession,
    nudgeBackground,
    terminate: tryTerminateLoop,
    isProviderWaitPending: (loopName: string) => providerWaitLoops.has(loopName),
    resolveSessionLoopName,
    isPromptQueued,
    getPendingBackgroundWork: getCombinedPendingBackgroundWork,
    getActiveToolCalls,
  })

  const codeGraphSnapshotter = createCodeGraphSnapshotter({ logger })

  const pendingCodeGraphSnapshots = processShared(PENDING_CODE_GRAPH_SNAPSHOTS_SHARED_KEY, () => new Map())

  function codeGraphTransitionToken(state: LoopState): string {
    return `${state.sessionId}|${state.phase}|${state.iteration ?? 0}|${state.currentSectionIndex ?? 0}`
  }

  function isAwaitingCodeGraphSnapshot(state: LoopState): boolean {
    return pendingCodeGraphSnapshots.get(stateLockKey(state.loopName)) === codeGraphTransitionToken(state)
  }

  async function writtenCodeGraphReport(target: CodeGraphTarget, relPath: string, text: string | null): Promise<string | null> {
    if (!text) return null
    return (await codeGraphSnapshotter.writeReport(target, relPath, text)) ? text : null
  }

  interface CodeGraphSnapshotPlan {
    compute(): Promise<string | null>
    record(text: string): void
  }

  function planSectionCodeGraph(state: LoopState): CodeGraphSnapshotPlan | null {
    if (state.totalSections <= 0) return null
    const index = state.currentSectionIndex
    const section = loopService.getSectionPlan(state, index)
    if (!section || section.codeGraph) return null
    const target = resolveLoopCodeGraphTarget(deps.sandboxManager, state, getConfig())
    if (!target) return null
    return {
      compute: async () => {
        const text = await codeGraphSnapshotter.snapshotFiles(target, {
          title: `section ${index + 1}: ${section.title}`,
          files: extractSectionFiles(section.content),
        })
        return writtenCodeGraphReport(target, sectionCodeGraphReportPath(index), text)
      },
      record: (text) => loopService.recordSectionCodeGraph(state, index, text),
    }
  }

  function planAttemptCodeGraph(state: LoopState): CodeGraphSnapshotPlan | null {
    const attempt = loopService.getLatestAttempt(state)
    if (!attempt?.snapshotCommit || attempt.codeGraph) return null
    const snapshotCommit = attempt.snapshotCommit
    const target = resolveLoopCodeGraphTarget(deps.sandboxManager, state, getConfig())
    if (!target) return null
    return {
      compute: async () => {
        const from = attempt.previousCommit ?? `${snapshotCommit}^`
        const changedRanges = await listSnapshotChangedRanges(state.worktreeDir, from, snapshotCommit, logger)
        const files = Object.keys(changedRanges)
        if (files.length === 0) return null
        const text = await codeGraphSnapshotter.snapshotFiles(target, {
          title: `audit attempt ${attempt.attemptNumber} (${attempt.scope})`,
          files,
          changedRanges,
        })
        return writtenCodeGraphReport(target, attemptCodeGraphReportPath(attempt), text)
      },
      record: (text) => loopService.recordAttemptCodeGraph(state, attempt, text),
    }
  }

  function planCodeGraphSnapshot(loopName: string, plan: () => CodeGraphSnapshotPlan | null): CodeGraphSnapshotPlan | null {
    try {
      return plan()
    } catch (err) {
      logger.error(`[code-graph] snapshot planning failed for ${loopName}`, err)
      return null
    }
  }

  async function computeCodeGraphSnapshot(loopName: string, plan: CodeGraphSnapshotPlan): Promise<string | null> {
    const heartbeat = setInterval(
      () => watchdog.recordActivity(loopName, 'code-graph-snapshot'),
      CODE_GRAPH_HEARTBEAT_MS,
    )
    try {
      return await plan.compute()
    } catch (err) {
      logger.error(`[code-graph] snapshot failed for ${loopName}`, err)
      return null
    } finally {
      clearInterval(heartbeat)
      watchdog.recordActivity(loopName, 'code-graph-snapshot')
    }
  }

  function recordCodeGraphSnapshot(loopName: string, plan: CodeGraphSnapshotPlan, text: string | null): void {
    if (!text) return
    try {
      plan.record(text)
    } catch (err) {
      logger.error(`[code-graph] storing the snapshot failed for ${loopName}`, err)
    }
  }

  async function snapshotSectionCodeGraph(state: LoopState): Promise<void> {
    const active = loopService.getActiveState(state.loopName)
    if (active && active.sessionId !== state.sessionId) return
    const plan = planCodeGraphSnapshot(state.loopName, () => planSectionCodeGraph(state))
    if (!plan) return
    recordCodeGraphSnapshot(state.loopName, plan, await computeCodeGraphSnapshot(state.loopName, plan))
  }

  function holdUntilFirstPrompt(state: LoopState): () => void {
    const key = stateLockKey(state.loopName)
    const token = codeGraphTransitionToken(state)
    pendingCodeGraphSnapshots.set(key, token)
    return () => {
      if (pendingCodeGraphSnapshots.get(key) === token) pendingCodeGraphSnapshots.delete(key)
    }
  }

  async function continueAfterCodeGraphSnapshot(
    loopName: string,
    expected: LoopState,
    plan: CodeGraphSnapshotPlan | null,
    resume: (state: LoopState) => Promise<void>,
  ): Promise<void> {
    if (!plan) {
      await resume(expected)
      return
    }
    const key = stateLockKey(loopName)
    const token = codeGraphTransitionToken(expected)
    pendingCodeGraphSnapshots.set(key, token)
    const clearPending = (): void => {
      if (pendingCodeGraphSnapshots.get(key) === token) pendingCodeGraphSnapshots.delete(key)
    }
    void (async () => {
      const text = await computeCodeGraphSnapshot(loopName, plan)
      await withStateLock(loopName, async () => {
        clearPending()
        const fresh = loopService.getActiveState(loopName)
        if (!fresh?.active || codeGraphTransitionToken(fresh) !== token) {
          logger.log(`[code-graph] ${loopName} moved on during the snapshot; dropping the deferred transition`)
          return
        }
        recordCodeGraphSnapshot(loopName, plan, text)
        try {
          await resume(fresh)
        } catch (err) {
          const current = loopService.getActiveState(loopName) ?? fresh
          await handlePromptError(loopName, current, `unhandled error resuming ${current.phase} after a code-graph snapshot`, err)
        }
      })
    })()
      .catch((err) => logger.error(`[code-graph] deferred transition failed for ${loopName}`, err))
      .finally(clearPending)
  }

  async function dispatchAuditPrompt(
    loopName: string,
    state: LoopState,
    sessionId: string,
    buildPrompt: (state: LoopState) => string,
    auditorChoice: { model?: { providerID: string; modelID: string }; variant?: string },
    activityTag: string,
  ): Promise<void> {
    let currentState = state
    const { error: auditPromptErr, usedModel: actualAuditorModel } = await sendPromptWithFallback({
      loopName,
      sessionId,
      promptText: buildPrompt(currentState),
      agent: resolveLoopAuditorAgent(getConfig(), currentState),
      role: 'auditor',
      model: auditorChoice.model,
      variant: auditorChoice.variant,
    })

    if (auditPromptErr) {
      let effectiveErr: unknown = auditPromptErr
      if (isWorkspaceNotFoundError(auditPromptErr) && currentState.workspaceId) {
        const recovered = await recoverFromMissingWorkspace(loopName, currentState, sessionId, 'during audit prompt recovery')
        currentState = loopService.getActiveState(loopName) ?? currentState
        if (recovered.recovered || !currentState.workspaceId) {
          const retryChoice = resolveLoopAuditorChoice(getConfig(), loopService, loopName)
          const retryResult = await promptAuditSession(client, {
            sessionId,
            worktreeDir: currentState.worktreeDir,
            workspaceId: currentState.workspaceId,
            prompt: buildPrompt(currentState),
            auditorModel: retryChoice.model,
            auditorVariant: retryChoice.variant,
            agent: resolveLoopAuditorAgent(getConfig(), currentState),
          })
          if (retryResult.ok) {
            logger.log(`Loop: recovered audit prompt after workspace re-bind for ${loopName}`)
            watchdog.recordActivity(loopName, 'audit-recover')
            return
          }
          effectiveErr = retryResult.error
        }
      }
      const retryFn = buildPromptRetryFn({
        loopName,
        sessionId,
        agent: resolveLoopAuditorAgent(getConfig(), currentState),
        role: 'auditor',
        errorContext: 'failed to send audit prompt',
        send: async (fresh) => {
          const retryChoice = resolveLoopAuditorChoice(getConfig(), loopService, loopName)
          const retryResult = await promptAuditSession(client, {
            sessionId,
            worktreeDir: fresh.worktreeDir,
            workspaceId: fresh.workspaceId,
            prompt: buildPrompt(fresh),
            auditorModel: retryChoice.model,
            auditorVariant: retryChoice.variant,
            agent: resolveLoopAuditorAgent(getConfig(), fresh),
          })
          if (!retryResult.ok) throw retryResult.error
        },
      })
      await handlePromptError(loopName, { ...currentState, phase: 'auditing' }, 'failed to send audit prompt', effectiveErr, retryFn)
      return
    }
    if (actualAuditorModel) {
      logger.log(`auditor using model: ${actualAuditorModel.providerID}/${actualAuditorModel.modelID} (session ${sessionId})`)
    } else {
      logger.log(`auditor using default model (fallback) (session ${sessionId})`)
    }
    watchdog.recordActivity(loopName, activityTag)
  }

  async function runCodingPhase(loopName: string, _state: LoopState): Promise<void> {
    let currentState = loopService.getActiveState(loopName)
    if (!currentState?.active) {
      logger.log(`Loop: loop ${loopName} no longer active, skipping coding phase`)
      return
    }

    if (currentState.phase !== 'coding') {
      logger.log(`Loop: runCodingPhase invoked while phase=${currentState.phase} for ${loopName}, ignoring`)
      return
    }

    if (isAwaitingCodeGraphSnapshot(currentState)) {
      logger.log(`Loop: ${loopName} is waiting for a code-graph snapshot or its first prompt, ignoring`)
      return
    }

    if (!currentState.worktreeDir) {
      logger.error(`Loop: loop ${loopName} missing worktreeDir in coding phase, terminating`)
      await terminateLoop(loopName, currentState, { kind: 'missing_worktree_dir' })
      return
    }

    if (pendingReviewStarts.has(loopName)) {
      if (await deferWhileLoopSessionsBusy(currentState)) return
      logger.log(`Loop: retrying review creation for ${loopName} in coding phase`)
      pendingReviewStarts.delete(loopName)
      await startReview(loopName, currentState)
      return
    }

    const assistantInfo = await getLastAssistantInfo(currentState.sessionId, currentState.worktreeDir)

    const errorResult = await detectAndHandleAssistantError(loopName, currentState, assistantInfo.error, 'coding', assistantInfo.errorSignal)
    if (!errorResult) return
    const assistantErrorDetected = errorResult.assistantErrorDetected
    currentState = errorResult.currentState

    currentState = resetErrorCountIfNeeded(loopName, currentState, assistantErrorDetected, 'coding')
    if (await deferWhileLoopSessionsBusy(currentState)) return

    const nudgeState = currentState
    const record = loopService.applyPendingHandoff(loopName, currentState.sessionId, 'coder')
    if (!record) {
      reportUnappliedPendingHandoff(loopName, currentState.sessionId, 'coder')
      await nudgeForMissingHandoff(loopName, nudgeState, assistantInfo.lastMessageRole, () => buildPhasePromptForCurrentState(nudgeState))
      return
    }

    handoffNudges.delete(loopName)
    resetRetryChainState(loopName, 'auditor')
    resetRetryChainState(loopName, 'execution')
    currentState = loopService.getActiveState(loopName) ?? { ...currentState, auditorFallbackIndex: 0 }

    const payload = record.payload
    if (loopService.isCurrentSectionOpen(currentState)) {
      const idx = currentState.currentSectionIndex
      logger.log(`Loop: section ${idx} complete from lead handoff for ${loopName}`)
      loopService.completeSection(loopName, idx, formatSectionSummary(payload))
      await commitSectionCheckpoint(currentState, idx)
      currentState = loopService.getActiveState(loopName) ?? currentState
    }

    const nextSection = loopService.getNextReadySectionPlan(currentState)
    if (nextSection) {
      const fromSection = currentState.currentSectionIndex
      const nextIdx = nextSection.sectionIndex
      const nextIter = await nextIterationOrTerminate(loopName, currentState)
      if (nextIter === null) return

      logger.log(`Loop: advancing from section ${fromSection} to section ${nextIdx}`)
      loopService.setCurrentSectionIndex(loopName, nextIdx)
      loopService.startSection(loopName, nextIdx)

      replaceLoopSession(loopName, {
        newSessionId: currentState.sessionId,
        phase: 'coding',
        iteration: nextIter,
      })

      const updatedState = loopService.getActiveState(loopName) ?? { ...currentState, currentSectionIndex: nextIdx }
      await continueAfterCodeGraphSnapshot(
        loopName,
        updatedState,
        planCodeGraphSnapshot(loopName, () => planSectionCodeGraph(updatedState)),
        async () => {
          await launchLeadSession(
            loopName,
            updatedState,
            { iteration: nextIter, currentSectionIndex: nextIdx },
            (state) => loopService.buildLeadPrompt(state),
            'section coding prompt',
            {
              eventType: 'coder-handoff',
              transitionKind: 'advance-section',
              fromPhase: 'coding',
              toPhase: 'coding',
            },
          )
        },
      )
      return
    }

    if (!await loopService.captureAttempt(currentState, handoffCompletionKey(record), formatCoderHandoff(payload))) return
    await continueAfterCodeGraphSnapshot(
      loopName,
      currentState,
      planCodeGraphSnapshot(loopName, () => planAttemptCodeGraph(currentState)),
      (state) => startReview(loopName, state),
    )
  }

  async function createAuditWithRetry(input: {
    loopName: string
    iteration: number
    worktreeDir: string
    workspaceId?: string
    auditorModel?: { providerID: string; modelID: string }
    prompt: string
    permissionOptions?: LoopPermissionRulesetOptions
  }, attempts = MAX_RETRIES): Promise<{ auditSessionId: string; boundWorkspaceId?: string; bindFailed: boolean; bindError?: unknown } | null> {
    for (let i = 0; i < attempts; i++) {
      const created = await createAuditSession({ client, ...input, logger })
      if (created) return created
      const before = loopService.getActiveState(input.loopName)
      if (!before?.active) return null
      if ((before.errorCount ?? 0) >= MAX_RETRIES) return null
      loopService.incrementError(input.loopName)
      const state = loopService.getActiveState(input.loopName)
      if (!state?.active) return null
      if ((state.errorCount ?? 0) >= MAX_RETRIES) return null
      await new Promise((r) => setTimeout(r, 500 * (i + 1)))
    }
    return null
  }

  async function startReview(loopName: string, fromState: LoopState): Promise<void> {
    let currentState = fromState
    const currentConfig = getConfig()
    const auditorChoice = resolveLoopAuditorChoice(currentConfig, loopService, loopName, logger)
    const previousSessionId = currentState.sessionId

    const ensured = await ensureWorkspaceForLoop(loopName, currentState, 'before review creation')
    const created = await createAuditWithRetry({
      loopName,
      iteration: currentState.iteration ?? 0,
      worktreeDir: currentState.worktreeDir,
      workspaceId: ensured.workspaceId ?? currentState.workspaceId,
      auditorModel: auditorChoice.model,
      prompt: loopService.buildReviewPrompt(currentState),
      permissionOptions: await resolveLoopPermissionOptionsForLoop(currentState),
    })

    if (!created) {
      logger.error(`Loop: review session creation failed after ${MAX_RETRIES} attempts for ${loopName}; stopping immediate retries and leaving recovery to the watchdog`)
      pendingReviewStarts.add(loopName)
      return
    }
    pendingReviewStarts.delete(loopName)

    if (created.bindFailed && currentState.workspaceId) {
      const recovered = await recoverFromMissingWorkspace(loopName, currentState, created.auditSessionId, 'during review bind', created.bindError)
      currentState = loopService.getActiveState(loopName) ?? currentState
      if (!recovered.recovered) {
        logger.log(`Loop: workspace re-provision failed for ${loopName}, continuing without workspace backing`)
      }
    }

    replaceLoopSession(loopName, {
      newSessionId: created.auditSessionId,
      phase: 'auditing',
    })
    sessionToLoop.set(previousSessionId, loopName)
    sessionToLoop.set(created.auditSessionId, loopName)
    void scheduleSessionDelete({ loopName, sessionId: previousSessionId, directory: currentState.worktreeDir, context: 'after review session creation', phase: fromState.phase, state: currentState })

    if (currentState.phase === 'coding') {
      recordTransitionEntry(loopName, currentState, {
        eventType: 'coder-handoff',
        transitionKind: 'rotate',
        fromPhase: 'coding',
        toPhase: 'auditing',
      })
    }

    await dispatchAuditPrompt(
      loopName,
      currentState,
      created.auditSessionId,
      (state) => loopService.buildReviewPrompt(state),
      auditorChoice,
      'audit-created',
    )
  }

  async function restartReview(loopName: string, state: LoopState, reason: string, eventType: string): Promise<void> {
    const gateState = loopService.getActiveState(loopName)
    if (!gateState?.active) return
    if (await deferWhileLoopSessionsBusy(gateState)) return
    const currentCount = gateState.errorCount ?? 0
    if (currentCount >= MAX_RETRIES) {
      logger.error(`Loop: review failed ${currentCount}/${MAX_RETRIES} times for ${loopName}: ${reason}; stopping immediate retries and leaving recovery to the watchdog`)
      return
    }
    const nextErrorCount = loopService.incrementError(loopName)
    if (nextErrorCount >= MAX_RETRIES) {
      logger.error(`Loop: review failed ${nextErrorCount}/${MAX_RETRIES} times for ${loopName}: ${reason}; stopping immediate retries and leaving recovery to the watchdog`)
      return
    }
    loopService.discardPendingHandoff(loopName)
    loopService.recordTransition(loopName, {
      eventType,
      transitionKind: 'error-recovery',
      fromPhase: 'auditing',
      toPhase: 'auditing',
      iteration: state.iteration ?? 0,
      sectionIndex: transitionSectionIndex(state),
    })
    const fresh = loopService.getActiveState(loopName) ?? state
    await startReview(loopName, fresh)
  }

  async function runAuditingPhase(loopName: string, _state: LoopState): Promise<void> {
    let currentState = loopService.getActiveState(loopName)
    if (!currentState?.active) {
      logger.log(`Loop: loop ${loopName} no longer active, skipping auditing phase`)
      return
    }

    if (currentState.phase !== 'auditing') {
      logger.log(`Loop: runAuditingPhase invoked while phase=${currentState.phase} for ${loopName}, ignoring`)
      return
    }

    if (!currentState.worktreeDir) {
      logger.error(`Loop: loop ${loopName} missing worktreeDir in auditing phase, terminating`)
      await terminateLoop(loopName, currentState, { kind: 'missing_worktree_dir' })
      return
    }

    if (pendingReviewStarts.has(loopName)) {
      if (await deferWhileLoopSessionsBusy(currentState)) return
      logger.log(`Loop: retrying review creation for ${loopName} in auditing phase`)
      pendingReviewStarts.delete(loopName)
      await startReview(loopName, currentState)
      return
    }

    const auditSessionId = currentState.sessionId

    const { error: assistantError, errorSignal: auditErrorSignal, lastMessageRole: auditLastMessageRole } = await getLastAssistantInfo(auditSessionId, currentState.worktreeDir)

    if (auditErrorSignal) {
      const limitReason = classifyProviderLimit(auditErrorSignal)
      if (limitReason) {
        const result = await handleAuditorProviderLimitWithResult(loopName, limitReason)
        if (result.handled) return
        logger.error(`Loop: provider limit in persisted auditing error for ${loopName}: ${limitReason} — fallback resend failed`, result.error)
        if (!assistantError) {
          await handlePromptFailure(loopName, currentState, `failed to handle persisted auditing provider limit for ${loopName}`, result.error, undefined, false)
          return
        }
      }
    }

    const pendingHandoff = loopService.getPendingHandoff(loopName)
    const auditAbortedWithHandoff = (auditErrorSignal?.name === 'MessageAbortedError' || auditErrorSignal?.name === 'AbortError')
      && pendingHandoff?.sessionId === currentState.sessionId
      && pendingHandoff.role === 'auditor'

    if (auditAbortedWithHandoff) {
      logger.log(`Loop: audit session ${auditSessionId} aborted with a pending handoff for ${loopName}, processing the handoff`)
    } else if (assistantError) {
      if (await deferWhileLoopSessionsBusy(currentState)) return
      await restartReview(loopName, currentState, assistantError, 'audit-error')
      return
    }

    currentState = resetErrorCountIfNeeded(loopName, currentState, false, 'auditing')
    if (await deferWhileLoopSessionsBusy(currentState)) return

    const nudgeState = currentState
    const record = loopService.applyPendingHandoff(loopName, currentState.sessionId, 'auditor')
    if (!record) {
      reportUnappliedPendingHandoff(loopName, currentState.sessionId, 'auditor')
      await nudgeForMissingHandoff(loopName, nudgeState, auditLastMessageRole, () => buildPhasePromptForCurrentState(nudgeState))
      return
    }
    handoffNudges.delete(loopName)

    resetRetryChainState(loopName, 'auditor')
    resetRetryChainState(loopName, 'execution')
    currentState = loopService.getActiveState(loopName) ?? { ...currentState, auditorFallbackIndex: 0 }
    const newAuditCount = (currentState.auditCount ?? 0) + 1
    logger.log(`Loop audit ${newAuditCount} at iteration ${currentState.iteration ?? 0}`)

    const bugs = loopService.getOutstandingFindings(loopName, 'bug')
    const warnings = loopService.getOutstandingFindings(loopName, 'warning')
    const clean = bugs.length === 0
    const auditResult = formatReviewResult(record.payload, {
      clean,
      blockingBugs: bugs.length,
      warnings: warnings.length,
    })
    loopService.finishAttempt(currentState, clean ? 'clean' : 'dirty')
    loopService.setLastAuditResult(loopName, auditResult)
    loopService.setAuditCount(loopName, newAuditCount)
    currentState = loopService.getActiveState(loopName) ?? { ...currentState, auditCount: newAuditCount, lastAuditResult: auditResult }

    if (clean) {
      logger.log(`Loop: review clean for ${loopName} (warnings=${warnings.length}), completing`)
      const trans = nextTransition(currentState, { type: 'audit-clear' })
      if (trans.kind !== 'terminate') return
      await finishLoop(loopName, currentState, trans.reason)
      return
    }

    const dirtyTrans = nextTransition(currentState, { type: 'audit-dirty' })
    if (dirtyTrans.kind !== 'rotate') return
    const nextIteration = await nextIterationOrTerminate(loopName, currentState)
    if (nextIteration === null) return

    bumpDirtyAuditRecurrence(loopName, bugs)

    await launchLeadSession(
      loopName,
      currentState,
      {
        iteration: nextIteration,
        currentSectionIndex: currentState.currentSectionIndex,
        lastAuditResult: auditResult,
        auditCount: newAuditCount,
      },
      (state) => loopService.buildLeadPrompt(state),
      'fix-round coding prompt',
      {
        eventType: 'auditor-handoff',
        transitionKind: dirtyTrans.kind,
        fromPhase: 'auditing',
        toPhase: 'coding',
      },
    )
  }

  async function completePostAction(
    loopName: string,
    state: LoopState,
    record: LoopHandoffRecordFor<'post_action'> | null,
    reason: TerminationReason,
  ): Promise<void> {
    if (record) loopService.setPostActionReport(loopName, formatPostActionReport(record.payload))
    await terminateLoop(loopName, state, reason, record ? formatPostActionSummary(record.payload) : undefined)
  }

  async function runPostActionPhase(loopName: string, _state: LoopState): Promise<void> {
    const currentState = loopService.getActiveState(loopName)
    if (!currentState?.active) {
      logger.log(`Loop: loop ${loopName} no longer active, skipping post-action phase`)
      return
    }

    if (currentState.phase !== 'post_action') {
      logger.log(`Loop: runPostActionPhase invoked while phase=${currentState.phase} for ${loopName}, ignoring`)
      return
    }

    if (!currentState.worktreeDir) {
      logger.error(`Loop: loop ${loopName} missing worktreeDir in post-action phase, terminating`)
      await terminateLoop(loopName, currentState, { kind: 'missing_worktree_dir' })
      return
    }

    const assistantInfo = await getLastAssistantInfo(currentState.sessionId, currentState.worktreeDir)

    if (assistantInfo.error) {
      logger.error(`Loop: post-action assistant error for ${loopName}: ${assistantInfo.error}, completing best-effort`)
      const record = loopService.applyPendingHandoff(loopName, currentState.sessionId, 'post_action')
      if (!record) reportUnappliedPendingHandoff(loopName, currentState.sessionId, 'post_action')
      await completePostAction(loopName, currentState, record, { kind: 'completed' })
      return
    }

    if (await deferWhileLoopSessionsBusy(currentState)) return

    const nudgeState = currentState
    const record = loopService.applyPendingHandoff(loopName, currentState.sessionId, 'post_action')
    if (!record) {
      reportUnappliedPendingHandoff(loopName, currentState.sessionId, 'post_action')
      await nudgeForMissingHandoff(loopName, nudgeState, assistantInfo.lastMessageRole, () => buildPhasePromptForCurrentState(nudgeState))
      return
    }
    handoffNudges.delete(loopName)

    logger.log(`Loop: post-action complete for ${loopName}, terminating`)
    const trans = nextTransition(currentState, { type: 'post-action-complete' })
    if (trans.kind !== 'terminate') return
    await completePostAction(loopName, currentState, record, trans.reason)
  }

  const phaseRunners = {
    coding: runCodingPhase,
    auditing: runAuditingPhase,
    post_action: runPostActionPhase,
  } satisfies Record<LoopState['phase'], (loopName: string, state: LoopState) => Promise<void>>

  async function tick(event: LoopEvent): Promise<void> {
    if (event.type === 'message.part.updated') {
      const properties = messagePartUpdatedPropertiesSchema.safeParse(event.properties)
      if (!properties.success) return
      const sessionId = properties.data.part?.sessionID ?? properties.data.sessionID
      if (sessionId) watchdog.recordSessionContent(sessionId)
      return
    }

    if (event.type === 'session.error') {
      const parsedError = sessionErrorPropertiesSchema.safeParse(event.properties)
      if (!parsedError.success) return
      const errorProps = parsedError.data
      const eventSessionId = errorProps.sessionID
      const errorName = errorProps.error?.name
      const isAbort = errorName === 'MessageAbortedError' || errorName === 'AbortError'

      if (!eventSessionId) return
      clearActiveToolCallsForSession(eventSessionId)

      if (isAbort) {
        const loopName = loopService.resolveLoopName(eventSessionId)
        if (!loopName) {
          consumePauseAbort(eventSessionId)
          consumeInternalFallbackAbort(eventSessionId)
          return
        }
        await withStateLock(loopName, async () => {
          const state = loopService.getActiveState(loopName)
          if (!state?.active) {
            consumePauseAbort(eventSessionId)
            return
          }
          if (!ownsLoopWorktree(state.worktreeDir)) {
            logger.log(`Loop: ignoring aborted event for ${loopName}; worktree ${state.worktreeDir} is owned by another instance`)
            return
          }
          if (consumeInternalFallbackAbort(eventSessionId) || consumePauseAbort(eventSessionId)) {
            logger.log(`Loop: consuming internal fallback abort for session ${eventSessionId}`)
            return
          }
          const isCurrentSession = state.sessionId === eventSessionId
          if (!isCurrentSession) {
            logger.log(`Loop: ignoring stale aborted event for session ${eventSessionId} (current=${state.sessionId})`)
            return
          }
          if (state.phase === 'auditing') {
            if (loopService.getPendingHandoff(loopName)?.sessionId === eventSessionId) {
              logger.log(`Loop: audit session ${eventSessionId} aborted with a pending handoff, processing it`)
              await runAuditingPhase(loopName, state)
            } else {
              logger.log(`Loop: audit session ${eventSessionId} aborted without a pending handoff, restarting the review`)
              await restartReview(loopName, state, 'aborted', 'audit-session-aborted')
            }
            return
          }
          if (state.phase === 'post_action') {
            if (loopService.getPendingHandoff(loopName)?.sessionId === eventSessionId) {
              logger.log(`Loop: post-action session ${eventSessionId} aborted with a pending handoff, processing it`)
              await runPostActionPhase(loopName, state)
            } else {
              logger.log(`Loop: post-action session ${eventSessionId} aborted without a pending handoff, terminating as completed (best-effort)`)
              await terminateLoop(loopName, state, { kind: 'completed' })
            }
            return
          }
          logger.log(`Loop: session ${eventSessionId} aborted, terminating loop`)
          await terminateLoop(loopName, state, { kind: 'user_aborted' })
        })
        return
      }

      let loopName: string | null = null
      try {
        loopName = await resolveSessionLoopName(eventSessionId)
      } catch (err) {
        logger.error(`Loop: ancestry lookup failed for error event session=${eventSessionId}, ignoring event`, err)
        return
      }
      if (!loopName) return
      await withStateLock(loopName, async () => {
        const state = loopService.getActiveState(loopName)
        if (!state?.active) return

        const limitReason = classifyProviderLimit({
          name: errorName,
          message: errorProps?.error?.data?.message,
          statusCode: errorProps?.error?.data?.statusCode,
        })
        const isCurrentSession = state.sessionId === eventSessionId
        if (limitReason) {
          if (!isCurrentSession) {
            logger.log(`Loop: ignoring provider limit error from non-current session ${eventSessionId} for ${loopName}: ${limitReason}`)
            return
          }
          if (usesAuditorModel(state.phase)) {
            const result = await handleAuditorProviderLimitWithResult(loopName, limitReason, { eventSessionId, eventType: 'error' })
            if (result.handled) return
            logger.error(`Loop: provider limit fallback failed for ${loopName}: ${limitReason}`, result.error)
            await handlePromptFailure(loopName, state, `provider limit handling failed for ${loopName}`, result.error, undefined, false)
            return
          }
        }

        if (!isCurrentSession) {
          logger.log(`Loop: ignoring stale error event for session ${eventSessionId} (current=${state.sessionId})`)
          return
        }
        if (state.phase === 'auditing') {
          const errorMessage = errorProps?.error?.data?.message ?? errorName ?? 'unknown error'
          logger.error(`Loop: audit session error for ${eventSessionId}: ${errorMessage}, restarting the review`)
          await restartReview(loopName, state, errorMessage, 'audit-session-error')
          return
        }
        const errorMessage = errorProps?.error?.data?.message ?? errorName ?? 'unknown error'
        if (state.phase === 'post_action') {
          if (loopService.getPendingHandoff(loopName)?.sessionId === eventSessionId) {
            logger.log(`Loop: post-action session ${eventSessionId} errored with a pending loop-complete for ${loopName}, completing with its report`)
            await runPostActionPhase(loopName, state)
            return
          }
          logger.error(`Loop: post-action session error for ${eventSessionId}: ${errorMessage}, completing as best-effort`)
          await terminateLoop(loopName, state, { kind: 'completed' })
          return
        }
        logger.error(`Loop: session error for ${eventSessionId}: ${errorMessage}`)
      })
      return
    }

    if (event.type !== 'session.status') return

    const parsedStatus = sessionStatusPropertiesSchema.safeParse(event.properties)
    if (!parsedStatus.success) return
    const status = parsedStatus.data.status
    const sessionId = parsedStatus.data.sessionID

    if (status?.type === 'busy') {
      const loopName = loopService.resolveLoopName(sessionId)
      if (loopName && isAwaitingBusy(projectId, loopName, sessionId)) {
        logger.debug(`[idle-gate] busy observed for ses=${sessionId} loop=${loopName}, clearing pending`)
        clearPromptPending(projectId, loopName, logger)
      }
      if (loopName) {
        const coalesced = coalescedLimitSessions.get(loopName) === sessionId
        clearPromptInFlightBySession(projectId, loopName, sessionId)
        if (coalesced) {
          await withStateLock(loopName, async () => {
            coalescedLimitSessions.delete(loopName)
          })
        }
      }
      return
    }

    if (status?.type === 'retry') {
      logger.debug(`Loop: provider retry in progress for session=${sessionId} (attempt=${status.attempt ?? '?'})`)
      return
    }

    if (status?.type !== 'idle') return

    clearActiveToolCallsForSession(sessionId)

    logger.debug(`Loop: received idle event for session=${sessionId}`)

    const loopName = loopService.resolveLoopName(sessionId)
    if (!loopName) {
      logger.debug(`Loop: no loop found for session=${sessionId}, ignoring idle event`)
      return
    }
    logger.debug(`Loop: idle event matched loop=${loopName}`)

    if (isPromptQueued(sessionId)) {
      recordSuppressedIdle(sessionId)
      logger.debug(`[idle-gate] ignoring idle loop=${loopName} session=${sessionId}; a prompt is still queued in the session inbox`)
      return
    }

    if (isAwaitingBusy(projectId, loopName, sessionId)) {
      if (!isAwaitingBusyExpired(projectId, loopName)) {
        logger.debug(`[idle-gate] suppressing premature idle loop=${loopName} session=${sessionId} (no busy yet)`)
        consumeInternalFallbackAbort(sessionId)
        return
      }
      logger.log(`[idle-gate] awaiting-busy expired for loop=${loopName}, dispatching idle anyway`)
      clearPromptPending(projectId, loopName, logger)
    }

    await withStateLock(loopName, async () => {
      const state = loopService.getActiveState(loopName)
      if (!state || !state.active) return

      if (isPromptQueued(sessionId)) {
        recordSuppressedIdle(sessionId)
        logger.debug(`[idle-gate] ignoring queued idle loop=${loopName} session=${sessionId}; a prompt is still queued in the session inbox`)
        return
      }

      if (isAwaitingBusy(projectId, loopName, sessionId)) {
        if (!isAwaitingBusyExpired(projectId, loopName)) {
          logger.debug(`[idle-gate] suppressing queued premature idle loop=${loopName} session=${sessionId} (replacement prompt pending)`)
          consumeInternalFallbackAbort(sessionId)
          return
        }
        logger.log(`[idle-gate] awaiting-busy expired for loop=${loopName} after lock, dispatching idle anyway`)
        clearPromptPending(projectId, loopName, logger)
      }

      internalFallbackAborts.delete(sessionId)
      pauseAborts.delete(sessionId)
      if (coalescedLimitSessions.get(loopName) === sessionId) {
        coalescedLimitSessions.delete(loopName)
      }

      const isCurrentSession = state.sessionId === sessionId
      if (!isCurrentSession) {
        logger.log(`Loop: ignoring stale idle event for session ${sessionId} (current=${state.sessionId})`)
        return
      }

      try {
        watchdog.start(loopName)

        await phaseRunners[state.phase](loopName, state)
      } catch (err) {
        const freshState = loopService.getActiveState(loopName)
        await handlePromptError(loopName, freshState ?? state, `unhandled error in ${(freshState ?? state).phase} phase`, err)
      }
    })
  }

  async function terminateAll(): Promise<void> {
    const MAX_SWEEPS = 8
    for (let sweep = 0; sweep < MAX_SWEEPS; sweep++) {
      const active = loopService.listActive()
      if (active.every((s) => terminatingLoops.has(s.loopName))) break

      const contended: typeof active = []
      for (const state of active) {
        if (terminatingLoops.has(state.loopName)) {
          logger.debug(`Loop: terminateAll skipping shutdown row for already-terminating loop ${state.loopName}`)
          continue
        }
        if (stateLocks.has(stateLockKey(state.loopName))) {
          contended.push(state)
          continue
        }
        terminatingLoops.add(state.loopName)
        const fresh = loopService.getActiveState(state.loopName)
        if (!fresh?.active) {
          logger.debug(`Loop: terminateAll skipping shutdown row for already-terminated loop ${state.loopName}`)
          continue
        }
        recordShutdownTransitionAndPersist(state.loopName, fresh)
      }
      if (contended.length > 0) {
        await Promise.all(contended.map((state) =>
          withStateLock(state.loopName, async () => {
            const fresh = loopService.getActiveState(state.loopName)
            if (!fresh?.active) {
              logger.debug(`Loop: terminateAll skipping shutdown row for already-terminated loop ${state.loopName}`)
              return
            }
            if (terminatingLoops.has(state.loopName)) {
              logger.debug(`Loop: terminateAll skipping shutdown row for already-terminating loop ${state.loopName}`)
              return
            }
            terminatingLoops.add(state.loopName)
            recordShutdownTransitionAndPersist(state.loopName, fresh)
          }),
        ))
      }
    }
  }

  function recordShutdownTransitionAndPersist(loopName: string, fresh: LoopState): void {
    const shutdownReason: TerminationReason = { kind: 'shutdown' }
    const shutdownStatus = terminationStatusFor(shutdownReason)
    const shutdownReasonText = terminationReasonToString(shutdownReason)
    loopService.recordTransition(loopName, {
      eventType: shutdownReason.kind,
      transitionKind: 'terminate',
      fromPhase: fresh.phase,
      toPhase: null,
      status: shutdownStatus,
      reason: shutdownReasonText,
      iteration: fresh.iteration ?? 0,
      sectionIndex: transitionSectionIndex(fresh),
    })
    loopService.terminate(loopName, {
      status: shutdownStatus,
      reason: shutdownReasonText,
      completedAt: Date.now(),
    })
  }

  function clearAllRetryTimeouts(): void {
    for (const [worktreeName, timeout] of retryTimeouts.entries()) {
      clearTimeout(timeout)
      retryTimeouts.delete(worktreeName)
    }
    providerWaitLoops.clear()
    pendingReviewStarts.clear()
    providerRefusalStates.clear()
    for (const [worktreeName, timeout] of handoffDeferTimers.entries()) {
      clearTimeout(timeout)
      handoffDeferTimers.delete(worktreeName)
    }
    handoffNudges.clear()
    coalescedLimitSessions.clear()
    loopRetainedSessions.clear()
    sessionToLoop.clear()
    terminatingLoops.clear()
    watchdog.clearAll()
    logger.log('Loop: cleared all retry timeouts')
  }

  async function cancelBySessionId(sessionId: string): Promise<boolean> {
    const loopName = loopService.resolveLoopName(sessionId)
    if (!loopName) return false
    return await withStateLock(loopName, async () => {
      const state = loopService.getActiveState(loopName)
      if (!state?.active) return false
      await terminateLoop(loopName, state, { kind: 'user_aborted' })
      return true
    })
  }

  async function terminateLoopByName(loopName: string, reason: TerminationReason): Promise<boolean> {
    return await withStateLock(loopName, async () => {
      const state = loopService.getAnyState(loopName)
      if (!state || (state.status !== 'running' && state.status !== 'paused')) return false
      await terminateLoop(loopName, state, reason)
      return true
    })
  }

  async function reconcileInterruptedStarts(): Promise<string[]> {
    const terminated: string[] = []
    let active: LoopState[]
    try {
      active = listActive()
    } catch (err) {
      logger.error('Loop: failed to list active loops for interrupted-start reconciliation', err)
      return terminated
    }
    for (const state of active) {
      if (!isInterruptedStart({ ...state, projectId })) continue
      try {
        const didTerminate = await withStateLock(state.loopName, async () => {
          const current = loopService.getActiveState(state.loopName)
          if (!current || !isInterruptedStart({ ...current, projectId })) return false
          await terminateLoop(state.loopName, current, { kind: 'start_interrupted' })
          return true
        })
        if (didTerminate) terminated.push(state.loopName)
      } catch (err) {
        logger.error(`Loop: failed to reconcile interrupted start for ${state.loopName}`, err)
      }
    }
    return terminated
  }

  async function clearLoopTimers(loopName: string): Promise<void> {
    watchdog.stop(loopName)
    clearRetryTimeout(loopName)

    clearHandoffDeferTimer(loopName)
    handoffNudges.delete(loopName)
    coalescedLimitSessions.delete(loopName)

    const retained = loopRetainedSessions.get(loopName)
    if (retained) {
      for (const entry of retained) {
        await captureLoopSessionUsage({
          loopName,
          sessionId: entry.sessionId,
          directory: entry.directory,
          role: entry.role,
          fallbackModel: entry.fallbackModel,
        }).catch((cause: unknown) => {
          logger.error(`Loop: failed to capture usage for retained session ${entry.sessionId} on clear (loop=${loopName})`, cause)
        })
        void deleteSessionBestEffort(
          client,
          { sessionID: entry.sessionId, directory: entry.directory },
          logger,
          `Loop: failed to delete retained session ${entry.sessionId} on clear (loop=${loopName})`,
        )
      }
      loopRetainedSessions.delete(loopName)
    }
  }

  function runExclusive<T>(loopName: string, fn: () => Promise<T>): Promise<T> {
    return withStateLock<T>(loopName, fn)
  }

  function inspect(name: string): LoopState | null {
    return loopService.getAnyState(name)
  }

  function listActive(): LoopState[] {
    return loopService.listActive()
  }

  function listRecent(): LoopState[] {
    return loopService.listRecent()
  }

  function findMatchByName(name: string): { match: LoopState | null; candidates: LoopState[] } {
    return loopService.findMatchByName(name)
  }

  function hasOutstandingFindings(loopName?: string, severity?: 'bug' | 'warning'): boolean {
    return loopService.hasOutstandingFindings(loopName, severity)
  }

  async function cancel(name: string): Promise<void> {
    await terminateLoopByName(name, { kind: 'user_aborted' })
  }

  async function pause(name: string): Promise<LoopPauseOutcome> {
    const deadline = Date.now() + PAUSE_TRANSITION_WAIT_MS
    for (;;) {
      const outcome = await withStateLock(name, async (): Promise<LoopPauseOutcome> => {
        const state = loopService.getAnyState(name)
        if (!state) return { kind: 'not_found' }
        if (state.status === 'paused') return { kind: 'unchanged' }
        if (state.status !== 'running') return { kind: 'ended', status: state.status }
        if (terminatingLoops.has(name) || pendingCodeGraphSnapshots.has(stateLockKey(name))) return { kind: 'in_transition' }

        cancelLoopChecks(projectId, name)

        let childSessions: string[] = []
        try {
          childSessions = await findBusyChildSessions(state)
        } catch (err) {
          logger.log(`Loop: could not list child sessions while pausing ${name}: ${err instanceof Error ? err.message : String(err)}`)
        }
        try {
          await abortLoopSessionTree(state, childSessions)
          pauseAborts.set(state.sessionId, Date.now() + PAUSE_ABORT_MARKER_TTL_MS)
        } catch (err) {
          return { kind: 'failed', message: err instanceof Error ? err.message : String(err) }
        }

        clearRetryTimeout(name)
        clearHandoffDeferTimer(name)
        coalescedLimitSessions.delete(name)
        pendingReviewStarts.delete(name)
        watchdog.stop(name)
        clearPromptPending(projectId, name, logger)
        clearPromptInFlight(projectId, name)

        loopService.setStatus(name, 'paused')
        cancelLoopChecks(projectId, name)
        logger.log(`Loop: paused loop=${name} session=${state.sessionId}`)
        return { kind: 'paused' }
      })
      if (outcome.kind !== 'in_transition') return outcome
      if (Date.now() >= deadline) return outcome
      await new Promise((resolve) => setTimeout(resolve, 250))
    }
  }

  async function resume(name: string): Promise<LoopResumeOutcome> {
    return await withStateLock(name, async (): Promise<LoopResumeOutcome> => {
      const state = loopService.getAnyState(name)
      if (!state) return { kind: 'not_found' }
      if (state.status === 'running') return { kind: 'unchanged', sessionId: state.sessionId }
      if (state.status !== 'paused') return { kind: 'ended', status: state.status }

      if (state.worktree && !existsSync(state.worktreeDir)) {
        return {
          kind: 'failed',
          message: `Loop "${name}" cannot resume: its worktree ${state.worktreeDir} no longer exists. Restart the loop instead.`,
        }
      }

      const role = handoffRoleForPhase(state.phase)
      if (!role) {
        return { kind: 'failed', message: `Loop "${name}" cannot resume: phase "${state.phase}" has no handoff role.` }
      }

      if (state.sandbox && deps.sandboxManager) {
        try {
          await deps.sandboxManager.start(name, state.worktreeDir, undefined, state.sandboxSettings)
        } catch (err) {
          return {
            kind: 'failed',
            message: `Loop "${name}" cannot resume: could not start its sandbox: ${err instanceof Error ? err.message : String(err)}`,
          }
        }
      }

      loopService.setStatus(name, 'running')
      const wasRegistered = loopRegistry.has(projectId, name)
      loopRegistry.add(projectId, name)
      sessionToLoop.set(state.sessionId, name)
      handoffNudges.delete(name)
      clearPromptPending(projectId, name, logger)
      clearPromptInFlight(projectId, name)

      const running = loopService.getActiveState(name)
      if (!running) {
        return { kind: 'failed', message: `Loop "${name}" cannot resume: it is no longer running.` }
      }

      let lastMessageRole: string
      try {
        lastMessageRole = (await getLastAssistantInfo(running.sessionId, running.worktreeDir)).lastMessageRole
      } catch {
        lastMessageRole = 'unknown'
      }

      const promptText = lastMessageRole === 'none'
        ? buildPhasePromptForCurrentState(running)
        : buildLoopResumePrompt(role)
      try {
        await sendLoopTurnPrompt(name, running, role, promptText, 'resume prompt')
      } catch (err) {
        if (loopService.getActiveState(name)) {
          clearPromptPending(projectId, name, logger)
          clearPromptInFlight(projectId, name)
          if (!wasRegistered) loopRegistry.remove(projectId, name)
          loopService.setStatus(name, 'paused')
        }
        return { kind: 'failed', message: `Loop "${name}" cannot resume: ${err instanceof Error ? err.message : String(err)}` }
      }
      if (!loopService.getActiveState(name)) {
        const ended = loopService.getAnyState(name)
        return { kind: 'failed', message: `Loop "${name}" ended while resuming (${ended?.status ?? 'removed'}).` }
      }
      startWatchdog(name)
      logger.log(`Loop: resumed loop=${name} session=${running.sessionId}`)
      return { kind: 'resumed', sessionId: running.sessionId }
    })
  }

  async function terminate(name: string, reason: TerminationReason): Promise<boolean> {
    return await terminateLoopByName(name, reason)
  }

  async function handleProviderRetry(input: {
    sessionId: string
    agent: string
    model: { providerID: string; modelID: string }
    error: ProviderErrorSignal
    willRetry: boolean
    attempt: number
  }): Promise<{ model?: { providerID: string; modelID: string }; variant?: string; delayMs: number } | null> {
    if (!shouldMoveToNextProviderModel(input.error, { willRetry: input.willRetry, attempt: input.attempt })) return null
    const limitReason = classifyProviderLimit(input.error)
    const statusCode = input.error.statusCode

    let loopName: string | null = null
    try {
      loopName = await resolveSessionLoopName(input.sessionId)
    } catch (err) {
      logger.error(`Loop: provider retry loop resolution failed for session ${input.sessionId}, leaving it to OpenCode`, err)
      return null
    }
    if (!loopName) return null

    return await withStateLock(loopName, async () => {
      const state = loopService.getActiveState(loopName)
      if (!state?.active) return null
      if (!ownsLoopWorktree(state.worktreeDir)) return null

      let kind: ProviderChainKind
      let chain: AuditorModelChoice[]
      let index: number
      if (state.sessionId === input.sessionId) {
        kind = 'auditor'
        chain = state.phase === 'post_action'
          ? buildPostActionModelChain(getConfig(), state)
          : buildAuditorModelChain(getConfig(), state)
        index = state.auditorFallbackIndex ?? 0
      } else if (input.agent === 'minion') {
        kind = 'execution'
        chain = buildExecutionModelChain(getConfig(), state)
        index = state.executionFallbackIndex ?? 0
      } else {
        return null
      }

      const currentIndex = Math.min(Math.max(index, 0), Math.max(chain.length - 1, 0))
      const currentChoice = chain[currentIndex]
      const refusalState = getProviderRefusalState(loopName, kind)
      const remainingWaitMs = refusalState.waitUntil - Date.now()
      if (remainingWaitMs > 0) {
        return { model: currentChoice?.model, variant: currentChoice?.variant, delayMs: remainingWaitMs }
      }
      const currentKey = modelKey(currentChoice?.model)
      const inputKey = currentKey === undefined ? 'default' : modelKey(input.model)
      if (currentKey !== undefined && currentKey !== inputKey) {
        logger.log(`Loop: provider retry for ${loopName} session ${input.sessionId} sees the ${kind} index already at ${currentKey} (refused model ${inputKey}), keeping the current model`)
        return { model: currentChoice?.model, variant: currentChoice?.variant, delayMs: 0 }
      }

      if (inputKey) refusalState.refused.add(inputKey)
      const firstIndex = currentIndex === 0 ? 0 : Math.max(chain.findIndex((entry) => entry.model !== undefined), 0)
      const allRefused = chain.slice(firstIndex).every((entry) => refusalState.refused.has(modelKey(entry.model) ?? 'default'))
      const reason = limitReason ?? `provider unavailable (${String(statusCode ?? 'unknown')})`

      if (allRefused) {
        const delayMs = takeProviderWaitDelay(loopName, kind)
        if (currentIndex !== firstIndex) {
          const committed = advanceRetryChainIndex(loopName, kind, currentIndex, firstIndex)
          if (committed === null) {
            const fresh = loopService.getActiveState(loopName)
            if (!fresh?.active) return null
            const freshIndex = kind === 'execution' ? (fresh.executionFallbackIndex ?? 0) : (fresh.auditorFallbackIndex ?? 0)
            const freshChoice = chain[Math.min(Math.max(freshIndex, 0), Math.max(chain.length - 1, 0))]
            return { model: freshChoice?.model, variant: freshChoice?.variant, delayMs }
          }
        }
        const targetChoice = chain[firstIndex]
        logger.log(`Loop: all ${kind} models refused for ${loopName} (${reason}); waiting ${delayMs}ms before retrying ${modelKey(targetChoice?.model) ?? 'the default model'}`)
        return { model: targetChoice?.model, variant: targetChoice?.variant, delayMs }
      }

      const nextIndex = currentIndex + 1 < chain.length ? currentIndex + 1 : firstIndex
      if (nextIndex === currentIndex) {
        return { model: currentChoice?.model, variant: currentChoice?.variant, delayMs: 0 }
      }
      const committed = advanceRetryChainIndex(loopName, kind, currentIndex, nextIndex)
      if (committed === null) {
        const fresh = loopService.getActiveState(loopName)
        if (!fresh?.active) return null
        const freshIndex = kind === 'execution' ? (fresh.executionFallbackIndex ?? 0) : (fresh.auditorFallbackIndex ?? 0)
        const freshChoice = chain[Math.min(Math.max(freshIndex, 0), Math.max(chain.length - 1, 0))]
        logger.log(`Loop: ${kind} provider retry for ${loopName} raced another model change; keeping the current model ${modelKey(freshChoice?.model) ?? 'default'}`)
        return { model: freshChoice?.model, variant: freshChoice?.variant, delayMs: 0 }
      }
      const targetChoice = chain[Math.min(Math.max(committed, 0), Math.max(chain.length - 1, 0))]
      logger.log(`Loop: provider retry for ${loopName} ${kind} (${reason}) moves to model #${committed} ${modelKey(targetChoice?.model) ?? 'default'}`)
      return { model: targetChoice?.model, variant: targetChoice?.variant, delayMs: 0 }
    })
  }

  function recordActivity(name: string, source?: string): void {
    if (source) {
      const tool = source.startsWith('tool-before:')
        ? source.slice('tool-before:'.length)
        : source.startsWith('tool-after:')
          ? source.slice('tool-after:'.length)
          : null
      if (tool !== null && !LOOP_PHASE_TOOL_NAMES.some((name) => name === tool)) {
        handoffNudges.delete(name)
      }
    }
    watchdog.recordActivity(name, source)
  }

  function startWatchdog(name: string): void {
    const state = loopService.getActiveState(name)
    if (state && !ownsLoopWorktree(state.worktreeDir)) {
      logger.log(`Loop: skipping watchdog for ${name}; instance directory ${instanceDirectory} does not own worktree ${state.worktreeDir}`)
      return
    }
    watchdog.start(name)
  }

  function superviseOwnedLoops(): string[] {
    if (instanceDirectory === null) return []
    const owned = listActive().filter(
      (state) =>
        state.worktreeDir &&
        ownsLoopWorktree(state.worktreeDir) &&
        loopRegistry.has(projectId, state.loopName),
    )
    for (const state of owned) {
      logger.log(`Loop: supervising ${state.loopName} owned by instance directory ${instanceDirectory}`)
      watchdog.start(state.loopName)
    }
    return owned.map((state) => state.loopName)
  }

  function getStallInfo(name: string): LoopWatchdogStallInfo | null {
    return watchdog.getStallInfo(name)
  }

  function generateUniqueLoopName(baseName: string, isTaken?: (name: string) => boolean): string {
    const existing = listActive()
      .map(s => s.loopName)
    const recent = listRecent()
      .map(s => s.loopName)
    return generateUniqueName(baseName, [...existing, ...recent], isTaken)
  }

  function start(input: StartLoopInput): void {
    const { state } = input

    const allNames = [...listActive(), ...listRecent()].map(s => s.loopName)
    if (allNames.includes(state.loopName)) {
      state.loopName = generateUniqueName(state.loopName, allNames)
      logger.log(`Loop: auto-renamed to ${state.loopName} because requested name already exists`)
    }

    loopService.setState(state.loopName, state)
    loopService.registerLoopSession(state.sessionId, state.loopName)
    sessionToLoop.set(state.sessionId, state.loopName)
    loopRegistry.add(projectId, state.loopName)
    clearProviderRefusalStateForLoop(state.loopName)
    pendingReviewStarts.delete(state.loopName)
    logger.log(`Loop: started loop=${state.loopName} session=${state.sessionId}`)
  }

  function restart(name: string, params: { newState: LoopState; newSessionId: string }): void {
    const oldState = loopService.getAnyState(name)
    const fromPhase = oldState?.phase ?? params.newState.phase
    loopService.restoreState(name, params.newState)
    loopService.registerLoopSession(params.newSessionId, name)
    sessionToLoop.set(params.newSessionId, name)
    if (oldState?.sessionId) {
      sessionToLoop.set(oldState.sessionId, name)
    }
    loopRegistry.add(projectId, name)
    clearProviderRefusalStateForLoop(name)
    pendingReviewStarts.delete(name)
    if (fromPhase !== params.newState.phase) {
      loopService.recordTransition(name, {
        eventType: 'restart',
        transitionKind: 'phase',
        fromPhase,
        toPhase: params.newState.phase,
        iteration: params.newState.iteration ?? 0,
        sectionIndex: transitionSectionIndex(params.newState),
      })
    }
  }

  function setPhase(name: string, phase: LoopState['phase']): void {
    const priorState = loopService.getAnyState(name)
    const fromPhase = priorState?.phase
    loopService.setPhase(name, phase)
    if (priorState && fromPhase && fromPhase !== phase) {
      loopService.recordTransition(name, {
        eventType: 'set-phase',
        transitionKind: 'phase',
        fromPhase,
        toPhase: phase,
        iteration: priorState.iteration ?? 0,
        sectionIndex: transitionSectionIndex(priorState),
      })
    }
  }

  function registerSessionReverseIndex(sessionId: string, loopName: string): void {
    sessionToLoop.set(sessionId, loopName)
  }

  function unregisterSessionReverseIndex(sessionId: string): void {
    sessionToLoop.delete(sessionId)
  }

  return {
    tick,
    start,
    cancel,
    pause,
    resume,
    inspect,
    listActive,
    listRecent,
    findMatchByName,
    hasOutstandingFindings,
    terminateAll,
    terminate,
    cancelBySessionId,
    runExclusive,
    clearLoopTimers,
    clearAllRetryTimeouts,
    recordActivity,
    snapshotSectionCodeGraph,
    holdUntilFirstPrompt,
    startWatchdog,
    superviseOwnedLoops,
    reconcileInterruptedStarts,
    getStallInfo,
    restart,
    generateUniqueLoopName,
    setPhase,
    registerSessionReverseIndex,
    unregisterSessionReverseIndex,
    setParentSessionLookup(lookup: (sessionId: string) => Promise<string | null>) {
      getParentSessionId = lookup
    },
    handleAuditorProviderLimit,
    handleProviderRetry,
    recordHandoff,
    service: loopService,
  }
}
