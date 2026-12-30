# Tools Reference

Forge exposes server-side tools for plan storage, review findings, loop management, section navigation, check execution, and sandbox shell execution.

See also: [Agents and Slash Commands](agents-and-commands.md), [Configuration](configuration.md), [Loop System](loop-system.md).

## Tool List

| Tool | Purpose | Source |
|---|---|---|
| `plan-read` | Read the current session or loop plan, or list/search recent project plans. | [`src/tools/plan-kv.ts`](../src/tools/plan-kv.ts) |
| `plan-write` | Create or overwrite the stored session plan. | [`src/tools/plan-authoring.ts`](../src/tools/plan-authoring.ts) |
| `plan-edit` | Edit the stored session plan by exact string replacement. | [`src/tools/plan-authoring.ts`](../src/tools/plan-authoring.ts) |
| `section-read` | Read a section plan and status for the active loop session, or the ordered pending section suffix. | [`src/tools/section-read.ts`](../src/tools/section-read.ts) |
| `plan-adjust` | Revise the open section and/or pending section suffix of the active loop plan's executable section instructions; lead-only, coding-only, logged as a plan amendment. | [`src/tools/plan-adjust.ts`](../src/tools/plan-adjust.ts) |
| `review-write` | Store a review finding. | [`src/tools/review.ts`](../src/tools/review.ts) |
| `review-read` | Read review findings. | [`src/tools/review.ts`](../src/tools/review.ts) |
| `review-delete` | Delete a review finding. | [`src/tools/review.ts`](../src/tools/review.ts) |
| `execute-plan` | Start an iterative development loop in an isolated git worktree, or (with `mode: new-session`) launch the plan in a fresh standalone session. | [`src/tools/loop.ts`](../src/tools/loop.ts) |
| `loop-cancel` | Cancel an active loop. | [`src/tools/loop.ts`](../src/tools/loop.ts) |
| `loop-status` | List loops, inspect one loop, or restart a restartable loop. | [`src/tools/loop.ts`](../src/tools/loop.ts) |
| `loop-check` | Run a check command in the active loop worktree, record its exit code and worktree state, and append the full output to the per-session report under `.forge/checks/`. | [`src/tools/loop-check.ts`](../src/tools/loop-check.ts), [`src/loop/checks.ts`](../src/loop/checks.ts) |
| `loop-handoff` | Record the lead or reviewer handoff for the current loop phase, then end the turn. | [`src/tools/loop-handoff.ts`](../src/tools/loop-handoff.ts) |
| `loop-complete` | Record the post-action report for the current loop phase, then end the turn. | [`src/tools/loop-handoff.ts`](../src/tools/loop-handoff.ts) |
| `team-note` | Post one short note to the other agents working in parallel under the same orchestrator, and to the orchestrator. | [`src/tools/team-note.ts`](../src/tools/team-note.ts) |
| `team-read` | Read active sibling file edits and team board entries, or the full details of specific entries. | [`src/tools/team-note.ts`](../src/tools/team-note.ts) |

## Plan Tools

### `plan-read`

Uses the regular Read tool's `offset` and `limit` options with the stored plan as the implicit target; reads are capped at 2000 lines by default, and when the requested window does not reach the end of the plan the output appends a notice showing the lines returned and the next `offset` to pass to read the rest. Plan-specific selectors remain available for resolving or searching stored plans.

Arguments:

| Argument | Description |
|---|---|
| `offset` | When reading a plan: line number to start from, 1-indexed. |
| `limit` | When reading a plan: maximum number of lines to return; defaults to 2000. |
| `count` | When `recent` is true: number of recent plans to list or search; defaults to 20, capped at 100. |
| `pattern` | Regex pattern to search plan content. |
| `loop_name` | Optional loop name to read a loop-scoped plan directly. |
| `session_id` | Explicit session ID to read from. |
| `recent` | List or search recent project-scoped plans. |

### `plan-write`

Creates or overwrites the plan stored for the current session, matching the regular Write interaction with the plan as the implicit target. The stored plan is the plan of record read by `plan-read`, the approval hook, `execute-plan`, and the TUI plan dialog. Use `plan-edit` for incremental additions and revisions. Available to architect sessions; denied in code, code-loop, lead-loop, minion, auditor, and auditor-loop sessions, and inside loop and review sessions.

Denied when the session owns a running loop: a running loop's plan is amended only with `plan-adjust` while a lead works on an open section. On success the tool persists the plan through the shared session-scoped write path and returns a structure report: a `Plan stored: N lines, M chars.` line, the detected `Loop Name:` when present, the full decomposed section outline, and a `Warnings:` block when any structural requirement is unmet.

