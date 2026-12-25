**opencode-forge**

***

<p align="center">
  <img src="_media/logo.webp" alt="OpenCode Forge logo" />
</p>

<h1 align="center">OpenCode Forge</h1>

<p align="center">
  <strong>Loops, plans, sandboxing, and code review for <a href="https://opencode.ai">OpenCode</a> AI agents</strong>
</p>

<p align="center">
  <a href="https://www.npmjs.com/package/opencode-forge"><img src="https://img.shields.io/npm/v/opencode-forge" alt="npm" /></a>
  <a href="https://www.npmjs.com/package/opencode-forge"><img src="https://img.shields.io/npm/dm/opencode-forge" alt="npm downloads" /></a>
  <a href="https://github.com/chriswritescode-dev/opencode-forge/blob/main/LICENSE"><img src="https://img.shields.io/github/license/chriswritescode-dev/opencode-forge" alt="License" /></a>
</p>

Forge is built for plan-driven implementation with lower token cost: plan with a strong model (`architect`), then run a controlled loop in an isolated git worktree (with optional sandboxing). Each section runs in a fresh lead session (`lead-loop`, on the auditor model) that reads the code, directs up to six `minion` subagents on the execution model, reviews their work, and hands off without editing files itself. After the last section one fresh read-only reviewer (`auditor-loop`) reviews the whole branch; any `bug` finding starts a fresh lead fix session followed by another review, and warnings never block. In interactive sessions, the `code` agent also delegates scoped edits to `minion` subagents.

Configure default models in `~/.config/opencode/forge-config.jsonc` (or override execution and auditor models per loop in the TUI execution dialog):

