import { tool } from './tool'
import type { ToolContext } from './types'

import { slugify } from '../utils/logger'
import { formatSessionOutput, formatAuditResult, formatCompletionSummary, formatPostActionReportLines } from '../utils/loop-format'
import { fetchSessionOutput, type LoopSessionOutput, MAX_RETRIES, type LoopState } from '../loop'
import { formatDuration, computeElapsedSeconds, resolveUsageFallbackModelLabel, buildAuditorModelChain, auditorModelChoiceAt, usageRoleForPhase, resolveLoopExecutionAgent, resolveLoopAuditorAgent } from '../utils/loop-helpers'
import { DEFAULT_LOOP_AUDITOR_AGENT, DEFAULT_LOOP_EXECUTION_AGENT } from '../constants/loop'
import { createForgeExecutionService, type ForgeExecutionRequestContext, type PlanSource, type StartLoopCommand } from '../services/execution'
import { resolveSessionPlanOfRecord } from '../services/plan-capture'
import { formatLoopSessionTitle, formatPlanSessionTitle } from '../utils/session-titles'
import { getRestartability } from '../loop/restartability'
import { loopBranchExists } from '../workspace/forge-naming'

const z = tool.schema

function auditorModelStatusLabel(ctx: ToolContext, state: LoopState): string {
  const chain = buildAuditorModelChain(ctx.config, state)
  const index = Math.min(Math.max(state.auditorFallbackIndex ?? 0, 0), chain.length - 1)
  const choice = auditorModelChoiceAt(chain, index)
  const base = choice.model ? `${choice.model.providerID}/${choice.model.modelID}` : 'default'
  return index > 0 ? `${base} (fallback ${index}/${chain.length - 1})` : base
}

function iterationInfo(state: LoopState): string {
  return state.maxIterations && state.maxIterations > 0 ? `${state.iteration} / ${state.maxIterations}` : `${state.iteration} (unlimited)`
}

function firstPromptListLine(state: LoopState): string {
  return `   First prompt: ${state.firstPromptSentAt ? 'sent' : 'not sent'}${state.requestKey ? ` | Request key: ${state.requestKey}` : ''}`
}

function recentLoopLines(state: LoopState, index: number): string[] {
  const duration = formatDuration(computeElapsedSeconds(state.startedAt, state.completedAt))
  return [
    `${index + 1}. ${state.loopName}`,
    `   Status: ${state.terminationReason ?? 'unknown'} | Iterations: ${state.iteration} | Duration: ${duration} | Completed: ${state.completedAt ?? 'unknown'}`,
    firstPromptListLine(state),
    '',
  ]
}

function firstPromptDetailLines(state: LoopState): string[] {
  return [
    `First prompt: ${state.firstPromptSentAt ? 'sent' : 'not sent'}`,
    ...(state.requestKey ? [`Request key: ${state.requestKey}`] : []),
  ]
}

function agentOverrideLines(ctx: ToolContext, state: LoopState): string[] {
  const executionAgent = resolveLoopExecutionAgent(ctx.config, state)
  const auditorAgent = resolveLoopAuditorAgent(ctx.config, state)
  const lines: string[] = []
  if (executionAgent !== DEFAULT_LOOP_EXECUTION_AGENT) {
    lines.push(`Lead agent: ${executionAgent}`)
  }
  if (auditorAgent !== DEFAULT_LOOP_AUDITOR_AGENT) {
    lines.push(`Reviewer agent: ${auditorAgent}`)
  }
  return lines
}

function sessionOutputLines(sessionOutput: LoopSessionOutput): string[] {
  return ['', 'Session Output:', ...formatSessionOutput(sessionOutput)]
}

