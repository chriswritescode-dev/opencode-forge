import { describe, test, expect, vi } from 'vitest'
import {
  ATTEMPT_HISTORY_LIMIT,
  buildAttemptHistoryBlock,
  buildBackgroundStallPrompt,
  buildHandoffNudgePrompt,
  buildLeadPrompt,
  buildLoopResumePrompt,
  buildModelSwitchPrompt,
  buildPostActionPrompt,
  buildReviewPrompt,
} from '../../src/loop/prompts'
import type { PromptContext, SectionDigestEntry } from '../../src/loop/prompts'
import type { PlanAmendmentRow } from '../../src/storage/repos/plan-amendments-repo'
import type { ReviewFindingRow } from '../../src/storage/repos/review-findings-repo'
import type { LoopAttemptRow } from '../../src/storage/repos/loop-attempts-repo'
import type { SectionPlanRow } from '../../src/storage/repos/section-plans-repo'
import { makeLoopState } from '../helpers/loop-fixtures'

const defaultState = makeLoopState({ loopName: 'test-loop' })
const sectionState = makeLoopState({ loopName: 'test-loop', totalSections: 2, currentSectionIndex: 0 })

const sectionedPlan = [
  '# Objective',
  'Ship section coding without losing the master goal.',
  '',
  'Loop Name: demo-loop',
  '',
  '<!-- forge-section id="one" -->',
  '## Phase 1',
  'SECTION_BODY_SHOULD_NOT_BE_IN_FRAMING',
  '## Decisions',
  '- Chose the simple route',
].join('\n')

function makeSectionPlanRow(index: number, title: string, content: string, overrides: Partial<SectionPlanRow> = {}): SectionPlanRow {
  return {
    projectId: 'p',
    loopName: 'test-loop',
    sectionIndex: index,
    sectionId: `section-${index + 1}`,
    dependsOn: [],
    title,
    content,
    status: 'pending',
    attempts: 0,
    summaryDone: null,
    summaryDeviations: null,
    summaryFollowUps: null,
    codeGraph: null,
    checkpointCommit: null,
    startedAt: null,
    completedAt: null,
    createdAt: 0,
    ...overrides,
  }
}

function makeCtx(overrides: Partial<PromptContext> = {}): PromptContext {
  return {
    getPlanTextForState: () => 'Mock plan content',
    getOutstandingFindings: () => [],
    getSectionPlan: (_state, index) => makeSectionPlanRow(index, `Section ${index + 1}`, `Section plan for ${index + 1}`),
    getSectionPlans: () => [],
    getPlanAmendments: () => [],
    getCompletedSectionDigest: () => [],
    getCoderDecisions: () => null,
    getFindingRecurrence: () => new Map(),
    getAttemptHistory: () => [],
    getRequiredChecks: () => [],
    getSectionCodeGraphBlock: () => '',
    getAttemptCodeGraphBlock: () => '',
    ...overrides,
  }
}

function bugFinding(file: string, line: number, description: string, overrides: Partial<ReviewFindingRow> = {}): ReviewFindingRow {
  return {
    projectId: 'p',
    file,
    line,
    severity: 'bug',
    description,
    scenario: null,
    loopName: 'test-loop',
    sectionIndex: null,
    createdAt: 0,
    ...overrides,
  }
}

function warningFinding(file: string, line: number, description: string, overrides: Partial<ReviewFindingRow> = {}): ReviewFindingRow {
  return {
    projectId: 'p',
    file,
    line,
    severity: 'warning',
    description,
    scenario: null,
    loopName: 'test-loop',
    sectionIndex: null,
    createdAt: 0,
    ...overrides,
  }
}

function findingsCtx(findings: ReviewFindingRow[], overrides: Partial<PromptContext> = {}): PromptContext {
  return makeCtx({
    getOutstandingFindings: (_loopName, severity) => severity ? findings.filter((finding) => finding.severity === severity) : findings,
    ...overrides,
  })
}

function makeAmendment(overrides: Partial<PlanAmendmentRow> = {}): PlanAmendmentRow {
  return {
    id: 1,
    projectId: 'p',
    loopName: 'test-loop',
    source: 'auditor',
    rationale: 'tightened acceptance criteria',
    appliedAtSection: 0,
    sectionsBefore: JSON.stringify([{ index: 0, id: 'section-1', title: 'Section 1', content: 'Section plan for 1' }]),
    sectionsAfter: JSON.stringify([{ index: 0, id: 'section-1', title: 'Section 1', content: 'Revised section plan for 1' }]),
    createdAt: Date.now(),
    ...overrides,
  }
}

function makeAttemptRow(overrides: Partial<LoopAttemptRow> & Pick<LoopAttemptRow, 'id' | 'attemptNumber'>): LoopAttemptRow {
  return {
    projectId: 'p',
    loopName: 'test-loop',
    scope: 'plan',
    sourceSessionId: 'lead-session',
    completionKey: `key-${String(overrides.id)}`,
    auditorSessionId: null,
    iteration: 1,
    worktreeDir: '/tmp/test-worktree',
    planHash: 'plan-hash',
    coderDecisions: null,
    snapshotCommit: null,
    snapshotRef: null,
    previousCommit: null,
    diffSummary: null,
    fallbackReason: null,
    findingsBefore: [],
    findingsAfter: null,
    outcome: null,
    codeGraph: null,
    createdAt: 0,
    auditedAt: null,
    ...overrides,
  }
}

