import { tool, type ToolCallContext } from './tool'
import type { ToolContext } from './types'
import { LOOP_COMPLETE_TOOL_NAME, LOOP_HANDOFF_TOOL_NAME, type LoopPhaseToolName } from '../constants/loop'
import { coderHandoffFields, postActionCompleteFields, type HandoffArgs } from '../loop/handoff'

export function createLoopHandoffTools(ctx: ToolContext) {
  async function record(toolName: LoopPhaseToolName, args: HandoffArgs, toolCtx: ToolCallContext): Promise<string> {
    const result = await ctx.loop.recordHandoff({ sessionId: toolCtx.sessionID, tool: toolName, args, signal: toolCtx.signal })
    if (!result.ok) return JSON.stringify({ error: result.error })
    const replaced = result.replaced ? ' It replaced your earlier handoff from this turn.' : ''
    return JSON.stringify({ ok: true, message: `Handoff recorded — end your turn now; make no further changes.${replaced}` })
  }

  return {
    [LOOP_HANDOFF_TOOL_NAME]: tool({
      description: 'Record the handoff for the current loop phase, then end your turn. The lead passes changes, deviations, verification, followUps and optional notes. The final reviewer passes only optional notes: findings written with review-write decide the verdict. Only the loop\'s current session may call this. After it succeeds, make no further changes.',
      args: {
        changes: coderHandoffFields.changes.optional().describe('Lead only: what changed and why. At least one entry.'),
        deviations: coderHandoffFields.deviations.unwrap().optional().describe('Lead only: where the implementation deviated from the plan and why.'),
        verification: coderHandoffFields.verification.optional().describe('Lead only: every check and its outcome. `pass` is accepted only when loop-check recorded a passing run of the same command and cwd on the current code. List a check you did not run as not-run and explain it in deviations.'),
        followUps: coderHandoffFields.followUps.unwrap().optional().describe('Lead only: work later sections or the final review must know about. Omit when there is none.'),
        notes: coderHandoffFields.notes.optional().describe('Optional notes (lead notes are forwarded to the reviewer; reviewer notes are recorded for the dashboard/log only).'),
      },
      execute: (args, toolCtx) => record(LOOP_HANDOFF_TOOL_NAME, args, toolCtx),
    }),
    [LOOP_COMPLETE_TOOL_NAME]: tool({
      description: 'Record completion of the current post-action session, then end your turn. Pass the outcome, every step with its status, follow-ups, and notes. Only the loop\'s current post-action session may call this. After it succeeds, make no further changes.',
      args: postActionCompleteFields,
      execute: (args, toolCtx) => record(LOOP_COMPLETE_TOOL_NAME, args, toolCtx),
    }),
  }
}
