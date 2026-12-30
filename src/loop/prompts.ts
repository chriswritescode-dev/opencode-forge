import type { LoopState } from './state'
import type { ReviewFindingRow } from '../storage/repos/review-findings-repo'
import type { LoopAttemptRow } from '../storage/repos/loop-attempts-repo'
import type { SectionPlanRow } from '../storage/repos/section-plans-repo'
import { summarizeAmendmentChanges, type PlanAmendmentRow } from '../storage/repos/plan-amendments-repo'
import type { LoopHandoffRole } from './handoff'
import { findingRecurrenceKey, isRecurrenceEscalated } from './finding-recurrence'
import { formatFindingDetails } from '../utils/review-format'
import { LOOP_CHECK_TOOL_NAME, LOOP_COMPLETE_TOOL_NAME, LOOP_HANDOFF_TOOL_NAME } from '../constants/loop'
import { extractPlanFraming } from '../services/deterministic-decomposer'
import type { BackgroundJob } from './idle-gate'

export interface SectionDigestEntry {
  index: number
  title: string
  summaryDone: string | null
  summaryDeviations: string | null
  summaryFollowUps: string | null
}

export interface PromptContext {
  getPlanTextForState(state: LoopState): string | null
  getOutstandingFindings(loopName?: string, severity?: 'bug' | 'warning'): ReviewFindingRow[]
  getSectionPlan(state: LoopState, index: number): SectionPlanRow | null
  getSectionPlans(state: LoopState): SectionPlanRow[]
  getPlanAmendments(state: LoopState): PlanAmendmentRow[]
  getCompletedSectionDigest(state: LoopState): SectionDigestEntry[]
  getCoderDecisions(loopName?: string): string | null
  getFindingRecurrence(loopName?: string): Map<string, number>
  getAttemptHistory(state: LoopState, limit?: number): LoopAttemptRow[]
  getRequiredChecks(state: LoopState): string[]
  getSectionCodeGraphBlock(state: LoopState): string
  getAttemptCodeGraphBlock(state: LoopState): string
}

export function buildHandoffNudgePrompt(role: LoopHandoffRole): string {
  const tool = role === 'post_action' ? LOOP_COMPLETE_TOOL_NAME : LOOP_HANDOFF_TOOL_NAME
  return `You ended your turn without calling \`${tool}\`. Finish the work, then call it.`
}

export function buildLoopResumePrompt(role: LoopHandoffRole): string {
  const tool = role === 'post_action' ? LOOP_COMPLETE_TOOL_NAME : LOOP_HANDOFF_TOOL_NAME
  return `The loop was paused and has now resumed. Your previous turn was interrupted. Check where you left off, finish the work, then call \`${tool}\`.`
}

export function buildBackgroundStallPrompt(role: LoopHandoffRole, jobs: BackgroundJob[], elapsedMs: number): string {
  const tool = role === 'post_action' ? LOOP_COMPLETE_TOOL_NAME : LOOP_HANDOFF_TOOL_NAME
  const minutes = Math.max(1, Math.round(elapsedMs / 60000))
  const jobLines = jobs.map(job => `- ${job.kind}: ${job.label}`).join('\n')
  return `This background work has shown no progress for ${String(minutes)} minute${minutes === 1 ? '' : 's'}:\n${jobLines}\n\nCheck it, stop it if it is stuck, finish the work, then call \`${tool}\`.`
}

export function buildModelSwitchPrompt(phasePrompt: string): string {
  return `The previous model reached a provider limit, so this session now runs on another model. Work done earlier in this session still counts: check what is already finished and continue from there instead of starting over. Subagents you launched may still be running and report back here; wait for them, and do not start another one on the same files. The full instructions follow again.\n\n${phasePrompt}`
}

function joinBlocks(blocks: string[]): string {
  return blocks.filter((block) => block.length > 0).join('\n\n')
}

function formatSectionsSummary(digest: SectionDigestEntry[]): string {
  return digest.map(s => {
    let parts = `### Section ${s.index + 1}: ${s.title}`
    if (s.summaryDone) parts += `\nDone:\n${s.summaryDone}`
    if (s.summaryDeviations) parts += `\nDeviations:\n${s.summaryDeviations}`
    if (s.summaryFollowUps) parts += `\nFollow-ups:\n${s.summaryFollowUps}`
    return parts
  }).join('\n\n')
}

function formatFinishedSectionsBlock(digest: SectionDigestEntry[]): string {
  return digest.length > 0 ? `## Finished sections\n${formatSectionsSummary(digest)}` : ''
}

function formatMasterGoalBlock(planText: string | null): string {
  const framing = planText ? extractPlanFraming(planText) : null
  return framing ? `## Master goal and context (read-only)\n${framing}` : ''
}

