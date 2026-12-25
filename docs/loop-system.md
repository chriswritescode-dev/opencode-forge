# Loop System Documentation

The loop system provides autonomous iterative development: each plan section runs in a fresh lead session that directs `minion` subagents, then one fresh read-only review checks the whole branch.

## Loop Lifecycle Rules

### Plugin Boot Behavior

- **Plugin boot does not mutate loop rows.** Initialization loads storage and runtime services only.
- No loops are recovered, cancelled, restarted, or reconciled during plugin startup.
- Loop recovery and restart are explicit user actions via `loop-status restart=true`.

### Restartability

- **Any non-completed loop is restartable** via explicit restart when the worktree is available.
- Restartable statuses: `running`, `paused`, `cancelled`, `errored`, `stalled`, `interrupted`.
- **Completed loops are history-only** and cannot be restarted.
- **A missing worktree blocks restart only when the scratch branch is gone too** — if the branch survives, restart recreates the worktree from it (`git worktree add <branch>`); when both are gone the work is unrecoverable.

### Restart Semantics

- Restart preserves loop identity, plan, worktree path, section progress, review findings, and per-loop sandbox settings (a loop launched with the sandbox off stays off; its resource overrides apply if the sandbox is recreated).
- Restart resets the iteration count to 1 and clears the error budget.
- Restart resumes at the first open section as a fresh lead session (`coding`), as a lead fix round when every section is completed but bug findings remain open, or at the fresh whole-branch review (`auditing`) when every section is completed with no bug findings open. A non-sectioned plan resumes in its persisted phase (`coding` or `auditing`). An enabled `post_action` phase is preserved, and a disabled one completes the loop as already done.
- Restart creates a fresh session at the resolved phase; no session from before the restart is resumed.
- Restart marks any pending handoff `discarded`, so the loop starts fresh with no turn record carried over from before the restart.
- A section lead starts from `buildLeadPrompt`, with a notice that work from the previous session may already be in the worktree (`git status` / `git diff` first); a review resumes from `buildReviewPrompt`; post-action resumes from `buildPostActionPrompt`.

### Stale Workspace Sweep

- Stale workspace sweep is **teardown cleanup-only**, not boot-time recovery.
- Sweep removes workspace registrations for non-running restartable loops (`cancelled`, `errored`, `stalled`, `interrupted`) while preserving worktrees for manual restart.
- Paused loops keep their workspace registration and worktree untouched, like running loops.
- Completed loops are fully removed (registration + worktree).
- Running and paused loops are never touched by sweep.

### Pause and Resume

- `paused` is a non-terminal loop status. Pausing a running loop aborts its busy child sessions (minions and other subagents) first, waits briefly for them to go idle, then aborts the loop session, and clears this instance's retry timers, handoff deferral, watchdog, and prompt gates and marks the row `paused`. The worktree, branch, sandbox, current session, pending handoff, iteration, phase, and section are all kept.
- A pause requested while a phase transition waits on a code-graph snapshot or a launch's first prompt waits up to 15 seconds for that transition. If it is still in transition, the pause is refused as retryable and the loop stays running.
- Resuming re-adopts the loop's sandbox — creating it when it is missing — restores the loop to the in-process registry, and prompts the same session to continue: the full phase prompt when the session has no messages, otherwise a short resume notice telling it to check where it left off and finish the turn. The watchdog restarts with the loop. A paused loop whose worktree no longer exists cannot resume; restart it instead.
- A paused loop is ignored by stall detection, session-event handling, the completion TTL sweep, the stale-workspace sweep, and plugin shutdown, so it stays paused across an OpenCode restart.
- A paused loop can still be cancelled, or restarted without `force` (a restart starts a fresh session, like restarting a cancelled or errored loop).
- Pause and resume are exposed to TUI clients as the `loopPause` and `loopResume` `FORGE_RPC` methods, and `version` reports a `capabilities` list containing `loopPause` and `loopCancel` so callers can detect pause and cancel support.
- Cancellation is exposed as the `loopCancel` `FORGE_RPC` method: it requires an exact loop name and cancels through the execution service with worktree cleanup disabled, returning `status: 'cancelled'` with `changed: true` for a running or paused loop and the loop's terminal status with `changed: false` when it has already ended.

## Loop Lifecycle

```mermaid
stateDiagram-v2
    [*] --> Coding: loop tool invoked
    Coding --> Coding: loop-handoff, section complete, next ready section (fresh lead)
    Coding --> Auditing: loop-handoff, last section complete (fresh whole-branch review)
    Auditing --> Coding: loop-handoff, bug findings remain (fresh lead fix round)
    Auditing --> PostAction: loop-handoff, no bug findings, post-action configured
    note right of PostAction: Only when loop.postAction.enabled and a non-empty skill or prompt is set
    Auditing --> [*]: loop-handoff, no bug findings
    PostAction --> [*]: loop-complete
    Coding --> [*]: 3 turns without loop-handoff (handoff_missing, errored) / max iterations / stall timeout / cancellation
    Auditing --> [*]: 3 turns without loop-handoff (handoff_missing, errored)
    PostAction --> [*]: 3 turns without loop-complete (completed)
    note right of Coding: Provider refusals switch models in the same session and wait when the chain is exhausted; they never end a loop or stop a session
```