- `executionModel` / `executionVariant` — model and variant for `minion` subagents in a loop and for plans run outside a loop.
- `auditorModel` / `auditorVariant` — model and variant for loop leads and the whole-branch reviewer; `auditorFallbackModels` is their fallback chain on provider limits. `executionFallbackModels` is the corresponding chain for minions; when unset they inherit `auditorFallbackModels`.
- `agents.minion.model` / `agents.minion.variant` — override for `minion` subagents outside a loop (falls back to `executionModel` / `executionVariant`, or OpenCode's default model when both are unset).

See [Configuration Reference](_media/configuration.md) and [Agents and Slash Commands](_media/agents-and-commands.md) for full details.

## Quick Start

```bash
pnpm add opencode-forge
```

Forge requires OpenCode 2.4.0 or newer (`engines.opencode` is `>=2.4.0`) and is verified on OpenCode 2.4.2; see [OpenCode Compatibility](_media/compatibility.md).

### Install

Add to your `opencode.json` to enable Forge's server-side hooks, tools, and agents:

```json
{
  "plugins": ["opencode-forge@latest"]
}
```

OpenCode 2 loads the plugin's TUI surface from the same entry, so no separate terminal config is needed. A config-directory install writes a `cli.json` entry instead — see [Plugin-directory install](#plugin-directory-install).

### Plugin-directory install

Instead of editing the plugin arrays by hand, the installer can wire the plugin into opencode's config directory:

```bash
bunx opencode-forge --link        # point the server shim and cli.json at the current build
bunx opencode-forge --vendor      # self-contained copy (portable)
```

From a source checkout, use `pnpm run setup --link` or `pnpm run setup --vendor`. Both modes register the TUI in `cli.json`'s `plugins` array. `--link` also writes a server shim `<configDir>/plugin/opencode-forge.js`; `--vendor` instead places the self-contained package at `<configDir>/plugin/opencode-forge`, which OpenCode discovers directly, so it writes no shim and removes a stale one. In a non-interactive shell the flags still require `-y`, `-f`, or `-k`.

| | `--link` | `--vendor` |
| --- | --- | --- |
| Picks up a rebuild | Yes — the shim and `cli.json` point at the live `dist` directory | No — re-run after upgrade |
| Portable to another machine | No — absolute path to this checkout | Yes |
| Payload in config dir | Shim file and `cli.json` entry | Full copy (~6.5 MB) |
| Needs re-run after upgrade | No | Yes |

Loop worktrees use OpenCode 2's native worktree and location model: no environment variable and no version floor. See [Workspace Integration](_media/workspaces.md).

### Upgrading

Migration 157 drops the `goals` and `goal_chunks` tables: goals and the `architect-auto` agent are removed. On the version you are upgrading from, cancel running goals with `goal-cancel` before upgrading, so no chunk loop is left mid-flight. A chunk loop that is still running when you restart the OpenCode server into the new version is not resumed — plugin boot never recovers a loop persisted before the process started — so it keeps its `running` status until you restart it with `loop-status name=<loop> restart=true force=true` (a running loop requires `force`), or cancel it with `loop-cancel`. Forge does not remove a leftover `.goal-plan-*` planning checkout under `<dataDir>/worktrees`; remove it from the project repository with `git worktree remove --force <dir>` (or delete the directory and run `git worktree prune`), and delete any kept chunk planner session in OpenCode.

## What Forge Adds

Forge ships two plugin entrypoints plus standalone management surfaces:

- **Server plugin** — enabled through the `plugins` array in `opencode.json`. Provides the core hooks, tools, agents, plan storage, loop orchestration, review persistence, sandbox support, and server-side slash commands (`/sandbox`, `/auto-approve`, `/loop-status`).
- **TUI plugin** — the loop sidebar, the unified execution dialog (launch, restart, and per-loop launch settings), and the per-session host-sandbox and auto-approve toggles. It loads from the server plugin entry, or from the `cli.json` `plugins` array, and reads and changes Forge state over the server's RPC surface, so it also works attached to a remote OpenCode server. It also hosts the [Dashboard](_media/dashboard.md): a project list with search, plus Loops, Findings and Plans sections and per-loop detail.
- **Installer CLI** — installs/upgrades bundled prompts and skills, and registers the plugin in opencode's config directory (`--link`/`--vendor`/`--unlink`).
- **Dashboard** — a TUI observability surface opened from the command palette (`Open dashboard`) or a keybind, covering every project's loops, findings, and plans.

For a quick tour of the loop itself, see [Loop Flow](#loop-flow) below.

## Limitations

The server side — loops, plans, review findings, tools, agents, commands, permissions, sandboxing, and event handling — all run on OpenCode 2.x. These are the current constraints:

- **Session transcripts** — OpenCode 2 exposes a session's history only from its latest compaction onward. Loop usage totals stay exact because Forge reconciles them against the session's cumulative cost and tokens, attributing the pre-compaction share to the session's model.
- **TUI/server version** — the TUI reads and changes Forge state over the server's RPC surface, so it must run the same Forge version as the server plugin. On a mismatch it warns, and a restart requested by a TUI older than the RPC is not handled; restart the OpenCode server after upgrading.

## Features

- **Plans** — architect authors validated plans directly into SQL storage with `plan-write`/`plan-edit`
- **Execution** — approved-plan launch paths in dedicated worktree sessions
- **Loops** — iterative lead-directed sections with a whole-branch review, an isolated git worktree, and optional msb sandbox
- **Review Findings** — persistent, loop-scoped review findings across loop sessions
- **Server-side Commands** — `/sandbox [on|off|toggle|status]`, `/auto-approve [on|off|toggle|status]`, and `/loop-status [name] [restart] [force]` run directly on the server with no model turn, letting desktop, web, and other clients without the Forge TUI toggle per-session sandboxing and auto-approve or inspect and restart loops while staying in sync with connected TUIs
- **TUI** — loop sidebar, a unified execution dialog with agent, model, variant, and per-loop launch settings, and per-session host-sandbox and auto-approve toggles
- **Dashboard** — a TUI repo shell for loops, findings, and plans, with live loop state, a text state-machine view, and stored plan diffs

## Documentation

- [Agents and Slash Commands](_media/agents-and-commands.md) — the bundled agents, hidden loop agents, restrictions, and every slash command.
- [Planning and Execution Workflow](_media/workflow.md) — how the architect authors plans, the three execution modes, and variants.
- [Tools Reference](_media/tools.md) — full arguments, plan adjustments, check recording, handoffs, and sandbox shell details.
- [Loop System](_media/loop-system.md) — phases, section lifecycle, review findings, fresh sessions, loop-check validation, stall detection, model configuration, and termination.
- [TUI Plugin](_media/tui.md) — sidebar, palette commands, the execution dialog, per-loop launch settings, per-session auto-approve, model selection, and setup.
- [Dashboard](_media/dashboard.md) — opening the TUI dashboard, its views and key bindings, live updates, and plan deletion.
- [Workspace Integration](_media/workspaces.md) — OpenCode workspace registration, requirements, and failure behavior.
- [Sandbox](_media/sandbox.md) — host requirements, image building and loading, network access, secrets, bind mounts, and resource defaults.
- [Configuration Reference](_media/configuration.md) — every option in `forge-config.jsonc`, plus the installer and bundled-asset sync.
- [OpenCode Compatibility](_media/compatibility.md) — the verified OpenCode version, the supported floor, and the probes behind the verdict.
- [Architecture](_media/architecture.md) — plugin architecture, module layout, hooks, storage, and data flow.
- [Modules](_media/modules.md) — the source tree and each module's public surface.
- [Common Issues](_media/troubleshooting.md) — worktree launch failures and workspace prerequisites.

## Screenshots

The unified execution dialog — plan, execution and auditor agent/model/variant selection:

![Execution dialog](_media/execution-dialog.webp)

The rest of the dialog — the per-loop settings summary, launch modes, and restarting an existing loop:

![Execution options](_media/execution-options.webp)

The per-loop settings submenu — max iterations, post-action agent, and sandbox resource and LAN overrides:

![Loop settings](_media/loop-settings.webp)

The TUI dashboard — project loops with live status, iteration and section meters, bug counts, and cost:

![TUI dashboard](_media/dashboard.webp)

The loop detail view — live header, text state-machine diagram, phase bar, and recent transitions:

![Loop detail timeline](_media/dashboard-loop.webp)

## Loop Flow

The diagram below shows the overall flow of the Forge loop system — from loop trigger and provisioning through lead sessions per section, the whole-branch review, fix rounds, and the optional post-action phase. See [Loop System](_media/loop-system.md) for the full lifecycle. Source: [`diagrams/loop-flow.mmd`](_media/loop-flow.mmd).

![Loop Flow](_media/loop-flow.webp)

## Development

Install pnpm and Bun; build and setup scripts require Bun. Use pnpm for dependencies.

```bash
pnpm install --frozen-lockfile
pnpm build && pnpm typecheck && pnpm lint && pnpm test
```

## License

MIT
