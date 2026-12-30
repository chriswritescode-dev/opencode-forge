# Agents and Slash Commands

Forge installs agent definitions and slash commands through the server plugin config hook.

See also: [Tools](tools.md), [Configuration](configuration.md), [Loop System](loop-system.md).

## Agents

| Agent | Mode | Description |
|---|---|---|
| `code` | `all` | Primary implementation agent. Orchestrates `minion` subagents for implementation, reviews and fixes their output, and edits directly only when needed. |
| `code-loop` | `primary`, hidden | Direct-implementation agent used by default for the post-action phase. Its prompt keeps the code discipline and plan/review reading guidance, with no orchestration or `minion` delegation. Its tool exclusions match `code` except it keeps `loop-check`. |
| `lead-loop` | `primary`, hidden | Leads one loop section or fix round. Reads code, directs up to six `minion` subagents in parallel, reviews their work, adjusts the plan when needed, and hands off; it cannot edit, write, or patch files and cannot delete review findings. Runs on the auditor model chain and variant. |
| `architect` | `primary` | Read-only planning agent. Researches the goal, settles the implementation route with grouped `question` rounds, then authors and validates the stored plan with `plan-write`/`plan-edit` before approval. |
| `auditor` | `subagent` | Read-only code review agent for convention-aware reviews. |
| `auditor-loop` | `primary`, hidden | Read-only reviewer used in the loop's whole-branch review session. Loads the auditor prompt plus the loop review addendum; any `bug` finding sends the branch to a fresh lead fix round. |
| `minion` | `subagent` | Fast implementation subagent for exactly one explicitly scoped change with detailed instructions. In a loop it runs on the loop's `executionModel` / `executionVariant` (or `config.executionModel` / `config.executionVariant`), including a per-loop choice, overriding the agent default. Outside a loop it runs on `agents.minion.model` / `agents.minion.variant` when set, otherwise on `executionModel` / `executionVariant`, or OpenCode's default model when neither is set — never the caller's model. A user-defined `minion` agent overrides its prompt, model, and description; the tool restrictions below still apply. |

`code` and `code-loop` load their system addendum from `~/.config/opencode/forge/prompts/agents/` (`code.md` and `code-loop.md`), `lead-loop` loads its full prompt from `lead-loop.md`, `auditor-loop` combines `auditor.md` with `auditor-loop-addendum.md`, and `minion` loads `minion.md`. The prompts sync automatically through the prompts manifest, and user edits are preserved. `code-loop.md` omits the `# Orchestration` section that tells `code` to delegate implementation to `minion`, and adds direct-implementation instructions.

Source: [`src/agents/index.ts`](../src/agents/index.ts), [`src/agents/code.ts`](../src/agents/code.ts), [`src/agents/architect.ts`](../src/agents/architect.ts), [`src/agents/auditor.ts`](../src/agents/auditor.ts), [`src/agents/minion.ts`](../src/agents/minion.ts).

### Loop role agents

Loop sessions choose their agents independently of the interactive `code` agent:

| Setting | Default | Role |
|---|---|---|
| `loop.executionAgent` | `"lead-loop"` | Agent that leads each section and fix round. A stored or configured `code-loop` is treated as the default `lead-loop`. |
| `loop.auditorAgent` | `"auditor-loop"` | Agent that reviews the whole branch. |
| `loop.postAction.agent` | `"code-loop"` | Post-completion action turn. |

