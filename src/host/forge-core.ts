import { z } from 'zod'
import { randomUUID } from 'node:crypto'
import { existsSync } from 'node:fs'
import { tmpdir } from 'os'
import type { ForgeClient, ForgeEvent, Session, SessionGetParams } from '../client/port'
import { ForgeClientError } from '../client/port'
import { buildAgents, type AgentDefinitionsByRole } from '../agents'
import { createConfigHandler } from '../config'
import { LOOP_COMPACTION_CONTEXT, type ChatMessageOutput } from '../hooks/session'
import { createSessionHooks, createLoopEventHandler } from '../hooks'
import { initializeDatabase, resolveOpencodeToolOutputDir, closeDatabase, createLoopsRepo, createPlansRepo, createReviewFindingsRepo, createSectionPlansRepo, createLoopSessionUsageRepo, createLoopTransitionsRepo, createPlanAmendmentsRepo, createLoopAttemptsRepo, createLoopChecksRepo, createSessionSandboxPreferencesRepo, createSessionAutoApproveRepo, createTeamBoardRepo, type SessionSandboxDesiredState } from '../storage'
import type { LoopChangeNotifier } from '../loop'
import { resolveBundledContainerDir, resolvePromptsDir } from '../setup'
import { resolveSkillsDir } from '../install/paths'
import { resolveLogPath } from '../storage'
import { createLogger, slugify } from '../utils/logger'
import { createMsbRuntime, describeMsbUnavailable } from '../sandbox/msb'
import { collectLegacySandboxConfigWarnings } from '../sandbox/config-warnings'
import { defaultGitService } from '../utils/git-service'
import { resolveSandboxContextForLoop, isSandboxConfigEnabled, isSandboxEnabled, isHostSessionsDefaultEnabled, resolveSandboxMountConfigs, type SandboxContext } from '../sandbox/context'
import { readLoopSandboxSettings, readSandboxOverrides, resolvePublishedPortRange, resolveSandboxAllowLan, resolveSandboxResources } from '../sandbox/loop-settings'
import { describeInvalidLoopSecrets } from '../sandbox/secrets'
import { createEnvironmentProbe } from '../sandbox/env-probe'
import { resolveOpencodeTmpDir, resolveForgeDataDir } from '../utils/opencode-paths'
import { isForgeWorktreeDir, forgeWorktreesRoot } from '../workspace/forge-naming'
import { LOOP_CHECK_TOOL_NAME, MAX_TOTAL_SECTIONS, isCodeGraphEnabled } from '../constants/loop'
import { DEFAULT_LOOP_CHECK_TIMEOUT_MS } from '../loop/checks'
import { resolveLoopPermissionOptionsForWorkspace } from '../utils/loop-permission-options'
import { auditorModelChoiceAt, buildExecutionModelChain, normalizeAgentName, resolveLoopExecutionAgent, resolveLoopAuditorAgent, resolveLoopPostActionAgent } from '../utils/loop-helpers'
import { emitLoopPermissionConfigWarnings, emitLoopSessionReuseConfigWarnings } from '../utils/loop-permission-warnings'
import { publishToast } from '../utils/toast'
import { createSandboxManager } from '../sandbox/manager'
import { DEFAULT_SANDBOX_IMAGE, formatTemplateBuildCommands, readSandboxTemplateBuildStatus, resolveTemplateBuildArgs, resolveTemplateImageExtensions, startSandboxTemplateBuild } from '../sandbox/template'
import { runCommand } from '../sandbox/process'
import { createSessionSandboxController, createUnavailableSandboxLifecycleManager, FOLDER_SANDBOX_IDLE_TIMEOUT, isFolderManagerKey, isHostSessionManagerKey, type SessionSandboxController } from '../sandbox/session-controller'
import type { PluginConfig, CompactionConfig, AutoApproveDenyRule, Logger } from '../types'
import { parseAutoApproveDenyRules } from '../utils/auto-approve-policy'
import { createTools } from '../tools'
import { createLoopStatusRunner } from '../tools/loop'
import { createToolExecuteBeforeHook, createToolExecuteAfterHook, createPlanApprovalEventHook } from '../hooks'
import { createSandboxToolBeforeHook, createSandboxToolAfterHook } from '../hooks/sandbox-tools'
import { createTeamEventHook, createTeamInstructionsSync, createTeamNoticeProvider, createTeamToolAfterHook, createTeamToolBeforeHook } from '../hooks/team-coordination'
import { clearPendingReadRevisions, registerTeamBoardRepo } from '../services/team-board'
import type { ToolAfterInput, ToolAfterOutput, ToolArgs, ToolBeforeInput, ToolBeforeOutput } from '../hooks/tool-hook-types'
import type { ToolDefinition } from '../tools/tool'
import type { ForgeWorkspaceAdapter } from '../workspace/forge-adapter'
import { ensureShellShim } from '../sandbox/shell-shim'
import type { ToolContext } from '../tools'

import { LRUCache } from '../utils/lru-cache'
import { ParentLookupUndeterminedError, MAX_SESSION_ANCESTOR_DEPTH } from '../utils/session-ancestry'
import { resolveSessionAutoApproveFlag } from '../utils/session-auto-approve-flag'
import { createSessionLoopResolver } from '../services/session-loop-resolver'
import { createUnifiedSandboxResolver } from '../services/unified-sandbox-resolver'
import { createSessionControlCommands, type SessionControlCommands } from '../services/session-control-commands'
import { createPlanCaptureEventHook } from '../hooks/plan-capture'
import { createForgeSessionAttachHook, createForgeSessionMessageAttachHook } from '../hooks/forge-session-attach'
import { createLoopPermissionPatcher } from '../hooks/loop-permission'
import { createSandboxMessageHook, type SessionInstructionEntries } from '../hooks/sandbox-message'
import { buildStartLoopCommand, createForgeExecutionService, type ForgeExecutionRequestContext, type PlanSource } from '../services/execution'
import type { ForgeExecutePlanInput, ForgeExecutePlanOutput, ForgeExecutePlanSuccess, ForgeAutoApproveState, ForgeLoopDefaults, ForgeSandboxTemplateBuildOutput, ForgeSandboxTemplateBuildStatus, ForgeTuiEvent } from './forge-rpc'
import { createTuiRpcService, type TuiRpcService } from '../services/tui-rpc-service'
import { createDashboardService, type DashboardService } from '../services/dashboard-service'
import { processShared } from '../utils/process-shared'
import { emitTuiEvent, registerTuiEventEmitter } from './tui-events'
import { FORGE_EVENT_TYPES } from './v2-events'
import { withoutSandboxSession } from '../storage/session-sandbox-state'
import { withWriteNotifications } from '../utils/write-notifications'
import { errorMessage } from '../utils/error-message'
import { recordActiveToolCall, clearActiveToolCall } from '../loop/idle-gate'
import type { ProviderErrorSignal } from '../loop/provider-limit'

export interface ForgeHostInput {
  directory: string
  projectId: string
  projectRoot: string
  client: ForgeClient
  registerWorkspaceAdapter: (adapter: ForgeWorkspaceAdapter) => void
  publishTuiEvent?: (event: ForgeTuiEvent) => void
}

