import { tool } from './tool'
import type { ToolContext } from './types'
import {
  DEFAULT_LOOP_CHECK_TIMEOUT_MS,
  MAX_LOOP_CHECK_TIMEOUT_MS,
  findCachedPassingCheck,
  normalizeCheck,
  resolveCheckCwd,
  runLoopCheck,
  toWorktreeCwd,
} from '../loop/checks'
import { getLoopCheckQueueStatus, runOrQueueLoopCheck } from '../loop/check-queue'
import { resolveSandboxContextForLoop, type SandboxContext } from '../sandbox/context'
import { resolveTeamMember, teamIdFor, teamMemberLabel } from '../services/team-board'
import { errorMessage } from '../utils/error-message'

const z = tool.schema

async function resolveAgentLabel(ctx: ToolContext, sessionID: string, agent: string | undefined): Promise<string> {
  const member = await resolveTeamMember(ctx.client, sessionID).catch(() => null)
  if (member === null) return agent || 'orchestrator'
  if (!member.parentID) return agent || 'orchestrator'
  return teamMemberLabel(teamIdFor(member), sessionID, undefined, agent)
}

export function formatBackgroundCheckDelivery(input: {
  ticketId: number
  command: string
  cwd: string
  resultText: string
  remainingQueued: number
}): string {
  const lines = [
    `[Background loop-check #${input.ticketId} finished] \`${input.command}\` (cwd ${input.cwd})`,
    input.resultText,
  ]
  if (input.remainingQueued > 0) {
    lines.push(`${input.remainingQueued} more queued loop-check ${input.remainingQueued === 1 ? 'run' : 'runs'} will start next.`)
  }
  return lines.join('\n')
}

export function createLoopCheckTool(ctx: ToolContext) {
  return tool({
    description:
      'Run one lint, test, typecheck, or build command with loop-check. Forge runs it, records the real exit code and full output in a per-session report, and stores the code state so your handoff verification is validated without re-running. Only one check runs at a time per loop: if another check is already running, this call returns immediately with the active check\'s status and queues your command in the background, then runs it automatically when earlier checks finish and delivers its result to this session. A command that already passed on the same code returns the recorded result immediately, even while another check is running. Use exact commands without piping to tail or grep. Only the loop\'s current session may call this; subagent sessions cannot.',
    args: {
      command: z
        .string()
        .describe('Exact command, without pipes to tail/head/grep: Forge captures the full output. For a search that must find nothing, prefix it with `! `.'),
      cwd: z.string().optional().default('.').describe('Working directory relative to the worktree root (default .)'),
      timeout: z
        .number()
        .int()
        .positive()
        .max(MAX_LOOP_CHECK_TIMEOUT_MS)
        .optional()
        .default(DEFAULT_LOOP_CHECK_TIMEOUT_MS)
        .describe('Timeout in milliseconds (default 600000, max 1800000)'),
    },
    execute: async (args, toolCtx) => {
      const state = ctx.loop.service.resolveActiveLoopForSession(toolCtx.sessionID)
      if (!state || !state.active) {
        const resolved = await ctx.resolveActiveLoopForSession(toolCtx.sessionID)
        if (resolved && resolved.active) return 'loop-check can only be used by the loop\'s current session, not subagents.'
        return 'loop-check can only be used inside an active loop.'
      }
      const normalized = normalizeCheck({ command: args.command, cwd: args.cwd })
      if (!normalized.command) return 'loop-check requires a non-empty command.'
      if (state.sandbox === true && !ctx.sandboxManager) {
        return 'loop-check refused: this loop requires the sandbox, but the sandbox is unavailable; refusing to run on the host.'
      }
      const absoluteCwd = resolveCheckCwd(state.worktreeDir, normalized.cwd)
      if (!absoluteCwd) {
        return `loop-check refused: cwd "${normalized.cwd}" escapes the loop worktree.`
      }
      const cwd = toWorktreeCwd(state.worktreeDir, normalized.cwd)
      const cached = await findCachedPassingCheck(
        { repo: ctx.loopChecksRepo, projectId: ctx.projectId, logger: ctx.logger },
        { loopName: state.loopName, worktreeDir: state.worktreeDir, command: normalized.command, cwd },
      )
      if (cached) return cached.text
      const agentLabel = await resolveAgentLabel(ctx, toolCtx.sessionID, toolCtx.agent)
      const runCheck = async (signal: AbortSignal | undefined, background: boolean): Promise<string> => {
        const fresh = ctx.loop.service.resolveActiveLoopForSession(toolCtx.sessionID)
        if (!fresh || !fresh.active || fresh.loopName !== state.loopName) return ''
        let sandbox: SandboxContext | null
        try {
          sandbox = await resolveSandboxContextForLoop(ctx.sandboxManager, fresh, ctx.logger, { throwOnRestoreError: true })
        } catch (err) {
          ctx.logger.log(`[loop-check] sandbox restore failed for loop ${fresh.loopName}: ${errorMessage(err)}`)
          return `loop-check could not start the sandbox for loop "${fresh.loopName}": ${errorMessage(err)}`
        }
        const result = await runLoopCheck(
          {
            repo: ctx.loopChecksRepo,
            projectId: ctx.projectId,
            logger: ctx.logger,
            sandbox,
            sandboxRequired: fresh.sandbox === true,
            runShell: toolCtx.runShell,
          },
          {
            loopName: fresh.loopName,
            sessionId: toolCtx.sessionID,
            sectionIndex: fresh.totalSections > 0 ? fresh.currentSectionIndex : null,
            worktreeDir: fresh.worktreeDir,
            command: normalized.command,
            cwd: normalized.cwd,
            timeoutMs: args.timeout,
            signal,
            background,
          },
        )
        return result.ok ? result.text : result.error
      }
      return await runOrQueueLoopCheck({
        projectId: ctx.projectId,
        loopName: state.loopName,
        sessionId: toolCtx.sessionID,
        agentLabel,
        command: normalized.command,
        cwd,
        timeoutMs: args.timeout,
        signal: toolCtx.signal,
        execute: runCheck,
        deliver: async (resultText, ticketId) => {
          if (!resultText) return
          const current = ctx.loop.service.resolveActiveLoopForSession(toolCtx.sessionID)
          if (!current || !current.active || current.loopName !== state.loopName) return
          const remainingQueued = getLoopCheckQueueStatus(ctx.projectId, state.loopName)?.queued.length ?? 0
          try {
            await ctx.client.session.promptAsync({
              sessionID: toolCtx.sessionID,
              directory: state.worktreeDir,
              parts: [
                {
                  type: 'text',
                  text: formatBackgroundCheckDelivery({
                    ticketId,
                    command: normalized.command,
                    cwd,
                    resultText,
                    remainingQueued,
                  }),
                },
              ],
            })
          } catch (err) {
            ctx.logger.error(
              `[loop-check] failed to deliver background check #${ticketId} to session ${toolCtx.sessionID}: ${errorMessage(err)}`,
              err,
            )
          }
        },
      })
    },
  })
}