function formatPlanAmendmentsBlock(amendments: PlanAmendmentRow[]): string {
  if (amendments.length === 0) return ''
  const bullets = amendments.map((a) => {
    const summary = summarizeAmendmentChanges(a)
    return `- Amendment #${a.id} (at section ${a.appliedAtSection + 1}): ${a.rationale}${summary ? ` (${summary})` : ''}`
  })
  return `## Plan amendments\n${bullets.join('\n')}`
}

function formatRequiredChecks(checks: string[]): string {
  return checks.map((check) => `- \`${check}\``).join('\n')
}

function recurringFindingLines(ctx: PromptContext, state: LoopState, bugs: ReviewFindingRow[]): string[] {
  const recurrence = ctx.getFindingRecurrence(state.loopName)
  return bugs.flatMap((finding) => {
    const count = recurrence.get(findingRecurrenceKey(finding)) ?? 0
    return isRecurrenceEscalated(count) ? [`- \`${finding.file}:${finding.line}\` (${count}×)`] : []
  })
}

export const ATTEMPT_HISTORY_LIMIT = 4
const ATTEMPT_NOTE_EXCERPT_CHARS = 320
const SNAPSHOT_SHA_PATTERN = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/

function isValidSnapshotSha(value: string): boolean {
  return SNAPSHOT_SHA_PATTERN.test(value)
}

function boundedExcerpt(text: string, maxChars: number): string {
  const compact = text.replace(/\s+/g, ' ').trim()
  return compact.length <= maxChars ? compact : `${compact.slice(0, maxChars)}…`
}

function buildDeltaReviewGuidance(latest: LoopAttemptRow): string[] {
  const deltaEligible =
    latest.outcome === null &&
    latest.snapshotCommit !== null &&
    latest.previousCommit !== null &&
    !latest.fallbackReason &&
    isValidSnapshotSha(latest.snapshotCommit) &&
    isValidSnapshotSha(latest.previousCommit)

  if (!deltaEligible) {
    return [
      '',
      '### Where to start',
      `- No usable change record since an earlier review${latest.fallbackReason ? ` (${latest.fallbackReason})` : ''}: review the full scope.`,
    ]
  }

  const summaryLines = latest.diffSummary && latest.diffSummary.trim().length > 0
    ? ['- Files changed since the last review:', ...latest.diffSummary.trim().split('\n').map(l => `  ${l}`)]
    : []
  return [
    '',
    '### Where to start',
    'The last review covered this branch up to a recorded snapshot. Start from what changed since then, then widen:',
    `- Run exactly: \`git diff --no-ext-diff --no-textconv ${latest.previousCommit} ${latest.snapshotCommit} --\``,
    ...summaryLines,
    '- Verify every open finding, then the callers and contracts the change affects.',
    '- Re-check acceptance criteria and checks the change could have invalidated. Do not repeat inspection the change did not touch.',
    '- If either commit is unavailable, review the full scope.',
  ]
}

export function buildAttemptHistoryBlock(ctx: PromptContext, state: LoopState, role: 'coder' | 'auditor'): string {
  const history = [...ctx.getAttemptHistory(state, ATTEMPT_HISTORY_LIMIT)].sort((a, b) => b.id - a.id)
  if (history.length === 0) return ''

  const latest = history[0]
  const lines: string[] = [
    '## Review history',
    'Past reviews, for context only. Decide what to do from the open findings.',
  ]

  for (const attempt of history) {
    const outcome = attempt.outcome ?? 'pending'
    const afterKeys = (attempt.findingsAfter ?? []).map(findingRecurrenceKey)
    let line = `- Review ${String(attempt.attemptNumber)} (iteration ${String(attempt.iteration)}): ${outcome}`
    if (afterKeys.length > 0) line += `; findings after: ${boundedExcerpt(afterKeys.join(', '), 1000)}`
    lines.push(line)
  }

  const excerptLines = history.slice(role === 'auditor' ? 1 : 0).flatMap((attempt) => {
    const decisions = attempt.coderDecisions?.trim()
    return decisions ? [`- Before review ${String(attempt.attemptNumber)}: ${boundedExcerpt(decisions, ATTEMPT_NOTE_EXCERPT_CHARS)}`] : []
  })
  if (excerptLines.length > 0) {
    lines.push('', '### Earlier lead reports (excerpts)', ...excerptLines)
  }

  if (role === 'auditor') lines.push(...buildDeltaReviewGuidance(latest))

  lines.push('', `Full reports and past findings: review-read with {attempts: true}. Older ones: {attempts: true, beforeId: ${history[history.length - 1].id}, limit: 20}.`)
  return lines.join('\n')
}

function iterationLabel(state: Pick<LoopState, 'iteration' | 'maxIterations'>): string {
  return state.maxIterations > 0
    ? `iteration ${String(state.iteration)}/${String(state.maxIterations)}`
    : `iteration ${String(state.iteration)}`
}