export interface ForgeCore {
  tools: Record<string, ToolDefinition>
  applyConfig: ReturnType<typeof createConfigHandler>
  chatMessage(input: { sessionID: string; messageID?: string; agent?: string }, output: ChatMessageOutput): Promise<void>
  syncSandboxInstructions(sessionID: string, entries: SessionInstructionEntries): Promise<void>
  syncTeamInstructions(sessionID: string, entries: SessionInstructionEntries): Promise<void>
  onEvent(input: { event: ForgeEvent }): Promise<void>
  toolBefore(input: ToolBeforeInput, output: ToolBeforeOutput): Promise<void>
  toolAfter(input: ToolAfterInput, output: ToolAfterOutput): Promise<void>
  teamToolCompleted(input: ToolAfterInput): Promise<void>
  teamNotices(sessionID: string): Promise<string | null>
  teamToolFailed(callID: string): void
  compacting(input: { sessionID: string }, output: { context: string[]; prompt?: string }): Promise<void>
  architectReminderFor(agent: string | undefined): string | null
  systemAddendumFor(agent: string | undefined): string | null
  executeTuiPlan(input: ForgeExecutePlanInput): Promise<ForgeExecutePlanOutput>
  loopDefaults(): ForgeLoopDefaults
  loopMinionModel(sessionID: string): Promise<string | null>
  handleProviderRetry(input: {
    sessionId: string
    agent: string
    model: { providerID: string; modelID: string }
    error: ProviderErrorSignal
    willRetry: boolean
    attempt: number
  }): Promise<{ model?: { providerID: string; modelID: string }; variant?: string; delayMs: number } | null>
  sandboxTemplate: {
    start(): ForgeSandboxTemplateBuildOutput
    status(): ForgeSandboxTemplateBuildStatus
  }
  resolveSandboxForDirectory(directory: string, opts?: { throwOnRestoreError?: boolean }): Promise<SandboxContext | null>
  resolveShellSandbox(sessionID: string): Promise<SandboxContext | null>
  autoApprovesPermissions(sessionID: string): Promise<boolean>
  getSessionAutoApproveState(sessionID: string): Promise<ForgeAutoApproveState>
  setSessionAutoApprove(sessionID: string, enabled: boolean): Promise<ForgeAutoApproveState>
  autoApproveDenyRules: ReadonlyArray<AutoApproveDenyRule>
  sandboxModeDenyRules: {
    sandboxed: ReadonlyArray<AutoApproveDenyRule>
    host: ReadonlyArray<AutoApproveDenyRule>
  }
  tui: TuiRpcService
  sessionCommands: SessionControlCommands
  dashboard: DashboardService
  logger: Logger
  cleanup(): Promise<void>
  shellShimPath: string | null
}

const positiveToolTimeoutSchema = z.number().positive()

function extractToolTimeoutMs(tool: string, args: ToolArgs): number | undefined {
  if (tool === LOOP_CHECK_TOOL_NAME) {
    const parsed = positiveToolTimeoutSchema.safeParse('timeout' in args ? args.timeout : undefined)
    return parsed.success ? parsed.data : DEFAULT_LOOP_CHECK_TIMEOUT_MS
  }
  if (tool !== 'bash' && tool !== 'shell') return undefined
  const parsed = positiveToolTimeoutSchema.safeParse('timeout' in args ? args.timeout : undefined)
  return parsed.success ? parsed.data : undefined
}

export interface CreateParentSessionLookupOptions {
  client: ForgeClient
  directory: string
  loop: import('../loop').Loop
  logger: ReturnType<typeof createLogger>
}

type SessionLookupAttempt = { label: string; directory?: string; input: SessionGetParams }

function buildSessionLookupAttempts(
  sessionId: string,
  directory: string,
  loop: import('../loop').Loop,
): SessionLookupAttempt[] {
  const attempts: SessionLookupAttempt[] = []
  const seenDirectories = new Set<string>()
  for (const state of loop.listActive()) {
    if (!state.worktreeDir || seenDirectories.has(state.worktreeDir)) continue
    seenDirectories.add(state.worktreeDir)
    const workspaceParam = state.workspaceId ? { workspace: state.workspaceId } : {}
    attempts.push({
      label: `loop:${state.loopName}`,
      directory: state.worktreeDir,
      input: { sessionID: sessionId, directory: state.worktreeDir, ...workspaceParam },
    })
    if (state.workspaceId) {
      attempts.push({
        label: `loop-ws:${state.loopName}`,
        input: { sessionID: sessionId, workspace: state.workspaceId },
      })
    }
  }
  if (!seenDirectories.has(directory)) {
    attempts.push({ label: 'host', directory, input: { sessionID: sessionId, directory } })
  }
  return attempts
}

export function createParentSessionLookup({
  client,
  directory,
  loop,
  logger,
}: CreateParentSessionLookupOptions): (sessionId: string) => Promise<string | null> {
  const cache = new LRUCache<string | null>(500)

  return async (sessionId: string): Promise<string | null> => {
    if (cache.has(sessionId)) {
      return cache.get(sessionId) ?? null
    }

    const attempts = buildSessionLookupAttempts(sessionId, directory, loop)

    const failures: string[] = []

    for (const attempt of attempts) {
      try {
        const session = await client.session.get(attempt.input)
        if (session) {
          const parentId = session.parentID ?? null
          cache.set(sessionId, parentId)
          return parentId
        }
        failures.push(`${attempt.label}[${attempt.directory ?? 'none'}]:empty`)
      } catch (err) {
        if (err instanceof ForgeClientError && err.kind === 'not-found') {
          failures.push(`${attempt.label}[${attempt.directory ?? 'none'}]:not-found`)
          continue
        }
        throw err
      }
    }

    const detail = failures.join('; ')
    logger.log(`[session-resolver] session.get failed for ${sessionId} across ${attempts.length} attempts: ${detail}`)
    throw new ParentLookupUndeterminedError(sessionId, detail)
  }
}

export interface CreateSessionDirectoryLookupOptions {
  client: ForgeClient
  directory: string
  loop: import('../loop').Loop
  negativeTtlMs?: number
}

interface SessionSandboxIdentity {
  projectId: string
  directory: string
}

interface CachedSessionIdentity {
  identity: SessionSandboxIdentity
  expiresAt: number
}

const SESSION_IDENTITY_NEGATIVE_TTL_MS = 15000

const HOST_SESSION_IDENTITY_TTL_MS = 1000

function createSessionIdentityLookup({
  client,
  directory,
  loop,
  negativeTtlMs = SESSION_IDENTITY_NEGATIVE_TTL_MS,
}: CreateSessionDirectoryLookupOptions, requireProjectId = true, positiveTtlMs?: number): (sessionId: string) => Promise<SessionSandboxIdentity | null> {
  const cache = new LRUCache<CachedSessionIdentity>(500)
  const negativeCache = new LRUCache<number>(500)

  return async (sessionId: string): Promise<SessionSandboxIdentity | null> => {
    const cached = cache.get(sessionId)
    if (cached !== undefined) {
      if (positiveTtlMs === undefined || Date.now() < cached.expiresAt) return cached.identity
      cache.delete(sessionId)
    }

    const negExpiry = negativeCache.get(sessionId)
    if (negExpiry !== undefined) {
      if (negExpiry > Date.now()) return null
      negativeCache.delete(sessionId)
    }

    const attempts = buildSessionLookupAttempts(sessionId, directory, loop)
    for (const attempt of attempts) {
      try {
        const session = await client.session.get(attempt.input)
        if (session?.directory && (!requireProjectId || session.projectID)) {
          const identity = { projectId: session.projectID ?? '', directory: session.directory }
          negativeCache.delete(sessionId)
          cache.set(sessionId, {
            identity,
            expiresAt: positiveTtlMs === undefined ? Number.POSITIVE_INFINITY : Date.now() + positiveTtlMs,
          })
          return identity
        }
      } catch {
      }
    }

    negativeCache.set(sessionId, Date.now() + negativeTtlMs)
    return null
  }
}

export function createSessionDirectoryLookup(
  options: CreateSessionDirectoryLookupOptions,
): (sessionId: string) => Promise<string | null> {
  const lookup = createSessionIdentityLookup(options, false)
  return async (sessionId) => (await lookup(sessionId))?.directory ?? null
}

export function buildArchitectReminder(): string {
  return `<system-reminder>
READ-ONLY filesystem mode: search and analyze only; plan-write and plan-edit may update plan storage.
Before designing, settle the route with grouped \`question\` rounds after research until every route decision is settled. Finalize the complete stored plan with at most ${MAX_TOTAL_SECTIONS} phases and fix every structure-report warning, then summarize the plan in chat and stop. Once the plan is stored, do not call the \`question\` tool and do not launch anything — the user decides whether and how to execute.
</system-reminder>`
}

type CoalescedProjectEventType = 'loopsChanged' | 'plansChanged'

function createCoalescedTuiEvent(
  type: CoalescedProjectEventType,
  emit: (event: ForgeTuiEvent) => void,
): (projectId: string) => void {
  let scheduled = false
  const pending = new Set<string>()
  return (projectId) => {
    pending.add(projectId)
    if (scheduled) return
    scheduled = true
    queueMicrotask(() => {
      scheduled = false
      const projectIds = [...pending]
      pending.clear()
      for (const id of projectIds) {
        emit({ type, projectId: id })
      }
    })
  }
}

export interface LoopChangeNotifierDeps {
  directory: string
  projectId: string
  publishLoopsChanged: () => void
  logger: Logger
}

