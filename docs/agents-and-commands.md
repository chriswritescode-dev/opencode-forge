# Agents and Slash Commands

Forge installs agent definitions and slash commands through the server plugin config hook.

See also: [Tools](tools.md), [Configuration](configuration.md), [Loop System](loop-system.md).

## Agents

| Agent | Mode | Description |
|---|---|---|
| `code` | `all` | Primary implementation agent. Orchestrates `minion` subagents for implementation, reviews and fixes their output, and edits directly only when needed. |
| `code-loop` | `primary`, hidden | Coding agent used by default for loop coding and post-action sessions. It shares `code`'s coding discipline and exact tool exclusions, but its prompt has no orchestration or `minion` delegation, so fast/cheap loop models implement directly instead of spawning subagent batches. Prompt-only separation: permissions are unchanged. |
| `architect` | `primary` | Read-only planning agent. Researches the goal, settles the implementation route with grouped `question` rounds, then authors and validates the stored plan with `plan-write`/`plan-edit` before approval. |
| `auditor` | `subagent` | Read-only code review agent for convention-aware reviews. |
| `auditor-loop` | `primary`, hidden | Internal auditor used by loop audit sessions. |
| `minion` | `subagent` | Fast implementation subagent for exactly one explicitly scoped change with detailed instructions. Runs on `agents.minion.model` / `agents.minion.variant` when set, otherwise on `executionModel` / `executionVariant`, or OpenCode's default model when neither is set — never the caller's model. A user-defined `minion` agent overrides its prompt, model, and description; the tool restrictions below still apply. |

`code` and `code-loop` both load their system addendum from `~/.config/opencode/forge/prompts/agents/` (`code.md` and `code-loop.md`). The prompts sync automatically through the prompts manifest, and user edits are preserved. The separation lives entirely in the prompt: `code-loop.md` omits the `# Orchestration` section that tells `code` to delegate implementation to `minion`.

Source: [`src/agents/index.ts`](../src/agents/index.ts), [`src/agents/code.ts`](../src/agents/code.ts), [`src/agents/architect.ts`](../src/agents/architect.ts), [`src/agents/auditor.ts`](../src/agents/auditor.ts), [`src/agents/minion.ts`](../src/agents/minion.ts).

### Loop role agents

Loop sessions choose their agents independently of the interactive `code` agent:

| Setting | Default | Role |
|---|---|---|
| `loop.executionAgent` | `"code-loop"` | Loop coding turns. |
| `loop.auditorAgent` | `"auditor-loop"` | Loop audit turns. |
| `loop.postAction.agent` | `"code-loop"` | Post-completion action turn. |

Each accepts any Forge or user-defined agent name, so a custom agent can replace a role. Configure defaults in `forge-config.jsonc`; the TUI execution and restart dialogs override them per run (`Execution agent`, `Auditor agent`, and `Loop settings → Post-action agent`), and `FORGE_RPC` carries the same per-run values through `executePlan`, `loopRestart`, `loopDefaults`, `loops`, and `loopDetail`. See [Configuration → Loop](configuration.md#loop) and [Configuration → Post-Action](configuration.md#post-action).

The post-action phase also has its own optional `loop.postAction.model` and `loop.postAction.variant`. Its variant is independent and never inherited across models: it applies only with an explicitly configured post-action model, and the auditor model chain keeps the auditor's own variant.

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

The `auditor` subagent also excludes `loop-handoff`. Only `auditor-loop`, the primary agent of a loop audit session, may record the auditor handoff.

Source: [`AUDITOR_TOOL_EXCLUDES` and `AUDITOR_SUBAGENT_TOOL_EXCLUDES`](../src/agents/auditor.ts).

## Minion restrictions

The `minion` subagent implements exactly one scoped change and never delegates. It excludes the shared structural tools (`plan-write`, `plan-edit`, `execute-plan`, `question`, `loop-cancel`, `loop-status`), the loop-only review tools (`review-write`, `review-delete`), the loop phase tools (`loop-handoff`, `loop-complete`), and the nested-subagent tool.

Source: [`buildMinionAgent()`](../src/agents/minion.ts).

## Team coordination

Subagents launched under the same root session form a team, and every session under that root at any nesting depth shares the same board. Forge coordinates them without any setup:

- **Per-call write serialization & stale-read guard.** Concurrent `edit`, `write`, and `patch` calls targeting the same file serialize only for the duration of that single tool call (sorted across multi-file patches to prevent deadlocks, with no whole-session locks). If another subagent attempts to write a file edited by a sibling without re-reading the latest revision, Forge refuses immediately naming the editor(s) so it can re-read and retry without waiting.
- **Activity and stale-read notices.** A subagent's tool results end with a `<team-activity>` block whenever siblings have edited files or posted notes since its last tool call. It reports sibling edits, posted notes, and stale-read notices when another agent edits a file the subagent has already read.
- **Notes.** `team-note` posts one headline line to every agent in the team. Optional `details` (up to 4,000 characters) hold the longer explanation and are fetched on demand with `team-read`; `kind` tags the entry (`note`, `fact`, `interface`, `finding`, `correction`, `blocker`), `key` updates an entry in place, and `files` lists related paths. Both tools are unpinned Code Mode tools, so agents call them inside `execute`. The parent session receives notes, but not file activity, attached to its next tool result, and can post notes to all of its subagents the same way.
- **Completed entries.** When a subagent's session goes idle, Forge upserts a `completed` board entry with a one-line headline and its edited files, pushed to its siblings, and stores the full final report in `details` for `team-read`.
- **Startup context.** Every child session receives a one-time `<team-context>` entry on its first turn: a concise usage guide plus a snapshot of files recently edited by active siblings and board entries.

The board lives in the OpenCode server's memory, so it is empty after a server restart. Edits made through the shell are not tracked. The `code` agent's prompt allows up to eight concurrent `minion` subagents.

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