function makeService(ctx: ToolContext, sourceSessionId?: string) {
  const execCtx: ForgeExecutionRequestContext = {
    surface: 'tool',
    projectId: ctx.projectId,
    directory: ctx.directory,
    sourceSessionId,
  }
  const service = createForgeExecutionService({
    projectId: ctx.projectId,
    directory: ctx.directory,
    config: ctx.config,
    logger: ctx.logger,
    dataDir: ctx.dataDir,
    client: ctx.client,
    plansRepo: ctx.plansRepo,
    loopsRepo: ctx.loopsRepo,
    loopHandler: ctx.loopHandler,
    loop: ctx.loop,
    sandboxManager: ctx.sandboxManager,
    sectionPlansRepo: ctx.sectionPlansRepo,
    loopSessionUsageRepo: ctx.loopSessionUsageRepo,
    pendingTeardowns: ctx.pendingTeardowns,
  })
  return { service, execCtx }
}

export function createLoopTools(ctx: ToolContext) {
  async function projectScopeWarning(sessionId: string): Promise<string | null> {
    try {
      const info = await ctx.client.session.get({ sessionID: sessionId })
      const sessionProject = info.projectID
      if (sessionProject && sessionProject !== ctx.projectId) {
        ctx.logger.error(`loop: project scope mismatch — session ${sessionId} belongs to project ${sessionProject}, but this instance is scoped to ${ctx.projectId}`)
        return [
          '',
          `WARNING: The new session belongs to project ${sessionProject}, but this opencode instance is scoped to project ${ctx.projectId}.`,
          'This usually means the directory had no git commit when opencode started, so the TUI cannot list or switch to the new session.',
          'The loop keeps running. Restart opencode in this directory to make the session visible.',
        ].join('\n')
      }
    } catch {
    }
    return null
  }

  const runLoopStatus = createLoopStatusRunner(ctx)

  return {
    'execute-plan': tool({
      description: "Execute a plan using an iterative development loop in an isolated git worktree (sandboxed). Set mode='new-session' to instead launch the plan in a fresh standalone session running the code agent (no worktree, no loop).",
      args: {
        plan: z.string().optional().describe('The full implementation plan. If omitted, reads from the session plan store.'),
        title: z.string().describe('Short title for the session (shown in session list)'),
        loopName: z.string().optional().describe('Short name for the loop (auto-incremented if collision exists)'),
        mode: z.enum(['loop', 'new-session']).optional().default('loop')
          .describe("Execution mode. 'loop' (default) runs an iterative loop in an isolated git worktree. 'new-session' launches the plan in a fresh standalone session running the code agent (no worktree, no loop)."),
      },
      execute: async (args, context) => {
        const { config, logger } = ctx
        logger.log(`loop: creating loop for plan="${args.title}"`)

        let source: PlanSource
        if (!args.plan) {
          const resolved = await resolveSessionPlanOfRecord(
            {
              client: ctx.client,
              plansRepo: ctx.plansRepo,
              projectId: ctx.projectId,
              directory: ctx.directory,
              logger: ctx.logger,
            },
            context.sessionID
          )
          if (!resolved) {
            return 'No plan found. Author it with the plan-write tool or pass it directly as the plan argument.'
          }
          source = { kind: 'stored', sessionId: context.sessionID }
        } else {
          source = { kind: 'inline', planText: args.plan }
        }

        const executionModel = config.executionModel
        const { service, execCtx } = makeService(ctx, context.sessionID)

        if (args.mode === 'new-session') {
          const result = await service.dispatch(execCtx, {
            type: 'plan.execute.newSession',
            source,
            title: args.title,
            executionModel,
            lifecycle: {
              deleteSessionOnPromptFailure: true,
            },
          })

          if (!result.ok) {
            logger.error('loop: failed to start new session', result.error)
            return `Failed to start new session: ${result.error.message}`
          }

          const modelInfo = result.data.modelUsed ?? 'default'
          return [
            'New session started!',
            '',
            `Session: ${result.data.sessionId}`,
            `Title: ${result.data.title}`,
            `Model: ${modelInfo}`,
            '',
            'The plan was sent to the code agent in a fresh session (no worktree, no loop).',
            'It is a standalone session and is not tracked by loop-status or loop-cancel.',
            'Your job is done — just confirm to the user that the new session has been launched.',
          ].join('\n')
        }

        const sessionTitle = formatPlanSessionTitle(args.title)
        const auditorModel = config.auditorModel
        const loopName = args.loopName ? slugify(args.loopName) : slugify(sessionTitle)

        const command: StartLoopCommand = {
          type: 'loop.start',
          source,
          title: sessionTitle,
          loopName,
          maxIterations: config.loop?.defaultMaxIterations ?? 0,
          executionModel,
          auditorModel,
          lifecycle: {
            startWatchdog: true,
          },
        }
        const result = await service.dispatch(execCtx, command)

        if (!result.ok) {
          logger.error('loop: failed to start loop', result.error)
          return `Failed to start loop: ${result.error.message}`
        }

        const maxInfo = result.data.maxIterations > 0 ? result.data.maxIterations.toString() : 'unlimited'
        const modelInfo = result.data.modelUsed ?? 'default'
        const lines: string[] = [
          'Memory loop activated!',
          '',
          `Session: ${result.data.sessionId}`,
          `Title: ${formatLoopSessionTitle(sessionTitle)}`,
        ]

        lines.push(`Loop name: ${result.data.loopName}`)
        lines.push(`Worktree: ${result.data.worktreeDir}`)
        lines.push(`Branch: ${result.data.worktreeBranch ?? 'unknown'}`)

        lines.push(
          `Model: ${modelInfo}`,
          `Max iterations: ${maxInfo}`,
          '',
          'The loop will automatically continue when the session goes idle.',
          'Your job is done — just confirm to the user that the loop has been launched.',
          'The user can run loop-status or loop-cancel later if needed.',
        )

        const scopeWarning = await projectScopeWarning(result.data.sessionId)
        if (scopeWarning) lines.push(scopeWarning)

        return lines.join('\n')
      },
    }),

    'loop-cancel': tool({
      description: 'Cancels the only active loop when called with no arguments. Pass a name to cancel a specific loop.',
      args: {
        name: z.string().optional().describe('Worktree name of the loop to cancel'),
      },
      execute: async (args) => {
        const { service, execCtx } = makeService(ctx)
        const result = await service.dispatch(execCtx, {
          type: 'loop.cancel',
          selector: args.name ? { kind: 'partial', name: args.name } : { kind: 'only-active' },
        })
        if (!result.ok) {
          const candidates = result.error.candidates
          if (candidates?.length) return `${result.error.message}\n${candidates.map(c => `- ${c}`).join('\n')}`
          return result.error.message
        }
        const d = result.data
        const branchInfo = d.worktreeBranch ? `\nBranch: ${d.worktreeBranch}` : ''
        return `Cancelled loop "${d.loopName}" (was at iteration ${d.iteration}).\nDirectory: ${d.worktreeDir}${branchInfo}`
      },
    }),

    'loop-status': tool({
      description: 'Lists all active loops when called with no arguments. Pass a worktree name for detailed status of a specific loop. Use restart to explicitly resume a non-completed loop. Running loops require force. Completed loops cannot restart.',
      args: {
        name: z.string().optional().describe('Worktree name to check for detailed status'),
        restart: z.boolean().optional().default(false).describe('Restart a non-completed loop by name. Running loops require force.'),
        force: z.boolean().optional().default(false).describe('Force restart an active/stuck loop'),
      },
      execute: async (args) => (await runLoopStatus(args)).message,
    }),

  }
}

