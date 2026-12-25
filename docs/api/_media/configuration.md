# Configuration Reference

Forge reads JSONC configuration from `~/.config/opencode/forge-config.jsonc`, or `$XDG_CONFIG_HOME/opencode/forge-config.jsonc` when `XDG_CONFIG_HOME` is set. On first run, the bundled [`forge-config.jsonc`](../forge-config.jsonc) is copied there if no user config exists.

See also: [Tools](tools.md), [Agents and Slash Commands](agents-and-commands.md), [Sandbox](sandbox.md), [Loop System](loop-system.md).

## Top-Level Options

| Option | Default | Description |
|---|---:|---|
| `dataDir` | `""` | Data directory for `forge.db` and worktrees. Empty resolves to the platform data dir. It does not relocate the default log path, which is always derived from the platform data dir; set `logging.file` to move logs. |
| `completedLoopTtlMs` | `604800000` | TTL for ended loops (completed, cancelled, errored, stalled, interrupted) before the cleanup sweep. |
| `executionModel` | `""` | Model for `minion` subagents in a loop and for plans run outside a loop (`new-session`, `execute-here`), and the default model of the bundled `minion` subagent when `agents.minion.model` is unset (OpenCode's default model when both are unset). A loop's per-loop execution model overrides it for that loop's minions. Format: `provider/model`. |
| `auditorModel` | `""` | Model for loop lead sessions and the whole-branch review; falls back to `executionModel` when unset. Format: `provider/model`. |
| `executionVariant` | `""` | Default reasoning/thinking variant for the execution model (e.g. `high`, `max`) — minions in a loop and plans run outside a loop. |
| `auditorVariant` | `""` | Default reasoning/thinking variant for the auditor model — leads and the whole-branch reviewer. Independent — does not inherit `executionVariant`. |
| `auditorFallbackModels` | `[]` | Ordered fallback models tried when the current lead or reviewer model refuses a request (usage/quota/auth limit or another provider refusal). Entries are either a `provider/model` string or `{ "model": "provider/model", "variant": "high" }` to pin a variant to that fallback; the primary `auditorVariant` is never inherited, so a string entry runs with no variant. Applies to lead sessions (`coding`), review sessions (`auditing`), and post-action after its configured model. When every model has refused, the loop waits 60 s, doubling to at most 5 minutes, and restarts from the first model; a provider refusal never ends the loop or stops a session. The fallback index and wait backoff reset after a successful lead or review handoff and on loop restart. |
| `executionFallbackModels` | unset | Ordered fallback models tried when a minion's model refuses a request; a child minion's limit moves only its execution chain and never the lead's auditor chain. When unset, minions use `auditorFallbackModels`. Entries accept the same `provider/model` string or `{ "model": "provider/model", "variant": "high" }` object; the primary `executionVariant` is never inherited by a string entry. The fallback index and wait backoff reset with the auditor chain on a handoff and on loop restart. |
| `agents` | unset | Per-agent overrides keyed by Forge agent display name. See [Agents](#agents). |
| `autoApprove` | unset | Deny rules applied while per-session auto-approve is on. See [Auto-Approve](#auto-approve). |
| `codeGraph` | unset | `codegraph` installation in the sandbox template and its loop integration. See [Code Graph](#code-graph). |

## Agents

`agents.<name>` overrides a Forge-built agent when plugin config is applied. Keys are Forge agent display names — `code`, `code-loop`, `lead-loop`, `architect`, `auditor`, `auditor-loop`, and `minion`. Unknown names are ignored, and invalid field values are dropped.

| Field | Description |
|---|---|
| `model` | Model as `provider/model`. `""` clears the model, leaving the agent on OpenCode's default model. |
| `variant` | Reasoning/thinking variant (for example `high` or `max`). `""` clears an inherited variant. |
| `temperature` | Temperature, `0.0` – `2.0`. |
| `steps` | Maximum agentic steps per turn. |
| `hidden` | Hide the agent from OpenCode's agent selection. |
| `description` | Agent description shown by OpenCode. |
| `prompt` | Replacement system prompt. |
| `mode` | `"primary"`, `"subagent"`, or `"all"`. |
| `color` | Agent color. |

Overriding `model` without `variant` clears any variant the agent inherited from its default model; set `variant` alongside `model` to pin one, or `variant: ""` to clear it explicitly. `variant: ""` with no `model` keeps the default model and removes its variant.

In a loop, Forge launches new minions on the loop's execution model and variant (or `config.executionModel` / `config.executionVariant`), including a choice made for that loop, overriding the agent default. Outside a loop, `agents.minion.model` and `agents.minion.variant` take precedence over `executionModel` and `executionVariant`. Setting `agents.minion.model` never inherits `executionVariant` unless you also set `agents.minion.variant`, and `agents.minion.model: ""` leaves `minion` unpinned. When `agents.minion.model` is omitted, `minion` falls back to `executionModel` / `executionVariant`, or OpenCode's default model when `executionModel` is unset.

```jsonc
"agents": {
  "code": { "model": "anthropic/claude-sonnet-4-5", "variant": "high" },
  "minion": { "model": "anthropic/claude-haiku-4-5" },
  "architect": { "temperature": 0.0 },
  "auditor": { "temperature": 0.0 }
}
```

## Logging

| Option | Default | Description |
|---|---:|---|
| `logging.enabled` | `false` | Enable file logging. |
| `logging.debug` | `false` | Enable debug logging. |
| `logging.file` | `""` | Log path. Omit or set to `null` for the default log path. An empty string is passed through and can fail silently. |

Default log path: `~/.local/share/opencode/forge/logs/forge.log` or `$XDG_DATA_HOME/opencode/forge/logs/forge.log`. The log file rotates at 10 MB.

## Compaction

| Option | Default | Description |
|---|---:|---|
| `compaction.customPrompt` | `true` | Use Forge's custom compaction prompt. |
| `compaction.maxContextTokens` | `0` | Accepted but currently unused; compaction does not read it. |

## Messages Transform

| Option | Default | Description |
|---|---:|---|
| `messagesTransform.enabled` | `true` | Gate the interactive Architect system reminder (read-only filesystem mode plus finalize-the-plan instructions) appended to the last user message for the Architect agent. Loop sessions are unaffected. |
| `messagesTransform.debug` | `false` | Accepted but currently unused. |

## Code Graph

| Option | Default | Description |
|---|---:|---|
| `codeGraph.install` | `true` | Install the pinned `codegraph` (v1.6.4) into the sandbox template image; `false` builds the image without it. The template is built once, so rebuild it ("Build sandbox template") after changing this. |
| `codeGraph.enabled` | unset | Unset means on whenever `codegraph` is in the sandbox; `false` turns the integration off. `true` behaves like unset, but a missing `codegraph` is logged as an error when `enabled` or `install` is explicitly `true`. |

While the integration is on, sandboxed loops index their worktree with the sandbox's `codegraph` and write snapshot reports to `.forge/codegraph/` from inside the sandbox, so the loop agents can see the structural impact of their edits. A sandbox without `codegraph` (`codeGraph.install: false`, or a template built before codegraph was added) skips the snapshots. Non-sandboxed loops never take them.

The index lives on the sandbox cache disk, never in the repository. The worktree only gets a `.codegraph` symlink to it, added to the worktree's git exclude file: Forge's section checkpoint and teardown commits unstage it, and review snapshots leave it out, so it never enters loop history or the pushed branch. A `.codegraph` the repository tracks itself is committed and reviewed like any other path, and the loop takes no snapshots because it cannot place its link there.

Loop and review sessions also deny every `codegraph_*` tool, which is how OpenCode names the tools of an MCP server called `codegraph`. A host-side MCP server cannot read a loop's index, which lives on the sandbox cache disk, so loop agents query it with the `codegraph` CLI in `bash` instead. The deny is removed from the model's tool list, not just refused at call time, and subagents inherit it. Other sessions, such as planning, keep the MCP tools. An MCP server registered under a different name is not matched; deny it with [`loop.permissions`](#loop-permissions).

```jsonc
"codeGraph": {
  "install": false,
  "enabled": false
}
```

## Loop

| Option | Default | Description |
|---|---:|---|
| `loop.enabled` | `true` | Enable iterative loops. |
| `loop.defaultMaxIterations` | `0` | Default max iterations when the key is unset (`0` means unlimited); the bundled config sets `15`. The TUI execution dialog can override this per loop. |
| `loop.cleanupWorktree` | `false` | Auto-remove worktree on cancel. |
| `loop.stallTimeoutMs` | `60000` | Stall watchdog timeout in milliseconds. |
| `loop.maxConsecutiveStalls` | `5` | Consecutive stalls before terminating with `stall_timeout`. `0` disables stall recovery and termination. Streamed session content since the last stall resets the consecutive stall counter; `busy` alone does not. |
| `loop.busyStallTimeoutMs` | `900000` | How long a session may stay busy with no sign of progress before the watchdog aborts the wedged message and sends a continue prompt. Both tool activity and streamed content (including reasoning/thinking deltas) count as progress, in the loop session or any of its subagent sessions, so a long thinking stretch is not mistaken for a wedged stream. It also bounds how long a failed session-status lookup can wait before counting a stall: a status error never counts while a known loop session has an active tool call or while activity/content is newer than this timeout. Provider refusals never end the loop or stop a session; exhausted model chains wait 60 s doubling to at most 5 minutes before retrying from the first model. `0` disables busy nudging and makes status lookup failures log-only. |
| `loop.modelInputLimit` | `300000` | Input token limit applied to every model inside loop worktrees, so OpenCode's automatic compaction runs earlier (close to this limit, minus OpenCode's `compaction.buffer`). It only lowers limits: models with a smaller limit keep their own. `0` keeps every model's own limit. Sessions outside loops are unaffected. |
| `loop.executionAgent` | `"lead-loop"` | Agent that leads each loop section and fix round. Defaults to the hidden `lead-loop` agent; a stored or configured `code-loop` is treated as the default `lead-loop`. Any other Forge or user-defined agent name works. |
| `loop.auditorAgent` | `"auditor-loop"` | Agent used for the whole-branch review session. Any Forge or user-defined agent name works. |
| `loop.allowExternalDirectories` | unset | Host directories bind-mounted read-only into sandboxed loops, so in-container `bash`/`glob`/`grep` and host `read` see the same tree. Entries must be absolute or start with `~`/`~/...`, which expand to the current user's home directory. In a sandbox the mounts are the file-tool boundary, so these are the external directories a loop can read; loops without a sandbox already have host access. |
| `loop.permissions` | unset | Per-tool `deny` overrides for loop sessions. See [Loop Permissions](#loop-permissions). |
| `loop.worktreeOpencodeConfig` | unset | Inline [opencode config](https://opencode.ai/config.json) written as `opencode.jsonc` into each freshly created loop worktree. Enables per-loop customization (MCP servers, model overrides, etc.). Skip-if-exists — never overwrites a committed `opencode.json`/`opencode.jsonc`. The written file is git-excluded to keep it out of loop commits. |

The TUI execution and restart dialogs override `loop.executionAgent` and `loop.auditorAgent` per run (`Execution agent`, `Auditor agent`), and `FORGE_RPC` carries the same values through `executePlan`, `loopRestart`, `loopDefaults`, `loops`, and `loopDetail`. A per-run value is stored on the loop and takes precedence over the configured one. A leftover `loop.sessionReuse` key is ignored with one warning.

### Loop Permissions

`loop.permissions` lets you deny individual tool permissions for loop sessions without editing the structural ruleset. It is optional; when unset, sessions use Forge's defaults.

```jsonc
"loop": {
  "permissions": {
    "deny": ["browser_navigate", { "permission": "bash", "pattern": "git push *" }]
  }
}
```

Only `deny` entries are supported. Each entry is a tool name (pattern `*`) or an object `{ permission, pattern }` scoping the match. `allow` entries are ignored (with a warning) because the blanket allow-all already grants everything, so an `allow` would be dead config. Duplicate entries are dropped.

Configured rules are layered into the ruleset in this order:

1. Blanket allow-all (worktree isolation).
2. Configured `deny` rules.
3. Forge structural denies.

Because configured rules sit between the blanket allow and Forge's structural denies, they can deny user tools but can never override a structural deny.

Loops never ask about external directories: the blanket allow covers `external_directory`, so an unattended loop cannot wait on an approval. In a sandboxed loop the sandbox mounts are the boundary instead — file tools are refused outside them (see [Sandbox → File-Tool Boundary](sandbox.md#file-tool-boundary)). A loop with `sandbox.enabled: false` has full host file access.

**Forge-managed permissions are rejected** (ignored with a warning at plugin load, surfaced in the log and a one-time TUI toast). These include `*`, `external_directory`, and the structural denies: `plan-write`, `plan-edit`, `execute-plan`, `question`, `loop-cancel`, `loop-status`, `loop-handoff`, `loop-complete`, `review-write`, `review-delete`, `edit`, and `write`. An unattended loop that can call `question` would hang forever; allowing `plan-write`/`review-write` would corrupt the plan-of-record and review channels; and `execute-plan`/`loop-*` would let a loop recurse into itself or manage other loops.

**Blanket denies of Forge-required permissions are rejected too**: `review-read`, `plan-read`, `section-read`, `plan-adjust`, `loop-check`, `bash`, and `read` may not be denied outright. A loop that cannot read its findings, section plan, or plan-of-record — or cannot run `bash` or `read` at all — cannot do its job and would silently burn iterations to `maxIterations` with nothing pointing at the config. Only the blanket form (a bare tool name, or pattern `*`) is rejected; a scoped deny such as `{ "permission": "bash", "pattern": "git push *" }` is honoured.

The block applies to loop sessions.

### Worktree Logging

| Option | Default | Description |
|---|---:|---|
| `loop.worktreeLogging.enabled` | `false` | Enable worktree loop completion logging. |
| `loop.worktreeLogging.directory` | `""` | Completion log directory. Empty resolves to `<dataDir>/worktree-logs`. |

### Post-Action

`loop.postAction` configures an optional post-completion action phase. It runs inside the worktree after a clean whole-branch review and before teardown. See [Post-Completion Action Phase](loop-system.md#post-completion-action-phase) for completion confirmation.

The phase is enabled only when `enabled === true` and at least one of `skill` or `prompt` is configured.

| Option | Default | Description |
|---|---:|---|
| `loop.postAction.enabled` | `false` | Enable the post-action phase. |
| `loop.postAction.skill` | unset | Skill name to load with the Skill tool. |
| `loop.postAction.prompt` | unset | Extra instruction text, or standalone prompt when no skill is set. |
| `loop.postAction.model` | unset | Optional model override. Defaults to the lead/reviewer model chain, which carries its variant. |
| `loop.postAction.variant` | unset | Reasoning/thinking variant for `loop.postAction.model`. It is used only with an explicitly configured post-action model and is never inherited across different models; when the phase falls back to the lead/reviewer model chain, that chain uses its own variant and this value is ignored. |
| `loop.postAction.agent` | `"code-loop"` | Agent used for the post-action turn. Any Forge or user-defined agent name works. |

Example:

```jsonc
{
  "loop": {
    "postAction": {
      "enabled": true,
      "skill": "pr-review",
      "prompt": "Auto-defer anything needing clarification; do not use the question tool.",
      "model": "provider/model",
      "variant": "high",
      "agent": "code-loop"
    }
  }
}
```

The TUI's `Loop settings → Post-action agent` field overrides the agent per run, and `FORGE_RPC` (`executePlan`, `loopRestart`, `loopDefaults`, `loops`, `loopDetail`) carries `postActionAgent`, `postActionModel`, and `postActionVariant` per loop.

### Worktree Opencode Config

`loop.worktreeOpencodeConfig` writes an inline opencode config file (`opencode.jsonc`) at the root of each freshly created loop worktree. This enables per-loop customization — primarily MCP servers — without modifying the host config or polluting loop commits.

The config is written only when:
- The worktree has no existing `opencode.json` or `opencode.jsonc` (committed configs are never overwritten)
- The value is a non-empty object

The written file is added to the worktree's git exclude so it never appears in `git status` or loop commits.

Notes:
- The written file is ephemeral. Forge deletes its own `opencode.jsonc` before any teardown commit (and the whole worktree is removed on completion), so it can never land in loop history — even if the git-exclude write failed. A repository-tracked `opencode.jsonc` is never deleted (forge did not write it). Because the file is removed at teardown, a restarted loop is rewritten from the current `loop.worktreeOpencodeConfig`, so edits take effect on the next run.
- MCP servers declared here run as **host** processes from the worktree directory. When [Sandbox](sandbox.md) is enabled, only `bash`/`glob`/`grep` execute inside the sandbox; the MCP commands themselves are not sandbox-isolated. To run an MCP server *inside* the loop's sandbox, use the placeholder below with an `msb exec` command.
- The string `{{FORGE_SANDBOX_CONTAINER}}` in any config value is replaced with the loop's sandbox container name (`forge-<loop>`) when the file is written. For loops without a sandbox, `mcp` entries referencing the placeholder are dropped instead, so the same config works with and without the sandbox.

## TUI

| Option | Default | Description |
|---|---:|---|
| `tui.sidebar` | `true` | Show the Forge sidebar widget. |
| `tui.showVersion` | `true` | Show the Forge version in the sidebar title. |
| `tui.keybinds.executePlan` | `"<leader>f"` | Open the execution dialog. Avoid `<leader>e`, which conflicts with opencode's built-in `editor_open`. |
| `tui.keybinds.dashboard` | `""` | Optional keybind for `Open dashboard`, which opens the TUI dashboard. Empty registers the command without a default binding. |
| `tui.keybinds.toggleHostSandbox` | `""` | Optional keybind for `Toggle sandbox`, which turns the host-session sandbox on or off for the current session. Empty registers the command without a default binding. Requires `sandbox.enabled`. |
| `tui.keybinds.sandboxSettings` | `""` | Optional keybind for `Sandbox settings`, which opens the dialog for the project's host-session sandboxes' CPUs, memory, and LAN access. Empty registers the command without a default binding. Requires `sandbox.enabled`. |
| `tui.keybinds.toggleAutoApprove` | `""` | Optional keybind for `Toggle auto-approve`, which turns per-session auto-approve on or off for the current session. Empty registers the command without a default binding. |

The dashboard has no configuration of its own: it is a TUI route that reads every value from the attached server over `FORGE_RPC`. Open it with `Open dashboard` or the `tui.keybinds.dashboard` binding; see [Dashboard](dashboard.md). A `dashboard` block left over from an older config is ignored.

The host-session sandbox applies only to sessions outside active loops; each loop keeps its own worktree sandbox and takes precedence. With `sandbox.hostSessions` on (the default), regular sessions of a project are sandboxed: a session in the project root uses the project-scoped root sandbox, which is started in the background when the plugin loads and reused by each new root session so it does not wait for a sandbox of its own, and a session in any other directory of the project (for example a separate git worktree) gets its own sandbox for that folder, created on first use. Subdirectories of the project root use the root sandbox. `Toggle sandbox` sets a per-session preference: off runs that session and its descendants on the host while other existing sessions keep their sandboxes, and on joins the sandbox for the session's folder. The same choice is stored as the project default and applied to each session created afterward, so a new session starts with the last toggle; existing sessions without an entry follow `sandbox.hostSessions`. With `sandbox.hostSessions: false` and no toggle recorded, nothing is sandboxed until a session is toggled on; every host-session sandbox of the project stops when `sandbox.hostSessions` is off and no explicit session preference wants one. The desired and applied state is shared by all host-session sandboxes of a project and stored per project. The session's directory is re-read at most once a second, so moving the session to another folder applies within a second. Shell, `glob`, and `grep` calls route through the sandbox; file tools remain host-side but are refused outside the sandbox mounts. Startup failure is fail-closed: when the root sandbox cannot start, routed calls in the sessions that want it are refused with an error until a session is toggled off and on to retry, OpenCode restarts, or `sandbox.hostSessions` is set to `false`; a folder sandbox that fails to start stops only itself and fails that session's routed calls. Opted-out sessions are unaffected.

The TUI surface reads `tui.sidebar`, `tui.showVersion`, and the `tui.keybinds` entries from this config; plugin options on the `cli.json` entry override them, with keybinds merged per key — see [TUI](tui.md).

## Sandbox

See [Sandbox](sandbox.md) for detailed behavior and security notes.

| Option | Default | Description |
|---|---:|---|
| `sandbox.enabled` | `true` | Enable sandboxed execution. When enabled and the msb CLI or host virtualization is unavailable, sandbox startup fails rather than falling back to the host; set `false` to run worktree-only. |
| `sandbox.hostSessions` | `true` | Sandbox regular (non-loop) sessions of a project: a session in the project root runs in the project-scoped root sandbox, started in the background at plugin load and reused by new sessions, and a session in any other directory gets its own folder sandbox, created on first use. `Toggle sandbox` turns sandboxing on or off per session, and stores the choice as the project default applied to sessions created afterward; existing sessions without an entry follow `sandbox.hostSessions`. With `false` and no toggle recorded, nothing is sandboxed until a session is toggled on; every host-session sandbox of the project stops when `sandbox.hostSessions` is `false` and no explicit session preference wants one. Requires `sandbox.enabled`. See [Sandbox](sandbox.md#how-it-works). |
| `sandbox.mode` | `"msb"` | Sandbox mode. `msb` is currently the only supported mode. A stale `"mode": "sbx"` from an older install is reported as a migration warning in the log and, when running in the TUI, as a toast. |
| `sandbox.image` | `"oc-forge-sandbox:latest"` | msb image reference used for sandboxed execution. |
| `sandbox.imageExtensions` | `[]` | Ordered list of `{ dockerfile, context }` layers built on top of the base sandbox image at template build time, each using the previous result as `BASE_IMAGE`. Paths resolve like other config paths (`~`, absolute, or relative to the config directory). Rebuild the sandbox template after changing them. See [Sandbox](sandbox.md#image-extensions). |
| `sandbox.resources.memory` | `"8g"` | Memory the sandbox gets (`msb create -m`). There is no autoscaling, so size it for the heaviest command it will run or that command is OOM-killed. `Sandbox settings` can change it on a running host sandbox, which restarts it. |
| `sandbox.resources.cpus` | `"4"` | CPU count the sandbox gets (`msb create -c`; integer-only). `Sandbox settings` can change it on a running host sandbox, which restarts it. |
| `sandbox.resources.dockerDisk` | `"16g"` | Size of the dedicated block device backing the sandbox's in-VM Docker Engine data dir (`/var/lib/docker`, `--mount-named ...:kind=disk,size=<size>`). The disk is sparse, so the generous default costs no real disk up front. |
| `sandbox.resources.cacheDisk` | `"16g"` | Size of the dedicated block device backing the sandbox's tool/package cache directory (`/opt/forge/cache` — the pnpm store, npm, uv, pip, uv-managed Pythons, cargo registry/git, go modules; `--mount-named ...:kind=disk,size=<size>`). Sparse like `dockerDisk`, and it keeps unbounded caches off the small root filesystem. Reclaim it with `forge-cache-prune` inside the sandbox, which clears caches while preserving installed toolchains. |
| `sandbox.mountProjectReadonly` | `true` | Mount the source project read-only at its identical host path. |
| `sandbox.mounts` | `[]` | Additional host directories to mount at their identical host path. Each `host` must be absolute or start with `~`/`~/...`, which expand to the current user's home directory. |
| `sandbox.autoApprovePermissions` | `true` | Resolve permission prompts to allow or deny in sessions whose shell runs in a sandbox, including a session sandboxed with `Toggle sandbox`, using the same policy as per-session auto-approve (`autoApprove.deny` matches and OpenCode `deny` rules are denied; everything else, including explicit `ask` rules, is allowed). Set `false` to keep prompting in sandboxed sessions; a per-session `Toggle auto-approve` still applies. See [Sandbox](sandbox.md#permission-auto-approval). |
| `sandbox.permissions.sandboxed.deny` / `sandbox.permissions.host.deny` | `[]` | Deny rules selected by where the session's shell runs. `sandboxed` applies to loop sessions running in a sandbox and sessions with `Toggle sandbox` on; `host` applies to sessions whose shell runs on the host. A matching rule forces `deny` even when OpenCode's own rules would `allow` or `ask`. Entries use the same `{ action, resource }` wildcard format as `autoApprove.deny`; deny only, and invalid entries are ignored with a startup warning. See [Sandbox](sandbox.md#mode-permissions). |
| `sandbox.network.allow` | `[]` | Egress allow-list applied at create time. An empty list or `*`/`**` wildcard allows public egress; concrete hosts enable deny-by-default with an allow rule per validated host. Secret destinations also contribute allowed hosts. `allowLan: true` additionally allows msb's private-address group, regardless of the host list. |
| `sandbox.network.env` | `[]` | Host environment variables to inject into the sandbox at create time as bare names (values never appear on forge's command line). |
| `sandbox.network.envFiles` | `{}` | Guest environment variables whose values are read from files at create time. Keys are variable names and values are paths resolved like `sandbox.network.secrets[].file`; the trimmed file contents become the real guest value, stored in the sandbox when it is created. Values enter the guest (unlike secrets), and a missing or empty file skips the name with a log. See [Sandbox → Environment Passthrough](sandbox.md#environment-passthrough). |
| `sandbox.network.vars` | `{}` | Literal guest environment variables set at create time. Values are passed only in the msb child process environment (bare `-e NAME`), never on forge's command line, but they are visible inside the guest. A bound secret with the same name wins; `vars` wins over `envFiles`, and both win over `env`. See [Sandbox → Environment Passthrough](sandbox.md#environment-passthrough). |
| `sandbox.network.secrets` | `[]` | Host-held credentials bound at create time. Each entry names a host env var and the hosts allowed to receive its real value; the value never enters the guest. Entries also accept optional substitution, `passthrough`, `violationAction`, `requireTlsIdentity`, `file`, and `vars` fields (see [Sandbox → Secrets](sandbox.md#secrets)). Without `file`, the named variable must be exported in the environment that launches opencode; a missing variable makes msb fail when creating, starting, or modifying a sandbox with that secret. With `file`, the trimmed contents of that file supply the value instead, and a missing or empty file skips the secret with a log. `vars` adds plain guest environment variables that are set only while the secret is bound; they are passed to the guest as `-e NAME=VALUE` on msb's command line because they are not secret, never through the host msb environment, and credentials belong in the secret itself. |
| `sandbox.network.allowLan` | `false` | Allow the sandbox to reach private (LAN) address ranges, which msb blocks by default even when public egress is open. This exposes every service on your LAN to commands the agent runs. Applied at create time. |
| `sandbox.network.publishedPorts` | `{ "start": 28100, "end": 28129 }` or `false` to disable | Inclusive host port range split into aligned pairs from `start` (`[start, start+1]`, `[start+2, start+3]`, …), from which each host-session sandbox gets one pair of consecutive published ports, so a dev server running inside it opens in the host browser at `http://localhost:P` (and a backend at `http://localhost:P+1`). Published on host loopback only (`127.0.0.1:N` → guest `N`, same number inside and out); a trailing odd port is unused, the default gives 15 pairs, and loop sandboxes get no ports. Non-integer, inverted (`start` > `end`), outside `1024`–`65535`, or shorter-than-2-port ranges are logged and the default is used. Setting it to `false` disables automatic port publishing entirely (no host ports are mapped; affects new sandboxes only). Fixed at create time: existing sandboxes gain ports only when recreated, and changing the range affects only new sandboxes. See [Sandbox → Browser Access](sandbox.md#browser-access-published-ports). |

The TUI execution dialog can override `sandbox.resources.*` and `sandbox.network.allowLan` per loop when launching in Loop mode; the overrides are persisted on the loop row and applied when its sandbox is created. See [TUI → Loop Settings](tui.md#loop-settings). `Sandbox settings` overrides CPUs, memory, and LAN access for every host-session sandbox of the project, so they affect every session using them; see [TUI → Host Sandbox](tui.md#host-sandbox).

### Sandbox network egress

`sandbox.network.allow`, plus the destination hosts of any configured secrets, controls the sandbox's outbound access. Restriction is opt-in: when nothing is configured — or the allow list contains `*`/`**` — and `allowLan` is false, Forge passes no network flags and msb's default allows public egress while blocking private ranges. With `allowLan: true`, Forge instead passes `--net public,private`. A wildcard entry overrides narrower entries in the same list. When at least one concrete host or secret destination is configured and no allow-all wildcard is present, Forge passes `--net-default deny` plus one `--net-rule allow@<host>` per validated host; `allowLan: true` additionally permits the entire private-address group. A host-session sandbox that has published ports instead gets `--net-default-egress deny`, because `--net-default deny` also blocks inbound traffic to published ports; loop sandboxes get no ports and keep `--net-default deny`.

- Invalid host entries are skipped and logged rather than failing the loop launch. Verified rejections include commas (a comma separates whole rule tokens, not hosts), port-qualified hosts (colon), `@`, a suffix with fewer than two labels (`*.example.com` is valid, `*.com` is rejected), and a bare single-label hostname (use `domain=myhost`). `domain=` and `suffix=` forms pass through. A wildcard in a secret's destination hosts stays invalid — those hosts declare where that secret may be sent, not global egress policy.
- If every configured host is invalid, Forge emits `--net-default deny` with no host allow rules (or `--net-default-egress deny` for a host-session sandbox with published ports) rather than falling back to allow-all. With `allowLan: true`, the private-address group remains allowed.
- DNS is gateway-mediated and needs no rule; the old `--net-rule allow@dns` form was rejected by msb 0.6.8, and its presence made every sandbox creation fail.
- With the default `allowLan: false`, the host's loopback interface remains unreachable from inside the sandbox: `host.microsandbox.internal` and the gateway IP are both blocked, because the private range is not part of msb's `public` egress group. `allowLan: true` adds msb's `private` group (`--net public,private`, or `--net-rule allow@private` when an allow-list is active); see [Sandbox → LAN Access](sandbox.md#lan-access).
- Egress rules cannot be changed on a live sandbox (`msb modify` has no `--net-rule`), so a newly configured host requires recreating the sandbox.

### Sandbox secrets

Credentials that should never be readable inside the guest belong in `sandbox.network.secrets`, not `env`. msb keeps a host-side source reference, exposes a `$MSB_<ENV>` placeholder inside the sandbox, and substitutes the real value only for the listed hosts at the network boundary:

```jsonc
{
  "sandbox": {
    "network": {
      "secrets": [
        { "env": "GITHUB_TOKEN", "hosts": ["api.github.com"] }
      ]
    }
  }
}
```

Each named variable must be exported in the environment that **launches opencode** unless the entry sets `file`. When the variable is missing, msb fails on create, start, and modify for a sandbox with that secret — including an `msb exec` that must start a stopped sandbox — while `msb exec` against a running sandbox still works; Forge logs an explicit warning naming the variable. See [Sandbox → Secrets](sandbox.md#secrets).

An entry may instead read its value from a file, which avoids the launch-environment requirement:

```jsonc
{ "env": "GH_TOKEN", "file": "./.secrets/gh-token", "hosts": ["api.github.com", "github.com"] }
```

`~`/`~/...` resolve under the home directory, an absolute path is used as is, and a relative path resolves against the opencode config directory that holds `forge-config.jsonc`. Forge reads the file right before each `msb create`, `msb start`, or `msb modify` that needs the value, trims surrounding whitespace, and passes the value only in the msb child process's environment — never on a command line, in the `--secret-conf` file, or in a log line. A missing, unreadable, or empty file skips the secret and logs the variable and resolved path. A stopped sandbox with `file` secrets is started by Forge itself with `msb start`, because `msb exec` start-in-place only sees opencode's environment. `file` is not allowed for per-loop secrets.

Each entry also accepts optional fields that shape substitution and policy: `substitution.headers`, `substitution.headerFields`, `substitution.query`, `substitution.body`, `passthrough`, `violationAction`, and `requireTlsIdentity`, plus `file` for the value source and `vars` for plain guest environment variables that are set only while the secret is bound. The defaults substitute request headers only (all of them), leave query parameters and bodies untouched, and require TLS; see [Sandbox → Secrets](sandbox.md#secrets) for each field's effect.

Adopting an existing sandbox (for example after a plugin restart) converges the bound secrets with `msb modify` exactly once per adoption per plugin instance: `--secret <env>:<options>@<hosts>` refreshes the current value and options of every configured entry, and `--secret-rm <env>` drops entries that are no longer configured. msb restarts the sandbox only when the change needs it; refreshing a value or changing hosts applies live. A refresh failure blocks adoption without marking the sandbox converged, so a later startup can retry. `requireTlsIdentity`, `violationAction`, and removing the last `passthrough` host are fixed at create time: when a configured value differs, Forge refuses to adopt, names the secret, and `msb rm --force <sandbox name>` lets the next run recreate it. The previous per-sandbox plaintext env file under `<dataDir>/sandbox-env/` is gone.

## Auto-Approve

`autoApprove` configures the deny list applied while per-session auto-approve is on (`Toggle auto-approve` in the TUI, see [TUI → Sidebar](tui.md#sidebar)).

| Option | Default | Description |
|---|---:|---|
| `autoApprove.deny` | `[]` | Extra rules denied while auto-approving, using OpenCode permission `action`/`resource` wildcard syntax. A request matching any entry is denied. Explicit OpenCode `ask` rules are allowed; OpenCode `deny` rules still apply. Entries without a non-empty string `action` and `resource` (or a non-array value) are ignored with a startup warning. |

```jsonc
{
  "autoApprove": {
    "deny": [
      { "action": "shell", "resource": "rm -rf *" }
    ]
  }
}
```

> **Upgrade note.** Auto-approve now allows `ask` rules, including in already-enabled sessions. To preserve blocking, use explicit `deny` rules or `autoApprove.deny`.

## Bundled Assets & Installer

Forge ships editable assets that are installed into your config dir:

| Asset | Installed to | Manifest |
|---|---|---|
| Agent & command prompts | `~/.config/opencode/forge/prompts/` | `~/.config/opencode/forge/manifests/prompts.json` |
| Skills | `~/.config/opencode/skills/` | `~/.config/opencode/forge/manifests/skills.json` |
| Config | `~/.config/opencode/forge-config.jsonc` | — |

### Automatic startup sync

On every plugin load, Forge silently syncs bundled prompts and skills. The sync is non-destructive and tracks provenance by content hash in the manifests:

- **New file** → installed.
- **Unedited file, bundle changed** → refreshed to the new bundled version.
- **File you edited** → preserved; never overwritten.
- Files are **never deleted** by the startup sync.

Because edits are detected by comparing the file hash against the recorded manifest hash, you should never hand-edit a manifest. Setting a manifest hash to match a file you changed makes the sync think the file is pristine and overwrite it on the next bundle update. Edit the asset; leave the manifest alone. To restore a bundled default, delete the file and restart.

### Interactive installer

Run the bundled installer for deliberate (re)installation, conflict resolution, and cleanup of orphaned files from older layouts:

```bash
bunx opencode-forge        # or: npx opencode-forge
pnpm run setup             # from a checkout
```

| Flag | Behavior |
|---|---|
| `-f`, `--force` | Overwrite all conflicting files and delete all orphans. |
| `-k`, `--keep` | Keep all local versions; never delete anything. |
| `-y`, `--yes` | Non-interactive: keep edited files, prune orphans. |
| `-n`, `--dry-run` | Report the plan without writing anything. |
| `--no-prune` | Only report orphaned files; never delete them. |

Without a flag the installer is interactive: for each conflicting file it offers overwrite / keep / diff, and for each orphan it offers delete / keep. When you choose **keep** on a conflict, the manifest is updated so future startup syncs continue to preserve your version.

### Plugin-directory install

The installer can also register the plugin in opencode's config directory, instead of hand-editing the `plugins` array:

| Flag | Behavior |
|---|---|
| `--link` | Writes the server shim `<configDir>/plugin/opencode-forge.js`, re-exporting the absolute path of the current build's `dist/index.js`, and the `plugins` entry in `<configDir>/cli.json` pointing at the build's `dist` directory. Because both point at the live build, a rebuild is picked up on the next opencode start with no reinstall. The entry is tied to that checkout path, so it is not portable to another machine. |
| `--vendor` | Copies `package.json`, `forge-config.jsonc`, `dist/`, `container/`, and `skills/` into `<configDir>/plugin/opencode-forge/` (~6.5 MB), writes no server shim and removes a stale one, and registers the relative spec `./plugin/opencode-forge/dist` in `cli.json`. OpenCode discovers the vendored package directory directly. The whole config folder becomes self-contained and can be version-controlled and moved to another machine. Requires re-running after an upgrade. |
| `--unlink` | Removes the server shim, the vendored directory, and the `cli.json` entry. |

From a source checkout the same flags are `pnpm run setup --link`, `pnpm run setup --vendor`, and `pnpm run setup --unlink` (the `run` is required — `setup` is a built-in pnpm command). In a non-interactive shell, `--link` and `--vendor` still require one of `-y`, `-f`, or `-k`, matching every other non-interactive use of the installer.

Both modes register the TUI in `cli.json`, and only `--link` writes a server shim (see [Plugin loading](#plugin-loading)).

#### Resolved layout

`--link` writes the shim and the `cli.json` entry:

```text
<configDir>/
├── plugin/
│   └── opencode-forge.js           # export { default } from "/abs/path/to/dist/index.js"
└── cli.json                        # plugins: ["/abs/path/to/dist"]
```

`--vendor` copies the whole package:

```text
<configDir>/
├── plugin/
│   └── opencode-forge/
│       ├── package.json
│       ├── forge-config.jsonc
│       ├── dist/
│       │   ├── index.js
│       │   └── tui.js
│       ├── container/
│       └── skills/
└── cli.json                        # plugins: ["./plugin/opencode-forge/dist"]
```

The vendored copy mirrors the npm package layout rather than being "just dist": forge resolves its bundled assets as siblings of its package root (`container/`, `skills/`, `forge-config.jsonc`), so the sandbox template and the bundled skill sync resolve inside the vendored copy.

#### Plugin loading

Package installs expose `./tui` alongside the server entrypoint, which OpenCode can load automatically from the package entry in `opencode.json`. The config-directory installer uses explicit registrations instead (verified on 2.0.15 and 2.2.2):

- **Server** — the `plugins` array in `opencode.json`/`opencode.jsonc`, any `*.js` file directly in `<configDir>/plugin/`, or a package directory under `plugin/`. `--link` writes a one-line shim `opencode-forge.js` re-exporting the server entry; `--vendor` relies on the vendored package directory `plugin/opencode-forge/`, which OpenCode discovers directly.
- **TUI** — the `plugins` array in `cli.json`, which resolves a directory spec's package entrypoints rather than accepting a file target. That is why the installer points `cli.json` at the built `dist` directory. Path specs resolve relative to the config file's own directory, which makes the vendored `./plugin/opencode-forge/dist` entry portable.

A `cli.json` entry alone loads only the TUI: the sidebar appears but Forge's agents, tools, and hooks do not.

The installer updates an existing forge entry in `cli.json` in place, and `--link` rewrites the shim, so re-running it is safe. It does not inspect `opencode.json` — if you list forge there and also install it into the config directory, the server loads twice; remove one of them by hand.

#### Verification

`opencode debug config` prints the resolved config. Its `plugins` array should list the forge entry exactly once. `opencode plugin list` should show the `cli.json` dist entry and, for `--link`, the shim (`oc-forge`, from `plugin/opencode-forge.js`).