export function createLoopChangeNotifier(deps: LoopChangeNotifierDeps): LoopChangeNotifier {
  const { directory, projectId, publishLoopsChanged, logger } = deps

  return (reason, loopName, hint) => {
    const targetDirectories = Array.from(new Set([
      hint?.projectDir,
      hint?.worktreeDir,
      directory,
    ].filter((dir): dir is string => !!dir)))
    logger.debug(`[notifyLoopChange] reason=${reason} loop=${loopName} dirs=${targetDirectories.join(',')} projectId=${projectId}`)

    publishLoopsChanged()
  }
}

type SessionSandboxProvider = {
  worktree: boolean
  getParentSessionId: (sessionId: string) => Promise<string | null>
  getSessionIdentity: (sessionId: string) => Promise<SessionSandboxIdentity | null>
  pinSessionIfNew: (sessionId: string, desired: SessionSandboxDesiredState) => Promise<boolean | undefined>
}

export type SharedSessionSandboxController = {
  controller: SessionSandboxController
  started: Promise<void>
  providerState: {
    providers: Set<SessionSandboxProvider>
    current: SessionSandboxProvider
  }
  close: () => void
}

const sharedSessionSandboxControllers = processShared('session-sandbox-controllers.v1', () => new Map<string, SharedSessionSandboxController>())

function preferredSessionSandboxProvider(providers: Set<SessionSandboxProvider>): SessionSandboxProvider {
  return [...providers].find((provider) => !provider.worktree) ?? providers.values().next().value!
}

function sessionSandboxProviderForwarding(
  getCurrent: () => SessionSandboxProvider,
): Pick<SessionSandboxProvider, 'getParentSessionId' | 'getSessionIdentity' | 'pinSessionIfNew'> {
  return {
    getParentSessionId: (sessionId) => getCurrent().getParentSessionId(sessionId),
    getSessionIdentity: (sessionId) => getCurrent().getSessionIdentity(sessionId),
    pinSessionIfNew: (sessionId, desired) => getCurrent().pinSessionIfNew(sessionId, desired),
  }
}

function acquireSessionSandboxController(
  projectId: string,
  provider: SessionSandboxProvider,
  create: (getCurrent: () => SessionSandboxProvider) => { controller: SessionSandboxController; close: () => void },
): SharedSessionSandboxController {
  const existing = sharedSessionSandboxControllers.get(projectId)
  if (existing) {
    existing.providerState.providers.add(provider)
    existing.providerState.current = preferredSessionSandboxProvider(existing.providerState.providers)
    return existing
  }
  const providerState = {
    providers: new Set([provider]),
    current: provider,
  }
  const { controller, close } = create(() => providerState.current)
  const entry: SharedSessionSandboxController = {
    controller,
    started: controller.start(),
    providerState,
    close,
  }
  sharedSessionSandboxControllers.set(projectId, entry)
  return entry
}

async function releaseSessionSandboxController(
  projectId: string,
  provider: SessionSandboxProvider,
): Promise<void> {
  const entry = sharedSessionSandboxControllers.get(projectId)
  if (!entry || !entry.providerState.providers.has(provider)) return
  if (entry.providerState.providers.size > 1) {
    entry.providerState.providers.delete(provider)
    if (entry.providerState.current === provider) {
      entry.providerState.current = preferredSessionSandboxProvider(entry.providerState.providers)
    }
    return
  }
  sharedSessionSandboxControllers.delete(projectId)
  try {
    await entry.controller.dispose()
  } finally {
    entry.close()
    entry.providerState.providers.clear()
  }
}

export interface ForgeAgentConfig {
  agents: AgentDefinitionsByRole
  applyConfig: ReturnType<typeof createConfigHandler>
}

export function createForgeAgentConfig(config: PluginConfig): ForgeAgentConfig {
  const promptsDir = resolvePromptsDir()
  const minionOverride = config.agents?.minion
  const minionModel = minionOverride?.model !== undefined
    ? { model: minionOverride.model, variant: minionOverride.variant }
    : {
        model: config.executionModel,
        variant: minionOverride?.variant !== undefined
          ? minionOverride.variant || undefined
          : config.executionVariant,
      }
  const agents = buildAgents(promptsDir, minionModel)
  return { agents, applyConfig: createConfigHandler(agents, config.agents, promptsDir) }
}

