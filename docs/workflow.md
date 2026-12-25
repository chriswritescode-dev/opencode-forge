# Planning and Execution Workflow

Plan with a smart model, execute with a fast model. The architect agent researches the codebase and designs an implementation plan; the code agent implements it.

See also: [Agents and Slash Commands](agents-and-commands.md), [Tools](tools.md), [Loop System](loop-system.md), [TUI](tui.md).

## How Plans Work

The interactive architect captures the request (restating it in chat), researches the codebase, then settles the route before designing: it calls the `question` tool with one grouped set of questions that settles the route — one per decision group (placement and ownership, reuse versus extending versus new code, data and interface shape, edge-case and error policy, sequencing, verification strategy, plus any group research surfaced), each with 2–4 research-backed options and the recommended one first — and repeats a fresh grouped round after each answer set, re-researching newly opened paths, until every route decision is settled. It restates the outcome and the chosen route in chat before authoring the plan.

The architect is read-only and authors the plan into SQL storage for the current session with file-like plan tools: `plan-read` reads it, `plan-write` creates or replaces it, and `plan-edit` performs exact replacements, insertions, and deletions. Multi-phase plans are built incrementally with `plan-edit` rather than emitted or rewritten in one large call. Every write or edit returns a structure report with line and character counts, the detected `Loop Name:`, decomposed phases, and actionable warnings. A warning-free plan has an Objective, canonical loop name, correctly placed phase markers, every required phase subsection, trailing Decisions/Conventions/Key Context blocks, no section-cap overflow, and no detected host-absolute paths.

The stored plan is the source of truth for execution: `execute-plan`, the approval hook, and the TUI dialog all read it, and a marker-free assistant message can never replay an older chat plan over a newer tool-authored one. Programmatic access is via the `plan-read` tool.

## Execution

The execution dialog is available from the TUI.

After the architect presents a summary, the user chooses an execution mode from the execution dialog:

- **New session** — Creates a new Code session and sends the plan as the initial prompt.
- **Execute here** — The code agent takes over the current session immediately with the plan.
- **Loop** — Forge launches an iterative loop directly (no extra architect turn), creating an isolated git worktree and provisioning msb when enabled. Each section runs in a fresh lead session that reads code, directs up to six `minion` subagents on the execution model, and cannot edit files itself; after the last section one fresh read-only reviewer reviews the whole branch, and any `bug` finding starts a fresh lead fix session followed by another review (warnings never block). `loop-check` runs and records the checks a lead's handoff cites. An enabled sandbox that cannot start fails the launch rather than silently running on the host.

| Mode | When to choose it |
|------|-------------------|
| `New session` | Default for normal implementation |
| `Execute here` | When preserving current context matters |
| `Loop` | Safer autonomous iteration |

The dialog also lets you pick the execution and auditor agents, models, and their optional **variants** (provider-specific reasoning or thinking-effort levels such as `low`, `high`, `max`) at launch time. The execution model and variant drive the loop's minions (and plans run outside Loop mode); the auditor model and variant drive each section's lead and the whole-branch reviewer. Selections are persisted with the loop and pre-filled on later launches. Variant defaults can be set via `config.executionVariant` / `config.auditorVariant` in the plugin config. In-session changes in the dialog override all other sources and persist for the OpenCode instance lifetime only (not across restarts).

For New session and Execute here, execution is immediate — there are no additional LLM calls between approval and execution. The system intercepts the user's approval answer, reads the cached plan, and dispatches it programmatically to the code agent. The architect never processes the approval response. For Loop mode the path depends on the surface: the TUI execution dialog dispatches the loop directly, while the question-based plan approval instructs the architect to launch it with the `execute-plan` tool.

## Troubleshooting

- **No plan found** — Ensure the architect called `plan-write` in the current session and completed the stored plan.
- **TUI shows no plan** — Plans are session-scoped on the server; switch to the session where the architect produced the plan.
- **Need logs** — Set `logging.enabled` to `true`, and optionally `logging.debug` for verbose output.
