import { isAbsolute, relative } from 'path'
import type { ForgeClient, SessionStatusEntry } from '../client/port'
import { canonicalizePath } from '../sandbox/path'
import {
  claimFiles,
  foreignClaimOwners,
  formatTeamEvents,
  hasTeamWaits,
  hasUnseenTeamEvents,
  recordWait,
  resolveTeamMember,
  takeFreedFiles,
  takeTeamEvents,
  teamMemberLabel,
  type TeamFile,
} from '../services/team-board'
import type { Logger } from '../types'
import { errorMessage } from '../utils/error-message'
import { fileToolTargets, resolveToolPath, WRITE_FILE_TOOLS } from './sandbox-tools'
import type { ToolBeforeHook } from './tool-hook-types'

interface TeamCoordinationDeps {
  client: Pick<ForgeClient, 'session'>
  logger: Logger
}

interface TeamBeforeHookDeps extends TeamCoordinationDeps {
  getSessionDirectory: (sessionID: string) => Promise<string | null>
}

async function buildLivenessPredicate(deps: TeamCoordinationDeps): Promise<(sessionID: string) => boolean> {
  const statuses = await deps.client.session.status()
  return (sessionID: string): boolean => {
    const entry: SessionStatusEntry | undefined = statuses[sessionID]
    return entry !== undefined && entry.type !== 'idle'
  }
}

function fileDisplay(key: string, directory: string): string {
  const rel = relative(canonicalizePath(directory), key)
  if (rel.startsWith('..') || isAbsolute(rel)) return key
  return rel
}

export function createTeamToolBeforeHook(deps: TeamBeforeHookDeps): ToolBeforeHook {
  return async (input, output) => {
    if (!WRITE_FILE_TOOLS.has(input.tool)) return

    const member = await resolveTeamMember(deps.client, input.sessionID)
    if (!member || !member.parentID) return
    const teamID = member.parentID

    const targets = fileToolTargets(input.tool, output.args)
    if (targets.length === 0) return

    const directory = await deps.getSessionDirectory(input.sessionID)
    if (directory === null) {
      deps.logger.debug(
        `[team] could not resolve the directory for session ${input.sessionID}, so no claim was made`,
      )
      return
    }

    const files: TeamFile[] = targets.map((target) => {
      const key = resolveToolPath(target, directory)
      return { key, display: fileDisplay(key, directory) }
    })

    const isLive = foreignClaimOwners(teamID, input.sessionID, files.map((file) => file.key)).length > 0
      ? await buildLivenessPredicate(deps).catch((err) => {
          deps.logger.error(
            `[team] status lookup failed for session ${input.sessionID}: ${errorMessage(err)}`,
          )
          return () => true
        })
      : () => false

    const conflict = claimFiles({ teamID, sessionID: input.sessionID, files, isLive, callID: input.callID })
    if (conflict) {
      recordWait(teamID, input.sessionID, conflict.file, conflict.ownerSessionID)
      throw new Error(
        `Refusing to ${input.tool} ${conflict.file.display}: ${teamMemberLabel(teamID, conflict.ownerSessionID)} is editing it. Continue with your other work; a later <team-activity> block will say when it is free. Then read it again and retry. Do not change it through the shell.`,
      )
    }
  }
}

export function createTeamNoticeProvider(
  deps: TeamCoordinationDeps,
): (sessionID: string) => Promise<string | null> {
  return async (sessionID) => {
    try {
      const member = await resolveTeamMember(deps.client, sessionID)
      if (!member) return null

      const teamIDs = member.parentID ? [member.parentID, sessionID] : [sessionID]
      const kept = teamIDs.filter(
        (teamID) => hasUnseenTeamEvents(teamID, sessionID) || hasTeamWaits(teamID, sessionID),
      )
      if (kept.length === 0) return null

      const isLive = await buildLivenessPredicate(deps)
      const notices = kept
        .map((teamID) =>
          formatTeamEvents(
            teamID,
            takeTeamEvents({ teamID, sessionID, isLive, since: member.createdAt }),
            takeFreedFiles({ teamID, sessionID, isLive }),
          ),
        )
        .filter((notice) => notice !== '')

      return notices.length === 0 ? null : notices.join('\n\n')
    } catch (err) {
      deps.logger.debug(`[team] notice provider failed for session ${sessionID}: ${errorMessage(err)}`)
      return null
    }
  }
}