function buildLeadHandoffBlock(ctx: PromptContext, state: LoopState): string {
  const checks = ctx.getRequiredChecks(state)
  const required = checks.length > 0
    ? `\nRequired checks, taken from the plan:\n${formatRequiredChecks(checks)}\n\nAll of them must appear in \`verification\`. For a search that must find nothing, run it as \`! <command>\`.`
    : ''
  return `## Finish with a handoff
When every acceptance criterion is met and no minion is running, run the required checks with \`${LOOP_CHECK_TOOL_NAME}\` on the final code, then call \`${LOOP_HANDOFF_TOOL_NAME}\` and end your turn.${required}

\`${LOOP_HANDOFF_TOOL_NAME}\` rejects a \`pass\` that \`${LOOP_CHECK_TOOL_NAME}\` did not record on the current code. List a check that cannot run here as \`not-run\` and give the reason in \`deviations\`.`
}

function buildFindingsBlock(findings: ReviewFindingRow[]): string {
  if (findings.length === 0) return ''
  return `## Open review findings (${String(findings.length)})
The review of the whole branch left these open. They block completion.
- Read all of them first. Fix shared root causes once, then the independent ones.
- For a behavior bug, have the minion write a focused regression test covering the reported reason alongside the smallest complete fix, then verify the fix with \`${LOOP_CHECK_TOOL_NAME}\`.
- Address every finding. If one is wrong, say why in \`deviations\` with the evidence; only the reviewer can remove it.

${formatFindingDetails(findings)}`
}

function buildRecurringLeadBlock(lines: string[]): string {
  if (lines.length === 0) return ''
  return `## Findings that keep coming back
Earlier fixes for these did not hold. For each one, find out why the last fix failed and reproduce the failure before changing anything. Do not repeat the same fix.

${lines.join('\n')}`
}

export function buildLeadPrompt(ctx: PromptContext, state: LoopState, notice?: string): string {
  const planText = ctx.getPlanTextForState(state)
  const sectioned = state.totalSections > 0
  const currentSection = sectioned ? ctx.getSectionPlan(state, state.currentSectionIndex) : null
  const openSection = currentSection && currentSection.status !== 'completed' ? currentSection : null
  const bugs = ctx.getOutstandingFindings(state.loopName, 'bug')
  const isFixRound = !openSection && bugs.length > 0

  const title = isFixRound
    ? 'Loop fix round'
    : openSection
      ? `Loop section ${String(state.currentSectionIndex + 1)}/${String(state.totalSections)}`
      : 'Loop plan'

  return joinBlocks([
    `[${title} | ${iterationLabel(state)}]`,
    notice ? `## Loop notice\n${notice}` : '',
    sectioned ? formatMasterGoalBlock(planText) : `## Plan\n${planText ?? 'Plan not found in plan store.'}`,
    sectioned ? formatFinishedSectionsBlock(ctx.getCompletedSectionDigest(state)) : '',
    sectioned ? formatPlanAmendmentsBlock(ctx.getPlanAmendments(state)) : '',
    openSection ? `## Your section\n${openSection.content}` : '',
    openSection ? ctx.getSectionCodeGraphBlock(state).trim() : '',
    bugs.length > 0 ? buildAttemptHistoryBlock(ctx, state, 'coder') : '',
    buildFindingsBlock(bugs),
    buildRecurringLeadBlock(recurringFindingLines(ctx, state, bugs)),
    isFixRound ? ctx.getAttemptCodeGraphBlock(state).trim() : '',
    buildLeadHandoffBlock(ctx, state),
  ])
}

function reviewScope(state: Pick<LoopState, 'baseCommit'>): string {
  if (state.baseCommit) {
    return `every commit since base commit \`${state.baseCommit}\` (\`git diff ${state.baseCommit}\` covers committed, staged and unstaged tracked changes) plus untracked files, which you read in full`
  }
  return "every commit since this branch's merge-base with its base branch, plus all uncommitted and untracked changes"
}

function formatSectionPlansBlock(sections: SectionPlanRow[]): string {
  if (sections.length === 0) return ''
  return `## Section plans, as executed\n${sections.map((section) => `<section index="${section.sectionIndex}" title="${section.title}">\n${section.content}\n</section>`).join('\n\n')}`
}

function buildLeadReportBlock(report: string | null): string {
  if (!report) return ''
  return `## Report of the last lead session
Context, not proof. Forge accepted each \`pass\` below only because the command had exited 0 on this exact code; full output is in \`.forge/checks/\`. Do not run those commands again unless you have a concrete reason to doubt them.

${report}`
}

function buildRecurringReviewBlock(lines: string[]): string {
  if (lines.length === 0) return ''
  return `## Findings that keep coming back
Re-evaluate each one under the "Recurring findings" rules of your instructions.

${lines.join('\n')}`
}