describe('buildLeadPrompt', () => {
  test('open section prompt has master goal, finished sections, amendments, section plan, and required checks', () => {
    const ctx = makeCtx({
      getPlanTextForState: () => sectionedPlan,
      getCompletedSectionDigest: (): SectionDigestEntry[] => [
        { index: 0, title: 'Foundation', summaryDone: 'Built base', summaryDeviations: 'Used helper', summaryFollowUps: 'Add telemetry' },
      ],
      getPlanAmendments: () => [makeAmendment({ id: 7, appliedAtSection: 0 })],
      getSectionPlan: (_state, index) => makeSectionPlanRow(index, 'Build feature', 'Implement the feature end to end.'),
      getRequiredChecks: () => ['pnpm test', '! rg -n "oldSymbol" src'],
    })

    const result = buildLeadPrompt(ctx, sectionState)

    expect(result).toContain('[Loop section 1/2 | iteration 1/5]')
    expect(result).toContain('## Master goal and context (read-only)')
    expect(result).toContain('# Objective')
    expect(result).toContain('Ship section coding without losing the master goal.')
    expect(result).toContain('## Decisions')
    expect(result).toContain('- Chose the simple route')
    expect(result).not.toContain('SECTION_BODY_SHOULD_NOT_BE_IN_FRAMING')
    expect(result).toContain('## Finished sections')
    expect(result).toContain('### Section 1: Foundation')
    expect(result).toContain('Done:\nBuilt base')
    expect(result).toContain('Deviations:\nUsed helper')
    expect(result).toContain('Follow-ups:\nAdd telemetry')
    expect(result).toContain('## Plan amendments')
    expect(result).toContain('- Amendment #7 (at section 1): tightened acceptance criteria (updated section 1 (section-1))')
    expect(result).toContain('## Your section\nImplement the feature end to end.')
    expect(result).toContain('Required checks, taken from the plan:')
    const requiredBlock = result.split('Required checks, taken from the plan:\n')[1].split('\n\n')[0]
    expect(requiredBlock).toBe('- `pnpm test`\n- `! rg -n "oldSymbol" src`')
    expect(result).toContain('All of them must appear in `verification`. For a search that must find nothing, run it as `! <command>`.')
  })

  test('open section prompt orders the blocks from goal to handoff', () => {
    const ctx = makeCtx({
      getPlanTextForState: () => sectionedPlan,
      getCompletedSectionDigest: () => [{ index: 0, title: 'Foundation', summaryDone: 'Built base', summaryDeviations: null, summaryFollowUps: null }],
      getPlanAmendments: () => [makeAmendment()],
      getRequiredChecks: () => ['pnpm test'],
    })

    const result = buildLeadPrompt(ctx, sectionState)

    const headerIndex = result.indexOf('[Loop section 1/2')
    const noticeIndex = result.indexOf('## Master goal and context')
    const finishedIndex = result.indexOf('## Finished sections')
    const amendmentsIndex = result.indexOf('## Plan amendments')
    const sectionIndex = result.indexOf('## Your section')
    const handoffIndex = result.indexOf('## Finish with a handoff')
    expect(headerIndex).toBeGreaterThanOrEqual(0)
    expect(noticeIndex).toBeGreaterThan(headerIndex)
    expect(finishedIndex).toBeGreaterThan(noticeIndex)
    expect(amendmentsIndex).toBeGreaterThan(finishedIndex)
    expect(sectionIndex).toBeGreaterThan(amendmentsIndex)
    expect(handoffIndex).toBeGreaterThan(sectionIndex)
  })

  test('sectioned prompt omits the master goal block when the plan has no section markers or is missing', () => {
    expect(buildLeadPrompt(makeCtx({ getPlanTextForState: () => '# Objective\nNo markers here.' }), sectionState)).not.toContain('## Master goal and context')
    expect(buildLeadPrompt(makeCtx({ getPlanTextForState: () => null }), sectionState)).not.toContain('## Master goal and context')
  })

  test('non-sectioned plan prompt includes the full plan and no section blocks', () => {
    const ctx = makeCtx({
      getPlanTextForState: () => '# Full plan\nFULL_PLAN_BODY',
      getCompletedSectionDigest: () => [{ index: 0, title: 'Should not appear', summaryDone: 'Summary', summaryDeviations: null, summaryFollowUps: null }],
      getPlanAmendments: () => [makeAmendment()],
      getRequiredChecks: () => ['pnpm test'],
    })

    const result = buildLeadPrompt(ctx, defaultState)

    expect(result).toContain('[Loop plan | iteration 1/5]')
    expect(result).toContain('## Plan\n# Full plan\nFULL_PLAN_BODY')
    expect(result).not.toContain('## Master goal and context')
    expect(result).not.toContain('## Finished sections')
    expect(result).not.toContain('## Plan amendments')
    expect(result).not.toContain('## Your section')
    expect(result).toContain('## Finish with a handoff')
  })

  test('non-sectioned plan prompt falls back to a missing-plan notice', () => {
    const result = buildLeadPrompt(makeCtx({ getPlanTextForState: () => null }), defaultState)
    expect(result).toContain('## Plan\nPlan not found in plan store.')
  })

  test('omits the required checks section when the plan lists none', () => {
    const result = buildLeadPrompt(makeCtx(), defaultState)
    expect(result).not.toContain('Required checks, taken from the plan:')
    expect(result).toContain('## Finish with a handoff')
  })

  test('fix round has every bug finding in full with file and line and no section plan', () => {
    const bugs = [
      bugFinding('src/a.ts', 12, 'First bug description', { scenario: 'when input is empty' }),
      bugFinding('src/b.ts', 34, 'Second bug description'),
    ]
    const ctx = findingsCtx(bugs, {
      getPlanTextForState: () => sectionedPlan,
      getSectionPlan: () => makeSectionPlanRow(0, 'Done section', 'CURRENT_SECTION_BODY_SHOULD_NOT_APPEAR', { status: 'completed' }),
      getCompletedSectionDigest: () => [{ index: 0, title: 'Done section', summaryDone: 'Finished it', summaryDeviations: null, summaryFollowUps: null }],
    })

    const result = buildLeadPrompt(ctx, sectionState)

    expect(result).toContain('[Loop fix round | iteration 1/5]')
    expect(result).not.toContain('## Your section')
    expect(result).not.toContain('CURRENT_SECTION_BODY_SHOULD_NOT_APPEAR')
    expect(result).toContain('## Open review findings (2)')
    expect(result).toContain('The review of the whole branch left these open. They block completion.')
    expect(result).toContain('- `src/a.ts:12` (bug)')
    expect(result).toContain('  - Description: First bug description')
    expect(result).toContain('  - Scenario: when input is empty')
    expect(result).toContain('- `src/b.ts:34` (bug)')
    expect(result).toContain('  - Description: Second bug description')
    expect(result).toContain('## Finish with a handoff')
  })

  test('fix round ignores warnings when listing blocking findings', () => {
    const findings = [
      bugFinding('src/a.ts', 12, 'Blocking bug'),
      warningFinding('src/w.ts', 3, 'Non-blocking warning'),
    ]
    const result = buildLeadPrompt(findingsCtx(findings), defaultState)
    expect(result).toContain('## Open review findings (1)')
    expect(result).toContain('Blocking bug')
    expect(result).not.toContain('Non-blocking warning')
  })

  test('notice appears under ## Loop notice in section, plan, and fix prompts', () => {
    const notice = 'Auditor session could not run; retrying.'
    const ctx = findingsCtx([bugFinding('src/a.ts', 1, 'Bug')], {
      getPlanTextForState: () => sectionedPlan,
      getSectionPlan: () => makeSectionPlanRow(0, 'Done', 'Done body', { status: 'completed' }),
    })
    for (const prompt of [
      buildLeadPrompt(ctx, { ...sectionState, currentSectionIndex: 0 }, notice),
      buildLeadPrompt(makeCtx(), defaultState, notice),
    ]) {
      expect(prompt).toContain('## Loop notice')
      expect(prompt).toContain(notice)
    }
    const openSection = buildLeadPrompt(makeCtx({ getPlanTextForState: () => sectionedPlan }), sectionState, notice)
    expect(openSection).toContain('## Loop notice')
    expect(openSection).toContain(notice)
  })

  test('includes loop-handoff and loop-check handoff rules in every lead prompt variant', () => {
    const handoff = 'When every acceptance criterion is met and no minion is running, run the required checks with `loop-check` on the final code, then call `loop-handoff` and end your turn.'
    const notice = '`loop-handoff` rejects a `pass` that `loop-check` did not record on the current code. List a check that cannot run here as `not-run` and give the reason in `deviations`.'
    const prompts = [
      buildLeadPrompt(makeCtx({ getPlanTextForState: () => sectionedPlan }), sectionState),
      buildLeadPrompt(makeCtx(), defaultState),
      buildLeadPrompt(findingsCtx([bugFinding('src/a.ts', 1, 'Bug')]), defaultState),
    ]
    for (const prompt of prompts) {
      expect(prompt).toContain(handoff)
      expect(prompt).toContain(notice)
      expect(prompt.split('call `loop-handoff`')).toHaveLength(2)
    }
  })

  test('includes recurring findings only at the escalation threshold', () => {
    const findings = [bugFinding('src/bug.ts', 5, 'Recurring bug')]
    const atThreshold = buildLeadPrompt(
      findingsCtx(findings, { getFindingRecurrence: () => new Map([['x:src/bug.ts:5', 3]]) }),
      defaultState,
    )
    expect(atThreshold).toContain('## Findings that keep coming back')
    expect(atThreshold).toContain('Earlier fixes for these did not hold. For each one, find out why the last fix failed and reproduce the failure before changing anything. Do not repeat the same fix.')
    expect(atThreshold).toContain('- `src/bug.ts:5` (3×)')

    const belowThreshold = buildLeadPrompt(
      findingsCtx(findings, { getFindingRecurrence: () => new Map([['x:src/bug.ts:5', 2]]) }),
      defaultState,
    )
    expect(belowThreshold).not.toContain('## Findings that keep coming back')
    expect(belowThreshold).not.toContain('- `src/bug.ts:5` (2×)')

    const noFindings = buildLeadPrompt(
      makeCtx({ getFindingRecurrence: () => new Map([['x:src/bug.ts:5', 5]]) }),
      defaultState,
    )
    expect(noFindings).not.toContain('## Findings that keep coming back')
  })

  test('includes attempt history and bounded lead report excerpts when bugs and attempts exist', () => {
    const attempts = [
      makeAttemptRow({ id: 2, attemptNumber: 2, coderDecisions: `NEWEST ${'z'.repeat(500)}`, outcome: 'dirty', findingsAfter: [bugFinding('src/a.ts', 5, 'SECRET_AUDITOR_PROSE')] }),
      makeAttemptRow({ id: 1, attemptNumber: 1, coderDecisions: `OLD ${'y'.repeat(900)}`, outcome: 'clean' }),
    ]
    const ctx = findingsCtx([bugFinding('src/bug.ts', 5, 'Open bug')], { getAttemptHistory: () => attempts })

    const result = buildLeadPrompt(ctx, defaultState)

    expect(result).toContain('## Review history')
    expect(result).toContain('Past reviews, for context only. Decide what to do from the open findings.')
    expect(result).toContain('- Review 2 (iteration 1): dirty; findings after: x:src/a.ts:5')
    expect(result).toContain('- Review 1 (iteration 1): clean')
    expect(result).toContain('### Earlier lead reports (excerpts)')
    expect(result).toContain('- Before review 2: NEWEST ')
    expect(result).toContain(`- Before review 1: OLD ${'y'.repeat(316)}…`)
    expect(result).not.toContain('y'.repeat(400))
    expect(result).not.toContain('z'.repeat(400))
    expect(result).not.toContain('SECRET_AUDITOR_PROSE')
    expect(result).toContain('Full reports and past findings: review-read with {attempts: true}. Older ones: {attempts: true, beforeId: 1, limit: 20}.')
  })

  test('omits history when there are no open bugs', () => {
    const ctx = makeCtx({ getAttemptHistory: () => [makeAttemptRow({ id: 1, attemptNumber: 1, outcome: 'dirty' })] })
    expect(buildLeadPrompt(ctx, defaultState)).not.toContain('## Review history')
  })

  test('includes the section code graph on an open section and the attempt code graph on a fix round', () => {
    const ctx = makeCtx({
      getPlanTextForState: () => sectionedPlan,
      getSectionCodeGraphBlock: () => 'SECTION_CODE_GRAPH_POINTER',
      getAttemptCodeGraphBlock: () => 'ATTEMPT_CODE_GRAPH_POINTER',
    })
    const sectionPrompt = buildLeadPrompt(ctx, sectionState)
    expect(sectionPrompt).toContain('SECTION_CODE_GRAPH_POINTER')
    expect(sectionPrompt).not.toContain('ATTEMPT_CODE_GRAPH_POINTER')

    const fixCtx = findingsCtx([bugFinding('src/a.ts', 1, 'Bug')], {
      getPlanTextForState: () => sectionedPlan,
      getSectionPlan: () => makeSectionPlanRow(0, 'Done', 'Done body', { status: 'completed' }),
      getSectionCodeGraphBlock: () => 'SECTION_CODE_GRAPH_POINTER',
      getAttemptCodeGraphBlock: () => 'ATTEMPT_CODE_GRAPH_POINTER',
    })
    const fixPrompt = buildLeadPrompt(fixCtx, sectionState)
    expect(fixPrompt).toContain('ATTEMPT_CODE_GRAPH_POINTER')
    expect(fixPrompt).not.toContain('SECTION_CODE_GRAPH_POINTER')
  })

  test('an empty or whitespace code-graph block leaves the prompt unchanged', () => {
    expect(buildLeadPrompt(makeCtx({ getSectionCodeGraphBlock: () => '  \n' }), sectionState))
      .toBe(buildLeadPrompt(makeCtx(), sectionState))
    expect(buildLeadPrompt(makeCtx(), defaultState))
      .toBe(buildLeadPrompt(makeCtx({ getSectionCodeGraphBlock: () => '', getAttemptCodeGraphBlock: () => ' \n' }), defaultState))
  })
})