Arguments:

| Argument | Description |
|---|---|
| `content` | Stored plan markdown. Put one `<!-- forge-section id="slug" after="a,b" -->` marker before each `## Phase` heading. Both attributes are optional: `id` is a stable lowercase slug (letters, digits, hyphens; at most 64 characters) and defaults to `section-<n>`; `after` lists earlier section ids this phase depends on, defaults to the previous section, and `after=""` declares no dependencies. Ids must be unique and dependencies must point at earlier sections; loop start refuses an invalid graph. |

### `plan-edit`

Edits the stored session plan by exact string replacement, the same way the Edit tool edits a file. It supports small revisions, insertions, and deletions without rewriting the full plan. Use `plan-read` to inspect the current text first; do not include `plan-read`'s `N:` line-number prefixes (with trailing space) in `oldString`. Subject to the same availability and running-loop guard as `plan-write`. On success the tool rewrites the plan through the shared session-scoped write path and returns a `Replaced N occurrence(s).` line followed by a structure report that details only the section(s) the replacement touched, or just the section count when the edit lands outside any section; `plan-write` reports the full outline.

Arguments:

| Argument | Description |
|---|---|
| `oldString` | Exact text to replace, including indentation. Must match exactly once unless `replaceAll` is true. As with Edit, an empty value creates the plan only when none exists. |
| `newString` | Replacement text. Must differ from `oldString`. |
| `replaceAll` | Replace every occurrence instead of requiring a unique match. |

`plan-write` and `plan-edit` author the plan before execution; `plan-adjust` amends the executable section instructions of an already-running sectioned loop while a lead works on an open section — the stored master plan row is unchanged — and is callable only by that lead session.

## Section Tools

### `section-read`

Reads a section plan and its status for the active loop session. Without arguments it returns the next ready section (the first open section whose dependencies are all completed). Titles are display labels; the content under each section is the executable requirement. Every returned section includes `id` and `after`: its stable section id and the ids of the sections it depends on.

Arguments:

| Argument | Description |
|---|---|
| `section_index` | Optional 0-based section index. If omitted, returns the next ready section (the first open section whose dependencies are all completed). |
| `pending_suffix` | When `true`, returns one JSON object with `from_index` (current section index + 1) and every pending section after the current one, ordered, each with `index`, `id`, `after`, `title`, `content`, and `status`. Cannot be combined with `section_index`. |

`section-read` never mutates loop state: section statuses and summaries are unchanged by reads.

### `plan-adjust`

Only callable by the current lead session of a sectioned plan loop during the `coding` phase while the current section is still open (rejected in non-sectioned loops, outside the coding phase, from other sessions, or after the current section completes). Revises the executable section instructions only: the open section (`currentSection`, edited in place while in progress) and/or pending sections after the current one. `patchSections` updates specific pending sections by id in place without risking deletions. `sections` is destructive — it replaces the entire pending suffix, so any omitted milestone is deleted; confirm the retained list with `section-read` `pending_suffix: true` before calling, name every intentionally removed pending section id in `confirmRemoveIds`, and copy each retained milestone's `id` and `after` so its identity and dependencies stay stable as indexes renumber. `sections` and `patchSections` cannot be combined. The resulting section graph is validated before anything is written — ids must be unique, and every `after` target must be a completed section, the current section, or an earlier entry in the replacement list — and an invalid graph writes nothing and reports every error. The stored master plan row is unchanged, so the master objective and top-level Verification remain authoritative; the amended sections form the effective plan that supersedes the original per-section instructions. The tool performs no semantic validation of the adjusted instructions; lead policy forbids weakening acceptance criteria or verification to make a section pass. Already-completed sections cannot be changed. The resulting total may not exceed 24 sections. Every adjustment is recorded in the `plan_amendments` table with before/after snapshots and a required rationale.

Arguments:

