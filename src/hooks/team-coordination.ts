import { readFile, stat } from 'fs/promises'
import { isAbsolute, relative } from 'path'
import type { ForgeClient, ForgeEvent } from '../client/port'
import { canonicalizePath } from '../sandbox/path'
import {
  beginFileWrites,
  captureFileReadRevisions,
  captureSessionReadRevs,
  captureSnapshotToken,
  clearPendingReadRevisions,
  filesNeedingBeforeWriteSnapshot,
  filesNeedingStaleDiffSnapshot,
  findReservedFilesForWrite,
  findStaleFilesForWrite,
  forgetTeamSession,
  formatReservedWriteError,
  formatStaleWriteError,
  formatTeamEvents,
  formatTeamStartupContext,
  getPendingReadContents,
  getSessionEditedFiles,
  hasPendingStaleNotices,
  hasTeam,
  hasTeamContextSeeded,
  hasUnseenTeamEvents,
  isSnapshotTokenValid,
  markTeamContextSeeded,
  MAX_SNAPSHOT_BYTES,
  needsReadSnapshot,
  postNote,
  recordFileEdits,
  recordFileReads,
  recordSnapshotIfRevisionMatches,
  releaseSessionReservations,
  resolveTeamMember,
  setPendingReadContents,
  takeStaleReads,
  takeTeamEvents,
  teamIdFor,
  truncateMemberLabel,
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
  readSnapshot?: (filePath: string) => Promise<string | undefined>
}

function resolveFiles(targets: ReadonlyArray<string>, directory: string): TeamFile[] {
  const canonicalDir = canonicalizePath(directory)
  const files: TeamFile[] = []
  for (const target of targets) {
    const key = resolveToolPath(target, directory)
    const rel = relative(canonicalDir, key)
    if (
      rel === '' ||
      rel === '..' ||
      rel.startsWith('../') ||
      rel.startsWith('..\\') ||
      isAbsolute(rel)
    ) {
      continue
    }
    files.push({ key, display: rel })
  }
  return files
}

async function readBoundedTextFile(filePath: string): Promise<string | undefined> {
  try {
    const info = await stat(filePath)
    if (!info.isFile()) return undefined
    if (info.size > MAX_SNAPSHOT_BYTES) return undefined
    const buffer = await readFile(filePath)
    if (buffer.byteLength > MAX_SNAPSHOT_BYTES) return undefined
    if (buffer.includes(0)) return undefined
    return buffer.toString('utf8')
  } catch {
    return undefined
  }
}

async function readCleanSnapshot(
  teamID: string,
  fileKey: string,
  readSnapshot: (filePath: string) => Promise<string | undefined>,
): Promise<{ content: string; token: { rev: number; writeEpoch: number } } | undefined> {
  const token = captureSnapshotToken(teamID, fileKey)
  if (token === null) return undefined
  const content = await readSnapshot(fileKey)
  if (content === undefined) return undefined
  if (!isSnapshotTokenValid(teamID, fileKey, token)) return undefined
  return { content, token }
}

async function readBoundedSnapshots(
  teamID: string,
  files: ReadonlyArray<TeamFile>,
  readSnapshot: (filePath: string) => Promise<string | undefined>,
): Promise<Map<string, string>> {
  const contents = new Map<string, string>()
  for (const file of files) {
    const snap = await readCleanSnapshot(teamID, file.key, readSnapshot)
    if (snap !== undefined) contents.set(file.key, snap.content)
  }
  return contents
}

const FILES_CHANGED_LABELS = new Set([
  'files changed',
  'changed files',
  'files modified',
  'modified files',
  'files changed this pass',
  'files touched',
  'files updated',
])

const BOILERPLATE_LABELS = new Set([
  ...FILES_CHANGED_LABELS,
  'behavior implemented',
  'changes',
  'what changed',
  'summary',
  'implemented',
  'done',
  'complete',
  'completed',
  'follow-up complete',
  'follow up complete',
  'validation',
  'validation run',
  'validation run and results',
  'results',
  'blockers',
  'notes',
  'report',
  'overview',
])