export async function createForgeCore(config: PluginConfig, host: ForgeHostInput): Promise<ForgeCore> {
  const { directory, projectId, projectRoot, client: forgeClient } = host

  const loggingConfig = config.logging
  const logger = createLogger({
    enabled: loggingConfig?.enabled ?? false,
    file: loggingConfig?.file ?? resolveLogPath(),
    debug: loggingConfig?.debug ?? false,
  })
  logger.log(`Initializing plugin for directory: ${directory}, projectId: ${projectId}`)

  const dataDir = resolveForgeDataDir(config.dataDir)

  const unregisterTuiEventEmitter = host.publishTuiEvent
    ? registerTuiEventEmitter(projectId, host.publishTuiEvent)
    : null

  const emitInstanceTuiEvent = (event: ForgeTuiEvent): void => emitTuiEvent(projectId, event)
  const publishLoopsChanged = createCoalescedTuiEvent('loopsChanged', emitInstanceTuiEvent)
  const publishPlansChanged = createCoalescedTuiEvent('plansChanged', emitInstanceTuiEvent)
  const notifyLoopsChanged = (): void => publishLoopsChanged(projectId)
  const notifyPlansChanged = (args: unknown[]): void => {
    const planProjectId = z.string().safeParse(args[0])
    if (planProjectId.success) publishPlansChanged(planProjectId.data)
  }

  const legacySandboxWarnings = collectLegacySandboxConfigWarnings(config.sandbox)
  for (const warning of legacySandboxWarnings) {
    logger.log(warning)
  }
  if (legacySandboxWarnings.length > 0 && !isForgeWorktreeDir(dataDir, directory)) {
    publishToast({
      client: forgeClient,
      directory,
      logger,
      title: 'Forge sandbox config',
      message: legacySandboxWarnings.join(' '),
      variant: 'warning',
      duration: 10_000,
    })
  }

  emitLoopPermissionConfigWarnings(config, dataDir, directory, {
    logger,
    onWarnings: (warnings) => {
      publishToast({
        client: forgeClient,
        directory,
        logger,
        title: 'Forge loop permissions',
        message: warnings.join(' '),
        variant: 'warning',
        duration: 10_000,
      })
    },
  })

  emitLoopSessionReuseConfigWarnings(config, dataDir, directory, {
    logger,
    onWarnings: (warnings) => {
      publishToast({
        client: forgeClient,
        directory,
        logger,
        title: 'Forge loop session reuse',
        message: warnings.join(' '),
        variant: 'warning',
        duration: 10_000,
      })
    },
  })

  const parsedAutoApproveDeny = parseAutoApproveDenyRules(config.autoApprove?.deny)
  for (const warning of parsedAutoApproveDeny.warnings) {
    logger.log(warning)
  }
  if (parsedAutoApproveDeny.warnings.length > 0 && !isForgeWorktreeDir(dataDir, directory)) {
    publishToast({
      client: forgeClient,
      directory,
      logger,
      title: 'Forge auto-approve config',
      message: parsedAutoApproveDeny.warnings.join(' '),
      variant: 'warning',
      duration: 10_000,
    })
  }
  const autoApproveDenyRules: ReadonlyArray<AutoApproveDenyRule> = parsedAutoApproveDeny.rules

  const parsedSandboxedDeny = parseAutoApproveDenyRules(
    config.sandbox?.permissions?.sandboxed?.deny,
    'sandbox.permissions.sandboxed.deny',
  )
  const parsedHostDeny = parseAutoApproveDenyRules(
    config.sandbox?.permissions?.host?.deny,
    'sandbox.permissions.host.deny',
  )
  const sandboxPermissionWarnings = [...parsedSandboxedDeny.warnings, ...parsedHostDeny.warnings]
  for (const warning of sandboxPermissionWarnings) {
    logger.log(warning)
  }
  if (sandboxPermissionWarnings.length > 0 && !isForgeWorktreeDir(dataDir, directory)) {
    publishToast({
      client: forgeClient,
      directory,
      logger,
      title: 'Forge sandbox permissions config',
      message: sandboxPermissionWarnings.join(' '),
      variant: 'warning',
      duration: 10_000,
    })
  }
  const sandboxModeDenyRules = {
    sandboxed: parsedSandboxedDeny.rules,
    host: parsedHostDeny.rules,
  }

  let sandboxManager: ReturnType<typeof createSandboxManager> | null = null
  const runtime = createMsbRuntime(logger)
  if (!isSandboxConfigEnabled(config)) {
    logger.log('Sandbox disabled via config (sandbox.enabled=false); running in worktree-only mode')
  } else {
    const sandboxMountConfigs = resolveSandboxMountConfigs(config)
    const publishedPortRange = resolvePublishedPortRange(config.sandbox?.network?.publishedPorts, logger)
    try {
      const sandboxConfig: Parameters<typeof createSandboxManager>[1] = {
        image: config.sandbox?.image ?? DEFAULT_SANDBOX_IMAGE,
        projectId,
        toolOutputDir: resolveOpencodeToolOutputDir(),
        tmpDir: resolveOpencodeTmpDir(),
        listSkillPaths: async (dir) => (await forgeClient.skill.list({ directory: dir })).map((entry) => entry.path),
        fallbackSkillsDir: resolveSkillsDir(),
        sourceProjectDir: projectRoot,
        mountProjectReadonly: config.sandbox?.mountProjectReadonly,
        buildContextDir: resolveBundledContainerDir(),
        templateBuildArgs: resolveTemplateBuildArgs(config),
        templateImageExtensions: resolveTemplateImageExtensions(config),
        resolveOverrides: (worktreeName) => isHostSessionManagerKey(projectId, worktreeName)
          ? sandboxPreferences.getDesired(projectId)?.overrides
          : readSandboxOverrides(loopsRepo.get(projectId, worktreeName)?.sandboxSettings),
        resolveIdleTimeout: (worktreeName) => isFolderManagerKey(projectId, worktreeName)
          ? FOLDER_SANDBOX_IDLE_TIMEOUT
          : undefined,
        resolvePublishedPortRange: (worktreeName) => isHostSessionManagerKey(projectId, worktreeName)
          ? publishedPortRange
          : undefined,
      }
      if (sandboxMountConfigs.length > 0) sandboxConfig.customMounts = sandboxMountConfigs
      if (config.sandbox?.network) sandboxConfig.network = config.sandbox.network
      if (config.sandbox?.resources) sandboxConfig.resources = config.sandbox.resources
      sandboxManager = createSandboxManager(runtime, sandboxConfig, logger, defaultGitService)
      logger.log('Sandbox manager initialized')
    } catch (err) {
      logger.error('Failed to initialize msb sandbox manager; refusing to run worktree-only while sandbox is enabled', err)
      throw err
    }
  }

  let shellShimPath: string | null = null
  if (sandboxManager) {
    shellShimPath = process.platform === 'win32' ? null : ensureShellShim(dataDir, logger)
    if (!shellShimPath) {
      throw new Error('Sandbox shell shim unavailable on this host; refusing to run worktree-only mode while sandbox is enabled')
    }
  }
  if (sandboxManager && forgeClient) {
    const sandboxImage = config.sandbox?.image ?? DEFAULT_SANDBOX_IMAGE
    const buildContextDir = resolveBundledContainerDir()
    if (!existsSync(buildContextDir)) {
      publishToast({
        client: forgeClient,
        directory,
        logger,
        title: 'Sandbox build context missing',
        message: `Sandboxing is enabled but the bundled build context is missing at ${buildContextDir}. Reinstall opencode-forge, then build the template: ${formatTemplateBuildCommands(buildContextDir, sandboxImage, resolveTemplateBuildArgs(config), resolveTemplateImageExtensions(config))}`,
        variant: 'warning',
        duration: 10_000,
      })
    }
    void (async () => {
      try {
        const available = await runtime.checkAvailable()
        if (!available.available) {
          if (available.reason !== 'unknown') {
            publishToast({
              client: forgeClient,
              directory,
              logger,
              title: 'Sandbox unavailable',
              message: describeMsbUnavailable(available),
              variant: 'warning',
              duration: 10_000,
            })
          }
          return
        }
        const status = await runtime.checkTemplate(sandboxImage)
        if (status.kind === 'missing') {
          logger.log(`Sandbox template "${sandboxImage}" not found — publishing toast`)
          publishToast({
            client: forgeClient,
            directory,
            logger,
            title: 'Sandbox template not found',
            message: `Sandbox template "${sandboxImage}" is missing. Build it from the command palette: "Build sandbox template", or run: ${formatTemplateBuildCommands(buildContextDir, sandboxImage, resolveTemplateBuildArgs(config), resolveTemplateImageExtensions(config))}`,
            variant: 'warning',
            duration: 10_000,
          })
        } else if (status.kind === 'failed') {
          logger.log(`Sandbox template check failed: ${status.detail}`)
          publishToast({
            client: forgeClient,
            directory,
            logger,
            title: 'Sandbox template check failed',
            message: status.detail,
            variant: 'warning',
            duration: 10_000,
          })
        } else if (status.kind === 'unknown') {
          logger.log(`Sandbox template check could not run: ${status.detail}`)
        }
      } catch (err: unknown) {
        logger.log(`Sandbox image check: ${errorMessage(err)}`)
      }
    })()
  }

  const { createPendingTeardownRegistry } = await import('../workspace/pending-teardown')
  const pendingTeardowns = createPendingTeardownRegistry()

  const { createForgeWorkspaceAdapter } = await import('../workspace/forge-adapter')
  host.registerWorkspaceAdapter(createForgeWorkspaceAdapter({
    dataDir,
    logger,
    sandboxManager,
    gitService: defaultGitService,
    getTeardownContext: (loopName) => pendingTeardowns.get(loopName),
    worktreeOpencodeConfig: config.loop?.worktreeOpencodeConfig,
    codeGraphEnabled: isCodeGraphEnabled(config),
  }))
  logger.log(`Registered forge workspace adapter (worktrees under ${forgeWorktreesRoot(dataDir)})`)

  const db = initializeDatabase(dataDir, { completedLoopTtlMs: config.completedLoopTtlMs })

  const autoApproveRepo = createSessionAutoApproveRepo(db)
  try {
    const purgedAutoApproves = autoApproveRepo.purgeExpired(Date.now())
    if (purgedAutoApproves > 0) {
      logger.log(`Startup: purged ${purgedAutoApproves} expired session auto-approve flag(s)`)
    }
  } catch (err) {
    logger.error('Failed to purge expired session auto-approve flags', err)
  }

  const autoApproveFlagTouchCache = new LRUCache<number>(1000)
  const AUTO_APPROVE_FLAG_TOUCH_INTERVAL_MS = 60 * 60 * 1000
  const touchAutoApproveFlag = (sessionID: string): void => {
    const now = Date.now()
    const lastTouched = autoApproveFlagTouchCache.get(sessionID)
    if (lastTouched !== undefined && now - lastTouched < AUTO_APPROVE_FLAG_TOUCH_INTERVAL_MS) return
    try {
      autoApproveRepo.touch(projectId, sessionID, now)
      autoApproveFlagTouchCache.set(sessionID, now)
    } catch (err) {
      logger.debug(`[auto-approve] touch failed for ${sessionID}: ${errorMessage(err)}`)
    }
  }

  const PLANS_WRITE_METHODS = [
    'writeForSession',
    'deleteForSession',
    'promote',
  ] as const satisfies ReadonlyArray<keyof ReturnType<typeof createPlansRepo>>

  const loopsRepo = createLoopsRepo(db, logger)
  const sandboxPreferences = createSessionSandboxPreferencesRepo(db)
  const plansRepo = withWriteNotifications(createPlansRepo(db), PLANS_WRITE_METHODS, notifyPlansChanged)
  const reviewFindingsRepo = withWriteNotifications(
    createReviewFindingsRepo(db),
    ['write', 'delete', 'deleteByLoopName'],
    notifyLoopsChanged,
  )
  const sectionPlansRepo = createSectionPlansRepo(db)
  const loopSessionUsageRepo = withWriteNotifications(
    createLoopSessionUsageRepo(db),
    ['upsertSessionUsage', 'deleteLoop'],
    notifyLoopsChanged,
  )
  const loopTransitionsRepo = createLoopTransitionsRepo(db)
  const planAmendmentsRepo = createPlanAmendmentsRepo(db)
  const loopAttemptsRepo = createLoopAttemptsRepo(db)
  const loopChecksRepo = createLoopChecksRepo(db)
  const teamBoardRepo = createTeamBoardRepo(db)
  const unregisterTeamBoardRepo = registerTeamBoardRepo(teamBoardRepo, logger)

  const notifyLoopChange = createLoopChangeNotifier({
    directory,
    projectId,
    publishLoopsChanged: notifyLoopsChanged,
    logger,
  })

  const loopHandler = createLoopEventHandler(loopsRepo, plansRepo, reviewFindingsRepo, projectId, forgeClient, logger, () => config, sandboxManager || undefined, dataDir, config.loop, sectionPlansRepo, notifyLoopChange, pendingTeardowns, loopSessionUsageRepo, loopTransitionsRepo, planAmendmentsRepo, directory, defaultGitService, loopAttemptsRepo, loopChecksRepo)

  const { agents, applyConfig } = createForgeAgentConfig(config)

  const compactionConfig: CompactionConfig | undefined = config.compaction
  const messagesTransformConfig = config.messagesTransform
  const sessionHooks = createSessionHooks(projectId, logger, compactionConfig)

  let cleanupPromise: Promise<void> | null = null

  let sessionSandboxProjectId: string | null = null
  let sessionSandboxProvider: SessionSandboxProvider | null = null

  const cleanup = (): Promise<void> => {
    if (cleanupPromise) {
      return cleanupPromise
    }
    cleanupPromise = (async () => {
      logger.log('Cleaning up plugin resources...')
      
      process.removeListener('exit', handleExit)
      process.removeListener('SIGINT', handleSigint)
      process.removeListener('SIGTERM', handleSigterm)
      unregisterTuiEventEmitter?.()

      logger.log('Loop: active loops preserved during plugin cleanup')
      
      loopHandler.clearAllRetryTimeouts()

      try {
        if (sessionSandboxProjectId && sessionSandboxProvider) {
          await releaseSessionSandboxController(sessionSandboxProjectId, sessionSandboxProvider)
        }
      } catch (err) {
        logger.error('Error during session sandbox controller disposal', err)
      } finally {
        unregisterTeamBoardRepo()
        closeDatabase(db)
        logger.log('Plugin cleanup complete')
      }
    })()
    return cleanupPromise
  }

  const handleSigint = cleanup
  const handleSigterm = cleanup
  const handleExit = () => {}

  process.once('exit', handleExit)
  process.once('SIGINT', handleSigint)
  process.once('SIGTERM', handleSigterm)

  const forgeAttachExecDeps = {
    projectId,
    directory,
    config,
    logger,
    dataDir,
    client: forgeClient,
    plansRepo,
    loopsRepo,
    loopHandler,
    loop: loopHandler.loop,
    sandboxManager,
    sectionPlansRepo,
    reviewFindingsRepo,
    pendingTeardowns,
  }
  const forgeSessionAttachHook = createForgeSessionAttachHook({
    client: forgeClient,
    execDeps: forgeAttachExecDeps,
    projectId,
    directory,
    logger,
  })
  const forgeSessionMessageAttachHook = createForgeSessionMessageAttachHook({
    client: forgeClient,
    execDeps: forgeAttachExecDeps,
    projectId,
    directory,
    logger,
  })

  const parentSessionLookup = createParentSessionLookup({ client: forgeClient, directory, loop: loopHandler.loop, logger })
  loopHandler.loop.setParentSessionLookup(parentSessionLookup)
  loopHandler.loop.superviseOwnedLoops()
  const sessionIdentityLookup = createSessionIdentityLookup({ client: forgeClient, directory, loop: loopHandler.loop })
  const hostSessionIdentityLookup = createSessionIdentityLookup(
    { client: forgeClient, directory, loop: loopHandler.loop, negativeTtlMs: HOST_SESSION_IDENTITY_TTL_MS },
    true,
    HOST_SESSION_IDENTITY_TTL_MS,
  )
  const sessionDirectoryLookup = async (sessionId: string) => (await sessionIdentityLookup(sessionId))?.directory ?? null
  const sessionLoopResolver = createSessionLoopResolver({
    loop: loopHandler.loop,
    getParentSessionId: parentSessionLookup,
    getSessionDirectory: sessionDirectoryLookup,
    logger,
  })
  const resolveAutoApproveFlag = async (sessionID: string) => {
    const flag = await resolveSessionAutoApproveFlag({
      sessionID,
      isEnabled: (id) => autoApproveRepo.isEnabled(projectId, id, Date.now()),
      getParentId: parentSessionLookup,
      isInActiveLoop: async (id) => (await sessionLoopResolver.resolveActiveLoopForSession(id)) !== null,
    })
    if (!flag.enabled && flag.error !== undefined) {
      logger.log(`[auto-approve] session flag lookup failed for ${sessionID}: ${errorMessage(flag.error)}`)
    }
    return flag
  }
  const loopPermissionPatcher = createLoopPermissionPatcher({
    client: forgeClient,
    sessionLoopResolver,
    directory,
    logger,
    getPermissionOptions: (workspaceId) => resolveLoopPermissionOptionsForWorkspace(forgeClient, config, workspaceId),
  })
  const hostSessionProvider: SessionSandboxProvider = {
    worktree: isForgeWorktreeDir(dataDir, directory),
    getParentSessionId: parentSessionLookup,
    getSessionIdentity: hostSessionIdentityLookup,
    pinSessionIfNew: (sessionId, desired) => pinSessionIfNew(sessionId, desired),
  }
  const sharedSessionSandbox = acquireSessionSandboxController(projectId, hostSessionProvider, (getCurrent) => {
    const forwarding = sessionSandboxProviderForwarding(getCurrent)
    const controllerDb = initializeDatabase(dataDir, { completedLoopTtlMs: config.completedLoopTtlMs })
    return {
      close: () => closeDatabase(controllerDb),
      controller: createSessionSandboxController({
        projectId,
        directory: projectRoot,
        preferences: createSessionSandboxPreferencesRepo(controllerDb),
        sandboxManager: sandboxManager ?? createUnavailableSandboxLifecycleManager(runtime),
        hostSessionsDefault: isHostSessionsDefaultEnabled(config),
        getParentSessionId: forwarding.getParentSessionId,
        getSessionIdentity: forwarding.getSessionIdentity,
        pinSessionIfNew: forwarding.pinSessionIfNew,
        onChange: () => emitTuiEvent(projectId, { type: 'hostSandboxChanged', projectId }),
        logger,
      }),
    }
  })
  sessionSandboxProjectId = projectId
  sessionSandboxProvider = hostSessionProvider
  void sharedSessionSandbox.started.catch((err) => logger.error('Session sandbox controller failed to start', err))

  const wakeSessionSandbox = (): void => {
    void sharedSessionSandbox.controller.reconcileNow().catch((err) => {
      logger.log(`[sandbox] immediate reconcile failed: ${errorMessage(err)}`)
    })
  }

  const pinNegativeCache = new LRUCache<true>(500)

  const pinSessionIfNew = async (
    sessionId: string,
    desired: SessionSandboxDesiredState,
  ): Promise<boolean | undefined> => {
    if (desired.defaultEnabled === undefined || desired.defaultEnabled === isHostSessionsDefaultEnabled(config)) {
      return undefined
    }
    const threshold = desired.defaultSetAt ?? desired.requestedAt
    const negativeKey = `${sessionId}:${threshold}`
    if (pinNegativeCache.get(negativeKey)) return undefined
    try {
      const visited = new Set<string>()
      let rootInfo: Session | null = null
      let currentId: string | null = sessionId
      for (let depth = 0; currentId !== null && depth <= MAX_SESSION_ANCESTOR_DEPTH; depth++) {
        if (visited.has(currentId)) {
          pinNegativeCache.set(negativeKey, true)
          return undefined
        }
        visited.add(currentId)
        const info = await forgeClient.session.get({ sessionID: currentId, directory })
        rootInfo = info
        currentId = info.parentID ?? null
      }
      if (!rootInfo || rootInfo.parentID || rootInfo.workspaceID) {
        pinNegativeCache.set(negativeKey, true)
        return undefined
      }
      if (rootInfo.projectID && rootInfo.projectID !== projectId) {
        pinNegativeCache.set(negativeKey, true)
        return undefined
      }
      if (isForgeWorktreeDir(dataDir, rootInfo.directory)) {
        pinNegativeCache.set(negativeKey, true)
        return undefined
      }
      if (loopsRepo.getBySessionId(projectId, rootInfo.id)) {
        pinNegativeCache.set(negativeKey, true)
        return undefined
      }
      if (Object.hasOwn(desired.sessions, rootInfo.id)) return desired.sessions[rootInfo.id]
      const createdAt = rootInfo.time?.created
      if (!createdAt || createdAt < threshold) {
        pinNegativeCache.set(negativeKey, true)
        return undefined
      }
      const pinned = sandboxPreferences.pinDesiredSessionDefault(projectId, rootInfo.id, createdAt)
      if (!pinned) {
        const latest = sandboxPreferences.getDesired(projectId)
        return latest && Object.hasOwn(latest.sessions, rootInfo.id) ? latest.sessions[rootInfo.id] : undefined
      }
      emitTuiEvent(projectId, { type: 'hostSandboxChanged', projectId })
      if (pinned.sessions[rootInfo.id] === true) wakeSessionSandbox()
      return pinned.sessions[rootInfo.id]
    } catch (err) {
      if (err instanceof ForgeClientError && err.kind === 'not-found') {
        pinNegativeCache.set(negativeKey, true)
      }
      logger.log(`[sandbox] failed to pin the host sandbox default for session ${sessionId}: ${errorMessage(err)}`)
      return undefined
    }
  }

  const forgetHostSandboxSession = (sessionID: string | undefined): void => {
    if (!sessionID) return
    try {
      const desired = sandboxPreferences.getDesired(projectId)
      const revision = randomUUID()
      const next = withoutSandboxSession(desired, sessionID, revision)
      if (!next || next === desired) return
      sandboxPreferences.updateDesired(projectId, (current) => withoutSandboxSession(current, sessionID, revision) ?? next)
      emitTuiEvent(projectId, { type: 'hostSandboxChanged', projectId })
      wakeSessionSandbox()
    } catch (err) {
      logger.log(`[sandbox] failed to drop sandbox preference for deleted session ${sessionID}: ${errorMessage(err)}`)
    }
  }

  const moveHostSandboxSession = (sessionID: string | undefined, projectID: string | undefined): void => {
    if (!sessionID || !projectID) return
    if (projectID === projectId) pinNegativeCache.clear()
    try {
      const affectedProjectIds = sandboxPreferences.moveDesiredSession(sessionID, projectID, randomUUID())
      for (const affectedProjectId of affectedProjectIds) {
        emitTuiEvent(affectedProjectId, { type: 'hostSandboxChanged', projectId: affectedProjectId })
      }
      if (affectedProjectIds.includes(projectId)) wakeSessionSandbox()
    } catch (err) {
      logger.log(`[sandbox] failed to move sandbox preference for session ${sessionID} to project ${projectID}: ${errorMessage(err)}`)
    }
  }

  const pinHostSandboxSession = (info: Session | undefined): void => {
    if (!info || !info.id || info.parentID || info.workspaceID) return
    if (info.projectID && info.projectID !== projectId) return
    try {
      if (isForgeWorktreeDir(dataDir, info.directory)) return
      if (loopsRepo.getBySessionId(projectId, info.id)) return
      const desired = sandboxPreferences.getDesired(projectId)
      if (desired?.defaultEnabled === undefined || desired.defaultEnabled === isHostSessionsDefaultEnabled(config)) return
      const pinned = sandboxPreferences.pinDesiredSessionDefault(projectId, info.id)
      if (!pinned) return
      emitTuiEvent(projectId, { type: 'hostSandboxChanged', projectId })
      if (pinned.sessions[info.id] === true) wakeSessionSandbox()
    } catch (err) {
      logger.log(`[sandbox] failed to pin the host sandbox default for session ${info.id}: ${errorMessage(err)}`)
    }
  }

  const resolveSandboxForSession = createUnifiedSandboxResolver({
    resolveActiveLoopForSession: sessionLoopResolver.resolveActiveLoopForSession,
    resolveLoopSandbox: (resolved, opts) => resolveSandboxContextForLoop(sandboxManager, resolved, logger, opts),
    resolveHostSandbox: async (sessionID, opts) => {
      await sharedSessionSandbox.controller.start()
      return sharedSessionSandbox.controller.resolveSandboxForSession(sessionID, opts)
    },
  })

  const sandboxMessageHook = createSandboxMessageHook({
    resolveSandboxForSession: (sessionID, opts) => resolveSandboxForSession(sessionID, opts),
    probe: createEnvironmentProbe(logger),
    logger,
  })

  const executionService = createForgeExecutionService({
    projectId,
    directory,
    config,
    logger,
    dataDir,
    client: forgeClient,
    plansRepo,
    loopsRepo,
    loopHandler,
    loop: loopHandler.loop,
    sandboxManager,
    sectionPlansRepo,
    reviewFindingsRepo,
    loopSessionUsageRepo,
    pendingTeardowns,
  })

  const tui = createTuiRpcService({
    projectId,
    dataDir,
    config,
    loopsRepo,
    plansRepo,
    sandboxPreferences,
    reconcileInterruptedStarts: () => loopHandler.loop.reconcileInterruptedStarts(),
    async restartLoop(request) {
      if (request.sandbox) {
        const invalid = describeInvalidLoopSecrets(request.sandbox)
        if (invalid) return { error: invalid }
      }
      const response = await executionService.dispatch(
        { surface: 'api', projectId, directory: projectRoot },
        {
          type: 'loop.restart',
          selector: { kind: 'exact', name: request.loopName },
          force: request.force ?? true,
          auditorModel: request.auditorModel,
          auditorVariant: request.auditorVariant,
          auditorFallbackModels: request.auditorFallbackModels,
          executionFallbackModels: request.executionFallbackModels,
          executionModel: request.executionModel,
          executionVariant: request.executionVariant,
          executionAgent: request.executionAgent,
          auditorAgent: request.auditorAgent,
          postActionAgent: request.postActionAgent,
          postActionModel: request.postActionModel,
          postActionVariant: request.postActionVariant,
          expectedStartedAt: request.expectedStartedAt,
          sandboxSecrets: request.sandbox,
        },
      )
      return response.ok
        ? { sessionId: response.data.sessionId }
        : { error: response.error.message }
    },
    async pauseLoop(request) {
      const response = await executionService.dispatch(
        { surface: 'api', projectId, directory: projectRoot },
        { type: 'loop.pause', loopName: request.loopName },
      )
      return response.ok
        ? {
            loopName: response.data.loopName,
            status: response.data.status,
            changed: response.data.changed,
          }
        : { error: response.error.message }
    },
    async resumeLoop(request) {
      const response = await executionService.dispatch(
        { surface: 'api', projectId, directory: projectRoot },
        { type: 'loop.resume', loopName: request.loopName },
      )
      return response.ok
        ? {
            loopName: response.data.loopName,
            status: response.data.status,
            sessionId: response.data.sessionId,
            changed: response.data.changed,
          }
        : { error: response.error.message }
    },
    async cancelLoop(request) {
      const response = await executionService.dispatch(
        { surface: 'api', projectId, directory: projectRoot },
        {
          type: 'loop.cancel',
          selector: { kind: 'exact', name: request.loopName },
          cleanupWorktree: false,
          idempotent: true,
        },
      )
      return response.ok
        ? {
            loopName: response.data.loopName,
            status: response.data.status,
            changed: response.data.changed,
          }
        : { error: response.error.message }
    },
    onHostSandboxChanged: () => {
      emitTuiEvent(projectId, { type: 'hostSandboxChanged', projectId })
      wakeSessionSandbox()
    },
    logger,
  })

  const dashboard = createDashboardService({
    db,
    loopsRepo,
    plansRepo,
    sectionPlansRepo,
    reviewFindingsRepo,
    loopSessionUsageRepo,
    loopTransitionsRepo,
    amendmentsRepo: planAmendmentsRepo,
  })

  const ctx: ToolContext = {
    projectId,
    directory,
    config,
    logger,
    db,
    dataDir,
    loopHandler,
    loop: loopHandler.loop,
    client: forgeClient,
    cleanup,
    sandboxManager,
    plansRepo,
    reviewFindingsRepo,
    loopsRepo,
    sectionPlansRepo,
    loopSessionUsageRepo,
    loopChecksRepo,
    pendingTeardowns,
    resolveActiveLoopForSession: sessionLoopResolver.resolveActiveLoopForSession,
  }

  const tools = createTools(ctx)
  const runLoopStatus = createLoopStatusRunner(ctx)
  const toolExecuteBeforeHook = createToolExecuteBeforeHook(ctx, {
    resolveActiveLoopForSession: sessionLoopResolver.resolveActiveLoopForSession,
  })
  const toolExecuteAfterHook = createToolExecuteAfterHook(ctx, {
    resolveActiveLoopForSession: sessionLoopResolver.resolveActiveLoopForSession,
  })
  const planApprovalEventHook = createPlanApprovalEventHook(ctx)
  const planCaptureEventHook = createPlanCaptureEventHook(ctx)
  const sandboxBeforeHook = createSandboxToolBeforeHook({
    resolveSandboxForSession,
    logger,
  })
  const sandboxAfterHook = createSandboxToolAfterHook({
    resolveSandboxForSession,
    logger,
  })
  const getSessionDirectory = async (id: string) => (await hostSessionIdentityLookup(id))?.directory ?? null
  const teamBeforeHook = createTeamToolBeforeHook({
    client: forgeClient,
    logger,
    getSessionDirectory,
  })
  const teamAfterHook = createTeamToolAfterHook({
    client: forgeClient,
    logger,
    getSessionDirectory,
  })
  const teamEventHook = createTeamEventHook({ client: forgeClient, logger })
  const teamInstructionsSync = createTeamInstructionsSync({ client: forgeClient, logger })
  const teamNoticeProvider = createTeamNoticeProvider({ client: forgeClient, logger })

  const architectReminderFor = (agent: string | undefined): string | null => {
    if (messagesTransformConfig?.enabled === false) return null
    if (agent !== agents.architect.displayName) return null
    return buildArchitectReminder()
  }

  const systemAddendumFor = (agent: string | undefined): string | null => {
    if (!agent) return null
    for (const definition of Object.values(agents)) {
      if (definition.displayName === agent) return definition.systemAddendum ?? null
    }
    return null
  }

  const executeTuiPlan = async (input: ForgeExecutePlanInput): Promise<ForgeExecutePlanOutput> => {
    const execCtx: ForgeExecutionRequestContext = {
      surface: 'tui',
      projectId,
      directory,
    }
    if (input.sessionId) execCtx.sourceSessionId = input.sessionId
    const source: PlanSource = { kind: 'inline', planText: input.plan }
    const executionModel = input.executionModel || undefined
    const executionVariant = input.executionVariant || undefined
    const executionAgent = normalizeAgentName(input.executionAgent)

    if (input.sandbox?.secrets && input.sandbox.secrets.length > 0) {
      if (input.mode !== 'loop') return { error: 'Sandbox secrets are only supported for loop executions' }
      if (!isSandboxEnabled(config, sandboxManager) || input.sandbox.enabled === false) {
        return { error: 'Sandbox secrets require a sandboxed loop' }
      }
      const invalid = describeInvalidLoopSecrets(input.sandbox)
      if (invalid) return { error: invalid }
    }

    if (input.mode === 'execute-here') {
      if (!input.sessionId) return { error: 'Execute here requires a current session' }
      const response = await executionService.dispatch(execCtx, {
        type: 'plan.execute.here',
        source,
        targetSessionId: input.sessionId,
        title: input.title,
        executionModel,
        executionVariant,
        executionAgent,
      })
      return response.ok ? { sessionId: response.data.sessionId } : { error: response.error.message }
    }

    if (input.mode === 'new-session') {
      const response = await executionService.dispatch(execCtx, {
        type: 'plan.execute.newSession',
        source,
        title: input.title,
        executionModel,
        executionVariant,
        executionAgent,
        lifecycle: { deleteSessionOnPromptFailure: true },
      })
      return response.ok ? { sessionId: response.data.sessionId } : { error: response.error.message }
    }

    const response = await executionService.dispatch(execCtx, buildStartLoopCommand({
      source,
      title: input.title,
      loopName: input.loopName?.trim() ? slugify(input.loopName) : undefined,
      branch: input.branch?.trim() || undefined,
      baseRef: input.baseRef?.trim() || undefined,
      maxIterations: input.maxIterations ?? config.loop?.defaultMaxIterations ?? 0,
      executionModel,
      auditorModel: input.auditorModel || undefined,
      executionVariant,
      auditorVariant: input.auditorVariant || undefined,
      auditorFallbackModels: input.auditorFallbackModels,
      executionFallbackModels: input.executionFallbackModels,
      executionAgent,
      auditorAgent: normalizeAgentName(input.auditorAgent),
      postActionAgent: normalizeAgentName(input.postActionAgent),
      postActionModel: input.postActionModel || undefined,
      postActionVariant: input.postActionVariant || undefined,
      hostSessionId: input.sessionId || undefined,
      sandbox: readLoopSandboxSettings(input.sandbox),
      requestKey: input.requestKey?.trim() || undefined,
      lifecycle: { startWatchdog: true },
    }))
    if (!response.ok) return { error: response.error.message }
    const launched: ForgeExecutePlanSuccess = {
      sessionId: response.data.sessionId,
      loopName: response.data.loopName,
    }
    if (response.data.worktreeBranch) launched.branch = response.data.worktreeBranch
    if (response.data.worktreeDir) launched.worktreeDir = response.data.worktreeDir
    if (response.data.workspaceId) launched.workspaceId = response.data.workspaceId
    if (response.data.deduped !== undefined) launched.deduped = response.data.deduped
    if (response.data.status !== undefined) launched.status = response.data.status
    return launched
  }

  const loopDefaults = (): ForgeLoopDefaults => {
    const models: NonNullable<ForgeLoopDefaults['models']> = {}
    if (config.executionModel) models.execution = config.executionModel
    if (config.executionVariant) models.executionVariant = config.executionVariant
    if (config.auditorModel) models.auditor = config.auditorModel
    if (config.auditorVariant) models.auditorVariant = config.auditorVariant
    if (config.loop?.postAction?.model) models.postAction = config.loop.postAction.model
    if (config.loop?.postAction?.variant) models.postActionVariant = config.loop.postAction.variant
    const defaults: ForgeLoopDefaults = {
      maxIterations: config.loop?.defaultMaxIterations ?? 0,
      sandbox: {
        available: isSandboxEnabled(config, sandboxManager),
        resources: resolveSandboxResources(config.sandbox?.resources),
        allowLan: resolveSandboxAllowLan(config.sandbox?.network?.allowLan),
      },
      agents: {
        execution: resolveLoopExecutionAgent(config),
        auditor: resolveLoopAuditorAgent(config),
        postAction: resolveLoopPostActionAgent(config),
      },
    }
    if (Object.keys(models).length > 0) defaults.models = models
    return defaults
  }

  const loopMinionModel = async (sessionID: string): Promise<string | null> => {
    const resolved = await sessionLoopResolver.resolveActiveLoopForSession(sessionID)
    if (!resolved) return null
    const state = loopHandler.loop.service.getActiveState(resolved.loopName)
    if (!state) return null
    const chain = buildExecutionModelChain(config, state)
    const choice = auditorModelChoiceAt(chain, state.executionFallbackIndex ?? 0)
    if (!choice.model) return null
    const base = `${choice.model.providerID}/${choice.model.modelID}`
    return choice.variant ? `${base}#${choice.variant}` : base
  }

  const handleProviderRetry = async (input: {
    sessionId: string
    agent: string
    model: { providerID: string; modelID: string }
    error: ProviderErrorSignal
    willRetry: boolean
    attempt: number
  }): Promise<{ model?: { providerID: string; modelID: string }; variant?: string; delayMs: number } | null> => {
    if (loopHandler.loop.listActive().length === 0) return null
    return loopHandler.loop.handleProviderRetry(input)
  }

  const sandboxTemplate = {
    start: (): ForgeSandboxTemplateBuildOutput => {
      const tag = config.sandbox?.image ?? DEFAULT_SANDBOX_IMAGE
      const contextDir = resolveBundledContainerDir()
      return startSandboxTemplateBuild({
        contextDir,
        tag,
        deps: {
          runCommand,
          loadTemplate: (tar, ref) => runtime.loadTemplate(tar, ref),
          logger,
          tmpDir: tmpdir(),
          buildArgs: resolveTemplateBuildArgs(config),
          extensions: resolveTemplateImageExtensions(config),
        },
        onSettled: (result) => {
          if (!forgeClient) return
          if (result.ok) {
            publishToast({
              client: forgeClient,
              directory,
              logger,
              title: 'Sandbox template ready',
              message: `Sandbox template ${tag} built and loaded successfully`,
              variant: 'success',
              duration: 5000,
            })
            return
          }
          publishToast({
            client: forgeClient,
            directory,
            logger,
            title: 'Sandbox template build failed',
            message: result.message,
            variant: 'error',
            duration: 10_000,
          })
        },
      })
    },
    status: (): ForgeSandboxTemplateBuildStatus => readSandboxTemplateBuildStatus({
      contextDir: resolveBundledContainerDir(),
      tag: config.sandbox?.image ?? DEFAULT_SANDBOX_IMAGE,
    }),
  }

  const resolveSandboxForDirectory = async (
    targetDirectory: string,
    opts?: { throwOnRestoreError?: boolean },
  ): Promise<SandboxContext | null> => {
    const state = loopHandler.loop.service.findActiveByWorktreeDir(targetDirectory)
    if (!state) return null
    return resolveSandboxContextForLoop(sandboxManager, state, logger, opts)
  }

  const resolveShellSandbox = async (sessionID: string): Promise<SandboxContext | null> => {
    if (!shellShimPath) return null
    await sharedSessionSandbox.controller.start()
    if (loopHandler.loop.listActive().length === 0 && sharedSessionSandbox.controller.isIdle()) return null
    return resolveSandboxForSession(sessionID, { throwOnRestoreError: true })
  }

  const getSessionAutoApproveState = async (sessionID: string): Promise<ForgeAutoApproveState> => {
    const flag = await resolveAutoApproveFlag(sessionID)
    if (flag.enabled) {
      return { enabled: true, ownerSessionId: flag.flagOwnerId, inherited: flag.flagOwnerId !== sessionID }
    }
    if (flag.error !== undefined) {
      return { error: `Could not resolve auto-approve state: ${errorMessage(flag.error)}` }
    }
    return { enabled: false, inherited: false }
  }

  const setSessionAutoApprove = async (sessionID: string, enabled: boolean): Promise<ForgeAutoApproveState> => {
    const state = await getSessionAutoApproveState(sessionID)
    if ('error' in state) return state
    if (state.enabled && state.inherited) {
      return { error: `Auto-approve is inherited from parent session ${state.ownerSessionId}; toggle it there` }
    }
    if (enabled) {
      let activeLoop: Awaited<ReturnType<typeof sessionLoopResolver.resolveActiveLoopForSession>>
      try {
        activeLoop = await sessionLoopResolver.resolveActiveLoopForSession(sessionID)
      } catch (err) {
        return { error: `Could not verify that this session is not in a loop: ${errorMessage(err)}` }
      }
      if (activeLoop) return { error: 'Loop sessions already auto-approve everything not denied' }
      try {
        autoApproveRepo.enable(projectId, sessionID, Date.now())
      } catch (err) {
        return { error: `Auto-approve toggle failed: ${errorMessage(err)}` }
      }
    } else {
      try {
        autoApproveRepo.disable(projectId, sessionID)
      } catch (err) {
        return { error: `Auto-approve toggle failed: ${errorMessage(err)}` }
      }
    }
    emitTuiEvent(projectId, { type: 'autoApproveChanged', projectId, sessionId: sessionID })
    return getSessionAutoApproveState(sessionID)
  }

  const sessionCommands = createSessionControlCommands({
    getHostSandboxState: () => tui.getHostSandboxState(),
    requestHostSandbox: (request) => tui.requestHostSandbox(request),
    reconcileHostSandbox: () => sharedSessionSandbox.controller.reconcileNow(),
    getParentSessionId: parentSessionLookup,
    resolveActiveLoopForSession: async (sessionId) => {
      const resolved = await sessionLoopResolver.resolveActiveLoopForSession(sessionId)
      return resolved ? { loopName: resolved.loopName, sandbox: resolved.sandbox ?? false } : null
    },
    getSessionAutoApproveState,
    setSessionAutoApprove,
    getLoopStatus: (input) => runLoopStatus(input),
  })

  return {
    tools,
    applyConfig,
    chatMessage: async (input, output) => {
      touchAutoApproveFlag(input.sessionID)
      await forgeSessionMessageAttachHook(input)
      await loopPermissionPatcher.ensurePatched({ sessionID: input.sessionID })
      await sessionHooks.onMessage(input, output)
    },
    syncSandboxInstructions: async (sessionID, entries) => {
      await sandboxMessageHook(sessionID, entries)
    },
    syncTeamInstructions: async (sessionID, entries) => {
      await teamInstructionsSync(sessionID, entries)
    },
    onEvent: async (input) => {
      await planCaptureEventHook(input)
      await loopHandler.onEvent(input)
      await loopPermissionPatcher.onSessionCreated(input)
      await forgeSessionAttachHook(input)
      await sessionHooks.onEvent(input)
      await teamEventHook(input)
      await planApprovalEventHook(input)
      if (input.event.type === FORGE_EVENT_TYPES.sessionDeleted) forgetHostSandboxSession(input.event.properties.sessionID)
      if (input.event.type === FORGE_EVENT_TYPES.sessionMoved) {
        moveHostSandboxSession(input.event.properties.sessionID, input.event.properties.projectID)
      }
      if (input.event.type === FORGE_EVENT_TYPES.sessionCreated) pinHostSandboxSession(input.event.properties.info)
    },
    toolBefore: async (input, output) => {
      let resolved: Awaited<ReturnType<typeof sessionLoopResolver.resolveActiveLoopForSession>> | null = null
      try {
        resolved = await sessionLoopResolver.resolveActiveLoopForSession(input.sessionID)
      } catch (err) {
        logger.debug(`[tool-before] loop resolution failed for session ${input.sessionID}: ${errorMessage(err)}`)
      }
      if (resolved) {
        logger.log(`[tool-before] ${input.tool} callID=${input.callID} session=${input.sessionID} loop=${resolved.loopName} sandbox=${resolved.sandbox ? 'yes' : 'no'}`)
        if (resolved.active) {
          loopHandler.recordActivity(resolved.loopName, `tool-before:${input.tool}`)
          await loopPermissionPatcher.ensurePatched({ sessionID: input.sessionID, resolved })
        }
      }
      await toolExecuteBeforeHook!(input, output)
      await sandboxBeforeHook!(input, output)
      await teamBeforeHook(input, output)
      recordActiveToolCall(input.sessionID, input.callID, input.tool, extractToolTimeoutMs(input.tool, output.args))
    },
    toolAfter: async (input, output) => {
      clearActiveToolCall(input.sessionID, input.callID)
      let resolved: Awaited<ReturnType<typeof sessionLoopResolver.resolveActiveLoopForSession>> | null = null
      try {
        resolved = await sessionLoopResolver.resolveActiveLoopForSession(input.sessionID)
      } catch (err) {
        logger.debug(`[tool-after] loop resolution failed for session ${input.sessionID}: ${errorMessage(err)}`)
      }
      if (resolved) {
        logger.log(`[tool-after] ${input.tool} callID=${input.callID} output=${output.output?.slice(0, 200)}`)
        if (resolved.active) {
          loopHandler.recordActivity(resolved.loopName, `tool-after:${input.tool}`)
        }
      }
      await sandboxAfterHook!(input, output)
      await toolExecuteAfterHook!(input, output)
    },
    teamToolCompleted: async (input) => {
      await teamAfterHook(input)
    },
    teamNotices: teamNoticeProvider,
    teamToolFailed: (callID) => clearPendingReadRevisions(callID),
    compacting: async (input, output) => {
      logger.log(`Compacting triggered`)
      await sessionHooks.onCompacting(input, output)
      try {
        const resolved = await sessionLoopResolver.resolveActiveLoopForSession(input.sessionID)
        const state = resolved ? loopHandler.loop.service.getActiveState(resolved.loopName) : null
        if (state && state.sessionId === input.sessionID && state.phase === 'coding') {
          output.context.push(LOOP_COMPACTION_CONTEXT)
        }
      } catch (err) {
        logger.log(`[compacting] loop resolution failed for session ${input.sessionID}: ${errorMessage(err)}`)
      }
    },
    architectReminderFor,
    systemAddendumFor,
    executeTuiPlan,
    loopDefaults,
    loopMinionModel,
    handleProviderRetry,
    sandboxTemplate,
    resolveSandboxForDirectory,
    resolveShellSandbox,
    autoApprovesPermissions: async (sessionID) => {
      const flag = await resolveAutoApproveFlag(sessionID)
      if (flag.enabled) {
        touchAutoApproveFlag(flag.flagOwnerId)
        return true
      }
      if (config.sandbox?.autoApprovePermissions === false) return false
      try {
        return (await resolveShellSandbox(sessionID)) !== null
      } catch (err) {
        logger.log(`[sandbox] permission auto-approval skipped for ${sessionID}: ${errorMessage(err)}`)
        return false
      }
    },
    getSessionAutoApproveState,
    setSessionAutoApprove,
    autoApproveDenyRules,
    sandboxModeDenyRules,
    tui,
    sessionCommands,
    dashboard,
    logger,
    cleanup,
    shellShimPath,
  }
}