| Argument | Description |
|---|---|
| `sections` | Optional replacement list of `{ title, content, id?, after? }` for the pending sections after the current one. Replaces the entire pending suffix — omissions delete milestones, so name every removed pending id in `confirmRemoveIds` and include every later milestone to retain. Omit to leave future sections unchanged; an empty list removes the entire pending suffix. `id` is the stable slug copied from `section-read`; omit it to generate `section-<n>` from the new index. `after` lists the ids this section depends on; omit it to depend on the previous section (the current section for the first entry), or pass an empty array for no dependencies. Cannot be combined with `patchSections`. |
| `patchSections` | Optional list of `{ id, title?, content }` updates applied in place to specific pending sections after the current one, without deleting other pending sections. Each `id` must name a pending section from `section-read` `pending_suffix`. Cannot be combined with `sections`. |
| `confirmRemoveIds` | Required when `sections` omits any existing pending section's id: every intentionally removed pending section id must be listed. |
| `currentSection` | Optional `{ title, content }` revision of the current section, edited in place while it is in progress. Its id and dependencies cannot change. Revisions must not weaken acceptance criteria or verification merely to make a section pass. |
| `rationale` | Why the plan needs adjustment. Required for every adjustment. |

## Review Tools

Review findings are loop-wide and survive session rotation in the review store. Invoked from a loop session without `loopName`, they resolve to the active loop; outside a loop only non-loop findings are returned unless `loopName` is given. A finding's `sectionIndex` is only a label: any outstanding `bug` finding blocks completion, and warnings never block.

### `review-write`

Arguments:

| Argument | Description |
|---|---|
| `file` | File path where the finding is located. |
| `line` | Line number of the finding. |
| `severity` | `bug` or `warning`. |
| `description` | Clear description of the issue. |
| `scenario` | Optional conditions under which the issue manifests. |
| `crossSection` | Write with `sectionIndex: null` (no section label). |
| `sectionIndex` | Optional section label override. Defaults to the current section while a lead is working on a section, otherwise `null`. |

### `review-read`

Arguments:

| Argument | Description |
|---|---|
| `loopName` | Target a specific loop, including completed loops. |
| `file` | Filter by file path. |
| `pattern` | Regex search across finding descriptions and scenarios. |
| `crossSection` | Read only findings with `sectionIndex: null`. |
| `attempts` | Return durable review-attempt history instead of live findings. Defaults to the active loop; an explicit `loopName` targets another loop. |
| `limit` | With `attempts: true`, page size from 1 to 100 (default 20). |
| `beforeId` | With `attempts: true`, read attempts older than this positive integer ID. |

Attempt history returns `{ attempts, nextBeforeId }`, including lead decisions, checkpoint references, review outcomes, and before/after finding snapshots. Use `nextBeforeId` to page backward. Historical findings do not reopen resolved work. This mode cannot be combined with `file`, `pattern`, or `crossSection`.

### `review-delete`

Arguments:

| Argument | Description |
|---|---|
| `file` | File path of the finding to delete. |
| `line` | Line number of the finding to delete. |
| `sectionIndex` | Optional section label. Without it, deletes the matching finding in this loop whatever its section label (preferring no label, then the highest). |
| `crossSection` | Delete the finding with `sectionIndex: null`; overrides `sectionIndex`. |

## Loop Tools

### `execute-plan`

Arguments:

| Argument | Description |
|---|---|
| `title` | Required short title for the session list. |
| `plan` | Optional inline plan. If omitted, Forge reads the current session's stored plan. |
| `loopName` | Optional loop name, slugified and uniquified. |
| `mode` | Execution mode. `loop` (default) runs the iterative loop in an isolated git worktree. `new-session` launches the plan in a fresh standalone session running the code agent (no worktree, no loop, not tracked by `loop-status`/`loop-cancel`). |

### `loop-cancel`

Arguments:

| Argument | Description |
|---|---|
| `name` | Optional loop name. If omitted, cancels the only active loop. |

### `loop-status`

Arguments:

| Argument | Description |
|---|---|
| `name` | Optional loop name for detailed status. |
| `restart` | Restart a non-completed loop by name. |
| `force` | Force restart an active or stuck loop. Required for running loops. |

