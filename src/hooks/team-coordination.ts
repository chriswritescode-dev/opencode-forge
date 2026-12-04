import { isAbsolute, relative } from 'path'
import type { ForgeClient, ForgeEvent } from '../client/port'
import { canonicalizePath } from '../sandbox/path'
import {
  claimFiles,
  foreignClaimOwners,
  forgetTeamSession,
  formatTeamEvents,
  formatTeamStartupContext,
  getSessionEditedFiles,
  hasStaleReads,
  hasTeam,
  hasTeamContextSeeded,
  hasTeamWaits,
  hasUnseenTeamEvents,
  markTeamContextSeeded,
  postNote,
  recordFileEdits,
  recordFileReads,
  recordWait,
  resolveTeamLiveness,
  resolveTeamMember,
  takeFreedFiles,
  takeStaleReads,
  takeTeamEvents,
  teamIdFor,
  teamMemberLabel,
  type PostNoteOptions,
  type TeamFile,
} from '../services/team-board'
import type { Logger } from '../types'
import { errorMessage } from '../utils/error-message'
import { FORGE_EVENT_TYPES } from '../host/v2-events'
import { type SessionInstructionEntries } from './sandbox-message'
import { fileToolTargets, resolveToolPath, WRITE_FILE_TOOLS } from './sandbox-tools'
import type { ToolAfterInput, ToolBeforeHook } from './tool-hook-types'

export const TEAM_INSTRUCTION_KEY = 'forge-team'

interface TeamCoordinationDeps {
  client: Pick<ForgeClient, 'session'>
  logger: Logger
}

interface TeamBeforeHookDeps extends TeamCoordinationDeps {
  getSessionDirectory: (sessionID: string) => Promise<string | null>
}

function fileDisplay(key: string, directory: string): string {
  const rel = relative(canonicalizePath(directory), key)
  if (rel.startsWith('..') || isAbsolute(rel)) return key
  return rel
}

function resolveFiles(targets: ReadonlyArray<string>, directory: string): TeamFile[] {
  return targets.map((target) => {
    const key = resolveToolPath(target, directory)
    return { key, display: fileDisplay(key, directory) }
  })
}