### Phases

A loop has three persisted phases:

1. **`coding`** — a fresh lead session per plan section (or fix round). The lead agent (`lead-loop`, on the auditor model chain and variant) reads the code, directs up to six `minion` subagents in parallel on the loop's execution model, reviews their work, and cannot edit files itself: the coding permission ruleset denies `edit` and `write`, and its agent excludes `edit`, `write`, and `patch`. When it calls `loop-handoff`, Forge completes and commits its section and starts a fresh lead session for the next ready section; after the last section it starts the whole-branch review. When the review leaves any `bug` finding, the next `coding` iteration is a fresh lead fix session addressing all open findings; its handoff starts a fresh review.
2. **`auditing`** — one fresh read-only reviewer session (`auditor-loop`) reviews the whole branch against the plan, conventions, and stored findings. Any outstanding `bug` finding makes the review dirty and starts a fresh lead fix round; with no `bug` findings the review is clean and completes the loop — into `post_action` when configured. Warnings never block.
3. **`post_action`** — an optional best-effort action after a clean review.

Every section, fix round, and whole-branch review runs in a fresh session; no session is resumed. There is no per-section review. Findings from the whole-branch review feed back into the fix round.

## Loop States

Each loop has a `LoopState` backed by the typed `loops` and `loop_large_fields` SQLite tables:

```typescript
interface LoopState {
  active: boolean                    // Whether loop is currently running
  sessionId: string                  // Current OpenCode session ID
  loopName: string                   // Unique loop identifier
  worktreeDir: string                // Worktree path
  projectDir?: string                // Project directory path
  worktreeBranch?: string            // Branch name if using worktree
  iteration: number                  // Current iteration count
  maxIterations: number              // Maximum iterations (0 = unlimited)
  startedAt: string                  // ISO timestamp
  prompt?: string                    // Original task prompt
  phase: 'coding' | 'auditing' | 'post_action'
  lastAuditResult?: string           // Last review result
  errorCount: number                 // Consecutive error count
  auditCount: number                 // Number of reviews completed
  terminationReason?: string         // Reason for termination
  completedAt?: string               // ISO timestamp
  worktree?: boolean                 // Whether using worktree isolation
  modelFailed?: boolean              // Whether model error occurred
  sandbox?: boolean                  // Whether using msb sandbox
  sandboxContainer?: string          // Sandbox name if sandboxed
  completionSummary?: string         // Summary of loop completion
  executionModel?: string            // Model used for minions
  auditorModel?: string              // Model used for leads and the reviewer
  auditorFallbackIndex?: number      // Index into the auditor model fallback chain
  workspaceId?: string               // OpenCode workspace ID
  hostSessionId?: string             // Host session ID for post-completion redirect
  requestKey?: string                // Client idempotency key supplied at start
  firstPromptSentAt?: string         // ISO timestamp of the first prompt send
  startOwner?: string                // <hostname>:<pid>:<process token> of the starting process
  currentSectionIndex: number
  totalSections: number
}
```

`completed`, `cancelled`, `errored`, `stalled`, and `interrupted` are terminal: the runtime is not driving the loop. `interrupted` is recorded only for a loop that was persisted `running` but never sent its first prompt.

Per-turn output lives in `loop_handoffs`, not on the loop row: only the current record is `pending`, it resolves to `applied` or `discarded`, and the resolved rows remain as history. `lastAuditResult` and `completionSummary` on the loop row are display text, never decision input.

## Loop Start and First Prompt

