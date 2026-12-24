import type { ForgeClient } from '../client/port'
import type { Logger, PluginConfig } from '../types'
import type { LoopSessionUsageRepo, LoopSessionUsageRow } from '../storage/repos/loop-session-usage-repo'
import type { LoopState } from './state'
import { summarizeAssistantUsage, type LoopUsageSummary, type UsageAttribution, type UsageRole } from './token-usage'
import { resolveUsageFallbackModelLabel } from '../utils/loop-helpers'

export interface UsageCaptureDeps {
  client: ForgeClient
  logger: Logger
  getConfig: () => PluginConfig
  getLoopExecutionModel: (loopName: string) => string | undefined
  projectId: string
  loopSessionUsageRepo?: LoopSessionUsageRepo
}

export interface SessionTreeUsageEntry {
  sessionId: string
  role: UsageRole
  summary: LoopUsageSummary
}

export interface CollectSessionTreeUsageInput {
  sessionId: string
  directory: string
  role: UsageRole
  fallbackModel?: string
  childFallbackModel?: string
  logger?: Logger
}

export async function collectSessionTreeUsage(
  client: ForgeClient,
  input: CollectSessionTreeUsageInput,
): Promise<SessionTreeUsageEntry[]> {
  const entries: SessionTreeUsageEntry[] = []
  const seen = new Set<string>([input.sessionId])

  async function readSession(sessionId: string, role: UsageRole, fallbackModel?: string): Promise<void> {
    try {
      const messages = await client.session.messages({
        sessionID: sessionId,
        directory: input.directory,
      })
      const attribution: UsageAttribution = { role, fallbackModel }
      entries.push({ sessionId, role, summary: summarizeAssistantUsage(messages, attribution) })
    } catch (err) {
      input.logger?.error(`Loop: failed to read usage for session ${sessionId}`, err)
    }
  }

  await readSession(input.sessionId, input.role, input.fallbackModel)

  const queue: string[] = [input.sessionId]
  while (queue.length > 0) {
    const parentId = queue.shift()!
    let children
    try {
      children = await client.session.children({ sessionID: parentId, directory: input.directory })
    } catch (err) {
      input.logger?.error(`Loop: failed to list child sessions for ${parentId}`, err)
      continue
    }
    for (const child of children) {
      if (seen.has(child.id)) continue
      seen.add(child.id)
      queue.push(child.id)
      const childRole: UsageRole = input.role === 'lead' ? 'code' : input.role
      const childFallbackModel = input.role === 'lead' ? input.childFallbackModel : input.fallbackModel
      await readSession(child.id, childRole, childFallbackModel)
    }
  }

  return entries
}

export interface UsageCapture {
  getFallbackModelForSession(state: LoopState, phase: LoopState['phase']): string | undefined
  captureLoopSessionUsage(input: {
    loopName: string
    sessionId: string
    directory: string
    role: UsageRole
    fallbackModel?: string
  }): Promise<void>
}

export function createUsageCapture(deps: UsageCaptureDeps): UsageCapture {
  const { client, logger, getConfig, getLoopExecutionModel, projectId, loopSessionUsageRepo } = deps

  function getFallbackModelForSession(state: LoopState, phase: LoopState['phase']): string | undefined {
    return resolveUsageFallbackModelLabel(getConfig(), state, phase)
  }

  async function captureLoopSessionUsage(input: {
    loopName: string
    sessionId: string
    directory: string
    role: UsageRole
    fallbackModel?: string
  }): Promise<void> {
    if (!loopSessionUsageRepo) {
      return
    }

    try {
      const entries = await collectSessionTreeUsage(client, {
        sessionId: input.sessionId,
        directory: input.directory,
        role: input.role,
        fallbackModel: input.fallbackModel,
        childFallbackModel: getLoopExecutionModel(input.loopName) ?? getConfig().executionModel,
        logger,
      })

      const capturedAt = Date.now()
      const rows: LoopSessionUsageRow[] = entries.flatMap((entry) => {
        if (entry.summary.perModel.length === 0) return []
        return entry.summary.perModel.map((modelUsage) => ({
          projectId,
          loopName: input.loopName,
          sessionId: entry.sessionId,
          role: entry.role,
          model: modelUsage.model,
          cost: modelUsage.cost,
          inputTokens: modelUsage.tokens.input,
          outputTokens: modelUsage.tokens.output,
          reasoningTokens: modelUsage.tokens.reasoning,
          cacheReadTokens: modelUsage.tokens.cacheRead,
          cacheWriteTokens: modelUsage.tokens.cacheWrite,
          messageCount: modelUsage.messageCount,
          capturedAt,
        }))
      })

      if (rows.length === 0) {
        logger.debug(`Loop: no assistant usage to capture for session ${input.sessionId}`)
        return
      }

      loopSessionUsageRepo.upsertSessionUsage(rows)
      logger.debug(`Loop: captured usage for session ${input.sessionId} (${input.role})`)
    } catch (err) {
      logger.error(`Loop: failed to capture usage for session ${input.sessionId}`, err)
    }
  }

  return {
    getFallbackModelForSession,
    captureLoopSessionUsage,
  }
}
