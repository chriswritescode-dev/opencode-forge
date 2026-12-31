import { tool, type ToolDefinition } from './tool'
import type { ToolContext } from './types'
import { formatLoopCheckQueueStatus, getLoopCheckQueueStatus } from '../loop/check-queue'
import {
  TEAM_ENTRY_DETAILS_MAX_LENGTH,
  TEAM_ENTRY_KINDS,
  TEAM_ENTRY_MAX_FILES,
  TEAM_ENTRY_TEXT_MAX_LENGTH,
  TEAM_NOTE_KINDS,
  postNote,
  readTeamBoard,
  resolveTeamLiveness,
  resolveTeamMember,
  teamIdFor,
} from '../services/team-board'

const z = tool.schema

export function createTeamNoteTool(ctx: ToolContext): ToolDefinition {
  return tool({
    description: 'Post or update a shared team board entry visible to agents under the same orchestrator. Put a one-line summary in text (pushed inline via <team-activity>) and any longer context in details (fetched on demand via team-read). Use for changed interfaces, discoveries, findings, constraints, or brief updates — not progress chatter.',
    args: {
      text: z.string().trim().min(1).max(TEAM_ENTRY_TEXT_MAX_LENGTH).describe('One-line headline pushed to siblings'),
      details: z.string().trim().min(1).max(TEAM_ENTRY_DETAILS_MAX_LENGTH).optional().describe('Optional detailed body fetched on demand via team-read'),
      kind: z.enum(TEAM_NOTE_KINDS).optional().describe('Entry category (default: note)'),
      key: z.string().trim().min(1).max(100).optional().describe('Optional stable key to update an existing entry in place'),
      files: z.array(z.string().trim().min(1).max(200)).max(TEAM_ENTRY_MAX_FILES).optional().describe('Optional related file paths for filtering via team-read'),
    },
    execute: async (args, context) => {
      const member = await resolveTeamMember(ctx.client, context.sessionID)
      if (member === null) {
        return 'Could not resolve this session, so the note was not posted.'
      }
      const entry = postNote(teamIdFor(member), context.sessionID, args.text, {
        kind: args.kind,
        details: args.details,
        key: args.key,
        files: args.files,
      })
      return `Note #${entry.id} posted to the team.`
    },
  })
}

export function createTeamReadTool(ctx: ToolContext): ToolDefinition {
  return tool({
    description: 'Read entries and recently edited sibling files from the shared team board. Call with no arguments for active sibling edits and a compact index; pass id or ids to fetch full details for specific entries, or filter by kind, file, or query.',
    args: {
      id: z.number().int().positive().optional().describe('Fetch one entry by id (includes details)'),
      ids: z.array(z.number().int().positive()).min(1).max(20).optional().describe('Fetch multiple entries by id (includes details)'),
      kind: z.enum(TEAM_ENTRY_KINDS).optional().describe('Filter by entry kind'),
      file: z.string().trim().min(1).max(200).optional().describe('Filter entries mentioning this file path'),
      query: z.string().trim().min(1).max(200).optional().describe('Case-insensitive substring search across entries'),
      includeDetails: z.boolean().optional().describe('Include full details in filtered listings (default: true for id/ids, false otherwise)'),
      limit: z.number().int().min(1).max(50).optional().describe('Maximum entries to return (default: 20)'),
    },
    execute: async (args, context) => {
      const member = await resolveTeamMember(ctx.client, context.sessionID)
      if (member === null) {
        return 'Could not resolve this session, so the team board could not be read.'
      }
      const isLive = await resolveTeamLiveness(ctx.client).catch(() => () => false)
      const board = readTeamBoard({
        teamID: teamIdFor(member),
        isLive,
        readerSessionID: context.sessionID,
        id: args.id,
        ids: args.ids,
        kind: args.kind,
        file: args.file,
        query: args.query,
        includeDetails: args.includeDetails,
        limit: args.limit,
      })
      if (args.id !== undefined || args.ids !== undefined) return board
      const activeLoop = await ctx.resolveActiveLoopForSession(context.sessionID).catch(() => null)
      if (!activeLoop?.active) return board
      const queueStatus = getLoopCheckQueueStatus(ctx.projectId, activeLoop.loopName)
      if (queueStatus === null) return board
      return `${board}\n\n${formatLoopCheckQueueStatus(queueStatus)}`
    },
  })
}