A start persists `request_key` and `start_owner` (the starting process's `<hostname>:<pid>:<process token>`) along with the loop row, and `executePlan` returns the new loop as `status: 'running'` before the attach code-graph snapshot and the first prompt run. Those two steps run in a detached continuation: on a successful send it records `first_prompt_sent_at` (single writer: `LoopService.recordFirstPromptSent`), starts the watchdog, and aborts the source session; if the prompt cannot be sent it terminates the loop with `first_prompt_failed: <message>`. A TUI-owned attachment that sends its own first prompt (`sendInitialPrompt: false`) also records the first prompt, so reconciliation never kills a healthy loop.

Because the plugin can exit between persisting the row and sending the prompt, `running` loops without a sent first prompt are detected only when read, never during plugin boot: `reconcileInterruptedStarts` (`src/loop/runtime.ts`) runs from the `loops` RPC, the `loop-status` tool, `loopRestart`, and a keyed `executePlan`, re-checks each candidate under the loop state lock, and terminates it with `start_interrupted`. `isInterruptedStart` (`src/loop/start-owner.ts`) marks a loop only when it is `running`, has no `first_prompt_sent_at`, and has a parseable `start_owner` whose owner is gone — this process's own token with no in-flight start, this host with a dead PID, or `START_INTERRUPTED_BACKSTOP_MS` elapsed since `startedAt`. A loop that sent its first prompt, or a legacy row with a NULL `start_owner`, is never marked.

A start carrying a `requestKey` is idempotent: a repeated key returns the existing loop's row as `deduped: true` with that loop's status, before plan resolution or any side effect. See [Architecture](architecture.md) for the `executePlan` contract.

## Handoff-Driven Turn Ends

A phase turn ends only through a persisted handoff row written by `loop-handoff` (coding and auditing) or `loop-complete` (post-action). The runtime never parses assistant text for decisions, summaries, markers, or completion. The review verdict comes only from the findings store, and post-action completion only from the recorded `loop-complete` payload.

### `loop_handoffs`

| Column | Type | Meaning |
|--------|------|---------|
| `id` | integer | Auto-incrementing primary key |
| `project_id`, `loop_name` | text | Loop identity; the foreign key `(project_id, loop_name)` references `loops` with `ON DELETE CASCADE`, so deleting a loop removes its handoffs |
| `session_id` | text | Session that recorded the handoff |
| `role` | text | `coder` (lead), `auditor` (reviewer), or `post_action` (`CHECK` constraint) |
| `phase` | text | Phase at write time: `coding`, `auditing`, or `post_action` |
| `section_index` | integer / null | Current section for sectioned loops, `null` for non-sectioned plan loops |
| `iteration` | integer | Loop iteration at write time |
| `payload` | JSON text | Strictly validated role payload |
| `status` | text | `pending`, `applied`, or `discarded` (`CHECK` constraint) |
| `created_at`, `resolved_at` | integer | Write and resolution timestamps; `resolved_at` is `null` while pending |

A partial unique index (`idx_loop_handoffs_pending`) allows at most one `pending` row per loop, and a history index (`idx_loop_handoffs_loop`) keeps every resolved row in id order. Resolution is a single guarded update: marking a row `applied` matches on the recording `session_id`, the expected `role`, and `status = 'pending'`, and discarding matches `status = 'pending'`, so a record resolves exactly once.

Every payload is validated strictly against its role schema once on write, by `parseHandoffWriteInput` inside `recordHandoff` (the repository stores the already-validated payload and does not validate again before the insert), and on every read (`mapHandoffRow`). An invalid row is logged and skipped; its payload is never coerced or partially applied.

- **Coder payload** (lead, `coding`) — `changes` (`{ summary, reason }`, at least one), `deviations` (`{ planItem, actual, reason }`, default empty), `verification` (`{ command, cwd, outcome: 'pass' | 'fail' | 'not-run' }`, at least one), `followUps` (string array, default empty), and optional `notes`. Forge checks the `verification` claims against recorded `loop-check` runs and the current worktree state: a `pass` requires a recorded exit-0 run of the same command and `cwd` whose before/after worktree state did not change and matches the current state; any `fail` or `not-run` entry requires a non-empty `deviations` list explaining it; every command named in the section's Verification must appear (a composite `a && b` may be listed as its verified parts, a check written as `cd <dir> && <command>` must be run in that directory, and a search may be listed as `! <command>`, but a check the plan itself negates must keep the `! `). When an amendment edited the current section while it was open, `deviations` must be non-empty and record the change.
- **Auditor payload** (reviewer, `auditing`) — optional `notes` only. The verdict comes from the findings store.
- **Post-action payload** — `outcome` (`completed`, `completed_with_issues`, or `failed`), `steps` (`{ name, status: 'done' | 'skipped' | 'failed', detail? }`, at least one), `followUps`, and optional `notes`.

Recording rules:

- Only the loop's current session may record a handoff; any other session is rejected.
- The tool must match the phase: `loop-handoff` in coding and auditing, `loop-complete` in post-action. The wrong tool is rejected.
- The call is rejected while any other loop session (a subagent) is busy or retrying, or when that session status cannot be verified.
- The last call in the same turn replaces the earlier pending record instead of adding a second one.
- A successful call does not advance the loop. It only stores the record; the phase runner applies it when the turn ends.

Turn-end sequence:

1. In coding and auditing, a persisted provider-limit error or a `session.error` provider limit is classified first and advances the auditor fallback chain for the lead or reviewer and resends the phase prompt on the next model. When every model has refused, the loop waits 60 s, doubling to at most 5 minutes, and retries from the first model; it never ends the loop with `provider_limit`. A child minion's provider refusal only affects that minion's execution chain. `session.status` retry events never change the model index; the OpenCode retry hook handles switching in the same session before publishing them.
2. The persisted assistant error is charged to the phase's error budget next: a model error marks the model as failed. After the third consecutive error the runtime stops immediate retries and leaves recovery to the watchdog instead of terminating with `error_max_retries`; repeated deferred runs do not recount the same error while sessions are busy. The turn then defers while any loop session — the current session included — is busy or retrying, or a prompt is still queued in the session inbox. The deferral fails closed: a session status that cannot be verified keeps the turn deferred. In coding and auditing this wait runs before the phase acts on an assistant error, so an errored turn proceeds only after every other loop session has settled. Post-action is the exception: a non-provider assistant error applies any pending record and completes best-effort before the wait.
3. `applyPendingHandoff` runs scoped to the current session and role and applies the record atomically, once, only while it is `pending`.

With a record the runner proceeds to `nextTransition`; a repeat resolution or a row recorded by a different session yields nothing. A pending row recorded by this session for the other role is left pending and logged, so the role that wrote it stays the one to apply it. Without a record:

- A turn with no reply at all — its last message role is `none` or `user` — is re-sent the full phase prompt.
- Any other turn receives the short nudge "You ended your turn without calling `loop-handoff`/`loop-complete`. Finish the work, then call it.", including one whose assistant reply was cut off (`finish` reason `length` or `tool-calls`).
- Each phase turn gets 3 nudges (`MAX_HANDOFF_NUDGES`); the count resets whenever a session is activated, the phase changes, or real tool work is recorded for any loop session after a nudge (calls to `loop-handoff`/`loop-complete` themselves do not reset it), so a previous turn's spent nudges never shorten the new turn's budget.
- After the third nudge the next idle ends the turn once no loop session is busy: coding and auditing terminate with `terminationReason: 'handoff_missing'` and status `errored`, while post-action completes as `completed`.

An abort-and-resend the loop itself initiates — auditor model fallback after a provider limit, or the busy-stall continue nudge — discards the pending handoff recorded in the aborted turn, so the resent turn starts with no record.

**Coding.** With a `coder` record, Forge marks the current section complete with its summary (`changes` as done, `deviations`, and `followUps`) and commits a checkpoint; if another ready section exists it advances the iteration and starts a fresh lead session for it (logged as `coder-handoff` / `advance-section`). After the last section it records the attempt's lead report through `handoffCompletionKey(record)` and `formatCoderHandoff` and starts the fresh whole-branch review. In a fix round no section is open, so the handoff records the lead report and starts a fresh review. An assistant error is detected first: model errors count toward the error budget, and the turn still needs a handoff; without one it is nudged.

**Auditing.** A non-abort review session error discards the pending auditor handoff and restarts a fresh review session without incrementing the audit count; an aborted review turn that already holds an `auditor` record for the session is processed as a handoff instead, and one without a record restarts the review. With an `auditor` record the verdict comes only from the findings store, never from the payload: no outstanding `bug` finding is clean, any `bug` finding is dirty; warnings never block. `lastAuditResult` is rendered from the payload's notes and the verdict for display, and transitions are logged as `auditor-handoff` (`audit-clear` terminates completed or enters post-action; `audit-dirty` rotates to a fresh lead fix session at the next iteration).

**Post-action.** A `post_action` record sets `postActionReport` from `formatPostActionReport` and `completionSummary` from `formatPostActionSummary`, then completes the loop. A provider refusal is handled by the `retry` hook like any other loop session; an assistant error that still ends the turn applies any pending record best-effort and completes. The loop status is always `completed` regardless of the reported outcome. A failed send of a post-action nudge goes through the normal prompt-error handling: model errors count toward the error budget until immediate retries stop, and recovery is left to the watchdog, not terminated.

## Session Rotation

Every section, fix round, and whole-branch review runs in a **fresh session**:

1. The lead hands off its section or fix round, or the reviewer hands off its review with findings.
2. A new session is created and given the full prompt for its unit:
   - a section lead gets the master goal, finished-section summaries, plan amendments, its section content, code-graph block, any open findings, review history, and handoff rules;
   - a fix-round lead gets the same plan context plus every open bug finding in full, recurring-finding warnings, and review history;
   - the reviewer gets the review scope, the plan or section plans, the last lead report, review history, and the review instructions.
3. The previous session is queued for usage capture and deletion; `SESSION_RETENTION` is `0`, so it is deleted from the OpenCode server right after its usage is captured. A running loop keeps only its current session.

When a loop completes and its worktree is removed, its final session is deleted too, and the TUI removes any loop session whose worktree directory no longer exists. Loop sessions therefore drop out of OpenCode's session list once the loop moves on; loop history lives in `loop-status` and the [TUI dashboard](dashboard.md). A TUI can briefly keep showing deleted loop sessions from its local cache or tabs until it next refreshes the list from the server.

Prompts are built by `buildLeadPrompt` (a section, whole-plan, or fix round, decided from state) and `buildReviewPrompt` in `src/loop/prompts.ts`. Lead prompts compose the master goal and plan framing, the finished-section digest, plan amendments, the current section content and code-graph block, open bug findings in full, recurring-finding warnings, review history, and handoff instructions. Review prompts compose the review scope, section plans or master goal, the last lead report, review history, open findings summary, and the review rules. Findings are inlined in full through the shared finding renderer; the reviewer's response prose is never injected into a lead prompt. `buildModelSwitchPrompt` resends the full phase prompt with a note that earlier work still counts after a provider-limit fallback.

**Loop model settings and compaction.** In a loop worktree instance, `registerLoopModelSettingsV2` (`src/host/v2-config.ts`) caps each model's input limit at `loop.modelInputLimit` (default 300,000 tokens, `0` disables the cap) when both its input and context limits are higher, and turns on OpenCode's prompt-cache warming (`settings.cache.warming`) for models that have a cache-read price when warming is not already configured. When compaction runs, the custom compaction prompt is used when `compaction.customPrompt` is true (default); the active coding lead session also receives `LOOP_COMPACTION_CONTEXT` guidance telling it what to retain (the unit, acceptance criteria, contracts given to minions, each minion session's state, checks with report paths, and deviations).

## Usage Tracking

Loop usage is captured for the whole session tree so `loop-status` can report cumulative cost and token totals after the original session has been replaced.

- `token-usage.ts` extracts assistant message usage, normalizes token fields, and groups totals by model label.
- `collectSessionTreeUsage` in `src/loop/runtime-usage.ts` walks `session.children` from the root session. Children of a lead count as `code`; children of any other session keep that session's role.
- `loop_session_usage` persists per-session, per-model rows keyed by project, loop name, session ID, and role. Migration 167 added the `lead` role.
- `loop-status <name>` merges persisted rows with the currently live session output while avoiding double-counting the active session.
- When no loops are active, `loop-status` can still show cumulative usage for completed loops that have persisted usage data.

Tracked token buckets are input, output, reasoning, cache read, and cache write, plus cost and assistant message count. Totals are reported three ways: overall, per model, and per role (`lead` for coding lead sessions, `code` for minions and post-action sessions, `auditor` for review sessions, and `unknown`) derived from the `role` column, so lead, minion, and review spend can be compared for the same loop.

## Stall Detection

A watchdog monitors loop activity and distinguishes two ceilings:

- `stallTimeoutMs` (default: 60 seconds) applies to ordinary stalls where no session registered to the loop is busy; the current phase is re-triggered through the ordinary recovery path.
- `busyStallTimeoutMs` (default: 900000 ms, 15 minutes) bounds a busy stretch without progress. Real activity resets the stretch; newer streamed content (reasoning included) extends it. A busy session that exceeds it is nudged, and `busy` alone never resets the stall counters.

```typescript
const STALL_TIMEOUT_MS = 60_000
const BUSY_STALL_TIMEOUT_MS = 900_000
const MAX_CONSECUTIVE_STALLS = 5
```

Retries, including provider-limit retries, reset the activity timer and suppress the ordinary recovery path; a pending provider wait also suppresses stalls. A retry never terminates the loop or stops the session. A queued prompt suppresses the ordinary non-busy recovery tick. Status lookup failures are not treated as inactivity: they never count a stall while any known loop session has an active tool call or while the last activity or streamed session content is within `busyStallTimeoutMs`; with `busyStallTimeoutMs` at `0` they are only logged. Streamed content since the last stall resets the consecutive stall counter (busy alone does not). After 5 consecutive stalls, the loop terminates with `terminationReason: 'stall_timeout'`.

## Review Finding Persistence

Review findings survive session rotation via the **review store**:

```typescript
interface ReviewFinding {
  projectId: string
  file: string
  line: number
  severity: 'bug' | 'warning'
  description: string
  scenario: string | null
  loopName: string | null
  sectionIndex: number | null
  createdAt: number
}
```

At the start of each review:
1. Existing findings are retrieved via `review-read`
2. Each open finding is verified against the current code
3. Resolved findings are deleted via `review-delete`
4. Unresolved findings are carried forward and new findings are stored with `review-write`

Findings and review attempts are loop-wide; `sectionIndex` is only a label. Any outstanding `severity: 'bug'` finding blocks completion, and warnings never block. The gate is uniform for sectioned and non-sectioned loops: a review is clean only when `getOutstandingFindings(loopName, 'bug')` is empty, and the loop terminates only after the reviewer has run at least once and no bug finding remains.

## Worktree Isolation

Loops always run in an isolated git worktree. Sandbox is optional and controlled by `sandbox.enabled` (default `true`) with driver `sandbox.mode = 'msb'`: when enabled, a sandbox is provisioned automatically. If the `msb` CLI is unavailable or the host cannot run microVMs, sandbox startup fails and the loop start is rolled back rather than silently falling back to the host; set `sandbox.enabled: false` to run worktree-only.

Worktree loops require a repository with at least one commit. If OpenCode started before the initial commit, it resolves the project as `global`; create the commit, restart OpenCode, and retry. Forge rejects `execute-plan` loop mode and TUI loop launch before creating workspaces or sessions when this precondition is not met.

Every loop records a **`base_commit`** — the worktree `HEAD` resolved right after the workspace is created — and preserves it across restart. The whole-branch review scopes to `git diff <base_commit>` (committed, staged, and unstaged tracked changes) plus untracked files instead of relying on a branch merge-base; the prompt names that exact commit. Later reviews start from the change since the previous review's recorded attempt snapshot when those commits are available, then widen where that change has effects. Rows persisted before base commits were recorded fall back to the legacy merge-base wording.

The runner commits each completed section under a short human title: the section title from the plan, with the heading's structural ordinal (`Phase 2:`) stripped when the plan is decomposed, capped at a word boundary and truncated to 72 characters. The teardown commit uses the fixed subject `Apply remaining changes`, so loop history never mentions forge, loop iterations, or section numbering.

> Note: this applies to the `execute-plan` tool's default `mode: loop`. The same tool also accepts `mode: new-session`, which bypasses the loop entirely and runs the plan in a fresh standalone session with no worktree or sandbox (see [Tools Reference](tools.md#execute-plan)).

```mermaid
graph TD
    A[loop tool invoked] --> B[Create worktree]
    B --> C[Create new branch]
    C --> D[Start lead session]
    D --> E[Iterate until completion]
    E --> F[Loop completes or is cancelled]
    F --> G[Cleanup worktree]
    G --> H[Branch preserved]
```

Benefits of worktree isolation:
- Isolation from ongoing development
- Safe to experiment without affecting main branch
- Branch preserved for later review/merge
- Per-loop customization via `loop.worktreeOpencodeConfig` — inject MCP servers and other [opencode config](https://opencode.ai/config.json) into each worktree without host config changes or commit pollution (see [Configuration Reference](configuration.md#worktree-opencode-config))

## Sandbox Integration

Sandbox is optional and controlled by `sandbox.enabled` (default `true`): when enabled, a sandbox is provisioned automatically. If the `msb` CLI is unavailable or the host cannot run microVMs, sandbox startup fails and the loop is rolled back rather than falling back to the host; set `sandbox.enabled: false` to run worktree-only.

1. Sandbox created with the worktree mounted at its identical host path
2. `shell`, `glob`, `grep` tools redirect into the sandbox; `loop-check` runs through the same `shell` tool, so it runs inside it too
3. `read`/`write`/`edit` operate on host filesystem for the sessions allowed to use them
4. Sandbox stopped and removed on loop completion

See [sandbox documentation](architecture.md#sandbox-system) for details.

## Milestones (aka sections)

In user-facing language, a plan is decomposed into **milestones** — ordered units of execution. In the code and database, these are called **sections**:

- `section_plans` SQL table — one row per milestone, ordered by `sectionIndex`
- `currentSectionIndex` / `totalSections` columns on the loop row
- `<!-- forge-section -->` markers in the architect plan output; a marker may name a stable `id` and its `after` dependencies (see below)
- `section-read` tool reads the current or specified milestone, or with `pending_suffix: true` the ordered pending sections after the current one

Titles are display labels, not executable requirements — the content under each section is. After a `plan-adjust` amendment the live section rows form the **effective plan** that supersedes the master plan's original per-section instructions, while the master objective and top-level Verification remain authoritative.

A section marker takes two optional attributes: `<!-- forge-section id="slug" after="a,b" -->`. `id` is a stable slug of lowercase letters, digits, and hyphens, starting with a letter or digit and at most 64 characters; an omitted id becomes `section-<n>` from the phase's position. `after` is a comma-separated list of earlier section ids this section depends on; omitting it depends on the previous section, and `after=""` declares no dependencies. Ids must be unique and every `after` target must be an earlier section, so a phase can only depend on phases above it. An omitted `after` on the first section has no dependencies.

Loop start validates the graph before creating a workspace, sandbox, or session and refuses the loop with a bad-request error listing every problem: malformed markers, unknown marker attributes, invalid or duplicate ids, unknown `after` targets, targets that are not earlier sections, and a plan over `MAX_TOTAL_SECTIONS`.

Decomposition is a one-shot preprocessing step at loop start (`services/deterministic-decomposer.ts`), not a runtime loop phase. Once milestones exist, the loop schedules the first ready section — the earliest open section whose dependencies are all completed — as a fresh lead session, and `section-read` with no index returns that same next ready section. When a lead hands off its section, Forge completes it with its summary and commits its checkpoint, then either starts a fresh lead session for the next ready section or, after the last section, starts the whole-branch review. The same `MAX_TOTAL_SECTIONS` (24) caps `plan-adjust` amendments, so a plan can never grow past it mid-loop. The plan's final section carries the repository-mandated full checks in its Verification; there is no per-section review, and one whole-branch review runs after the last section.

### Plan Amendments

After decomposition, the plan can still be amended mid-loop: while a lead works on an open section in the `coding` phase, the current lead session may call `plan-adjust` to revise the section it is working on (`currentSection`, edited in place while `in_progress`) and/or the pending sections after it. `patchSections` updates specific pending sections by id in place without risking deletions; `sections` replaces the entire pending suffix (`sections`, which is destructive — an omitted milestone is deleted), and every removed pending section id must be named in `confirmRemoveIds`. Each replacement entry may carry `id` and `after`; copy both from `section-read` `pending_suffix` so a retained milestone keeps its identity and dependencies across renumbering, or omit them to default to `section-<n>` chained to the previous section. The resulting graph is validated before anything is written — ids must be unique, and every `after` target must be a completed section, the current section, or an earlier replacement entry — so an invalid graph writes nothing. The stored master plan row is unchanged, so the master objective and top-level Verification remain authoritative; the amended current/pending sections form the effective plan that supersedes the original per-section instructions. `plan-adjust` performs no semantic validation of the amended instructions; lead policy forbids weakening acceptance criteria or verification merely to make a section pass. Already-completed sections cannot be changed, non-sectioned loops are excluded, and the resulting total is capped at 24 sections. Every amendment is recorded in the `plan_amendments` table with before/after snapshots and a required rationale. Amendments are only accepted while the loop is in the `coding` phase, from its current lead session, and while the current section is still open, so completed sections, fix rounds, the review phase, and post-action can never adjust the plan.

### Transition Log

Every persisted phase change appends exactly one row to the `loop_transitions` table (event type, transition kind, from/to phase, iteration, section index, and terminal status/reason for terminate rows). The [TUI dashboard](dashboard.md)'s Timeline tab renders this log as a text state-machine diagram with per-edge traversal counts, alongside a merged timeline of transitions and plan amendments. Transition history survives loop restarts (loop rows are restored in place, never delete+reinserted) but is removed with the loop row by the terminal-loop sweep.

## Completion Conditions

A loop completes when the whole-branch review emits a clean result — no outstanding `bug` findings — optionally followed by a post-completion action phase:

- The whole-branch review runs after the last section. With no `bug` findings it completes on `audit-clear` (or enters `post_action` when configured).
- Any outstanding `bug` finding makes the review dirty (`audit-dirty`): the iteration advances and a fresh lead fix session in `coding` addresses all open findings; its handoff starts a new fresh review. Warnings never block.
- After a clean review, if `loop.postAction.enabled` is `true` and specifies a `skill` or `prompt`, the loop enters a `post_action` phase that runs inside the worktree before teardown. The phase completes when the post-action session records `loop-complete`, with a best-effort completion when 3 turns pass without one or when the session ends on an assistant error; see [Behavior](#behavior) for the record handling behind both paths.

## Termination

In addition to a clean review, the loop terminates when:

- **Max iterations** — The `maxIterations` cap is exceeded (0 = unlimited).
- **Stall timeout** — After `maxConsecutiveStalls` consecutive stalls (default: 5). Use `loop-status` with `restart` to resume from the persisted section progress in a fresh session.
- **Missing handoff** — 3 turns in coding or auditing without a `loop-handoff` record and without real tool work between nudges terminate with `terminationReason: 'handoff_missing'` once no loop session is busy; a post-action turn without `loop-complete` completes instead.
- **Interrupted start** — A loop persisted `running` that never sent its first prompt terminates with `terminationReason: 'start_interrupted'` when reconciliation reads it (see [Loop Start and First Prompt](#loop-start-and-first-prompt)).
- **First prompt failed** — A start whose first prompt cannot be sent terminates with `terminationReason: 'first_prompt_failed: <message>'`. A provider refusal does not end the start or a restart; it moves to the next model like any other refusal.

Provider refusals and repeated model errors never end a running loop: a refusal moves the same session to the next model in its chain and, when the chain is exhausted, waits 60 s (doubling to 5 minutes) and starts again from the first model; repeated errors stop immediate retries and leave recovery to the watchdog. The only automatic ending for them is genuine inactivity ending with `stall_timeout`, and all automatic failure endings wait until no loop session is busy.

## Post-Completion Action Phase

After a clean whole-branch review, before worktree teardown, the loop may run a **post-completion action** configured via `loop.postAction` in `forge-config.jsonc`. This phase is best-effort — it is not reviewed. When a skill is configured, that skill's unattended workflow governs its fixes and validation; without one, it relies only on safe, scoped fixes. The post-action runs as the `code-loop` agent by default in a fresh session inside the worktree.

```jsonc
{
  "loop": {
    "postAction": {
      "enabled": false,       // Enable the post-completion action phase
      "skill": "pr-review",   // Skill to load via the Skill tool (e.g. "pr-review")
      "prompt": "..."         // Extra instruction text; used standalone when no skill is set
    }
  }
}
```

### Configuration

| Field | Type | Default | Description |
|-------|------|---------|-------------|
| `loop.postAction.enabled` | `boolean` | `false` | Enable the post-completion action phase. |
| `loop.postAction.skill` | `string` | — | Name of a skill to load via the Skill tool at action time (e.g. `"pr-review"`). Must be installed host-side. |
| `loop.postAction.prompt` | `string` | — | Optional extra instruction text appended to the action prompt. Used standalone when no skill is set. |
| `loop.postAction.model` | `string` | — | Optional `provider/model` for the post-action session. Falls back to the loop's auditor model chain — with its variant — when unset or when the configured model fails. |
| `loop.postAction.agent` | `string` | `"code-loop"` | Agent for the post-action turn. |

### Behavior

- Runs only after a clean whole-branch review completes.
- Runs **inside the worktree** as the configured post-action agent (`code-loop` by default), with access to the full worktree state (including uncommitted changes).
- **Best-effort:** The post-action result is not reviewed. When a skill is configured, that skill's unattended workflow governs the fixes and validation; without one, the phase applies only safe, scoped fixes. The question tool is blocked — any finding requiring clarification is auto-deferred.
- **Completion record:** The prompt requires the agent to finish every step (subagents, merges, saved records) and then call `loop-complete` with `outcome`, one `steps` entry per workflow step, `followUps`, and optional `notes`. When the session goes idle, Forge first waits until every loop session, subagents included, is not busy or retrying and no prompt is queued in the session inbox, then applies the pending record; a session that stays busy is left to the watchdog's stall handling. A non-provider assistant error skips that wait: it applies any pending record and completes best-effort; a provider refusal waits for model fallback instead. Without a record it nudges up to 3 times, then completes best-effort; a post-action nudge that cannot be sent goes through the normal prompt-error handling rather than completing.
- An applied record completes the loop normally, including one recorded in response to a nudge.
- An aborted post-action session with a pending record processes that record; without one, the loop completes with no report.
- If the post-action session fails to create, the loop completes as `completed` without retrying, and no record is applied.
- **Outcome capture:** `postActionReport` is the rendered `formatPostActionReport` of the applied `loop-complete` payload, and `completion_summary` is `formatPostActionSummary` of the same payload. `loop-status` and the [TUI dashboard](dashboard.md) prefer the **Post-Action Report** and fall back to the **Completion Summary** when no report was captured. Both are captured only when a record is applied, including an assistant-error completion that has one; a completion without a record leaves them empty. The loop status is **always** `completed` regardless of what the post-action reported — the plan itself was already cleared by the review; the report only provides context (alternate-review verdict, CI result, etc.).

## Cancellation

Loops can be cancelled via:
- `loop-cancel` tool
- `/loop-cancel` slash command

Cancellation:
1. Marks the loop inactive, sets `terminationReason` to `'cancelled'`, discards any pending handoff (termination marks it `discarded`), and captures usage
2. Aborts busy child sessions first, waits for them to go idle, then aborts the loop session
3. Stops sandbox if applicable
4. Optionally cleans up worktree (if `cleanupWorktree: true`)

## Error Handling

| Error Type | Behavior |
|------------|----------|
| Provider limit | Never ends a loop or stops a session. The OpenCode `retry` hook or the runtime moves the session to the next model in its chain (leads and the reviewer use the auditor chain, a `minion` child uses the execution chain, post-action uses its configured model then the auditor chain) and waits when every model has refused: 60 s, doubling to at most 5 minutes, then restarts at the first model. Usage limits, authentication failures, and 401/402/403 switch at once; other provider errors switch on the third attempt or when OpenCode stops retrying. Context overflow never switches models. |
| Model error | Counts toward the error budget and retries; after 3 consecutive errors immediate retries stop and the watchdog's recovery tries again, with only genuine inactivity able to end the loop as `stall_timeout` |
| Missing handoff | Loop terminates with `terminationReason: 'handoff_missing'` after 3 turns without a handoff or real tool work, once no loop session is busy |
| Stall timeout | Loop terminates with `terminationReason: 'stall_timeout'` after the configured consecutive stall limit |

## Model Configuration

Leads and the whole-branch reviewer use the **auditor model** and its variant; minions use the loop's **execution model** and variant (and plans run outside a loop use the execution model and variant).

**Execution model (minions and plans outside a loop):**

1. Dialog selection stored on the loop row
2. `config.executionModel`
3. Last-used loop preference
4. Platform default

**Auditor model (leads and reviewer):**

1. Dialog selection stored on the loop row
2. `config.auditorModel`
3. `config.executionModel`
4. Last-used auditor model
5. Last-used execution model
6. Platform default

Variants use override → matching config value → last-used loop value. The auditor variant does not inherit the execution variant. When launching from the TUI dialog, your selection is remembered and pre-filled on subsequent launches, and the dialog allows selecting separate execution and auditor models and agents. `auditorFallbackModels` is the ordered fallback chain for leads and the reviewer on provider limits; its index resets after a successful lead or review handoff and on restart. A variant on a fallback entry is used only when the entry is an object with `variant`; a string entry runs with no variant. Provider refusals never end a loop: when every model in a chain refuses, the loop waits with exponential backoff (starting at 60 seconds, capped at 5 minutes) and retries from the first model. Other model errors count toward the error budget, after which immediate retries stop and the watchdog takes over recovery.

## Management

- **Slash commands**: `/execute-plan` to start, `/loop-cancel` to cancel.
- **Tools**: `execute-plan` to start with parameters, `loop-status` for checking progress (with restart capability), `loop-cancel` to cancel.
- **Loop names**: a new loop start reserves a unique name (`src/loop/name-uniqueness.ts`) and that has no live `forge/<name>` branch, taking a `-N` suffix; a restart reuses its own name and branch. A caller-chosen branch, passed through `FORGE_RPC.executePlan` as `branch`, is used instead of `forge/<name>`, while the name reservation still checks the generated `forge/<name>` slug.
- **Cleanup**: terminal loops and their loop-scoped plans are swept automatically once `completedLoopTtlMs` passes after completion. Session-scoped plans have no TTL and are removed by `bun scripts/cleanup-plans.ts [--older-than=30d] [--project=<id>] [--dry-run]` (bulk purge) or from the [TUI dashboard](dashboard.md)'s Plans section (select the plan and press `d`); `bun scripts/cleanup-loop.ts <loopName> [--project-dir=/path] [--dry-run]` removes one loop's row, its plans, worktree, and sandbox, and deletes the persisted branch when it starts with `forge/`; a caller-chosen branch outside that prefix is kept and reported. Git worktree registration and branch cleanup are skipped without `--project-dir`. These scripts are source-checkout only.

## Tool Restrictions

Inside active loop sessions:
- `git push` is not denied by default; add a scoped `loop.permissions.deny` entry such as `{ "permission": "bash", "pattern": "git push *" }` to deny it. [`sandbox.permissions.sandboxed.deny`](configuration.md#sandbox) also denies it in loop sessions whose shell runs in a sandbox (not in worktree-only mode), and in regular sessions with `Toggle sandbox` on
- the `coding` phase denies `edit` and `write` for the lead (whose agent also excludes `edit`, `write`, and `patch`); its child minion sessions drop those denies so they can edit
- `execute-plan` is blocked (tool hooks)
- `question` is blocked (tool hooks)