export interface LoopStatusRunnerInput {
  name?: string
  restart?: boolean
  force?: boolean
}

export interface LoopStatusRunnerResult {
  ok: boolean
  summary: string
  message: string
}

export function createLoopStatusRunner(ctx: ToolContext) {
  return async (args: LoopStatusRunnerInput): Promise<LoopStatusRunnerResult> => {
    await ctx.loop.reconcileInterruptedStarts()
    const { config, logger, loopHandler } = ctx
    const active = ctx.loop.listActive()

    const loadSessionOutput = (state: LoopState) => fetchSessionOutput(
      ctx.client,
      state.sessionId,
      state.worktreeDir,
      logger,
      {
        fallbackModel: resolveUsageFallbackModelLabel(config, state, state.phase),
        childFallbackModel: state.executionModel ?? config.executionModel,
        role: usageRoleForPhase(state.phase),
      },
    )

    const restartStatusLines = (state: LoopState): string[] => {
      const restartability = getRestartability(state, {
        branchExists: () => loopBranchExists(state, ctx.directory),
      })
      if (!restartability.restartable) {
        if (restartability.restartBlockedReason === 'completed') return ['Restart: not available (completed)']
        if (restartability.restartBlockedMessage) return [`Restart blocked: ${restartability.restartBlockedMessage}`]
        return []
      }
      if (restartability.restartRequiresForce) return ['Restart: available with force=true']
      return [`Restart: available with loop-status name=${state.loopName} restart=true`]
    }

    const cumulativeUsageLines = async (state: LoopState, sessionOutput: LoopSessionOutput | null): Promise<string[]> => {
      const { formatCumulativeUsage } = await import('../utils/loop-format')
      return formatCumulativeUsage(
        ctx.loopSessionUsageRepo,
        ctx.projectId,
        state.loopName,
        state.sessionId,
        sessionOutput,
      )
    }

    if (args.restart) {
      if (!args.name) {
        return {
          ok: false,
          summary: '/loop-status: missing loop name',
          message: 'Specify a loop name to restart. Use loop-status to see available loops.',
        }
      }
      const { service, execCtx } = makeService(ctx)
      const result = await service.dispatch(execCtx, {
        type: 'loop.restart',
        selector: { kind: 'partial', name: args.name },
        force: args.force,
      })
      if (!result.ok) {
        const label = result.error.code === 'not_found' ? 'Available loops' : 'Matches'
        const candidates = result.error.candidates
        return {
          ok: false,
          summary: 'Loop restart failed',
          message: candidates?.length
            ? `${result.error.message}\n\n${label}:\n${candidates.map(c => `- ${c}`).join('\n')}`
            : result.error.message,
        }
      }
      const d = result.data
      const branchInfo = d.worktreeBranch ? `\nBranch: ${d.worktreeBranch}` : ''
      return {
        ok: true,
        summary: `Restarted loop "${d.loopName}"`,
        message: [
          `Restarted loop "${d.loopName}"`,
          '',
          `New session: ${d.sessionId}`,
          `Continuing from iteration: ${d.iteration}`,
          `Directory: ${d.worktreeDir}${branchInfo}`,
        ].join('\n'),
      }
    }

    if (!args.name) {
      const recent = ctx.loop.listRecent()

      if (active.length === 0) {
        if (recent.length === 0) {
          const loopsRepo = ctx.loopsRepo
          const allLoopNames = new Set<string>()
          for (const loop of loopsRepo.listAll(ctx.projectId)) {
            allLoopNames.add(loop.loopName)
          }

          const usageLines: string[] = []
          if (ctx.loopSessionUsageRepo) {
            for (const loopName of allLoopNames) {
              const aggregate = ctx.loopSessionUsageRepo.getAggregate(ctx.projectId, loopName)
              if (aggregate) {
                const { aggregateToUsageSummary, formatUsageSummary } = await import('../utils/loop-format')
                const summary = aggregateToUsageSummary(aggregate)
                usageLines.push(`Loop: ${loopName}`)
                usageLines.push(...formatUsageSummary(summary).map(l => `  ${l}`))
                usageLines.push('')
              }
            }
          }

          if (usageLines.length > 0) {
            return {
              ok: true,
              summary: 'Cumulative Loop Usage',
              message: ['Cumulative Loop Usage', '', ...usageLines].join('\n'),
            }
          }

          return { ok: true, summary: 'No loops found.', message: 'No loops found.' }
        }

        const lines: string[] = ['Recent Loops', '']
        recent.forEach((s, i) => lines.push(...recentLoopLines(s, i)))
        lines.push('Use loop-status <name> for detailed info.')
        return { ok: true, summary: 'Recent Loops', message: lines.join('\n') }
      }

      const statuses: Record<string, { type: string; attempt?: number; message?: string; next?: number }> = {}
      try {
        const uniqueDirs = [...new Set(active.map((s) => s.worktreeDir).filter(Boolean))]
        const results = await Promise.allSettled(
          uniqueDirs.map((dir) => ctx.client.session.status({ directory: dir })),
        )
        for (const result of results) {
          if (result.status === 'fulfilled' && result.value) {
            Object.assign(statuses, result.value)
          }
        }
      } catch {
      }

      const lines: string[] = [`Active Loops (${active.length})`, '']
      active.forEach((s, i) => {
        const duration = formatDuration(computeElapsedSeconds(s.startedAt))
        const iterInfo = iterationInfo(s)
        const isBusy = Object.entries(statuses).some(([sid, v]) =>
          ctx.loop.service.resolveLoopName(sid) === s.loopName && v.type === 'busy',
        )
        const sessionStatus = isBusy ? 'busy' : (statuses[s.sessionId]?.type ?? 'unavailable')
        const stallInfo = s.loopName ? loopHandler.getStallInfo(s.loopName) : undefined
        const stallCount = stallInfo?.consecutiveStalls ?? 0
        const stallReason = stallInfo?.lastReason ? ` (${stallInfo.lastReason})` : ''
        const stallSuffix = stallCount > 0 ? ` | Stalls: ${stallCount}${stallReason}` : ''
        lines.push(`${i + 1}. ${s.loopName}`)
        lines.push(`   Phase: ${s.phase} | Iteration: ${iterInfo} | Duration: ${duration} | Status: ${sessionStatus}${stallSuffix}`)
        lines.push(firstPromptListLine(s))
        lines.push('')
      })

      if (recent.length > 0) {
        lines.push('Recent Loops:')
        lines.push('')
        const limitedRecent = recent.slice(0, 10)
        limitedRecent.forEach((s, i) => lines.push(...recentLoopLines(s, i)))
        if (recent.length > 10) {
          lines.push(`   ... and ${recent.length - 10} more. Use loop-status <name> for details.`)
          lines.push('')
        }
      }

      lines.push('Use loop-status <name> for detailed info, or loop-cancel <name> to stop a loop.')
      lines.push('Use loop-status <name> restart=true force=true to force-restart a stuck running loop.')
      return { ok: true, summary: `Active Loops (${active.length})`, message: lines.join('\n') }
    }

    const { match: state, candidates } = ctx.loop.findMatchByName(args.name)
    if (!state) {
      if (candidates.length > 0) {
        return {
          ok: false,
          summary: `Multiple loops match "${args.name}"`,
          message: `Multiple loops match "${args.name}":\n${candidates.map((s) => `- ${s.loopName}`).join('\n')}\n\nBe more specific.`,
        }
      }
      return {
        ok: false,
        summary: `Loop "${args.name}" not found`,
        message: `No loop found for loop "${args.name}".`,
      }
    }

    if (!state.active) {
      const maxInfo = iterationInfo(state)
      const durationStr = formatDuration(computeElapsedSeconds(state.startedAt, state.completedAt))

      const statusLines: string[] = [
        'Loop Status (Inactive)',
        '',
        `Name: ${state.loopName}`,
        `Session: ${state.sessionId}`,
        `Worktree: ${state.worktreeDir}`,
      ]
      statusLines.push(
        `Iteration: ${maxInfo}`,
        `Duration: ${durationStr}`,
        `Reason: ${state.terminationReason ?? 'unknown'}`,
        ...firstPromptDetailLines(state),
      )
      if (state.worktreeBranch) {
        statusLines.push(`Branch: ${state.worktreeBranch}`)
      }
      statusLines.push(
        `Started: ${state.startedAt}`,
        ...(state.completedAt ? [`Completed: ${state.completedAt}`] : []),
      )
      statusLines.push(
        `Minions model: ${state.executionModel ?? config.executionModel ?? 'default'}`,
        `Lead model: ${auditorModelStatusLabel(ctx, state)}`,
      )
      statusLines.push(...agentOverrideLines(ctx, state))

      if (state.postActionReport) {
        statusLines.push(...formatPostActionReportLines(state.postActionReport))
      } else if (state.completionSummary) {
        statusLines.push(...formatCompletionSummary(state.completionSummary))
      }

      if (state.lastAuditResult) {
        statusLines.push(...formatAuditResult(state.lastAuditResult))
      }

      const sessionOutput = state.worktreeDir ? await loadSessionOutput(state) : null
      if (sessionOutput) {
        statusLines.push(...sessionOutputLines(sessionOutput))
      }

      statusLines.push(...restartStatusLines(state))

      statusLines.push(...await cumulativeUsageLines(state, sessionOutput))

      return { ok: true, summary: `Loop status: ${state.loopName}`, message: statusLines.join('\n') }
    }

    const maxInfo = iterationInfo(state)
    const specification = state.prompt
    const specificationPreview = specification && specification.length > 100 ? `${specification.substring(0, 97)}...` : (specification ?? '')

    let sessionStatus = 'unknown'
    try {
      const statuses = await ctx.client.session.status({ directory: state.worktreeDir })
      const isBusy = Object.entries(statuses).some(([sid, s]) =>
        ctx.loop.service.resolveLoopName(sid) === state.loopName && s.type === 'busy',
      )
      if (isBusy) {
        sessionStatus = 'busy'
      } else {
        const status = statuses?.[state.sessionId]
        if (status) {
          sessionStatus = status.type === 'retry'
            ? `retry (attempt ${status.attempt}, next in ${Math.round(((status.next ?? 0) - Date.now()) / 1000)}s)`
            : status.type
        }
      }
    } catch {
      sessionStatus = 'unavailable'
    }

    const duration = formatDuration(computeElapsedSeconds(state.startedAt))

    const stallInfo = state.loopName ? loopHandler.getStallInfo(state.loopName) : undefined
    const secondsSinceActivity = stallInfo
      ? Math.round((Date.now() - stallInfo.lastActivityTime) / 1000)
      : null
    const stallCount = stallInfo?.consecutiveStalls ?? 0
    const stallReason = stallInfo?.lastReason
    const stallStatus = stallInfo?.lastStatus
    const stallError = stallInfo?.lastError

    const statusLines: string[] = [
      'Loop Status',
      '',
      `Name: ${state.loopName}`,
      `Session: ${state.sessionId}`,
      `Worktree: ${state.worktreeDir}`,
    ]
    statusLines.push(
      `Status: ${sessionStatus}`,
      `Phase: ${state.phase}`,
      `Iteration: ${maxInfo}`,
      `Duration: ${duration}`,
    )
    if (state.worktreeBranch) {
      statusLines.push(`Branch: ${state.worktreeBranch}`)
    }

    let sessionOutput: LoopSessionOutput | null = null
    if (state.worktreeDir) {
      try {
        sessionOutput = await loadSessionOutput(state)
      } catch {
      }
    }
    if (sessionOutput) {
      statusLines.push(...sessionOutputLines(sessionOutput))
    }

    if (state.lastAuditResult) {
      statusLines.push(...formatAuditResult(state.lastAuditResult))
    }

    statusLines.push(...restartStatusLines(state))

    statusLines.push(...await cumulativeUsageLines(state, sessionOutput))

    statusLines.push(
      '',
      `Started: ${state.startedAt}`,
      `Error count: ${state.errorCount} (retries before termination: ${MAX_RETRIES})`,
      `Audit count: ${state.auditCount ?? 0}`,
      ...firstPromptDetailLines(state),
      `Minions model: ${state.executionModel ?? config.executionModel ?? 'default'}`,
      `Lead model: ${auditorModelStatusLabel(ctx, state)}`,
      ...agentOverrideLines(ctx, state),
      ...(stallCount > 0 ? [`Stalls: ${stallCount}`] : []),
      ...(stallReason ? [`Last stall reason: ${stallReason}`] : []),
      ...(stallStatus ? [`Last stall status: ${stallStatus}`] : []),
      ...(stallError ? [`Last stall error: ${stallError}`] : []),
      ...(secondsSinceActivity !== null ? [`Last activity: ${secondsSinceActivity}s ago`] : []),
      '',
      `Prompt: ${specificationPreview}`,
    )

    return { ok: true, summary: `Loop status: ${state.loopName}`, message: statusLines.join('\n') }
  }
}