export function createTeamToolBeforeHook(deps: TeamBeforeHookDeps): ToolBeforeHook {
  return async (input, output) => {
    if (!WRITE_FILE_TOOLS.has(input.tool)) return

    const member = await resolveTeamMember(deps.client, input.sessionID)
    if (!member || !member.parentID) return
    const teamID = teamIdFor(member)

    const targets = fileToolTargets(input.tool, output.args)
    if (targets.length === 0) return

    const directory = await deps.getSessionDirectory(input.sessionID)
    if (directory === null) {
      deps.logger.debug(
        `[team] could not resolve the directory for session ${input.sessionID}, so no claim was made`,
      )
      return
    }

    const files = resolveFiles(targets, directory)

    const isLive = foreignClaimOwners(teamID, input.sessionID, files.map((file) => file.key)).length > 0
      ? await resolveTeamLiveness(deps.client).catch((err) => {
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

export function createTeamToolAfterHook(
  deps: TeamBeforeHookDeps,
): (input: ToolAfterInput) => Promise<void> {
  return async (input) => {
    if (input.tool !== 'read' && !WRITE_FILE_TOOLS.has(input.tool)) return
    try {
      const member = await resolveTeamMember(deps.client, input.sessionID)
      if (!member) return
      const teamID = teamIdFor(member)
      if (member.parentID === null && !hasTeam(teamID)) return

      const targets = fileToolTargets(input.tool, input.args)
      if (targets.length === 0) return

      const directory = await deps.getSessionDirectory(input.sessionID)
      if (directory === null) return

      const files = resolveFiles(targets, directory)
      if (input.tool === 'read') {
        recordFileReads(teamID, input.sessionID, files)
      } else {
        recordFileEdits(teamID, input.sessionID, files)
      }
    } catch (err) {
      deps.logger.debug(`[team] tool-after failed for session ${input.sessionID}: ${errorMessage(err)}`)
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

      const teamID = teamIdFor(member)
      if (
        !hasUnseenTeamEvents(teamID, sessionID) &&
        !hasTeamWaits(teamID, sessionID) &&
        !hasStaleReads(teamID, sessionID)
      ) {
        return null
      }

      const isLive = await resolveTeamLiveness(deps.client)
      const notice = formatTeamEvents(
        teamID,
        takeTeamEvents({ teamID, sessionID, isLive, since: member.createdAt }),
        takeFreedFiles({ teamID, sessionID, isLive }),
        takeStaleReads(teamID, sessionID),
      )
      return notice === '' ? null : notice
    } catch (err) {
      deps.logger.debug(`[team] notice provider failed for session ${sessionID}: ${errorMessage(err)}`)
      return null
    }
  }
}

export function createTeamEventHook(
  deps: TeamCoordinationDeps,
): (input: { event: ForgeEvent }) => Promise<void> {
  return async (input) => {
    if (input.event.type === FORGE_EVENT_TYPES.sessionDeleted) {
      const sessionID = input.event.properties.sessionID
      if (sessionID) forgetTeamSession(sessionID)
      return
    }
    if (input.event.type !== FORGE_EVENT_TYPES.sessionIdle) return

    const sessionID = input.event.properties.sessionID
    if (!sessionID) return
    try {
      const member = await resolveTeamMember(deps.client, sessionID)
      if (!member || member.parentID === null) return
      const teamID = teamIdFor(member)

      const messages = await deps.client.session.messages({ sessionID, limit: 6 }).catch(() => [])

      let reportText = ''
      let isLastAssistant = true
      for (let i = messages.length - 1; i >= 0; i -= 1) {
        const msg = messages[i]!
        if (msg.info.role !== 'assistant') continue
        const text = msg.parts
          .filter((part) => part.type === 'text' && part.text !== undefined)
          .map((part) => part.text!.trim())
          .filter((part) => part !== '')
          .join('\n')
        if (isLastAssistant && msg.info.error && text === '') {
          reportText = ''
          break
        }
        isLastAssistant = false
        if (text !== '') {
          reportText = text
          break
        }
      }

      const editedFiles = getSessionEditedFiles(teamID, sessionID)
      if (reportText === '' && editedFiles.length === 0) return

      let headline: string
      if (reportText !== '') {
        const firstLine =
          reportText.split('\n').find((line) => line.replace(/^[\s#*-]+/, '').trim() !== '') ??
          reportText.split('\n').find((line) => line.trim() !== '') ??
          ''
        headline = firstLine.replace(/^[\s#*-]+/, '').replace(/\s+/g, ' ').trim().slice(0, 160)
      } else {
        headline = ''
      }
      if (headline === '') {
        headline = editedFiles.length > 0 ? `Edited ${editedFiles.slice(0, 5).join(', ')}` : 'Completed'
      } else if (editedFiles.length > 0) {
        headline += ` (edited: ${editedFiles.slice(0, 3).join(', ')}${editedFiles.length > 3 ? `, +${editedFiles.length - 3} more` : ''})`
      }

      const noteOptions: PostNoteOptions = {
        kind: 'completed',
        key: `completed:${sessionID}`,
      }
      if (reportText !== '') noteOptions.details = reportText
      if (editedFiles.length > 0) noteOptions.files = editedFiles
      postNote(teamID, sessionID, headline, noteOptions)
    } catch (err) {
      deps.logger.debug(`[team] event hook failed for session ${sessionID}: ${errorMessage(err)}`)
    }
  }
}

export function createTeamInstructionsSync(
  deps: TeamCoordinationDeps,
): (sessionID: string, entries: SessionInstructionEntries) => Promise<void> {
  return async (sessionID, entries) => {
    if (hasTeamContextSeeded(sessionID)) return
    try {
      const member = await resolveTeamMember(deps.client, sessionID)
      if (!member) return
      if (member.parentID === null) {
        markTeamContextSeeded(sessionID)
        return
      }

      const existing = (await entries.list(sessionID)).some((entry) => entry.key === TEAM_INSTRUCTION_KEY)
      if (existing) {
        markTeamContextSeeded(sessionID)
        return
      }

      const teamID = teamIdFor(member)
      const isLive = hasTeam(teamID)
        ? await resolveTeamLiveness(deps.client).catch(() => () => false)
        : () => false
      const value = formatTeamStartupContext({ teamID, sessionID, isLive })
      await entries.put({ sessionID, key: TEAM_INSTRUCTION_KEY, value })
      markTeamContextSeeded(sessionID)
    } catch (err) {
      deps.logger.debug(`[team] instruction sync failed for session ${sessionID}: ${errorMessage(err)}`)
    }
  }
}