export function buildReviewPrompt(ctx: PromptContext, state: LoopState): string {
  const planText = ctx.getPlanTextForState(state)
  const sectioned = state.totalSections > 0
  const findings = ctx.getOutstandingFindings(state.loopName)
  const bugs = findings.filter((finding) => finding.severity === 'bug')
  const isFirstReview = !ctx.getAttemptHistory(state, ATTEMPT_HISTORY_LIMIT).some((attempt) => attempt.outcome !== null)
  const branch = state.worktreeBranch ? ` (branch: ${state.worktreeBranch})` : ''

  const planBlocks = sectioned
    ? [
        formatMasterGoalBlock(planText),
        isFirstReview
          ? formatSectionPlansBlock(ctx.getSectionPlans(state))
          : 'Read a section plan with `section-read` and its `section_index` when the changes touch its acceptance criteria.',
        formatFinishedSectionsBlock(ctx.getCompletedSectionDigest(state)),
        formatPlanAmendmentsBlock(ctx.getPlanAmendments(state)),
      ]
    : [`## Plan\n${planText ?? 'Plan not found in plan store.'}`]

  return joinBlocks([
    `[Loop review of the whole branch | ${iterationLabel(state)}]${branch}`,
    `Review scope: ${reviewScope(state)}.`,
    ...planBlocks,
    buildLeadReportBlock(ctx.getCoderDecisions(state.loopName)),
    buildAttemptHistoryBlock(ctx, state, 'auditor'),
    ctx.getAttemptCodeGraphBlock(state).trim(),
    findings.length > 0
      ? `## Open findings\n${String(findings.length)} from an earlier review (${String(bugs.length)} blocking). Load them with \`review-read\`, verify each against the current code, delete the resolved ones with \`review-delete\` and leave the rest open.`
      : '',
    buildRecurringReviewBlock(recurringFindingLines(ctx, state, bugs)),
    `## What to decide
- Is every acceptance criterion met in the code as it stands now?
- Does the branch meet the objective and every decision in the plan, with nothing dropped between sections and nothing added that was not asked for?
- Do the sections work together: shared contracts, callers, tests, duplicated helpers, code left unused?
- Is every follow-up and plan amendment above resolved, or clearly outside the objective?

Write a \`severity: "bug"\` finding for each defect or unmet criterion. When no line applies, use the main file of that work and line 1. Bug findings send the branch back to a lead; no bug findings completes the loop. Warnings never block.

## Finish with a handoff
When every finding is stored, call \`${LOOP_HANDOFF_TOOL_NAME}\` with only optional \`notes\`, then end your turn.`,
  ])
}

export interface PostActionPromptOptions {
  skill?: string
  prompt?: string
}

export function buildPostActionPrompt(ctx: PromptContext, state: LoopState, opts: PostActionPromptOptions): string {
  const planText = ctx.getPlanTextForState(state) ?? 'Plan not found in plan store.'
  const branch = state.worktreeBranch ?? '(unknown)'
  const warnings = ctx.getOutstandingFindings(state.loopName, 'warning')

  return joinBlocks([
    '[Post-implementation action]',
    `## Master Plan\n${planText}`,
    formatPlanAmendmentsBlock(ctx.getPlanAmendments(state)),
    formatFinishedSectionsBlock(ctx.getCompletedSectionDigest(state)),
    warnings.length > 0 ? `## Open Audit Warnings (${String(warnings.length)})\n${formatFindingDetails(warnings, { includeScope: true })}` : '',
    'This is an isolated worktree. The plan\'s implementation is complete (changes may be uncommitted in the working tree)\n'
      + `on branch \`${branch}\`. Review the full worktree state including uncommitted changes (\`git status\` + \`git diff\`).`,
    opts.skill
      ? `Load the \`${opts.skill}\` skill with the Skill tool and execute its full workflow against this worktree's changes. No user is available: if the skill has an unattended or non-interactive mode, use it and follow it completely, including the fixes and validation it prescribes.`
      : '',
    opts.prompt ?? '',
    'This runs unattended — do NOT use the question tool. Auto-defer any finding that would require clarification and report it.'
      + (opts.skill ? '' : '\nApply only safe, scoped fixes; then run the project\'s tests/lint/typecheck.'),
    POST_ACTION_HANDOFF_RULE,
  ])
}

const POST_ACTION_HANDOFF_RULE = `Do not end your turn while any step is still pending (subagents still running, results not yet merged, records not yet saved). When every step is finished and persisted, call \`${LOOP_COMPLETE_TOOL_NAME}\` with \`outcome\`, one \`steps\` entry per workflow step (name, status done/skipped/failed, and optional detail), \`followUps\`, and optional \`notes\`, then end your turn. The worktree is removed afterwards.`
