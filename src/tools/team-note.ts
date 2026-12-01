import { tool, type ToolDefinition } from './tool'
import type { ToolContext } from './types'
import { hasTeam, postNote, resolveTeamMember, teamIdFor } from '../services/team-board'

const z = tool.schema

export function createTeamNoteTool(ctx: ToolContext): ToolDefinition {
  return tool({
    description: 'Post one short note to the other agents working in parallel under the same orchestrator, and to the orchestrator. Use it only for what they cannot see from file activity: a changed shared interface, type, or signature, or a constraint that affects their work. Other agents receive it attached to their next tool result. Not for progress updates or questions.',
    args: {
      text: z.string().trim().min(1).max(500).describe('The note, one short specific line'),
    },
    execute: async (args, context) => {
      const member = await resolveTeamMember(ctx.client, context.sessionID)
      if (member === null) {
        return 'Could not resolve this session, so the note was not posted.'
      }
      postNote(teamIdFor(member), context.sessionID, args.text)
      if (member.parentID !== null && hasTeam(context.sessionID)) {
        postNote(context.sessionID, context.sessionID, args.text)
      }
      return 'Note posted to the team.'
    },
  })
}