Completed loops are history-only and cannot be restarted. See [Loop System](loop-system.md#restartability).

> Plan authoring (`plan-write`, `plan-edit`), the loop management tools (`execute-plan`, `loop-cancel`, `loop-status`), and `question` are denied inside loop and review sessions so an in-flight loop cannot recursively spawn more work. `plan-read` stays available, and `plan-adjust` is callable by the current lead while it works on an open section. `loop-handoff`, `loop-check`, and `loop-complete` are Forge-managed as well: `loop-handoff` and `loop-complete` are accepted only from the loop's current phase session, and none can be denied outright through `loop.permissions` (see [Loop Handoff Tools](#loop-handoff-tools) and [Check Tools](#check-tools)).

## Check Tools

### `loop-check`

Runs one lint, test, typecheck, or build command inside the active loop worktree, with the real exit code recorded. Only the loop's current session may call it, not subagent sessions; a call outside an active loop or from a subagent is refused. Inside a sandboxed loop it runs in the sandbox and refuses to run on the host when the sandbox is unavailable. It refuses a `cwd` that escapes the worktree and an empty command. Commands run through OpenCode's own `shell` tool (`src/host/v2-shell.ts`), so they are split, permission-checked, and routed into the sandbox exactly like any other shell command in the session, including `loop.permissions` and `sandbox.permissions` deny rules. A refused command is reported as a tool error and nothing is recorded.

Each run is stored in the `loop_checks` table (migration 166) with the command, normalized worktree-relative `cwd`, exit code, duration, the session and section index, and fingerprints of the worktree state before and after the run (`computeWorktreeState` in `src/utils/audit-snapshot.ts`). The full output is appended to `.forge/checks/<sessionId>.md` inside the worktree; the tool returns pass/fail with exit code or timeout, the report path, and only a short tail of the output (5 lines on pass, 60 on fail). Do not pipe commands to `tail`, `head`, or `grep`; Forge captures the whole output. For a search that must find nothing, prefix the command with `! `, for example `! rg -n "oldSymbol" src`.

Arguments:

| Argument | Description |
|---|---|
| `command` | Exact command to run. A leading `! ` negates the result for a search that must find nothing. |
| `cwd` | Working directory relative to the worktree root (default `.`). |
| `timeout` | Timeout in milliseconds; default 600000, maximum 1800000. |

The command runs in the session's shell (bash inside a sandbox) after `set -o pipefail` (a shell without that option fails the check), with stdout and stderr combined. The result supports the coder handoff in `loop-handoff`, which compares each claimed command and `cwd` with the latest recorded run and the current worktree state. When the latest recorded run of the same command and `cwd` passed on exactly the current worktree state, whichever loop session ran it, `loop-check` returns that result without running the command again; a failed command always runs again.

Only one check runs at a time per loop. If a check is already running, another `loop-check` call returns immediately with the active check's status (which session is running it, the command, `cwd`, and elapsed time) and queues the new command in the background with a ticket number and queue position. Queued checks run automatically one at a time as earlier checks finish, treating an identical queued command and `cwd` from the same session as a duplicate, and each result is delivered to the requesting session automatically via a follow-up prompt. The active and queued checks are shown in `team-read`, and `loop-handoff` waits for pending background checks to finish before recording the handoff. `loop-check` still returns an already-passing result on the same worktree state immediately, even while another check is running.

## Loop Handoff Tools

Two tools end a loop phase turn. `loop-handoff` covers the `coding` (lead) and `auditing` (whole-branch reviewer) phases; `loop-complete` covers `post_action`. Both persist a pending record for the loop's current session. The V2 tool registrar parses call arguments with a non-strict object, so unknown keys are dropped before the definition runs; the phase role's strict schema then validates the payload and accepts only that phase's fields (in `auditing`, only optional `notes`), rejecting the other role's fields. See [Loop System](loop-system.md#handoff-driven-turn-ends) for how a recorded handoff advances the loop.

### `loop-handoff`

The role comes from the loop phase: `coding` takes the lead fields below, `auditing` takes only optional `notes`. Lead fields and review fields are mutually exclusive by phase.

Arguments:

| Argument | Description |
|---|---|
| `changes` | Lead only. Array of `{ summary, reason }`, at least one entry: what changed and why. |
| `deviations` | Lead only, optional. Array of `{ planItem, actual, reason }` recording where the implementation departed from the plan section and why. Defaults to an empty array, but must be non-empty when an amendment edited the current section or when any check is listed as `fail` or `not-run`. |
| `verification` | Lead only. Array of `{ command, cwd, outcome }`, at least one entry. `cwd` is worktree-relative; `outcome` is `pass`, `fail`, or `not-run`. A `pass` is accepted only when `loop-check` recorded an exit-0 run of the same command and `cwd`, the worktree state did not change during the run, and it still matches the current worktree state. Every command named in the section's Verification must appear here (or be listed as `not-run` with the reason in `deviations`); a composite `a && b` may be listed as its verified parts. A check the plan writes as `cd <dir> && <command>` must be run in that directory. A plan search may be listed as `! <command>`, but a check the plan itself negates must keep the `! `. |
| `followUps` | Lead only, optional string array. Work that later sections or the final review must act on. Defaults to an empty array. |
| `notes` | Optional free text for either role. Lead notes are forwarded to the reviewer; reviewer notes are recorded for the dashboard and log only. |

### `loop-complete`

Only valid in the `post_action` phase. Arguments:

| Argument | Description |
|---|---|
| `outcome` | Required. `completed`, `completed_with_issues`, or `failed`. |
| `steps` | Required. Array of `{ name, status, detail? }`, at least one entry. `status` is `done`, `skipped`, or `failed`; `detail` is optional free text. |
| `followUps` | Optional string array. Defaults to an empty array. |
| `notes` | Optional free text. |

### Caller Rules

Both tools share these rules:

- Only the loop's current session may call them. A call is rejected outside an active loop and from any other session, including subagent sessions.
- A call is rejected while any other loop session (a subagent) is busy or retrying. The error names the busy sessions and asks the caller to retry after they finish.
- A successful call returns `Handoff recorded — end your turn now; make no further changes.` The call does not advance the loop by itself: the loop applies the pending record when the session's turn ends, after every other loop session has settled and any queued prompt has run.
- The last call wins: a second call in the same turn replaces the earlier pending record, and the reply says so.
- A record is applied once and only by the session that wrote it. The loop never parses assistant text to decide that a turn ended.
- `loop-handoff` is rejected in `post_action` with an error that says to use `loop-complete`; `loop-complete` is rejected outside `post_action`.
- Agent availability: the `architect` agent excludes both tools and `loop-check`; the `auditor` subagent excludes both and `loop-check`; the `minion` subagent excludes both and `loop-check`; the `lead-loop` and `auditor-loop` agents exclude `loop-complete` (and allow `loop-handoff` and `loop-check`); the `code-loop` agent excludes neither handoff tool; the `code` agent excludes neither handoff tool but excludes `loop-check`.

## Team Tools

### `team-note`

Posts one note to the team board. A team is root-scoped: every session under one root session, at any nesting depth, shares the board of that root along with the root itself. Subagents receive notes attached to their next tool result, and the parent session receives its subagents' notes the same way (no file activity or stale-read notices), so a parent session can use it to tell all of its running subagents something at once. Use it when you change a shared interface, type, or signature, or find a constraint that affects other agents' work. It is not for progress updates or questions.

The note uses progressive disclosure. `text` is the one-line headline pushed to siblings; `details` holds the longer explanation, which is stored on the board and fetched only when another agent calls `team-read`. Passing `key` upserts an existing entry in place instead of appending a new one, which suits a fact or constraint that keeps changing.

Arguments:

| Argument | Description |
|---|---|
| `text` | The one-line headline, trimmed to 1 to 500 characters. |
| `details` | Optional longer context, up to 4,000 characters; not pushed to siblings, read on demand with `team-read`. |
| `kind` | Optional entry kind: `note` (default), `fact`, `interface`, `finding`, `correction`, or `blocker`. |
| `key` | Optional stable key; a later note with the same key updates the existing entry instead of appending. |
| `files` | Optional array of related file paths, up to 20, shown in the entry header. |

Available to every agent. Every finished subagent's report is recorded automatically as a `completed` entry (one-line headline plus edited files, with the full report in `details`). Board entries persist across server restarts in Forge's database and are cleaned up when the root session is deleted or expires. Forge registers it as an unpinned Code Mode tool, so agents call it inside `execute` as `tools["team-note"]({ text })` (or directly when Code Mode is off).

### `team-read`

Reads the team board and active sibling file edits for the caller's root-scoped team. With no arguments it returns a compact index: recently edited files from active siblings plus the most recent board entries, with a `team-read id=N` hint on entries that have details. Passing `id` or `ids` returns the full text of those entries, including their details. Filters narrow the index by kind, file, or free-text query.

Arguments:

| Argument | Description |
|---|---|
| `id` | Read one entry in full, including its details. |
| `ids` | Read several entries in full; combined with `id` when both are passed. |
| `kind` | Filter entries by kind: `note`, `fact`, `interface`, `finding`, `correction`, `blocker`, or `completed`. |
| `file` | Filter entries whose files or text mention a path. |
| `query` | Filter entries by a case-insensitive substring over text, details, key, files, and author. |
| `includeDetails` | When listing, include each entry's details; defaults to false for the index and true when `id`/`ids` are given. |
| `limit` | Maximum entries in an index listing; defaults to 20, capped at 50. |

Available to every agent and registered as an unpinned Code Mode tool, so agents call it inside `execute` as `tools["team-read"]({ id })` (or directly when Code Mode is off).

## Sandbox Shell

Sandbox loops use opencode's native `shell` tool; Forge routes the underlying shell into the loop sandbox via a generated shell shim and the V2 `shell.hook('create.before')`. See [Sandbox](sandbox.md#shell-routing).
