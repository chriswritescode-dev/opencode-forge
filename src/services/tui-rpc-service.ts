import { randomUUID } from 'node:crypto'
import type { PluginConfig, Logger } from '../types'
import type { LoopsRepo, LoopRow } from '../storage/repos/loops-repo'
import type { PlansRepo } from '../storage/repos/plans-repo'
import type { SessionSandboxDesiredState, SessionSandboxPreferencesRepo } from '../storage/repos/session-sandbox-preferences-repo'
import { getRestartability } from '../loop/restartability'
import { forgeWorktreesRoot, listForgeWorktreeDirs, loopBranchExists } from '../workspace/forge-naming'
import { isHostSessionsDefaultEnabled, isSandboxConfigEnabled } from '../sandbox/context'
import { readSandboxOverrides } from '../sandbox/loop-settings'
import { errorMessage } from '../utils/error-message'
import type { LoopInfo } from '../utils/tui-models'
import {
  FORGE_HOST_SANDBOX_DISABLED_ERROR,
  type ForgeHostSandboxSetInput,
  type ForgeHostSandboxSetOutput,
  type ForgeHostSandboxState,
  type ForgeHostSandboxStateOutput,
  type ForgeLoopCancelOutput,
  type ForgeLoopPauseOutput,
  type ForgeLoopRefInput,
  type ForgeLoopRestartInput,
  type ForgeLoopRestartOutput,
  type ForgeLoopResumeOutput,
  type ForgeLoopsOutput,
  type ForgeLoopSidebarOutput,
  type ForgeSessionPlanOutput,
  type ForgeWorktreesOutput,
} from '../host/forge-rpc'

export interface TuiRpcServiceDeps {
  projectId: string
  dataDir: string
  config: PluginConfig
  loopsRepo: LoopsRepo
  plansRepo: PlansRepo
  sandboxPreferences: SessionSandboxPreferencesRepo
  restartLoop(request: ForgeLoopRestartInput): Promise<ForgeLoopRestartOutput>
  pauseLoop(request: ForgeLoopRefInput): Promise<ForgeLoopPauseOutput>
  resumeLoop(request: ForgeLoopRefInput): Promise<ForgeLoopResumeOutput>
  cancelLoop(request: ForgeLoopRefInput): Promise<ForgeLoopCancelOutput>
  reconcileInterruptedStarts: () => Promise<string[]>
  onHostSandboxChanged?: () => void
  logger: Logger
}

export interface TuiRpcService {
  listLoops(): Promise<ForgeLoopsOutput>
  listLoopSidebar(limit: number): ForgeLoopSidebarOutput
  listWorktrees(): ForgeWorktreesOutput
  getSessionPlan(sessionId: string, projectId?: string): ForgeSessionPlanOutput
  restartLoop(request: ForgeLoopRestartInput): Promise<ForgeLoopRestartOutput>
  pauseLoop(request: ForgeLoopRefInput): Promise<ForgeLoopPauseOutput>
  resumeLoop(request: ForgeLoopRefInput): Promise<ForgeLoopResumeOutput>
  cancelLoop(request: ForgeLoopRefInput): Promise<ForgeLoopCancelOutput>
  getHostSandboxState(): ForgeHostSandboxStateOutput
  requestHostSandbox(request: ForgeHostSandboxSetInput): ForgeHostSandboxSetOutput
}

function rowToLoopInfo(row: LoopRow): LoopInfo {
  const restartability = getRestartability({
    loopName: row.loopName,
    status: row.status,
    terminationReason: row.terminationReason,
    worktree: row.worktree,
    worktreeDir: row.worktreeDir,
    active: row.status === 'running',
  }, {
    branchExists: () => loopBranchExists(row, row.projectDir),
  })
  return {
    name: row.loopName,
    status: row.status,
    phase: row.phase,
    iteration: row.iteration,
    maxIterations: row.maxIterations,
    sessionId: row.currentSessionId,
    restartable: restartability.restartable,
    restartRequiresForce: restartability.restartRequiresForce,
    restartBlockedMessage: restartability.restartBlockedMessage,
    startedAt: new Date(row.startedAt).toISOString(),
    firstPromptSent: row.firstPromptSentAt != null,
    requestKey: row.requestKey ?? undefined,
    executionModel: row.executionModel ?? undefined,
    executionVariant: row.executionVariant ?? undefined,
    auditorModel: row.auditorModel ?? undefined,
    auditorVariant: row.auditorVariant ?? undefined,
    executionAgent: row.executionAgent ?? undefined,
    auditorAgent: row.auditorAgent ?? undefined,
    postActionAgent: row.postActionAgent ?? undefined,
    postActionModel: row.postActionModel ?? undefined,
    postActionVariant: row.postActionVariant ?? undefined,
    branch: row.worktreeBranch ?? undefined,
  }
}