describe('buildReviewPrompt', () => {
  test('names the base commit review scope when recorded and falls back to the merge-base wording otherwise', () => {
    const base = 'b'.repeat(40)
    const withBase = buildReviewPrompt(makeCtx(), { ...defaultState, baseCommit: base })
    expect(withBase).toContain(`Review scope: every commit since base commit \`${base}\` (\`git diff ${base}\` covers committed, staged and unstaged tracked changes) plus untracked files, which you read in full.`)

    const withoutBase = buildReviewPrompt(makeCtx(), defaultState)
    expect(withoutBase).toContain("Review scope: every commit since this branch's merge-base with its base branch, plus all uncommitted and untracked changes.")
    expect(withoutBase).not.toContain('base commit')
  })

  test('includes the branch in the review header', () => {
    const result = buildReviewPrompt(makeCtx(), { ...defaultState, worktreeBranch: 'feat/review-branch' })
    expect(result).toContain('[Loop review of the whole branch | iteration 1/5] (branch: feat/review-branch)')
  })

  test('sectioned first review includes master goal, section plans as executed, finished sections, and amendments', () => {
    const ctx = makeCtx({
      getPlanTextForState: () => sectionedPlan,
      getSectionPlans: () => [
        makeSectionPlanRow(0, 'Phase 1', 'Plan body one'),
        makeSectionPlanRow(1, 'Phase 2', 'Plan body two'),
      ],
      getCompletedSectionDigest: () => [{ index: 0, title: 'Phase 1', summaryDone: 'Built one', summaryDeviations: 'None', summaryFollowUps: null }],
      getPlanAmendments: () => [makeAmendment({ id: 4, rationale: 'clarified the phase' })],
    })

    const result = buildReviewPrompt(ctx, sectionState)

    expect(result).toContain('## Master goal and context (read-only)')
    expect(result).toContain('Ship section coding without losing the master goal.')
    expect(result).toContain('## Section plans, as executed')
    expect(result).toContain('<section index="0" title="Phase 1">\nPlan body one\n</section>')
    expect(result).toContain('<section index="1" title="Phase 2">\nPlan body two\n</section>')
    expect(result).toContain('## Finished sections')
    expect(result).toContain('### Section 1: Phase 1')
    expect(result).toContain('Done:\nBuilt one')
    expect(result).toContain('## Plan amendments')
    expect(result).toContain('- Amendment #4 (at section 1): clarified the phase (updated section 1 (section-1))')
  })

  test('later review omits inline section plans and points to section-read', () => {
    const ctx = makeCtx({
      getPlanTextForState: () => sectionedPlan,
      getSectionPlans: () => [makeSectionPlanRow(0, 'Phase 1', 'Plan body one')],
      getAttemptHistory: () => [makeAttemptRow({ id: 1, attemptNumber: 1, outcome: 'dirty' })],
    })

    const result = buildReviewPrompt(ctx, sectionState)

    expect(result).not.toContain('## Section plans, as executed')
    expect(result).not.toContain('Plan body one')
    expect(result).toContain('Read a section plan with `section-read` and its `section_index` when the changes touch its acceptance criteria.')
    expect(result).toContain('## Review history')
  })

  test('non-sectioned review includes the full plan and no section blocks', () => {
    const ctx = makeCtx({
      getPlanTextForState: () => '# Full plan\nFULL_PLAN_BODY',
      getCompletedSectionDigest: () => [{ index: 0, title: 'Should not appear', summaryDone: 'Summary', summaryDeviations: null, summaryFollowUps: null }],
      getPlanAmendments: () => [makeAmendment()],
    })

    const result = buildReviewPrompt(ctx, defaultState)

    expect(result).toContain('## Plan\n# Full plan\nFULL_PLAN_BODY')
    expect(result).not.toContain('## Master goal and context')
    expect(result).not.toContain('## Section plans, as executed')
    expect(result).not.toContain('## Finished sections')
    expect(result).not.toContain('## Plan amendments')
  })

  test('includes the last lead report when present and omits it otherwise', () => {
    const withReport = buildReviewPrompt(
      makeCtx({ getCoderDecisions: () => 'Lead report body\n- pnpm test passed' }),
      defaultState,
    )
    expect(withReport).toContain('## Report of the last lead session')
    expect(withReport).toContain('Context, not proof.')
    expect(withReport).toContain('full output is in `.forge/checks/`')
    expect(withReport).toContain('Lead report body\n- pnpm test passed')

    const withoutReport = buildReviewPrompt(makeCtx(), defaultState)
    expect(withoutReport).not.toContain('## Report of the last lead session')
  })

  test('shows the open findings count with the blocking bug count and omits the block when none exist', () => {
    const findings = [
      bugFinding('src/a.ts', 1, 'Bug description'),
      bugFinding('src/b.ts', 2, 'Second bug'),
      warningFinding('src/c.ts', 3, 'Warning description'),
    ]
    const result = buildReviewPrompt(findingsCtx(findings), defaultState)
    expect(result).toContain('## Open findings\n3 from an earlier review (2 blocking). Load them with `review-read`, verify each against the current code, delete the resolved ones with `review-delete` and leave the rest open.')
    expect(result).not.toContain('Bug description')
    expect(result).not.toContain('Warning description')

    const warningsOnly = buildReviewPrompt(findingsCtx([warningFinding('src/c.ts', 3, 'Warning')]), defaultState)
    expect(warningsOnly).toContain('1 from an earlier review (0 blocking).')

    const clean = buildReviewPrompt(makeCtx(), defaultState)
    expect(clean).not.toContain('## Open findings')
  })

  test('includes decision criteria and the loop-handoff instruction', () => {
    const result = buildReviewPrompt(makeCtx(), defaultState)
    expect(result).toContain('## What to decide')
    expect(result).toContain('- Is every acceptance criterion met in the code as it stands now?')
    expect(result).toContain('- Does the branch meet the objective and every decision in the plan, with nothing dropped between sections and nothing added that was not asked for?')
    expect(result).toContain('- Do the sections work together: shared contracts, callers, tests, duplicated helpers, code left unused?')
    expect(result).toContain('- Is every follow-up and plan amendment above resolved, or clearly outside the objective?')
    expect(result).toContain('Write a `severity: "bug"` finding for each defect or unmet criterion.')
    expect(result).toContain('Bug findings send the branch back to a lead; no bug findings completes the loop. Warnings never block.')
    expect(result).toContain('## Finish with a handoff')
    expect(result).toContain('When every finding is stored, call `loop-handoff` with only optional `notes`, then end your turn.')
  })

  test('includes recurring findings only at the escalation threshold', () => {
    const sectionFinding = bugFinding('src/bug.ts', 5, 'Recurring bug', { sectionIndex: 1 })
    const atThreshold = buildReviewPrompt(
      findingsCtx([sectionFinding], { getFindingRecurrence: () => new Map([['1:src/bug.ts:5', 3]]) }),
      defaultState,
    )
    expect(atThreshold).toContain('## Findings that keep coming back')
    expect(atThreshold).toContain('Re-evaluate each one under the "Recurring findings" rules of your instructions.')
    expect(atThreshold).toContain('- `src/bug.ts:5` (3×)')

    const wrongKey = buildReviewPrompt(
      findingsCtx([sectionFinding], { getFindingRecurrence: () => new Map([['x:src/bug.ts:5', 3]]) }),
      defaultState,
    )
    expect(wrongKey).not.toContain('## Findings that keep coming back')

    const belowThreshold = buildReviewPrompt(
      findingsCtx([sectionFinding], { getFindingRecurrence: () => new Map([['1:src/bug.ts:5', 2]]) }),
      defaultState,
    )
    expect(belowThreshold).not.toContain('## Findings that keep coming back')
  })

  test('includes attempt history with delta guidance when a pending attempt has valid snapshots', () => {
    const prev = 'b'.repeat(40)
    const cur = 'a'.repeat(40)
    const attempts = [
      makeAttemptRow({ id: 3, attemptNumber: 3, iteration: 2, outcome: null, snapshotCommit: cur, previousCommit: prev, diffSummary: 'src/a.ts | 2 ++' }),
    ]

    const result = buildReviewPrompt(makeCtx({ getAttemptHistory: () => attempts }), defaultState)

    expect(result).toContain('## Review history')
    expect(result).toContain('- Review 3 (iteration 2): pending')
    expect(result).toContain('### Where to start')
    expect(result).toContain(`- Run exactly: \`git diff --no-ext-diff --no-textconv ${prev} ${cur} --\``)
    expect(result).toContain('- Files changed since the last review:')
    expect(result).toContain('  src/a.ts | 2 ++')
    expect(result).toContain('- Verify every open finding, then the callers and contracts the change affects.')
    expect(result).toContain('- If either commit is unavailable, review the full scope.')
    expect(result).not.toContain('Read a section plan')
  })

  test('falls back to full-scope guidance when the latest attempt has no usable delta', () => {
    const prev = 'b'.repeat(40)
    const malformed = buildReviewPrompt(
      makeCtx({ getAttemptHistory: () => [makeAttemptRow({ id: 2, attemptNumber: 2, outcome: null, snapshotCommit: 'deadbeef-short', previousCommit: prev })] }),
      defaultState,
    )
    expect(malformed).not.toContain('git diff --no-ext-diff')
    expect(malformed).toContain('- No usable change record since an earlier review: review the full scope.')

    const fallback = buildReviewPrompt(
      makeCtx({ getAttemptHistory: () => [makeAttemptRow({ id: 2, attemptNumber: 2, outcome: null, snapshotCommit: 'a'.repeat(40), previousCommit: prev, fallbackReason: 'snapshot ref pruned' })] }),
      defaultState,
    )
    expect(fallback).not.toContain('git diff --no-ext-diff')
    expect(fallback).toContain('- No usable change record since an earlier review (snapshot ref pruned): review the full scope.')
  })

  test('auditor review history omits the latest lead decisions and renders prior report excerpts', () => {
    const attempts = [
      makeAttemptRow({ id: 2, attemptNumber: 2, coderDecisions: 'LATEST-ONLY-MARKER decisions', outcome: 'dirty' }),
      makeAttemptRow({ id: 1, attemptNumber: 1, coderDecisions: 'PRIOR-FIX-MARKER decisions', outcome: 'dirty' }),
    ]
    const result = buildReviewPrompt(makeCtx({ getAttemptHistory: () => attempts }), defaultState)
    expect(result).not.toContain('LATEST-ONLY-MARKER')
    expect(result).toContain('### Earlier lead reports (excerpts)')
    expect(result).toContain('- Before review 1: PRIOR-FIX-MARKER decisions')
  })

  test('requests history with the shared limit of 4 attempts', () => {
    const getAttemptHistory = vi.fn(() => [])
    buildReviewPrompt(makeCtx({ getAttemptHistory }), defaultState)
    expect(ATTEMPT_HISTORY_LIMIT).toBe(4)
    expect(getAttemptHistory).toHaveBeenCalledWith(expect.objectContaining({ loopName: 'test-loop' }), ATTEMPT_HISTORY_LIMIT)
  })

  test('includes the attempt code graph block and ignores whitespace-only blocks', () => {
    const withBlock = buildReviewPrompt(makeCtx({ getAttemptCodeGraphBlock: () => 'ATTEMPT_CODE_GRAPH_POINTER' }), defaultState)
    expect(withBlock).toContain('ATTEMPT_CODE_GRAPH_POINTER')
    expect(buildReviewPrompt(makeCtx({ getAttemptCodeGraphBlock: () => '  \n' }), defaultState))
      .toBe(buildReviewPrompt(makeCtx(), defaultState))
  })
})