Each accepts any Forge or user-defined agent name, so a custom agent can replace a role. Configure defaults in `forge-config.jsonc`; the TUI execution and restart dialogs override them per run (`Execution agent`, `Auditor agent`, and `Loop settings → Post-action agent`), and `FORGE_RPC` carries the same per-run values through `executePlan`, `loopRestart`, `loopDefaults`, `loops`, and `loopDetail`. See [Configuration → Loop](configuration.md#loop) and [Configuration → Post-Action](configuration.md#post-action).

Leads and the reviewer use `auditorModel` and `auditorVariant`; minions use the loop's `executionModel` and `executionVariant`. `auditorFallbackModels` is the fallback chain for leads and the reviewer on provider limits; minions use `executionFallbackModels` when set, otherwise they inherit `auditorFallbackModels`. The post-action phase has its own optional `loop.postAction.model` and `loop.postAction.variant`. Its variant is independent and never inherited across models: it applies only with an explicitly configured post-action model, and the auditor model chain keeps the lead/reviewer variant.

## Architect restrictions

The architect agent cannot use `edit`, `write`, `patch`, or `subagent`. It retains direct read/search tools, `shell` for read-only inspection and project checks, and `plan-read`, `plan-write`, and `plan-edit`; it can also call `question` and `execute-plan`.

## Auditor restrictions

The auditor agents are read-only. They cannot use file-modifying tools or loop-management tools.

Excluded tools:

- `edit`
- `write`
- `plan-write`
- `plan-edit`
- `execute-plan`
- `question`
- `loop-cancel`
- `loop-status`
- `loop-complete`

The `auditor` subagent also excludes `loop-handoff` and `loop-check`. Only `auditor-loop`, the primary agent of the loop's whole-branch review session, may record the reviewer handoff; it may call `review-write`, `review-delete`, `loop-check`, and `loop-handoff`.

Source: [`AUDITOR_TOOL_EXCLUDES` and `AUDITOR_SUBAGENT_TOOL_EXCLUDES`](../src/agents/auditor.ts).

## Lead restrictions

The `lead-loop` agent cannot modify files. It excludes `edit`, `write`, and `patch`, the review tools (`review-write`, `review-delete`), the plan-authoring and loop-management tools (`plan-write`, `plan-edit`, `execute-plan`, `question`, `loop-cancel`, `loop-status`), and `loop-complete`. It keeps `loop-handoff`, `loop-check`, `plan-adjust`, `section-read`, reading and search tools, and the `subagent` tool, which it uses to start up to six `minion` subagents in parallel. The coding-phase permission ruleset additionally denies `edit` and `write`; its child minion sessions drop those denies.

Source: [`buildLeadLoopAgent()`](../src/agents/code.ts), [`buildPermissionRulesetForPhase()`](../src/constants/loop.ts).

## Minion restrictions

The `minion` subagent implements exactly the part it is briefed on and never delegates. It excludes the shared structural tools (`plan-write`, `plan-edit`, `execute-plan`, `question`, `loop-cancel`, `loop-status`), the loop-only review tools (`review-write`, `review-delete`), the loop phase tools (`loop-handoff`, `loop-complete`), `loop-check`, and the nested-subagent tool. Only the loop's current session may call `loop-check`; subagents cannot.

Source: [`buildMinionAgent()`](../src/agents/minion.ts).

## Team coordination

Subagents launched under the same root session form a team, and every session under that root at any nesting depth shares the same board. Forge coordinates them without any setup:

- **Stale-read guard (no file locks).** OpenCode already serializes low-level disk writes per file after permission checks; Forge adds no file locks across turns. Instead, Forge tracks per-file revisions across the team (capturing each read's revision before it runs) and immediately refuses a subagent's write to a file edited by a sibling since its last read, naming the editor(s) so it can re-read and retry without waiting.
- **Activity and stale-read notices.** A subagent's tool results end with a `<team-activity>` block when siblings have posted notes or completed entries since its last tool call, or when a sibling edits a file the subagent has already read. It reports posted notes, sibling completions, and stale-read notices; raw per-edit file chatter is not pushed, and agents query active sibling edits on demand with `team-read`.
- **Notes.** `team-note` posts one headline line to every agent in the team. Optional `details` (up to 4,000 characters) hold the longer explanation and are fetched on demand with `team-read`; `kind` tags the entry (`note`, `fact`, `interface`, `finding`, `correction`, `blocker`), `key` updates an entry in place, and `files` lists related paths. Both tools are unpinned Code Mode tools, so agents call them inside `execute`. The parent session receives its subagents' notes only (no file activity or stale-read notices), attached to its next tool result, and can post notes to all of its subagents the same way.
- **Completed entries.** When a subagent's session goes idle, Forge upserts a `completed` board entry with a one-line headline and its edited files, pushed to its siblings, and stores the full final report in `details` for `team-read`.
- **Startup context.** Every child session receives a one-time `<team-context>` entry on its first turn: a concise usage guide plus recent board entries. Active sibling edits are queried on demand via `team-read`.

Board entries persist in Forge's SQLite database across server restarts and are pruned when the root session is deleted or expires. Live read/edit revision tracking stays in server memory, and edits made through the shell or to workspace-external or temporary files are not tracked. The `code` agent launches up to eight `minion` subagents at once, and the `lead-loop` agent up to six per section or fix round, including the parts that depend on each other. Each posts a `roster` note naming what each one owns. The minions propose interfaces to each other on the board, review the ones they use, and settle changes between themselves. A single-part change goes to one minion without a roster.

## Slash Commands

Forge registers slash commands through the server plugin config hook, in two groups.

### Session control commands

| Command | Usage | Description |
|---|---|---|
| `/sandbox` | `/sandbox [on\|off\|toggle\|status]` | Turn the host-session sandbox on, off, or toggle it, or report its status. |
| `/auto-approve` | `/auto-approve [on\|off\|toggle\|status]` | Turn permission auto-approve on, off, or toggle it, or report its status. |
| `/loop-status` | `/loop-status [name] [restart] [force]` | List active loops, show one loop's status, or restart a restartable loop. |

These commands run directly on the server: they perform the action themselves, never switch agents, and do not require the Forge TUI plugin. Forge then posts the result as a synthetic message without resuming the session, so no model runs, and connected TUI clients stay in sync through RPC events. A built-in command is skipped when user config already defines a command with the same name.

### Prompt-template commands

| Command | Description | Agent |
|---|---|---|
| `/execute-plan` | Start an iterative development loop in a worktree (or launch the plan in a fresh standalone session with `mode: new-session`). | `code` |
| `/loop-cancel` | Cancel the active loop. | `code` |

These commands send a prompt template: they switch the session to the command's agent for that turn and switch it back afterward unless you selected a different agent in the meantime.

Sources: [`registerForgeCommandsV2()`](../src/host/v2-config.ts), [`createSessionControlCommands()`](../src/services/session-control-commands.ts), [`buildPluginCommands()`](../src/config.ts).