export function createTuiRpcService(deps: TuiRpcServiceDeps): TuiRpcService {
  return {
    async listLoops(): Promise<ForgeLoopsOutput> {
      try {
        await deps.reconcileInterruptedStarts()
        return { loops: deps.loopsRepo.listAll(deps.projectId).map((row) => rowToLoopInfo(row)) }
      } catch (err) {
        return { error: errorMessage(err) }
      }
    },

    listLoopSidebar(limit: number): ForgeLoopSidebarOutput {
      try {
        return { loops: deps.loopsRepo.listSidebarRows(deps.projectId, limit) }
      } catch (err) {
        return { error: errorMessage(err) }
      }
    },

    listWorktrees(): ForgeWorktreesOutput {
      const root = forgeWorktreesRoot(deps.dataDir)
      try {
        return { root, dirs: listForgeWorktreeDirs(deps.dataDir) }
      } catch (err) {
        return { error: errorMessage(err) }
      }
    },

    getSessionPlan(sessionId: string, projectId?: string): ForgeSessionPlanOutput {
      try {
        return { plan: deps.plansRepo.getForSession(projectId ?? deps.projectId, sessionId)?.content ?? null }
      } catch (err) {
        return { error: errorMessage(err) }
      }
    },

    async restartLoop(request: ForgeLoopRestartInput): Promise<ForgeLoopRestartOutput> {
      try {
        return await deps.restartLoop(request)
      } catch (err) {
        deps.logger.error('TUI loop restart failed', err)
        return { error: errorMessage(err) }
      }
    },

    async pauseLoop(request: ForgeLoopRefInput): Promise<ForgeLoopPauseOutput> {
      try {
        return await deps.pauseLoop(request)
      } catch (err) {
        deps.logger.error('TUI loop pause failed', err)
        return { error: errorMessage(err) }
      }
    },

    async resumeLoop(request: ForgeLoopRefInput): Promise<ForgeLoopResumeOutput> {
      try {
        return await deps.resumeLoop(request)
      } catch (err) {
        deps.logger.error('TUI loop resume failed', err)
        return { error: errorMessage(err) }
      }
    },

    async cancelLoop(request: ForgeLoopRefInput): Promise<ForgeLoopCancelOutput> {
      try {
        return await deps.cancelLoop(request)
      } catch (err) {
        deps.logger.error('TUI loop cancel failed', err)
        return { error: errorMessage(err) }
      }
    },

    getHostSandboxState(): ForgeHostSandboxStateOutput {
      try {
        const pair = deps.sandboxPreferences.getPair(deps.projectId)
        const state: ForgeHostSandboxState = {
          configEnabled: isSandboxConfigEnabled(deps.config),
          hostSessionsDefault: isHostSessionsDefaultEnabled(deps.config),
          desired: pair.desired,
          applied: pair.applied,
          controller: pair.controller,
        }
        const activeLoops = deps.loopsRepo.listByStatus(deps.projectId, ['running'])
        if (activeLoops.length > 0) {
          state.activeLoopSandboxes = Object.fromEntries(activeLoops.map((loop) => [loop.currentSessionId, loop.sandbox]))
        }
        return state
      } catch (err) {
        return { error: errorMessage(err) }
      }
    },

    requestHostSandbox(request: ForgeHostSandboxSetInput): ForgeHostSandboxSetOutput {
      if (!isSandboxConfigEnabled(deps.config)) {
        return { error: FORGE_HOST_SANDBOX_DISABLED_ERROR }
      }
      if (request.enabled === undefined && request.overrides === undefined) {
        return { error: 'Host sandbox request changes nothing: pass enabled or overrides' }
      }
      let revision: string
      try {
        revision = randomUUID()
        const now = Date.now()
        deps.sandboxPreferences.updateDesired(deps.projectId, (current) => {
          const sessions = { ...(current?.sessions ?? {}) }
          if (request.enabled !== undefined) sessions[request.sessionId] = request.enabled
          const overrides = request.overrides !== undefined ? readSandboxOverrides(request.overrides) : current?.overrides
          const desired: SessionSandboxDesiredState = {
            version: 2,
            revision,
            sessions,
            requestedAt: now,
          }
          const defaultEnabled = request.enabled !== undefined ? request.enabled : current?.defaultEnabled
          if (defaultEnabled !== undefined) desired.defaultEnabled = defaultEnabled
          const defaultSetAt = request.enabled !== undefined ? now : (current?.defaultEnabled !== undefined ? (current.defaultSetAt ?? current.requestedAt) : undefined)
          if (defaultSetAt !== undefined) desired.defaultSetAt = defaultSetAt
          if (overrides) desired.overrides = overrides
          return desired
        })
      } catch (err) {
        return { error: errorMessage(err) }
      }
      deps.onHostSandboxChanged?.()
      return { revision }
    },
  }
}
