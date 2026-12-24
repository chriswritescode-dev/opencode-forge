import { tool } from './tool'
import type { ToolContext } from './types'
import { resolveLoopPermissionRules } from '../constants/loop'
import {
  DEFAULT_LOOP_CHECK_TIMEOUT_MS,
  MAX_LOOP_CHECK_TIMEOUT_MS,
  runLoopCheck,
} from '../loop/checks'
import { resolveSandboxContextForLoop, type SandboxContext } from '../sandbox/context'
import { parseAutoApproveDenyRules, type AutoApproveDenyRule } from '../utils/auto-approve-policy'
import { errorMessage } from '../utils/error-message'

const z = tool.schema

function resolveDenyRules(ctx: ToolContext, sandboxed: boolean): AutoApproveDenyRule[] {
  const loopRules = resolveLoopPermissionRules(ctx.config)
    .filter((rule) => rule.permission === 'shell' || rule.permission === 'bash')
    .map((rule) => ({ action: rule.permission, resource: rule.pattern }))
  const modeRules = sandboxed
    ? ctx.config.sandbox?.permissions?.sandboxed?.deny
    : ctx.config.sandbox?.permissions?.host?.deny
  const label = sandboxed ? 'sandbox.permissions.sandboxed.deny' : 'sandbox.permissions.host.deny'
  const parsed = parseAutoApproveDenyRules(modeRules, label)
  for (const warning of parsed.warnings) ctx.logger.log(warning)
  return [...loopRules, ...parsed.rules]
}

export function createLoopCheckTool(ctx: ToolContext) {
  return tool({
    description:
      'Run one lint, test, typecheck, or build command with loop-check. Forge runs it, records the real exit code and full output in a per-session report, and stores the code state so your handoff verification is validated without re-running. A command that already passed on the same code returns the recorded result. Use exact commands without piping to tail or grep.',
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
      const resolved = await ctx.resolveActiveLoopForSession(toolCtx.sessionID)
      if (!resolved || !resolved.active) return 'loop-check can only be used inside an active loop.'
      const state = ctx.loop.service.getActiveState(resolved.loopName)
      if (!state || !state.active) return 'loop-check can only be used inside an active loop.'
      let sandbox: SandboxContext | null
      try {
        sandbox = await resolveSandboxContextForLoop(ctx.sandboxManager, state, ctx.logger, { throwOnRestoreError: true })
      } catch (err) {
        ctx.logger.log(`[loop-check] sandbox restore failed for loop ${state.loopName}: ${errorMessage(err)}`)
        return `loop-check could not start the sandbox for loop "${state.loopName}": ${errorMessage(err)}`
      }
      const sandboxed = state.sandbox === true
      const result = await runLoopCheck(
        {
          repo: ctx.loopChecksRepo,
          projectId: ctx.projectId,
          logger: ctx.logger,
          sandbox,
          sandboxRequired: sandboxed,
          denyRules: resolveDenyRules(ctx, sandboxed),
        },
        {
          loopName: state.loopName,
          sessionId: toolCtx.sessionID,
          sectionIndex: state.totalSections > 0 ? state.currentSectionIndex : null,
          worktreeDir: state.worktreeDir,
          command: args.command,
          cwd: args.cwd,
          timeoutMs: args.timeout,
          signal: toolCtx.signal,
        },
      )
      return result.ok ? result.text : result.error
    },
  })
}