describe('buildAttemptHistoryBlock', () => {
  test('renders attempts newest first with finding keys and bounded report excerpts', () => {
    const attempts = [
      makeAttemptRow({ id: 1, attemptNumber: 1, coderDecisions: 'OLD ' + 'y'.repeat(900), outcome: 'clean' }),
      makeAttemptRow({ id: 2, attemptNumber: 2, coderDecisions: 'NEW ' + 'z'.repeat(900), outcome: 'dirty', findingsAfter: [bugFinding('src/a.ts', 5, 'SECRET_AUDITOR_PROSE', { sectionIndex: 1 })] }),
    ]
    const result = buildAttemptHistoryBlock(makeCtx({ getAttemptHistory: () => attempts }), defaultState, 'coder')
    expect(result.indexOf('- Review 2 (iteration 1): dirty')).toBeLessThan(result.indexOf('- Review 1 (iteration 1): clean'))
    expect(result).toContain('- Review 2 (iteration 1): dirty; findings after: 1:src/a.ts:5')
    expect(result).toContain(`- Before review 2: NEW ${'z'.repeat(316)}…`)
    expect(result).toContain(`- Before review 1: OLD ${'y'.repeat(316)}…`)
    expect(result).not.toContain('z'.repeat(400))
    expect(result).not.toContain('y'.repeat(400))
    expect(result).not.toContain('SECRET_AUDITOR_PROSE')
    expect(result).toContain('Full reports and past findings: review-read with {attempts: true}. Older ones: {attempts: true, beforeId: 1, limit: 20}.')
    expect(result).not.toContain('### Where to start')
  })

  test('returns an empty string when there are no attempts', () => {
    expect(buildAttemptHistoryBlock(makeCtx(), defaultState, 'coder')).toBe('')
    expect(buildAttemptHistoryBlock(makeCtx(), defaultState, 'auditor')).toBe('')
  })
})

