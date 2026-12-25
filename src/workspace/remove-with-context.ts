import type { ForgeClient } from '../client/port'
import type { PendingTeardownRegistry } from './pending-teardown'
import type { Logger } from '../types'
import { errorMessage } from '../utils/error-message'

export interface RemoveWithDeps {
  client: ForgeClient
  pendingTeardowns: PendingTeardownRegistry
  logger: Logger
}

export interface RemoveWithInput {
  workspaceId: string
  loopName: string
  action: 'remove-registration-only' | 'remove-fully'
}

export interface RemoveWithResult {
  ok: boolean
  error?: string
}

export async function removeForgeWorkspaceWithContext(
  deps: RemoveWithDeps,
  input: RemoveWithInput,
): Promise<RemoveWithResult> {
  const { client, pendingTeardowns, logger } = deps
  const { workspaceId, loopName, action } = input

  const doRemoveWorktree = action === 'remove-fully'
  const doCommit = false

  pendingTeardowns.set(loopName, {
    doCommit,
    doRemoveWorktree,
  })

  try {
    await client.workspace.remove({ id: workspaceId })
    logger.log(`[remove-with-context] removed workspace ${workspaceId} for loop ${loopName} (action=${action})`)
    return { ok: true }
  } catch (err) {
    const error = errorMessage(err)
    logger.error(`[remove-with-context] workspace.remove threw for ${workspaceId}`, err)
    return { ok: false, error }
  } finally {
    pendingTeardowns.clear(loopName)
  }
}