function cleanHeadlineLine(line: string): string {
  return line
    .replace(/^\s*(?:#{1,6}\s+|[-*+]\s+|\d+[.)]\s+)+/, '')
    .replace(/\*\*(.+?)\*\*/g, '$1')
    .replace(/__(.+?)__/g, '$1')
    .replace(/\s+/g, ' ')
    .trim()
    .replace(/^[*_#]+|[*_#]+$/g, '')
    .trim()
}

export function extractCompletedHeadline(
  reportText: string,
  editedFiles: ReadonlyArray<string>,
): string {
  let inFilesSection = false
  let firstFallbackLine = ''
  for (const rawLine of reportText.split('\n')) {
    if (rawLine.trim() === '') continue
    const isListItem = /^\s*(?:[-*+]|\d+[.)])\s+/.test(rawLine)
    const cleaned = cleanHeadlineLine(rawLine)
    if (cleaned === '') continue
    const normalized = cleaned.toLowerCase().replace(/[.!:]+$/, '').trim()
    if (FILES_CHANGED_LABELS.has(normalized)) {
      inFilesSection = true
      continue
    }
    if (
      (/^[^:]+:$/.test(cleaned) && cleaned.length <= 40) ||
      BOILERPLATE_LABELS.has(normalized)
    ) {
      inFilesSection = false
      continue
    }
    if (inFilesSection && isListItem) {
      if (firstFallbackLine === '') firstFallbackLine = cleaned
      continue
    }
    return truncateMemberLabel(cleaned, 160)
  }
  if (editedFiles.length > 0) {
    return truncateMemberLabel(`Edited ${editedFiles.slice(0, 5).join(', ')}`, 160)
  }
  if (firstFallbackLine !== '') return truncateMemberLabel(firstFallbackLine, 160)
  return 'Completed'
}

export function createTeamToolBeforeHook(deps: TeamBeforeHookDeps): ToolBeforeHook {
  const readSnapshot = deps.readSnapshot ?? readBoundedTextFile
  return async (input, output) => {
    if (input.tool === 'read') {
      try {
        const member = await resolveTeamMember(deps.client, input.sessionID)
        if (!member || member.parentID === null) return

        const teamID = teamIdFor(member)

        const targets = fileToolTargets(input.tool, output.args)
        if (targets.length === 0) return

        const directory = await deps.getSessionDirectory(input.sessionID)
        if (directory === null) return

        const files = resolveFiles(targets, directory)
        if (files.length === 0) return
        captureFileReadRevisions(
          teamID,
          input.callID,
          files.map((file) => file.key),
        )
        const contents = new Map<string, string>()
        for (const file of files) {
          if (!needsReadSnapshot(teamID, file.key)) continue
          captureFileReadRevisions(teamID, input.callID, [file.key])
          const snap = await readCleanSnapshot(teamID, file.key, readSnapshot)
          if (snap !== undefined) contents.set(file.key, snap.content)
        }
        setPendingReadContents(input.callID, contents)
      } catch (err) {
        deps.logger.debug(
          `[team] failed to capture read revisions for session ${input.sessionID}: ${errorMessage(err)}`,
        )
      }
      return
    }
    if (!WRITE_FILE_TOOLS.has(input.tool)) return

    const member = await resolveTeamMember(deps.client, input.sessionID)
    if (!member) return

    const teamID = teamIdFor(member)
    if (member.parentID === null) {
      const targets = fileToolTargets(input.tool, output.args)
      if (targets.length === 0) return
      const directory = await deps.getSessionDirectory(input.sessionID)
      if (directory === null) return
      const files = resolveFiles(targets, directory)
      if (files.length === 0) return
      if (hasTeam(teamID)) {
        for (const item of filesNeedingBeforeWriteSnapshot(teamID, input.sessionID, files)) {
          const snap = await readCleanSnapshot(teamID, item.file.key, readSnapshot)
          if (snap !== undefined) {
            recordSnapshotIfRevisionMatches(
              teamID,
              item.file.key,
              snap.token.rev,
              snap.content,
              snap.token.writeEpoch,
            )
          }
        }
      }
      beginFileWrites(
        teamID,
        input.callID,
        files.map((file) => file.key),
      )
      return
    }

    const targets = fileToolTargets(input.tool, output.args)
    if (targets.length === 0) return

    const directory = await deps.getSessionDirectory(input.sessionID)
    if (directory === null) {
      deps.logger.debug(
        `[team] could not resolve the directory for session ${input.sessionID}, so no stale-read check was performed`,
      )
      return
    }

    const files = resolveFiles(targets, directory)
    if (files.length === 0) return
    const entryReadRevByFile = captureSessionReadRevs(teamID, input.sessionID, files)
    const checkReserved = (): void => {
      const reservedFiles = findReservedFilesForWrite({
        teamID,
        sessionID: input.sessionID,
        files,
      })
      if (reservedFiles.length > 0) {
        throw new Error(
          formatReservedWriteError({
            teamID,
            tool: input.tool,
            reservedFiles,
            readerSessionID: input.sessionID,
          }),
        )
      }
    }
    const throwIfStale = (): void => {
      const staleFiles = findStaleFilesForWrite({
        teamID,
        sessionID: input.sessionID,
        files,
        memberCreatedAt: member.createdAt,
        messageID: input.messageID,
        entryReadRevByFile,
      })
      if (staleFiles.length > 0) {
        throw new Error(
          formatStaleWriteError({
            teamID,
            tool: input.tool,
            staleFiles,
            readerSessionID: input.sessionID,
          }),
        )
      }
    }
    checkReserved()
    const staleTargets = filesNeedingStaleDiffSnapshot({
      teamID,
      sessionID: input.sessionID,
      files,
      messageID: input.messageID,
      entryReadRevByFile,
    })
    if (staleTargets.length > 0) {
      for (const item of staleTargets) {
        const snap = await readCleanSnapshot(teamID, item.file.key, readSnapshot)
        if (snap !== undefined) {
          recordSnapshotIfRevisionMatches(
            teamID,
            item.file.key,
            snap.token.rev,
            snap.content,
            snap.token.writeEpoch,
          )
        }
      }
      checkReserved()
    }
    throwIfStale()
    const beforeTargets = filesNeedingBeforeWriteSnapshot(teamID, input.sessionID, files)
    if (beforeTargets.length > 0) {
      for (const item of beforeTargets) {
        const snap = await readCleanSnapshot(teamID, item.file.key, readSnapshot)
        if (snap !== undefined) {
          recordSnapshotIfRevisionMatches(
            teamID,
            item.file.key,
            snap.token.rev,
            snap.content,
            snap.token.writeEpoch,
          )
        }
      }
      checkReserved()
      throwIfStale()
    }
    beginFileWrites(
      teamID,
      input.callID,
      files.map((file) => file.key),
    )
  }
}

export function createTeamToolAfterHook(
  deps: TeamBeforeHookDeps,
): (input: ToolAfterInput) => Promise<void> {
  const readSnapshot = deps.readSnapshot ?? readBoundedTextFile
  return async (input) => {
    if (input.tool !== 'read' && !WRITE_FILE_TOOLS.has(input.tool)) return
    try {
      const member = await resolveTeamMember(deps.client, input.sessionID)
      if (!member) return
      const teamID = teamIdFor(member)
      if (member.parentID === null) {
        if (input.tool === 'read' || !hasTeam(teamID)) return
      }

      const targets = fileToolTargets(input.tool, input.args)
      if (targets.length === 0) return

      const directory = await deps.getSessionDirectory(input.sessionID)
      if (directory === null) return

      const files = resolveFiles(targets, directory)
      if (files.length === 0) return
      if (input.tool === 'read') {
        const captured = getPendingReadContents(input.callID)
        const contentByFile = captured ?? (await readBoundedSnapshots(teamID, files, readSnapshot))
        recordFileReads(teamID, input.sessionID, files, input.callID, contentByFile)
      } else {
        recordFileEdits(teamID, input.sessionID, files)
      }
    } catch (err) {
      deps.logger.debug(`[team] tool-after failed for session ${input.sessionID}: ${errorMessage(err)}`)
    } finally {
      clearPendingReadRevisions(input.callID)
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
        !hasPendingStaleNotices(teamID, sessionID)
      ) {
        return null
      }

      const notice = formatTeamEvents(
        teamID,
        takeTeamEvents({ teamID, sessionID, isLive: () => true, since: member.createdAt }),
        takeStaleReads(teamID, sessionID),
        sessionID,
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
      releaseSessionReservations(teamID, sessionID)
      if (!hasTeam(teamID)) return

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

      const headline = extractCompletedHeadline(reportText, editedFiles)

      const noteOptions: PostNoteOptions = {
        kind: 'completed',
        key: `completed:${sessionID}`,
      }
      if (reportText !== '') noteOptions.details = reportText
      if (editedFiles.length > 0) noteOptions.files = editedFiles
      postNote(teamID, sessionID, headline, noteOptions)
    } catch (err) {
      deps.logger.error(`[team] event hook failed for session ${sessionID}: ${errorMessage(err)}`)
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
      const value = formatTeamStartupContext({ teamID, sessionID })
      await entries.put({ sessionID, key: TEAM_INSTRUCTION_KEY, value })
      markTeamContextSeeded(sessionID)
    } catch (err) {
      deps.logger.debug(`[team] instruction sync failed for session ${sessionID}: ${errorMessage(err)}`)
    }
  }
}