describe('buildModelSwitchPrompt', () => {
  test('explains the provider limit fallback and resends the phase prompt verbatim', () => {
    const phasePrompt = '[Loop section 1/2 | iteration 1/5]\n\nPhase instructions body.'
    const result = buildModelSwitchPrompt(phasePrompt)
    expect(result).toContain('The previous model reached a provider limit')
    expect(result).toContain('Work done earlier in this session still counts')
    expect(result).toContain('check what is already finished and continue from there instead of starting over')
    expect(result).toContain('The full instructions follow again.')
    expect(result.endsWith(`\n\n${phasePrompt}`)).toBe(true)
  })
})

describe('handoff, resume, and background stall prompts', () => {
  test('nudge and resume prompts name loop-handoff for coder and auditor roles', () => {
    for (const role of ['coder', 'auditor'] as const) {
      const nudge = buildHandoffNudgePrompt(role)
      expect(nudge).toContain('You ended your turn without calling `loop-handoff`.')
      expect(nudge).toContain('Finish the work, then call it.')

      const resume = buildLoopResumePrompt(role)
      expect(resume).toContain('The loop was paused and has now resumed.')
      expect(resume).toContain('Your previous turn was interrupted.')
      expect(resume).toContain('Check where you left off, finish the work, then call `loop-handoff`.')
    }
  })

  test('nudge and resume prompts name loop-complete for the post-action role', () => {
    expect(buildHandoffNudgePrompt('post_action')).toContain('You ended your turn without calling `loop-complete`.')
    expect(buildLoopResumePrompt('post_action')).toContain('Check where you left off, finish the work, then call `loop-complete`.')
  })

  test('background stall prompt lists each job, reports minutes, and names the role tool', () => {
    const jobs = [
      { kind: 'bash', label: 'pnpm test' },
      { kind: 'task', label: 'running checks' },
    ]
    const result = buildBackgroundStallPrompt('coder', jobs, 5 * 60_000)
    expect(result).toContain('This background work has shown no progress for 5 minutes:')
    expect(result).toContain('- bash: pnpm test')
    expect(result).toContain('- task: running checks')
    expect(result).toContain('Check it, stop it if it is stuck, finish the work, then call `loop-handoff`.')

    expect(buildBackgroundStallPrompt('auditor', jobs, 90_000)).toContain('no progress for 2 minutes:')
    expect(buildBackgroundStallPrompt('post_action', jobs, 30_000)).toContain('no progress for 1 minute:')
    expect(buildBackgroundStallPrompt('post_action', jobs, 30_000)).toContain('then call `loop-complete`.')
  })
})

