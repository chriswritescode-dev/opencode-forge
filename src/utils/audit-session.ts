import type { ForgeClient, ModelRef } from '../client/port'
import type { Logger } from '../types'
import { createLoopSessionWithWorkspace } from './loop-session'
import { buildAuditSessionPermissionRuleset, type LoopPermissionRulesetOptions, DEFAULT_LOOP_AUDITOR_AGENT } from '../constants/loop'
import { formatAuditSessionTitle } from './session-titles'

export interface RunAuditSessionInput {
  client: ForgeClient
  loopName: string
  iteration: number
  worktreeDir: string
  workspaceId?: string
  auditorModel?: ModelRef
  prompt: string
  permissionOptions?: LoopPermissionRulesetOptions
  logger: Logger | Console
}

export interface RunAuditSessionResult {
  auditSessionId: string
  boundWorkspaceId?: string
  bindFailed: boolean
  bindError?: unknown
}

export async function createAuditSession(
  input: RunAuditSessionInput,
): Promise<RunAuditSessionResult | null> {
  const { client } = input
  const permission = buildAuditSessionPermissionRuleset(input.permissionOptions)
  const created = await createLoopSessionWithWorkspace({
    client,
    title: formatAuditSessionTitle(input.loopName, input.iteration),
    directory: input.worktreeDir,
    permission,
    workspaceId: input.workspaceId,
    loopName: input.loopName,
    logPrefix: `loop ${input.loopName} audit`,
    logger: input.logger,
  })
  if (!created) return null
  return {
    auditSessionId: created.sessionId,
    boundWorkspaceId: created.boundWorkspaceId,
    bindFailed: created.bindFailed,
    bindError: created.bindError,
  }
}

export interface AuditPromptInput {
  sessionId: string
  worktreeDir: string
  workspaceId?: string
  prompt: string
  auditorModel?: ModelRef
  auditorVariant?: string
  agent?: string
}

export async function promptAuditSession(
  client: ForgeClient,
  input: AuditPromptInput,
): Promise<{ ok: true } | { ok: false; error: unknown }> {
  const parts = [{ type: 'text' as const, text: input.prompt }]
  try {
    const params: Parameters<typeof client.session.promptAsync>[0] = {
      sessionID: input.sessionId,
      directory: input.worktreeDir,
      agent: input.agent ?? DEFAULT_LOOP_AUDITOR_AGENT,
      parts,
    }
    if (input.workspaceId) params.workspace = input.workspaceId
    if (input.auditorModel) params.model = input.auditorModel
    if (input.auditorVariant) params.variant = input.auditorVariant
    await client.session.promptAsync(params)
    return { ok: true }
  } catch (error) {
    return { ok: false, error }
  }
}

