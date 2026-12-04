# Tools Reference

Forge exposes server-side tools for plan storage, review findings, loop management, section navigation, and sandbox shell execution. The `review` / `review-plan` slash commands run inline instead of spawning a subtask. See [Limitations](../README.md#limitations).

See also: [Agents and Slash Commands](agents-and-commands.md), [Configuration](configuration.md), [Loop System](loop-system.md).

## Tool List

| Tool | Purpose | Source |
|---|---|---|
| `plan-read` | Read the current session or loop plan, or list/search recent project plans. | [`src/tools/plan-kv.ts`](../src/tools/plan-kv.ts) |
| `plan-write` | Create or overwrite the stored session plan. | [`src/tools/plan-authoring.ts`](../src/tools/plan-authoring.ts) |
| `plan-edit` | Edit the stored session plan by exact string replacement. | [`src/tools/plan-authoring.ts`](../src/tools/plan-authoring.ts) |
| `section-read` | Read a section plan and status for the active loop session, or the ordered pending section suffix. | [`src/tools/section-read.ts`](../src/tools/section-read.ts) |
| `plan-adjust` | Revise the section under audit and/or replace the pending section suffix of the active loop plan's executable section instructions; auditor-only, section-audit-only, logged as a plan amendment. | [`src/tools/plan-adjust.ts`](../src/tools/plan-adjust.ts) |
| `review-write` | Store a review finding. | [`src/tools/review.ts`](../src/tools/review.ts) |
| `review-read` | Read review findings. | [`src/tools/review.ts`](../src/tools/review.ts) |
| `review-delete` | Delete a review finding. | [`src/tools/review.ts`](../src/tools/review.ts) |
| `execute-plan` | Start an iterative development loop in an isolated git worktree, or (with `mode: new-session`) launch the plan in a fresh standalone session. | [`src/tools/loop.ts`](../src/tools/loop.ts) |
| `loop-cancel` | Cancel an active loop. | [`src/tools/loop.ts`](../src/tools/loop.ts) |
| `loop-status` | List loops, inspect one loop, or restart a restartable loop. | [`src/tools/loop.ts`](../src/tools/loop.ts) |
| `loop-handoff` | Record the coder or auditor handoff for the current loop phase, then end the turn. | [`src/tools/loop-handoff.ts`](../src/tools/loop-handoff.ts) |
| `loop-complete` | Record the post-action report for the current loop phase, then end the turn. | [`src/tools/loop-handoff.ts`](../src/tools/loop-handoff.ts) |
| `team-note` | Post one short note to the other agents working in parallel under the same orchestrator, and to the orchestrator. | [`src/tools/team-note.ts`](../src/tools/team-note.ts) |
| `team-read` | Read active file claims and team board entries, or the full details of specific entries. | [`src/tools/team-note.ts`](../src/tools/team-note.ts) |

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

Creates or overwrites the plan stored for the current session, matching the regular Write interaction with the plan as the implicit target. The stored plan is the plan of record read by `plan-read`, the approval hook, `execute-plan`, and the TUI plan dialog. Use `plan-edit` for incremental additions and revisions. Available to architect sessions; denied in code, minion, auditor, and auditor-loop sessions, and inside loop/audit sessions.

Denied when the session owns a running loop: a running loop's plan is amended only with `plan-adjust` during a section audit. On success the tool persists the plan through the shared session-scoped write path and returns a structure report: a `Plan stored: N lines, M chars.` line, the detected `Loop Name:` when present, the full decomposed section outline, and a `Warnings:` block when any structural requirement is unmet.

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

`plan-write` and `plan-edit` author the plan before execution; `plan-adjust` amends the executable section instructions of an already-running sectioned loop during a section audit — the stored master plan row is unchanged — and is auditor-only.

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

Only callable by the current auditor session of a sectioned plan loop during the `auditing` phase (rejected in non-sectioned loops and outside the auditing phase). Revises the executable section instructions only: the section currently under audit (`currentSection`, edited in place with its progress preserved) and/or the pending section suffix from the current section + 1 onward (`sections`). `sections` is destructive — it replaces the entire pending suffix, so any omitted milestone is deleted; confirm the retained list with `section-read` `pending_suffix: true` before calling, and copy each retained milestone's `id` and `after` so its identity and dependencies stay stable as indexes renumber. The resulting section graph is validated before anything is written — ids must be unique, and every `after` target must be a completed section, the current section, or an earlier entry in the replacement list — and an invalid graph writes nothing and reports every error. The stored master plan row is unchanged, so the master objective and top-level Verification remain authoritative; the amended current/pending sections form the effective plan that supersedes the original per-section instructions. The tool performs no semantic validation of the adjusted instructions; auditor policy forbids weakening acceptance criteria merely to obtain a clean audit. Already-completed sections cannot be changed. The resulting total may not exceed 24 sections. Every adjustment is recorded in the `plan_amendments` table with before/after snapshots and a required rationale.

Arguments:

| Argument | Description |
|---|---|
| `sections` | Optional replacement list of `{ title, content, id?, after? }` for the not-yet-started sections after the current one. Replaces the entire pending suffix — omissions delete milestones, so include every later milestone to retain. Omit to leave future sections unchanged; an empty list removes the entire pending suffix. `id` is the stable slug copied from `section-read`; omit it to generate `section-<n>` from the new index. `after` lists the ids this section depends on; omit it to depend on the previous section (the current section for the first entry), or pass an empty array for no dependencies. |
| `currentSection` | Optional `{ title, content }` revision of the section currently under audit, edited in place. Its id and dependencies cannot change. If the revision requires code, write severity: bug findings in the same audit so the section is re-coded. Revisions must not weaken acceptance criteria or verification merely to obtain a clean audit. |
| `rationale` | Why the plan needs adjustment. Required for every adjustment. |

## Review Tools

Review findings are scoped to the current loop when invoked from a loop session. Sectioned loops scope findings to the current section, the sections it depends on (directly or through other sections), and cross-section findings unless overridden; on the last open section every finding is in scope, and `allSections` reads everything.

### `review-write`

Arguments:

| Argument | Description |
|---|---|
| `file` | File path where the finding is located. |
| `line` | Line number of the finding. |
| `severity` | `bug` or `warning`. |
| `description` | Clear description of the issue. |
| `scenario` | Optional conditions under which the issue manifests. |
| `crossSection` | Write as a cross-section finding with `sectionIndex: null`. |
| `sectionIndex` | Explicit section index override. |

### `review-read`

Arguments:

| Argument | Description |
|---|---|
| `loopName` | Target a specific loop, including completed loops. |
| `file` | Filter by file path. |
| `pattern` | Regex search across finding descriptions and scenarios. |
| `crossSection` | Read only cross-section findings. |
| `allSections` | Read findings from all sections instead of the current section. |
| `attempts` | Return durable audit-attempt history instead of live findings. Defaults to the current section/plan scope; explicit `loopName` or `allSections` reads all scopes. |
| `limit` | With `attempts: true`, page size from 1 to 100 (default 20). |
| `beforeId` | With `attempts: true`, read attempts older than this positive integer ID. |

Attempt history returns `{ attempts, nextBeforeId }`, including coder decisions, checkpoint references, audit outcomes, and before/after finding snapshots. Use `nextBeforeId` to page backward. Historical findings do not reopen resolved work. This mode cannot be combined with `file`, `pattern`, or `crossSection`.

### `review-delete`

Arguments:

| Argument | Description |
|---|---|
| `file` | File path of the finding to delete. |
| `line` | Line number of the finding to delete. |
| `sectionIndex` | Explicit section index override. |
| `crossSection` | Delete cross-section findings. |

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

> Plan authoring (`plan-write`, `plan-edit`), the loop management tools (`execute-plan`, `loop-cancel`, `loop-status`), and `question` are denied inside loop and audit sessions so an in-flight loop cannot recursively spawn more work. `plan-read` stays available, and `plan-adjust` is callable by the auditor during a section audit. `loop-handoff` and `loop-complete` are Forge-managed as well: they are accepted only from the loop's current phase session and cannot be denied through `loop.permissions` (see [Loop Handoff Tools](#loop-handoff-tools)).

## Loop Handoff Tools

Two tools end a loop phase turn. `loop-handoff` covers the `coding` (coder) and `auditing` (auditor) phases; `loop-complete` covers `post_action`. Both declare only the fields of the phase's role and persist a pending record for the loop's current session. The V2 tool registrar parses call arguments with a non-strict object, so unknown keys are dropped before the definition runs; the phase role's strict schema then validates the payload and rejects the other role's fields. See [Loop System](loop-system.md#handoff-driven-turn-ends) for how a recorded handoff advances the loop.

### `loop-handoff`

The role comes from the loop phase: `coding` takes the coder fields, `auditing` takes the auditor fields. Coder fields and auditor fields are mutually exclusive by phase.

Arguments:

| Argument | Description |
|---|---|
| `changes` | Coder only. Array of `{ summary, reason }`, at least one entry: what changed and why. |
| `deviations` | Coder only, optional. Array of `{ planItem, actual, reason }` recording where the implementation departed from the plan section. Defaults to an empty array. |
| `verification` | Coder only. Array of `{ command, cwd, outcome, changedAfter }`, at least one entry. `cwd` is worktree-relative; `outcome` is `pass`, `fail`, or `not-run`; `changedAfter` records whether code changed after the check ran. |
| `summary` | Auditor only, optional. `{ done, deviations, followUps }`, where `done` needs at least one entry and `deviations` and `followUps` default to empty. Required when a section audit is clean: no blocking bug findings remain. Forbidden while blocking bug findings remain open, and forbidden in non-sectioned loops. |
| `notes` | Optional free text for either role. |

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
- Agent availability: the `architect` agent excludes both tools; the `auditor` subagent excludes both; the `minion` subagent excludes both; the `auditor-loop` agent excludes `loop-complete`; the `code` agent excludes neither.

## Team Tools

### `team-note`

Posts one note to the team board. A team is root-scoped: every session under one root session, at any nesting depth, shares the board of that root along with the root itself. Subagents receive notes attached to their next tool result, and the parent session receives its subagents' notes the same way, so a parent session can use it to tell all of its running subagents something at once. Use it only for what the other agents cannot see from file activity: a changed shared interface, type, or signature, or a constraint that affects their work. It is not for progress updates or questions.

The note uses progressive disclosure. `text` is the one-line headline pushed to siblings; `details` holds the longer explanation, which is stored on the board and fetched only when another agent calls `team-read`. Passing `key` upserts an existing entry in place instead of appending a new one, which suits a fact or constraint that keeps changing.

Arguments:

| Argument | Description |
|---|---|
| `text` | The one-line headline, trimmed to 1 to 500 characters. |
| `details` | Optional longer context, up to 4,000 characters; not pushed to siblings, read on demand with `team-read`. |
| `kind` | Optional entry kind: `note` (default), `fact`, `interface`, `finding`, `correction`, or `blocker`. |
| `key` | Optional stable key; a later note with the same key updates the existing entry instead of appending. |
| `files` | Optional array of related file paths, up to 20, shown in the entry header. |

Available to every agent. Every finished subagent's report is recorded automatically as a `completed` entry (one-line headline plus edited files, with the full report in `details`). The board lives in server memory and is empty after a server restart. Forge registers it as an unpinned Code Mode tool, so agents call it inside `execute` as `tools["team-note"]({ text })` (or directly when Code Mode is off).

### `team-read`

Reads the team board and active file claims for the caller's root-scoped team. With no arguments it returns a compact index: active file claims plus the most recent board entries, with a `team-read id=N` hint on entries that have details. Passing `id` or `ids` returns the full text of those entries, including their details. Filters narrow the index by kind, file, or free-text query.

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
