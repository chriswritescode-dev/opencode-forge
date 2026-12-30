import { describe, test, expect } from 'vitest'
import { buildArchitectAgent } from '../src/agents/architect'
import { buildCodeAgent, buildCodeLoopAgent, buildLeadLoopAgent } from '../src/agents/code'
import { buildAuditorAgent, buildAuditorLoopAgent } from '../src/agents/auditor'
import { buildMinionAgent } from '../src/agents/minion'
import { buildAgents } from '../src/agents'

describe('Agent definitions', () => {
  const architectAgent = buildArchitectAgent()
  const codeAgent = buildCodeAgent()
  const codeLoopAgent = buildCodeLoopAgent()
  const leadLoopAgent = buildLeadLoopAgent()
  const auditorAgent = buildAuditorAgent()
  const auditorLoopAgent = buildAuditorLoopAgent()
  const minionAgent = buildMinionAgent()

  describe('metadata stability', () => {
    test('architect agent has stable metadata', () => {
      expect(architectAgent.role).toBe('architect')
      expect(architectAgent.id).toBe('opencode-architect')
      expect(architectAgent.displayName).toBe('architect')
      expect(architectAgent.mode).toBe('primary')
    })

    test('architect agent excludes mutation and subagent tools', () => {
      expect(architectAgent.tools?.exclude).toEqual(['edit', 'write', 'patch', 'task', 'loop-handoff', 'loop-complete', 'loop-check'])
      expect(architectAgent.tools?.exclude).not.toContain('execute-plan')
    })

    test('architect agent allows question tool', () => {
      expect(architectAgent.permission).toBeDefined()
      expect((architectAgent.permission as Record<string, string>)?.question).toBe('allow')
    })

    test('code agent has stable metadata', () => {
      expect(codeAgent.role).toBe('code')
      expect(codeAgent.id).toBe('opencode-code')
      expect(codeAgent.displayName).toBe('code')
      expect(codeAgent.mode).toBe('all')
    })

    test('code-loop agent has stable metadata', () => {
      expect(codeLoopAgent.role).toBe('code-loop')
      expect(codeLoopAgent.id).toBe('opencode-code-loop')
      expect(codeLoopAgent.displayName).toBe('code-loop')
      expect(codeLoopAgent.mode).toBe('primary')
      expect(codeLoopAgent.hidden).toBe(true)
    })

    test('code-loop agent keeps the code tool exclusions and delegation tools', () => {
      const loopExcluded = codeLoopAgent.tools?.exclude ?? []
      const codeExcluded = codeAgent.tools?.exclude ?? []
      expect(loopExcluded).toContain('review-delete')
      expect(loopExcluded).toContain('plan-write')
      expect(loopExcluded).not.toContain('loop-check')
      expect(codeExcluded).toContain('loop-check')
      for (const tool of loopExcluded) expect(codeExcluded).toContain(tool)
      expect(loopExcluded).not.toContain('task')
      expect(loopExcluded).not.toContain('minion')
    })

    test('code-loop agent appends a direct-implementation prompt instead of replacing it', () => {
      expect(codeLoopAgent.systemPrompt).toBeUndefined()
      expect(codeLoopAgent.systemAddendum).toBeDefined()
      const addendum = codeLoopAgent.systemAddendum ?? ''
      expect(addendum).toContain('# Direct implementation')
      expect(addendum).toContain('Implement the work yourself')
      expect(addendum).toContain('instead of delegating coding work to `minion` subagents')
      expect(addendum).not.toContain('# Orchestration')
      expect(addendum).not.toContain('You are an orchestrator')
      expect(addendum).not.toContain('## Launching the team')
      expect(addendum).not.toContain('## Reviewing')
      expect(addendum).not.toContain('## Fixing')
      expect(addendum).not.toContain('up to eight minions')
      expect(addendum).not.toContain('You lead a team of minions')
      expect(addendum).toContain('# Project Plan and Review Tools')
      expect(addendum).toContain('Never attempt to remove, delete, or clear review findings')
    })

    test('lead-loop agent has stable metadata and primary mode', () => {
      expect(leadLoopAgent.role).toBe('lead-loop')
      expect(leadLoopAgent.id).toBe('opencode-lead-loop')
      expect(leadLoopAgent.displayName).toBe('lead-loop')
      expect(leadLoopAgent.mode).toBe('primary')
      expect(leadLoopAgent.hidden).toBe(true)
      expect(leadLoopAgent.color).toBe('#3b82f6')
    })

    test('lead-loop agent excludes edit tools, review tools, structural tools, and loop-complete', () => {
      const excluded = leadLoopAgent.tools?.exclude ?? []
      for (const tool of [
        'edit',
        'write',
        'patch',
        'review-write',
        'review-delete',
        'plan-write',
        'plan-edit',
        'execute-plan',
        'question',
        'loop-cancel',
        'loop-status',
        'loop-complete',
      ]) {
        expect(excluded).toContain(tool)
      }
      expect(excluded).not.toContain('loop-handoff')
      expect(excluded).not.toContain('loop-check')
      expect(excluded).not.toContain('task')
    })

    test('lead-loop agent uses a full system prompt instead of an addendum', () => {
      expect(leadLoopAgent.systemPrompt).toBeDefined()
      expect(leadLoopAgent.systemPrompt?.length).toBeGreaterThan(0)
      expect(leadLoopAgent.systemAddendum).toBeUndefined()
    })

    test('lead-loop agent launches a team that settles interfaces on the board', () => {
      const prompt = leadLoopAgent.systemPrompt
      expect(prompt).toContain('Launch every part at once')
      expect(prompt).toContain('`key: "roster"`')
      expect(prompt).toContain('tools["team-note"]')
      expect(prompt).not.toContain('Two minions must not own the same file')
    })

    test('lead-loop agent prefers disjoint file ownership and enforces orchestrator-only testing', () => {
      const prompt = leadLoopAgent.systemPrompt
      expect(prompt).toContain('Prefer disjoint file ownership for substantive changes')
      expect(prompt).toContain('stale-read diff and brief reservation')
      expect(prompt).toContain('files it owns')
      expect(prompt).toContain('Concrete edge cases, error and empty states, and invariants')
      expect(prompt).toContain('the exact tests to add or update (file paths)')
      expect(prompt).toContain('Minions write the implementation and tests only: they never run tests, `loop-check`, typecheck, lint, or builds')
      expect(prompt).toContain('Require each minion to report the test files and test names it added or updated')
      expect(prompt).toContain('you run all tests and checks (minions never run tests)')
      expect(prompt).toContain('Verify the repository\'s exact test runner and environment wrapper once')
      expect(prompt).not.toContain('The exact command that runs only those tests')
      expect(prompt).not.toContain('Minions work test first')
      expect(prompt).not.toContain('Never assign two concurrent minions to edit the same file')
    })

    test('auditor agent has stable metadata', () => {
      expect(auditorAgent.role).toBe('auditor')
      expect(auditorAgent.id).toBe('opencode-auditor')
      expect(auditorAgent.displayName).toBe('auditor')
      expect(auditorAgent.mode).toBe('subagent')
    })

    test('auditor agent has expected tool exclusions', () => {
      expect(auditorAgent.tools?.exclude).toBeDefined()
      expect(auditorAgent.tools?.exclude).toContain('edit')
      expect(auditorAgent.tools?.exclude).toContain('write')
      expect(auditorAgent.tools?.exclude).toContain('execute-plan')
      expect(auditorAgent.tools?.exclude).toContain('question')
      expect(auditorAgent.tools?.exclude).toContain('loop-cancel')
      expect(auditorAgent.tools?.exclude).toContain('loop-status')
      expect(auditorAgent.tools?.exclude).toContain('loop-complete')
      expect(auditorAgent.tools?.exclude).toContain('loop-handoff')
      expect(auditorAgent.tools?.exclude).toContain('loop-check')
    })

    test('code agent has expected tool exclusions', () => {
      expect(codeAgent.tools?.exclude).toBeDefined()
      expect(codeAgent.tools?.exclude).toContain('review-delete')
      expect(codeAgent.tools?.exclude).toContain('plan-write')
      expect(codeAgent.tools?.exclude).toContain('plan-edit')
      expect(codeAgent.tools?.exclude).not.toContain('execute-plan')
      expect(codeAgent.tools?.exclude).not.toContain('loop-cancel')
      expect(codeAgent.tools?.exclude).not.toContain('loop-status')
    })

    test("code agent appends to OpenCode's default prompt instead of replacing it", () => {
      expect(codeAgent.systemPrompt).toBeUndefined()
      const addendum = codeAgent.systemAddendum ?? ''
      expect(codeAgent.systemAddendum).toBeDefined()
      expect(addendum).not.toContain('You are an AI agent running in OpenCode')
      expect(addendum).not.toContain('# Harness')
      expect(addendum).not.toContain('${OPENCODE_TOOL_GUIDANCE}')
      expect(addendum).not.toContain('TodoWrite')
      expect(addendum).not.toContain('Task tool')
      expect(addendum).not.toContain('Bash')
    })

    test('code agent prompt preserves scope, minion, and Forge protections', () => {
      const prompt = codeAgent.systemAddendum
      expect(prompt).toContain('completing the requested scope')
      expect(prompt).toContain('minion')
      expect(prompt).toContain('You are an orchestrator')
      expect(prompt).toContain('explicit instruction to delegate')
      expect(prompt).toContain('Delegate a single task even when no parallel work exists')
      expect(prompt).toContain('Edit directly only when needed')
      expect(prompt).toContain('when minions are unavailable')
      expect(prompt).toContain('Launch the whole team at once, up to eight minions')
      expect(prompt).toContain('`key: "roster"`')
      expect(prompt).toContain('inspect and reconcile')
      expect(prompt).toContain('A minion report is a claim, not evidence')
      expect(prompt).toContain('Read the actual diff')
      expect(prompt).toContain('Send inaccurate, incomplete, or out-of-scope work back')
      expect(prompt).toContain('After one failed retry on the same task')
      expect(prompt).toContain('files changed, behavior implemented, interfaces it settled with teammates')
      expect(prompt).toContain('preferring disjoint file ownership for substantive changes')
      expect(prompt).toContain('the files it owns')
      expect(prompt).toContain('Minions write code and tests without running tests, typecheck, lint, or builds')
      expect(prompt).toContain('the exact test files and test names it added or updated')
      expect(prompt).toContain('Run all tests and checks yourself')
      expect(prompt).not.toContain('the command that runs only those tests')
      expect(prompt).not.toContain('tests with their results')
      expect(prompt).toContain('execute-plan')
      expect(prompt).toContain('loop-cancel')
      expect(prompt).toContain('unless the user explicitly asks you to')
      expect(prompt).toContain('Never attempt to remove, delete, or clear review findings')
    })

    test('architect prompt requires TDD-aware behavior-first planning', () => {
      const prompt = architectAgent.systemPrompt
      expect(prompt).toContain('use the `tdd` skill before finalizing')
      expect(prompt).toContain('behavior-first verification through public interfaces')
      expect(prompt).toContain('vertical phases')
      expect(prompt).toContain('targeted failing test')
      expect(prompt).toContain('Do not default to a separate horizontal test-only phase')
      expect(prompt).toContain('Run independent tool calls in parallel')
    })

    test('auditor-loop agent has stable metadata and primary mode', () => {
      expect(auditorLoopAgent.role).toBe('auditor-loop')
      expect(auditorLoopAgent.id).toBe('opencode-auditor-loop')
      expect(auditorLoopAgent.displayName).toBe('auditor-loop')
      expect(auditorLoopAgent.mode).toBe('primary')
      expect(auditorLoopAgent.hidden).toBe(true)
    })

    test('auditor-loop shares the base auditor exclusions but keeps loop-handoff and loop-check', () => {
      const loopExcluded = auditorLoopAgent.tools?.exclude ?? []
      const auditorExcluded = auditorAgent.tools?.exclude ?? []
      for (const tool of auditorExcluded) {
        if (tool === 'loop-handoff' || tool === 'loop-check') continue
        expect(loopExcluded).toContain(tool)
      }
      expect(loopExcluded).not.toContain('loop-handoff')
      expect(loopExcluded).not.toContain('loop-check')
      expect(auditorExcluded).toContain('loop-handoff')
      expect(auditorExcluded).toContain('loop-check')
      expect(loopExcluded).toContain('loop-complete')
    })

    test('auditor-loop prompt extends the base auditor prompt with loop context', () => {
      const prompt = auditorLoopAgent.systemPrompt
      expect(prompt).toContain('isolated audit session')
      expect(prompt).toContain('## Loop review context')
      expect(prompt).toContain('You are the final reviewer of an unattended Forge loop, in a new session that did not see the work being done.')
      expect(prompt).toContain('Lead sessions directed the implementation section by section and nobody else has reviewed it. Judge the branch as a whole.')
      expect(prompt).toContain('Any `severity: "bug"` finding sends the branch back for one fix round, followed by a new review.')
    })

    test('auditor-loop prompt permits scoped delegation and requires confirming the evidence', () => {
      const prompt = auditorLoopAgent.systemPrompt
      expect(prompt).toContain('You may use subagents for concrete, independent questions, such as tracing one contract or reviewing one separate area of a large diff.')
      expect(prompt).toContain('Give each an exact scope, never the whole diff, and confirm the evidence yourself before storing a finding.')
      expect(prompt).toContain('6. Store each finding with `review-write`, then call `loop-handoff`.')
      expect(prompt).not.toContain('use short-lived Task subtasks')
    })

    test('auditor-loop prompt includes the loop addendum content', () => {
      const prompt = auditorLoopAgent.systemPrompt
      expect(prompt).toContain('## Loop review context')
      expect(prompt).toContain('## Order of work')
      expect(prompt).toContain('## Evidence')
      expect(prompt).toContain('## Findings')
      expect(prompt).toContain('## Recurring findings')
      expect(prompt).toContain('## Output')
      expect(prompt).toContain('Findings and `loop-handoff` are your only deliverables; nothing reads your reply.')
      expect(prompt).toContain("A lead's reported deviation or decision is context, not a waiver.")
      expect(prompt).toContain('This replaces the base prompt\'s "Output Format".')
    })

    test('auditor-loop system prompt does not hand-roll a section marker protocol', () => {
      expect(auditorLoopAgent.systemPrompt).not.toContain('<!-- section')
    })

    test('auditor-loop combined prompt does not reference impact-reviewer or a separate impact agent', () => {
      const prompt = auditorLoopAgent.systemPrompt
      expect(prompt).not.toContain('impact-reviewer')
      expect(prompt).not.toMatch(/impact.?agent/i)
    })

    test('composed auditor-loop prompt reuses reliable current-state evidence without unconditional reruns', () => {
      const prompt = buildAgents()['auditor-loop'].systemPrompt
      // Base Verification policy owns evidence reuse: reliable evidence is accepted
      // only when command, outcome, configuration/environment, and code state align.
      expect(prompt).toContain('passing result applicable to the current reviewed state')
      expect(prompt).toContain('exact command')
      expect(prompt).toContain('pass/fail outcome')
      expect(prompt).toContain('relevant configuration or environment')
      expect(prompt).toContain('commit hash alone')
      expect(prompt).toContain('missing, stale, ambiguous, or invalidated')
      // The whole-branch review trusts recorded loop-check results instead of rerunning them.
      expect(prompt).toContain('Forge records every check that ran through `loop-check`, with its real exit code and the code it ran on.')
      expect(prompt).toContain('It refuses a lead\'s `pass` unless the command succeeded on the final code, so do not repeat those checks.')
      expect(prompt).toContain('Run a check yourself, with `loop-check`, when a finding depends on it')
      // Current-code proof conditions must remain for finding deletion.
      expect(prompt).toContain('Delete it only when the current code and evidence for that scenario prove it is fixed.')
      expect(prompt).toContain('Check every open finding against the current code.')
    })

    test('auditor-loop recurring-findings policy demands exact-scenario proof and forbids duplicate-as-update', () => {
      const prompt = auditorLoopAgent.systemPrompt
      expect(prompt).toContain('## Recurring findings')
      expect(prompt).toContain('When your prompt lists findings that keep coming back, check the exact scenario of each one, not a nearby passing command.')
      expect(prompt).toContain('Delete it only when the current code and evidence for that scenario prove it is fixed.')
      expect(prompt).toContain('Otherwise rewrite it with the reason the last fix failed and a more precise solution.')
      expect(prompt).toContain('Writing the same file, line, and section again is rejected. To revise a finding, delete it and write it again.')
    })

    test('architect agent retains plan-authoring tools', () => {
      expect(architectAgent.tools?.exclude).not.toContain('plan-write')
      expect(architectAgent.tools?.exclude).not.toContain('plan-edit')
    })

    test('minion agent has stable metadata', () => {
      expect(minionAgent.role).toBe('minion')
      expect(minionAgent.id).toBe('opencode-minion')
      expect(minionAgent.displayName).toBe('minion')
      expect(minionAgent.mode).toBe('subagent')
      expect(minionAgent.description).toContain('Several can run in parallel.')
      expect(minionAgent.description).not.toContain('batches')
      expect(minionAgent.description).not.toContain('eight')
    })

    test('minion agent replaces the default prompt with a full system prompt', () => {
      const prompt = minionAgent.systemPrompt ?? ''
      expect(minionAgent.systemPrompt).toBeDefined()
      expect(minionAgent.systemAddendum).toBeUndefined()
      expect(prompt).toContain('You are Minion')
      expect(prompt).toContain('Preserve unrelated worktree changes: leave every file outside your scope')
      expect(prompt).toContain('files are never locked across turns')
      expect(prompt).toContain('never run `sleep` or poll')
      expect(prompt).not.toContain('Other work is in progress')
      expect(prompt).toContain('Run independent tool calls in parallel')
      expect(prompt).toContain('Do NOT run tests, typecheck, lint, builds, or `loop-check`')
      expect(prompt).toContain('Stay strictly within the files your brief and roster assign to you')
      expect(prompt).toContain('verify your code and tests match the current interface notes')
      expect(prompt).toContain('Tests added or updated, by file and test name')
      expect(prompt).not.toContain('Work test first')
      expect(prompt).not.toContain('In a Forge loop, run tests with `loop-check`')
      expect(prompt).not.toContain('Without a roster, if your test fails')
    })

    test('minion agent excludes plan, loop, review, question, and nested subagent tools', () => {
      const excluded = minionAgent.tools?.exclude ?? []
      for (const tool of [
        'plan-write',
        'plan-edit',
        'execute-plan',
        'question',
        'loop-cancel',
        'loop-status',
        'loop-handoff',
        'loop-complete',
        'loop-check',
        'review-write',
        'review-delete',
        'task',
      ]) {
        expect(excluded).toContain(tool)
      }
    })

    test('minion agent runs on the configured execution model and variant', () => {
      const configured = buildAgents(undefined, { model: 'p/m', variant: 'max' }).minion
      expect(configured.defaultModel).toBe('p/m')
      expect(configured.variant).toBe('max')

      const unconfigured = buildAgents().minion
      expect(unconfigured.defaultModel).toBeUndefined()
      expect(unconfigured.variant).toBeUndefined()

      const variantOnly = buildAgents(undefined, { variant: 'max' }).minion
      expect(variantOnly.variant).toBeUndefined()
    })

    test('buildAgents returns all 7 agent roles', () => {
      const agents = buildAgents()
      const roles = Object.keys(agents)
      expect(roles).toHaveLength(7)
      expect(roles).toContain('code')
      expect(roles).toContain('code-loop')
      expect(roles).toContain('lead-loop')
      expect(roles).toContain('architect')
      expect(roles).toContain('auditor')
      expect(roles).toContain('auditor-loop')
      expect(roles).toContain('minion')
    })
  })

  describe('architect prompt', () => {
    test('architect.systemPrompt no longer requires `## Phase N:` headings', () => {
      const prompt = architectAgent.systemPrompt
      expect(prompt).not.toContain('## Phase N: <title>')
      expect(prompt).not.toContain('Do not add section marker comments')
    })

    test('architect.systemPrompt instructs section-marker format', () => {
      const prompt = architectAgent.systemPrompt
      expect(prompt).toContain('<!-- forge-section id="slug" after="a,b" -->')
      expect(prompt).toContain('### Files')
      expect(prompt).toContain('### Edits')
      expect(prompt).toContain('### Acceptance Criteria')
      expect(prompt).toContain('### Verification')
      expect(prompt).toContain('exactly one')
      expect(prompt).toContain('immediately before')
      expect(prompt).toContain('## Phase')
      expect(prompt).toContain('and nowhere else')
    })

    test('architect.systemPrompt prohibits markers before subsection headings', () => {
      const prompt = architectAgent.systemPrompt
      // The prompt must not say "before each section's heading" without clarifying
      // it means the ## Phase heading, not ### subsection headings
      expect(prompt).not.toMatch(/before each section'?s? heading/i)
    })

    test('architect.systemPrompt does not duplicate marker self-check (moved to reminder)', () => {
      const prompt = architectAgent.systemPrompt
      expect(prompt).not.toContain('Critical marker self-check before approval')
    })

    test('architect.systemPrompt defines the stored-plan workflow and verification boundary', () => {
      const prompt = architectAgent.systemPrompt
      for (const contract of [
        'source-backed',
        'Restate the requested goal in chat',
        'the intended outcome',
        'scope boundaries',
        'do not emit the full plan',
        '`plan-read`',
        '`plan-write`',
        '`plan-edit`',
        'use `plan-read` like Read',
        '`plan-edit` like Edit',
        'one phase or a small related phase group per call',
        'Do not send the entire multi-phase plan in one tool call',
        'Every phase costs a new lead session that has to read its way in',
        'one coherent outcome that can be verified on its own',
        '24 is the hard limit',
        'repository-mandated full check',
        'final report is warning-free',
      ]) {
        expect(prompt).toContain(contract)
      }
      expect(prompt).toContain('repo-relative paths')
      expect(prompt).not.toContain('Do NOT use `pnpm build`')
      expect(prompt).not.toContain('marked plan')
      expect(prompt).not.toContain('<!-- forge-plan:start -->')
      expect(prompt).not.toContain('<!-- forge-plan:end -->')
    })

    test('architect prompt requires source-backed impact planning contracts', () => {
      const prompt = architectAgent.systemPrompt
      for (const contract of [
        'existing helpers, utilities, types, constants, and platform features',
        'all callers and references',
        'Name the one existing or planned owner for each shared behavior',
        'prohibit parallel implementations across phases',
        'every affected caller and companion update',
        'every obsolete or superseded code path to remove, with exact files/symbols',
        'never a vague "update related code"',
        'callers converge on the single point of truth',
        'targeted reference/search assertions',
        'write a search that must find nothing with a leading `! `',
        'current repository directory as the complete execution boundary',
        'execution sandbox will not expose them',
        'The plan is executed unattended inside an isolated sandbox.',
        'Each phase runs in its own new session, where a capable lead model reads the code, directs coding subagents, and checks the result; one review of the whole branch follows the last phase.',
        'Docker for local services',
        '`chromium` headless browser (Playwright)',
        'Not available: host environment variables, API keys, credentials, secrets, cloud or SaaS accounts',
        'authenticates to or mutates a system outside the sandbox',
        'applying Terraform or other infrastructure-as-code against a cloud provider',
        'never as an acceptance criterion or verification command',
        'Never include manual checks or commands that depend on external services, credentials, or host environment variables',
      ]) {
        expect(prompt).toContain(contract)
      }
      expect(prompt).not.toContain('unless the task explicitly requires them')
      expect(prompt).not.toContain('unless explicitly required')
    })

    test('architect.systemPrompt concludes without dispatching execution', () => {
      const prompt = architectAgent.systemPrompt
      expect(prompt).toContain('summarizing the plan in chat')
      expect(prompt).toContain('do not emit the full plan')
      expect(prompt).toContain('do not call `execute-plan`')
      expect(prompt).toContain('do not ask how to launch')
      expect(prompt).toContain('The user decides whether and how to execute')
      expect(prompt).not.toContain('"New session", "Execute here", and "Loop"')
      expect(prompt).not.toContain('uses the stored plan automatically')
    })

    test('architect.systemPrompt narrows the goal with grouped question rounds after research', () => {
      const prompt = architectAgent.systemPrompt
      for (const contract of [
        '**Capture the goal**',
        '**Narrow**',
        'Always, before designing, call the `question` tool',
        'one grouped set of questions that settles the route',
        'one question per decision group',
        'Make no silent route decisions',
        'repeat until every route decision is settled',
        '`(Recommended)`',
        'record every route decision with its source',
        'do not call the `question` tool again',
      ]) {
        expect(prompt).toContain(contract)
      }
      expect(prompt.indexOf('**Research**')).toBeLessThan(prompt.indexOf('**Narrow**'))
      expect(prompt.indexOf('**Narrow**')).toBeLessThan(prompt.indexOf('**Design**'))
    })
  })

  describe('agent prompt hygiene', () => {
    test('prompts do not contain legacy graph tool names', () => {
      expect(architectAgent.systemPrompt).not.toContain('graph-query')
      expect(architectAgent.systemPrompt).not.toContain('graph-symbols')
      expect(architectAgent.systemPrompt).not.toContain('graph-analyze')
      expect(codeAgent.systemAddendum).not.toContain('graph-query')
      expect(codeAgent.systemAddendum).not.toContain('graph-symbols')
      expect(codeAgent.systemAddendum).not.toContain('graph-analyze')
      expect(auditorAgent.systemPrompt).not.toContain('graph-query')
      expect(auditorAgent.systemPrompt).not.toContain('graph-symbols')
      expect(auditorAgent.systemPrompt).not.toContain('graph-analyze')
    })

    test('agent prompts avoid deprecated graph tooling names', () => {
      for (const agent of [architectAgent, auditorAgent, auditorLoopAgent, minionAgent]) {
        expect(agent.systemPrompt).not.toContain('graph-query')
        expect(agent.systemPrompt).not.toContain('graph-symbols')
        expect(agent.systemPrompt).not.toContain('graph-analyze')
      }
    })
  })
})