describe('buildPostActionPrompt', () => {
  test('includes skill name, plan, branch, prompt text, and unattended skill instruction when skill provided', () => {
    const ctx = makeCtx()
    const state = { ...defaultState, worktreeBranch: 'feat/my-branch', phase: 'post_action' as const }
    const result = buildPostActionPrompt(ctx, state, { skill: 'pr-review', prompt: 'extra notes' })
    expect(result).toContain('[Post-implementation action]')
    expect(result).toContain('## Master Plan')
    expect(result).toContain('Mock plan content')
    expect(result).toContain('pr-review')
    expect(result).toContain('Load the `pr-review` skill with the Skill tool')
    expect(result).toContain('unattended or non-interactive mode')
    expect(result).toContain('feat/my-branch')
    expect(result).toContain('extra notes')
    expect(result).toContain('do NOT use the question tool')
    expect(result).toContain('Auto-defer any finding')
    expect(result).not.toContain('Apply only safe, scoped fixes')
    expect(result).toContain('call `loop-complete` with `outcome`')
  })

  test('omits Skill-tool line when no skill is configured but includes prompt, safe-fix instruction, and question-tool line', () => {
    const ctx = makeCtx()
    const state = { ...defaultState, worktreeBranch: 'feat/my-branch', phase: 'post_action' as const }
    const result = buildPostActionPrompt(ctx, state, { prompt: 'just review' })
    expect(result).toContain('[Post-implementation action]')
    expect(result).toContain('just review')
    expect(result).toContain('Apply only safe, scoped fixes')
    expect(result).toContain('do NOT use the question tool')
    expect(result).not.toContain('Load the')
    expect(result).not.toContain('Skill tool')
  })

  test('includes plan amendments after the master plan and before the worktree description', () => {
    const ctx = makeCtx({
      getPlanAmendments: () => [makeAmendment({
        appliedAtSection: 1,
        rationale: 'added a regression check',
        sectionsBefore: JSON.stringify([{ index: 0, id: 'section-1', title: 'Section 1', content: 'Section plan for 1' }]),
        sectionsAfter: JSON.stringify([
          { index: 0, id: 'section-1', title: 'Section 1', content: 'Section plan for 1' },
          { index: 1, id: 'section-2', title: 'Section 2', content: 'Section plan for 2' },
        ]),
      })],
    })
    const state = { ...defaultState, totalSections: 2, worktreeBranch: 'feat/my-branch', phase: 'post_action' as const }
    const result = buildPostActionPrompt(ctx, state, { prompt: 'just review' })
    const planIndex = result.indexOf('## Master Plan')
    const amendmentsIndex = result.indexOf('## Plan amendments')
    const worktreeIndex = result.indexOf('This is an isolated worktree')
    expect(amendmentsIndex).toBeGreaterThan(planIndex)
    expect(amendmentsIndex).toBeLessThan(worktreeIndex)
    expect(result).toContain('- Amendment #1 (at section 2): added a regression check (added section 2 (section-2))')
  })

  test('omits the plan amendments block when no amendments exist', () => {
    const ctx = makeCtx({ getPlanAmendments: () => [] })
    const state = { ...defaultState, worktreeBranch: 'feat/my-branch', phase: 'post_action' as const }
    const result = buildPostActionPrompt(ctx, state, { prompt: 'just review' })
    expect(result).not.toContain('## Plan amendments')
  })

  test('includes finished section summaries between the master plan and the worktree description', () => {
    const ctx = makeCtx({
      getCompletedSectionDigest: () => [
        { index: 0, title: 'Foundation', summaryDone: 'Built base', summaryDeviations: null, summaryFollowUps: 'Add telemetry later' },
      ],
    })
    const state = { ...defaultState, worktreeBranch: 'feat/my-branch', phase: 'post_action' as const }
    const result = buildPostActionPrompt(ctx, state, { prompt: 'just review' })
    const summariesIndex = result.indexOf('## Finished sections')
    const worktreeIndex = result.indexOf('This is an isolated worktree')
    expect(summariesIndex).toBeGreaterThan(result.indexOf('## Master Plan'))
    expect(summariesIndex).toBeLessThan(worktreeIndex)
    expect(result).toContain('### Section 1: Foundation')
    expect(result).toContain('Done:\nBuilt base')
    expect(result).toContain('Follow-ups:\nAdd telemetry later')
  })

  test('omits finished section summaries when no sections are complete', () => {
    const ctx = makeCtx()
    const state = { ...defaultState, worktreeBranch: 'feat/my-branch', phase: 'post_action' as const }
    const result = buildPostActionPrompt(ctx, state, { prompt: 'just review' })
    expect(result).not.toContain('## Finished sections')
  })

  test('includes open audit warnings with formatted details', () => {
    const warnings: ReviewFindingRow[] = [
      warningFinding('src/a.ts', 7, 'Unused helper remains', { scenario: 'dead path', sectionIndex: 1 }),
    ]
    const bugs: ReviewFindingRow[] = [
      bugFinding('src/b.ts', 9, 'Broken behavior', { sectionIndex: 0 }),
    ]
    const ctx = makeCtx({
      getOutstandingFindings: (_loopName, severity) => severity === 'warning' ? warnings : bugs,
    })
    const state = { ...defaultState, totalSections: 2, worktreeBranch: 'feat/my-branch', phase: 'post_action' as const }
    const result = buildPostActionPrompt(ctx, state, { prompt: 'just review' })
    expect(result).toContain('## Open Audit Warnings (1)')
    expect(result).toContain('`src/a.ts:7` (warning)')
    expect(result).toContain('Description: Unused helper remains')
    expect(result).toContain('Loop: test-loop')
    expect(result).toContain('Section: 1')
    expect(result).not.toContain('Broken behavior')
  })

  test('omits open audit warnings when none exist', () => {
    const ctx = makeCtx()
    const state = { ...defaultState, worktreeBranch: 'feat/my-branch', phase: 'post_action' as const }
    const result = buildPostActionPrompt(ctx, state, { prompt: 'just review' })
    expect(result).not.toContain('## Open Audit Warnings')
  })

  test('falls back to missing-plan and unknown-branch wording', () => {
    const ctx = makeCtx({ getPlanTextForState: () => null })
    const state = { ...defaultState, worktreeBranch: undefined, phase: 'post_action' as const }
    const result = buildPostActionPrompt(ctx, state, {})
    expect(result).toContain('## Master Plan\nPlan not found in plan store.')
    expect(result).toContain('on branch `(unknown)`.')
  })
})
