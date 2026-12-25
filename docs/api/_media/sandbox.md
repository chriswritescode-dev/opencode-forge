# Sandbox

Forge can run loop iterations or your regular host sessions inside an isolated `msb` sandbox — a microVM booted by the [microsandbox](https://microsandbox.dev) CLI — while keeping the active project directory mounted at its identical host path for fast host/sandbox file sharing.

See also: [Configuration](configuration.md), [Tools](tools.md), [Loop System](loop-system.md).

## Prerequisites

- The `msb` CLI installed — there is **no account and no login step**. Install with:
  ```bash
  curl -fsSL https://install.microsandbox.dev | sh
  ```
  Verify the host is ready with `msb doctor` (an alias of `msb self doctor`), which checks the hypervisor prerequisites. The interactive installer (`bunx opencode-forge`, or `pnpm run setup` from a checkout) offers to run this command for you when it cannot find `msb` on `PATH`.
- A host that can run microVMs: Linux with KVM or macOS on Apple silicon. msb advertises Windows 11 with Windows Hypervisor Platform, but Forge's sandbox shell routing relies on a POSIX shell shim that is unavailable on win32, so with the sandbox enabled Forge refuses to start there rather than silently running on the host — set `sandbox.enabled: false` on Windows.
- Docker on the host, used only to build the sandbox image (see below) — the msb runtime itself does not need it.

Forge probes availability with `msb doctor` bounded at 30s. A probe that does not answer is treated as *indeterminate* rather than "daemon down": Forge logs and continues, letting the actual sandbox operation report the authoritative error. Only a host that answers definitively (or a missing CLI) fails a loop launch with remediation advice.

Build and load the bundled image:

```bash
docker build -t oc-forge-sandbox:latest container/
docker save oc-forge-sandbox:latest -o forge-sandbox.tar
msb load --input forge-sandbox.tar --tag oc-forge-sandbox:latest
```

The image installs `codegraph` by default. Set `codeGraph.install` to `false` before building to leave it out; the setting is passed as `--build-arg INSTALL_CODEGRAPH=false`, so the command becomes `docker build --build-arg INSTALL_CODEGRAPH=false -t oc-forge-sandbox:latest container/`. The command Forge prints in its missing-template message, and the server-side build the **Build sandbox template** dialog starts, both include that argument when the setting is off. Changing it needs a rebuild of the template.

`msb load` registers the archive under the tag Forge looks up (`sandbox.image`, default `oc-forge-sandbox:latest`); list loaded images with `msb images --format json`.

`container/Dockerfile` ships with the plugin package. If the image is missing when OpenCode starts, Forge shows a warning toast with a **Build sandbox template** command in the palette. Trigger it at any time by searching for `Build sandbox template`, which opens a confirmation dialog and runs the build/save/load sequence automatically on the machine running the OpenCode server, so it also works from a TUI connected to a remote server; Docker and `msb` must be installed on that server. The dialog polls the server for progress and shows a live progress bar, the current Docker step, elapsed time, and streamed build output; on failure it keeps the last lines of Docker output so the cause is visible. A first build takes several minutes, and closing the dialog does not cancel it — reopening the dialog shows the build already in progress, and the server reports completion with a toast. Restart OpenCode after changing sandbox configuration.

The default image includes Node.js (NodeSource current channel), pnpm, Bun, Python 3 + uv, the Rust toolchain (rustup, cargo, rustc, clippy, rustfmt), ripgrep, git with Git LFS, jq, openssh-client (`ssh-keygen`), rsync, sqlite3, the GitHub CLI (`gh`), the Gitea CLI (`tea`), the Hugging Face CLI (`hf`), `codegraph` (pinned v1.6.4 under `/opt/codegraph`, with telemetry, daemon, and file watcher disabled image-wide; leave it out with `codeGraph.install: false`, see [Code Graph](configuration.md#code-graph)), Chromium, the recording tools `ffmpeg`, `ttyd`, and `vhs` (see [Recording](#recording)), and Docker Engine (see [Nested Docker](#nested-docker)).

### Image extensions

Layered Dockerfiles can extend the sandbox image without editing the bundled `container/Dockerfile`. Each entry in `sandbox.imageExtensions` is built on top of the previous image and re-tagged to `sandbox.image`, so the final image contains every layer:

```jsonc
{
  "sandbox": {
    "imageExtensions": [
      { "dockerfile": "~/sandbox/mytool.Dockerfile", "context": "~/src/mytool" }
    ]
  }
}
```

Entries are applied in order. Paths resolve with `~/` as your home directory, absolute paths as-is, and relative paths against the config directory. Each Dockerfile must declare `ARG BASE_IMAGE` (a default such as `oc-forge-sandbox:latest` avoids Docker's empty-base warning) and use `FROM ${BASE_IMAGE}`; it may define extra build stages before that final `FROM`. If it switches to root to install something, it must leave the final user as `agent`, because `msb exec` runs commands as the image's user and host-mapped files must keep the host owner. Rebuild the sandbox template after changing an extension, its Dockerfile, or its context: both the **Build sandbox template** command and the manual command Forge prints include each extension build.

For example, a multi-stage build can compile a Go binary from the extension's context and install it globally:

```dockerfile
ARG BASE_IMAGE=oc-forge-sandbox:latest
FROM golang:1.23-bookworm AS build
WORKDIR /src
COPY . .
RUN CGO_ENABLED=0 go build -o /out/mytool ./cmd/mytool

FROM ${BASE_IMAGE}
COPY --from=build /out/mytool /usr/local/bin/mytool
RUN mytool --version
USER agent
```

The sandbox image grants the `agent` user passwordless sudo, so loops can install whatever software they need at runtime. Commands arrive via `msb exec` without `-u`, so they run as the image's `USER agent` (keeping host-mapped worktree files owned by the host user); system-wide installs use an explicit `sudo` prefix, for example `sudo apt-get install ruby`.

### Chromium

The image ships both Playwright's Chromium build and the separate Chromium headless shell, the build `playwright test` launches. The Chromium build is available as `chromium` — the architecture-matched build for the host — and `install --with-deps` pulls the runtime libraries both need. The image ships two headless-shell revisions: the one matching its pinned `playwright-core` (1.65.2), and the one Playwright 1.63 pins (the `PLAYWRIGHT_LEGACY_HEADLESS_SHELL_VERSION` build argument, matching the legacy ffmpeg revision below). Shell builds are revision-locked, so a project on another Playwright version installs its own matching shell. Launch Chromium headless with the usual sandbox flags:

```bash
chromium --no-sandbox --disable-dev-shm-usage --headless
```

Both browser builds live at `/opt/forge/.local/share/ms-playwright` (`PLAYWRIGHT_BROWSERS_PATH`), deliberately off the cache disk so the image-shipped builds are not hidden by the cache-disk mount (see [Tool Caches and Disk Space](#tool-caches-and-disk-space)).

Playwright records video (`recordVideo`) with its own ffmpeg build, looked up in that directory by the revision the project's Playwright version pins. The image ships two revisions: the one matching the image's pinned `playwright-core` (1.65.2), and revision 1011, used by Playwright 1.55 through 1.63 (installed through `playwright-core@1.63.0`, the `PLAYWRIGHT_LEGACY_FFMPEG_VERSION` build argument). Video recording therefore works without `playwright install ffmpeg` on either range.

### Recording

The image ships `ffmpeg` (with `ffprobe`) and `ttyd` from Ubuntu's repository and a pinned `vhs` (v0.12.1) from its GitHub release, so a loop can record a terminal session, or convert and join video clips into an mp4, without installing anything. Together they add about 270 MB to the image.

`vhs` needs `ttyd` and `ffmpeg` on `PATH` and launches the first browser it finds there, which is the image's `chromium`. The image sets `VHS_NO_SANDBOX=true`, because that browser does not start with Chromium's own sandbox inside the sandbox image, the same reason the `chromium` command above takes `--no-sandbox`. In a tape, quote an absolute `Output` path (`Output "/tmp/demo.mp4"`); an unquoted leading `/` is read as the start of a regular expression.

Playwright records browser video as WebM with its own bundled ffmpeg build; the system `ffmpeg` is what converts those clips to mp4.

### Gitea

The image ships the Gitea CLI (`tea`, pinned v0.16.0) and registers a Gitea git credential helper. With `GITEA_TOKEN` bound as a secret and `GITEA_INSTANCE_URL` set through that secret's `vars` — tea's environment login authenticates against that instance:

```jsonc
{
  "sandbox": {
    "network": {
      "secrets": [
        {
          "env": "GITEA_TOKEN",
          "file": "./.secrets/gitea-token",
          "hosts": ["git.example.com"],
          "vars": { "GITEA_INSTANCE_URL": "https://git.example.com" }
        }
      ]
    }
  }
}
```

`vars` keeps the instance URL next to the token and passes it to the guest as a plain `-e GITEA_INSTANCE_URL=...` argument on msb's command line — it is not a credential and never enters the host msb process environment. The variables are set only when the secret itself is bound: a secret skipped for a missing or empty file, or for an unset host variable, skips its `vars` too.

`git-credential-gitea` is registered as a system git credential helper. It answers only for the host in `GITEA_INSTANCE_URL`, returning `oauth2` with the `GITEA_TOKEN` placeholder as the password, so `git clone` and `git push` over HTTPS authenticate without storing the token in the guest. The real value is substituted at the network boundary, like any other bound secret.

## How It Works

1. A sandbox loop uses its isolated git worktree. A host-session sandbox instead uses the directory its session is in: the project root for a session there, and its own folder sandbox for any other directory of the same project (for example a linked git worktree). Subdirectories of the project root use the root sandbox, because the root mount already covers them.
2. Forge creates one sandbox per loop, plus host-session sandboxes per project: the project-scoped root sandbox (`forge-host-session-<hash of the projectId>`) and, for any other session directory, one folder sandbox keyed `<root key>-<hash of the canonical directory>` (`forge-host-session-<project hash>-<directory hash>`). With `sandbox.hostSessions` on (the default) the root sandbox is started in the background when the plugin loads, so a session in the project root reuses it instead of waiting for creation. Each new top-level session starts with the project default, and an existing session without an entry follows `sandbox.hostSessions`. A folder sandbox is created on first use and reused afterwards; opening another folder never recreates or evicts the existing ones. One controller per project and process owns the desired state, shared by every plugin instance.
3. The active directory, the read-only source project (when `sandbox.mountProjectReadonly` is enabled), and the worktree's git metadata directory are mounted at their identical host paths, so absolute paths resolve the same on both sides. There is no `/workspace` or `/project` container path.
4. Shell commands and search tools execute inside the sandbox; file tools stay on the host, so LSP and editor integration continue to work, but are fenced to the sandbox mounts (see [File-Tool Boundary](#file-tool-boundary)).

Loop worktrees are created under `<dataDir>/worktrees/<slug>`, outside the source project. The read-only project mount is dropped whenever it overlaps an accepted read-write mount with conflicting permissions (a read-only ancestor would silently make its whole subtree read-only). For a loop, the worktree's git metadata directory is the source repository's `.git` — inside the source project — and is mounted read-write, so the read-only project mount is dropped in the default layout and `sandbox.mountProjectReadonly` is effectively inert there. When the repository's git directory lives outside the source project the read-only mount can survive instead. The worktree stays writable and the git metadata directory is mounted read-write alongside it, so in-sandbox git works and multiple loops in the same project each mount their worktree plus the shared git metadata independently.

## Shell Routing

Sandbox loops use opencode's native `shell` tool — streaming output, truncation with spill-to-file, timeouts, and abort all behave exactly as in a normal session. Routing happens underneath the tool:

1. Forge wraps the built-in `shell` tool. For a call from a session that should be sandboxed, the wrapper prefixes the command with a one-off `forge-sandbox-required-<uuid> && ` marker and remembers the sandbox for that marker.
2. The `shell` `create.before` hook has no session ID. It recognizes the marker, strips it, points `event.shell` at the generated shim (`<dataDir>/forge-shell`), and sets `FORGE_SANDBOX_CONTAINER`. Without a marker it routes by location instead: a shell spawn in a loop worktree location resolves to that loop's sandbox.
3. The shim runs the command via `msb exec --quiet "$FORGE_SANDBOX_CONTAINER" --no-tty -w "$PWD" -- bash "$@"`.
4. Shell calls from sessions with no expected sandbox are left alone: the shim is not used and OpenCode's own shell runs the command. Active loop routing always takes precedence over the host-session preference. A regular session routes into the host-session sandbox for its current directory (the project-root sandbox for the root and its subdirectories, otherwise the sandbox of its own folder) when its own preference is on, or, without one, its parent's preference is on; with neither recorded, it follows `sandbox.hostSessions`. A session created after a `Toggle sandbox` choice starts with that choice. The session's directory is re-read at most once a second, so moving the session to another folder takes effect within a second.

The marker makes the routing fail closed: if it is not stripped, the command fails with "command not found" rather than running on the host. The shim itself also fails closed — if the sandbox is expected but `msb exec` fails (or the loop sandbox cannot be restored), the command errors and never silently runs on the host. `msb exec` propagates the guest command's exit code verbatim, so the shell tool keeps seeing real exit statuses.

Commands the user runs directly — `!` commands and terminals — do not pass through the tool wrapper and stay on the host.

If the Forge core fails to start while sandboxing is enabled, the shell tool wrapper refuses agent shell calls and the `glob`/`grep` tool hooks refuse those searches instead of letting them run on the host, while commands the user runs directly still run there (setting `sandbox.enabled` to `false` restores host execution for agent tools as well).

## Permission Auto-Approval

When a session runs in the host-session sandbox (its own preference is on, or, without one, its parent's preference is on, or, with neither recorded, `sandbox.hostSessions` is on; a session created after a `Toggle sandbox` choice starts with that choice; `Toggle sandbox` in the TUI writes a desired state through the Forge server RPC and waits for the server's applied acknowledgement), Forge resolves that session's permission prompts automatically, and those of its Task subagents. It does this through OpenCode's `permission.evaluate` hook: a decision that would ask is resolved to allow or deny rather than shown. It is denied when it matches an `autoApprove.deny` rule; otherwise it is allowed, including requests that match an explicit OpenCode `ask` rule. OpenCode `deny` rules still deny. This applies only while the session's shell calls actually route into a running sandbox. A request that arrives during initial sandbox startup waits for that resolution: if the sandbox becomes active it is auto-approved under the same policy; otherwise the prompt is shown as usual. When the sandbox is off or failed to start, prompts are shown as usual unless a per-session auto-approve is separately enabled. The attached server's `sandbox.enabled` decides whether the toggle is available at all.

OpenCode `deny` rules still apply: they settle before the hook runs. Loop sessions are unaffected because their permission ruleset already allows everything it doesn't deny.

The same allow/deny policy also applies to the per-session `Toggle auto-approve`, which works whether or not a sandbox is on — see [TUI → Sidebar](tui.md#sidebar).

File tools (`read`, `write`, `edit`, `patch`) run on the host, not in the sandbox, but the [file-tool boundary](#file-tool-boundary) refuses any path the sandbox cannot see, so auto-approval never reaches host files outside the mounts. To keep prompting while sandboxed, disable it. This does not turn off a per-session `Toggle auto-approve`:

```jsonc
{
  "sandbox": {
    "autoApprovePermissions": false
  }
}
```

## Mode permissions

`sandbox.permissions` denies requests depending on whether the session's shell runs in a sandbox or on the host. `sandboxed` covers loop sessions running in their worktree sandbox and regular sessions with `Toggle sandbox` on; worktree-only loops and other host sessions get the `host` rules. A matching rule forces the decision to `deny`, even when OpenCode's own rules would `allow` or `ask`. Rules use the same `{ action, resource }` wildcard format as [`autoApprove.deny`](configuration.md#auto-approve); only deny rules exist, and invalid entries are ignored with a startup warning.

The typical use is denying a command only while sandboxed, for example a `git push` that should stay on the host:

```jsonc
{
  "sandbox": {
    "permissions": {
      "sandboxed": {
        "deny": [{ "action": "shell", "resource": "git push *" }]
      },
      "host": {
        "deny": [{ "action": "shell", "resource": "rm -rf *" }]
      }
    }
  }
}
```

When no rule matches, Forge does not resolve the session's sandbox mode, so ordinary permission checks pay nothing for this config.

## Tool Behavior

| Tool category | Behavior in a sandboxed session |
|---|---|
| Shell | Native `shell` tool, executed inside the loop sandbox via the shell shim. |
| Search tools | `glob` and `grep` route through the `msb exec` execution hooks. |
| File tools | `read`, `write`, `edit`, and `patch` operate on the host filesystem, restricted to the sandbox mounts; `write`/`edit`/`patch` are refused in read-only mounts. |
| Git operations managed by Forge | Worktree commits, cleanup, and branch management are handled on the host. |

## Network Access

Public egress is **allowed by default**: when no host restrictions or secret destinations are configured — or `sandbox.network.allow` contains `"*"` or `"**"` — Forge passes no network flags with the default `allowLan: false`. msb then allows public egress and blocks private ranges. With `allowLan: true`, Forge instead passes `--net public,private`; see [LAN Access](#lan-access). A wildcard entry overrides narrower entries in the same list. Listing concrete hosts enables restricted public egress:

```jsonc
{
  "sandbox": {
    "network": {
      "allow": ["registry.npmjs.org"]
    }
  }
}
```

When any concrete host is configured (including secret destination hosts, which are unioned into the same allow list) and no `*`/`**` entry is present in `sandbox.network.allow`, Forge creates the sandbox with `--net-default deny` (or `--net-default-egress deny` when a host-session sandbox has published ports, since `--net-default deny` also blocks inbound traffic to published ports) plus one `--net-rule allow@<host>` per validated host. Each entry is validated before use; invalid entries are skipped and logged. Verified rejections: a comma, any colon (both `example.com:443` and `example.com:tcp:443` are rejected; use `example.com`), an `@`, a wildcard suffix with fewer than two labels (`*.example.com` is valid, `*.com` is rejected), and a bare single-label hostname (use `domain=myhost`). The `domain=` and `suffix=` forms pass through. A wildcard in a secret's destination hosts stays invalid — those hosts declare where that secret may be sent, not global egress policy. If every configured host is invalid, Forge retains deny-by-default without host allow rules rather than falling back to allow-all. An explicit `allowLan: true` still adds the private-address group.

With `sandbox.network.allowLan` off (the default), the host's loopback interface remains unreachable from inside the sandbox: the private range is not part of msb's `public` egress group, so a host listener on e.g. `0.0.0.0:18923` stays unreachable via `host.microsandbox.internal` or the gateway IP even when no net flags are passed. See [LAN Access](#lan-access) for the `allowLan: true` posture.

Forge applies the rules at sandbox **create time** only. msb rules are per sandbox (not daemon-global) and `msb modify` has no `--net-rule` flag, so egress rules cannot be changed on a live sandbox: a newly configured host requires the sandbox to be recreated.

### LAN Access

msb's default egress is deny with an implicit `allow@public`, so private (LAN) address ranges are blocked even when public egress is open, including with the `*` wildcard. Set `sandbox.network.allowLan: true` (default `false`) to let the sandbox reach them. Forge then creates the sandbox with `--net public,private`, or appends `--net-rule allow@private` when an allow-list is active. Public-host restrictions remain, but the entire private-address group is allowed independently of the host list, even if every configured host is invalid. This exposes every service on your LAN (routers, NAS, other machines) to commands the agent runs, so keep it off unless a task needs it.

The loop settings dialog and the `Sandbox settings` dialog override it per sandbox. Like the other egress rules it is fixed at create time: changing it on running host sandboxes removes and recreates them, after confirmation. Host bind mounts survive (they are host directories), but each VM's root filesystem, the Docker and cache disks, and all running processes are lost — the removal deletes the sandbox's named Docker and cache volumes along with it. Forge reads the current setting back from `msb inspect` rather than assuming it, and refuses to apply overrides when that read fails, so a LAN restriction is never assumed to hold.

### Browser Access (Published Ports)

Each host-session sandbox — the project-root sandbox and every per-folder sandbox — publishes a pair of consecutive TCP ports so a dev server running inside it opens in the host browser at `http://localhost:<P>`. A frontend on `<P>` can call a backend on `<P+1>` at `http://localhost:<P+1>` because the numbers match inside and out, or proxy backend requests through `<P>`. The range comes from `sandbox.network.publishedPorts` (default `{ "start": 28100, "end": 28129 }`, inclusive), split into aligned pairs starting at `start` (`[start, start+1]`, `[start+2, start+3]`, …); a trailing odd port is unused, and the default gives 15 pairs, so up to 15 host-session sandboxes can have ports at once. Invalid values, and ranges holding fewer than 2 ports, are logged and the default is used. Setting `sandbox.network.publishedPorts` to `false` disables publishing; existing sandboxes keep their ports until recreated. Both ports are the same numbers inside and out (host `127.0.0.1:<P>` → guest `<P>`, `127.0.0.1:<P+1>` → guest `<P+1>`) and are bound to host loopback only, never the LAN. Loop sandboxes get no published ports.

Inside the sandbox the server must listen on `0.0.0.0:<P>` (and a backend on `0.0.0.0:<P+1>`); a server bound to `127.0.0.1` or `localhost` inside the guest is not reachable from the host. Forge names both ports in the agent's sandbox context note.

Forge picks the pair at create time, starting at a stable per-sandbox offset in the pairs and skipping a pair if either port is assigned to another Forge sandbox (running or stopped) or busy on the host. If msb still reports a port in use, Forge removes the failed sandbox and tries the next pair; if no pair is free, the sandbox is created without published ports and this is logged. The ports are fixed at create time because msb can only add ports with a restart, so sandboxes created before this feature have none until recreated, and changing the range affects only new sandboxes. A stopped (idle-timed-out) folder sandbox reclaims its ports on restart; if a host process grabbed either port meanwhile, the restart fails — stop that process or recreate the sandbox.

With restricted egress, a host-session sandbox that has published ports is created with `--net-default-egress deny` instead of `--net-default deny`, because the latter also blocks inbound traffic to published ports. Loop sandboxes keep `--net-default deny`.

## Environment Passthrough

Select host environment variables can be injected into the sandbox at create time:

```jsonc
{
  "sandbox": {
    "network": {
      "env": ["DATABASE_URL", "API_KEY"]
    }
  }
}
```

Forge passes each name as the bare `-e <NAME>` form, so msb resolves the value from its own environment and the value never appears on forge's command line (or in `ps` output). Only names that are set in the host process are injected; unset names are skipped and logged.

Plain guest variables can also be set from the config itself, either as literals or from files:

```jsonc
{
  "sandbox": {
    "network": {
      "vars": { "REVIEW_SERVER": "https://review.example.com" },
      "envFiles": { "REVIEW_TOKEN": "./.secrets/review-token" }
    }
  }
}
```

`vars` values are used verbatim, including empty strings. `envFiles` resolves paths like `secrets[].file`: `~` and `~/...` under the home directory, absolute paths as is, and relative paths against the opencode config directory that holds `forge-config.jsonc`. Forge reads and trims the file when it creates the sandbox, and skips a missing or empty file with a log. Both forms use the same bare `-e <NAME>` transport as `env`, so the value travels only in the msb child process environment and never on forge's command line. msb stores the value at create time, so it survives sandbox restarts; changing a value or a file, or adding an entry, needs the sandbox removed and recreated.

Unlike `secrets`, these values are **real values inside the guest**, not placeholders. Use them for tools that cannot use msb substitution — for example a plain-HTTP service addressed by IP, which msb does not match against a secret's host names — and keep credentials that must not be readable inside the guest in `secrets`. A bound secret, or a secret's own `vars` entry, with the same name wins over `vars`, `envFiles`, and `env`; `vars` wins over `envFiles`, and both win over `env`.

## Secrets

Host-held credentials are bound with `sandbox.network.secrets` instead of `env`. A secret **never enters the guest**: msb keeps a host-side source reference to the environment variable, exposes a `$MSB_<ENV>` placeholder inside the sandbox, and substitutes the real value only for the listed hosts at the network boundary.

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

Each entry maps to `msb create --secret <env>:<options>@<hosts>`, where the options express the optional fields below, for example `headers=*`, `headers=[authorization]`, `no-headers`, `query`, `body`, or `passthrough=[host]`. A secret without `file` takes its value from the named host environment variable: once such a sandbox has a secret bound, `msb create`, `msb start`, `msb modify`, and an `msb exec` that has to start a stopped sandbox all need the named host environment variable in the environment of the process invoking msb; `msb exec` against a running sandbox does not. Without it msb reports `error: invalid config: secret X: host environment variable X is not set`. Because the shell shim inherits opencode's process environment, a sandbox that has stopped cannot be started by a routed command when the variable is missing there. The variables named in `sandbox.network.secrets` must therefore be exported in the environment that **launches opencode**, not merely present in an interactive shell. Forge logs an explicit warning naming the variable when a configured secret's host variable is unset.

A `file` field takes the value from a file instead, so no host variable is required:

```jsonc
{
  "sandbox": {
    "network": {
      "secrets": [
        { "env": "GH_TOKEN", "file": "./.secrets/gh-token", "hosts": ["api.github.com", "github.com"] }
      ]
    }
  }
}
```

`~` and `~/...` resolve under the home directory, an absolute path is used as is, and a relative path resolves against the opencode config directory that holds `forge-config.jsonc`. Forge reads the file immediately before each `msb create`, `msb start`, and `msb modify` that needs the value, trims surrounding whitespace, and passes the value only in that child process's environment — never on a command line, in the `--secret-conf` file, or in a log line. A missing, unreadable, or empty file skips the secret and logs the variable, the resolved path, and the error. Because `msb exec` start-in-place only sees opencode's own environment, Forge starts a stopped sandbox that has `file` secrets itself with `msb start` first. `file` is rejected for per-loop secrets, whose definitions arrive over the HTTP-reachable plugin RPC.

### Secret options

Each entry accepts these optional fields alongside `env` and `hosts`:

| Field | Default | Meaning |
|---|---:|---|
| `substitution.headers` | `true` | Substitute the real value in request headers, including Basic authentication. |
| `substitution.headerFields` | every header | Restrict header substitution to the named fields, for example `["authorization"]`. Requires `substitution.headers` to be on. |
| `substitution.query` | `false` | Substitute in URL query parameters. |
| `substitution.body` | `false` | Substitute in request bodies. |
| `passthrough` | `[]` | Extra hosts that may receive the unchanged placeholder. Grants neither network access nor the credential. |
| `violationAction` | msb default (`block-and-log`) | What happens when a placeholder is sent to a host that may receive neither the credential nor the placeholder: `block`, `block-and-log`, or `block-and-terminate` (also stops the sandbox). |
| `requireTlsIdentity` | `true` | Set `false` to let the secret be substituted over plain HTTP for its hosts. |
| `file` | host env var | Read the value from this file instead of the host environment variable. `~`/`~/...` resolve under the home directory, an absolute path is used as is, and a relative path resolves against opencode's config directory. Read right before each msb call that needs the value; a missing, unreadable, or empty file skips the secret with a log. Not allowed for per-loop secrets. |
| `vars` | `{}` | Plain guest environment variables set alongside the secret at create time, for values that must accompany the credential but are not secret. Keys must be valid environment variable names and must not repeat the secret's `env`; a key naming another bound secret is skipped with a log, so a var can never replace a credential. Values are passed to the guest as `-e NAME=VALUE` arguments on msb's command line because they are not secret, and they never enter the host msb process environment. Credentials belong in the secret itself, never in `vars`. Applied only while the secret is bound — a skipped secret skips its vars. Adopting an existing sandbox whose env does not match these values logs a warning naming the affected vars and the `msb rm --force <name>` command, because vars are fixed when the sandbox is created. Not allowed for per-loop secrets. |

An unrestricted header list lets an allowed endpoint echo a substituted secret back to the guest, so listing the credential field is recommended. A plain-HTTP LAN service that authenticates with the `Authorization` header only:

```jsonc
{
  "sandbox": {
    "network": {
      "allowLan": true,
      "secrets": [
        {
          "env": "REVIEW_TOKEN",
          "hosts": ["review.lab"],
          "substitution": { "headerFields": ["authorization"] },
          "requireTlsIdentity": false
        }
      ]
    }
  }
}
```

Forge passes the options as part of the `--secret` argument at create time. `requireTlsIdentity: false` and `violationAction` have no flag form, so when any secret sets one of them Forge writes every secret definition — env names, hosts, and options, never a value — to a temporary msb secret config file, passes it with `--secret-conf`, and deletes it as soon as `msb create` returns. The value is still stored only as a reference to the host environment variable.

`passthrough` hosts are not added to the egress allow-list; the secret's `hosts` still are.

Plain HTTP means the real credential crosses the network unencrypted, so set `requireTlsIdentity: false` only for trusted hosts such as a service on your own LAN. msb matches the secret's hosts by name, not by address: a request sent to the raw IP is blocked by the secret policy, so configure and call the service by a DNS name. A LAN host also needs `sandbox.network.allowLan: true` (or an allow rule) to be reachable.

Invalid definitions are skipped and logged with the reason, like other misconfigured secrets: wrong field types, an unknown `violationAction`, `substitution.headerFields` set while `substitution.headers` is `false`, an `env` name containing whitespace, commas, colons, `@`, or brackets, and `hosts`/`headerFields`/`passthrough` entries containing whitespace, commas, `@`, or brackets.

Adopting an existing sandbox (for example after a plugin restart) converges the bound secrets with `msb modify`: `--secret <env>:<options>@<hosts>` refreshes the current value and options of every configured entry, and `--secret-rm <env>` drops entries that are no longer configured. msb restarts the sandbox only when the change needs it — a newly added secret, or a changed substitution or passthrough list — while refreshing a value and changing hosts apply live. Convergence runs once per sandbox adoption per plugin instance, not on every liveness check. A refresh failure blocks adoption without marking the sandbox converged, so a later startup can retry.

`requireTlsIdentity`, `violationAction`, and removing the last `passthrough` host cannot be changed on an existing sandbox, because `msb modify` has no config-file option. When the configured value differs from what the sandbox has bound — including a newly added secret that needs `requireTlsIdentity: false` or a `violationAction` — Forge refuses to adopt the sandbox and the error names the secret. Remove the sandbox with `msb rm --force <sandbox name>` so Forge recreates it with the configured secrets.

One placeholder caveat: a secret introduced by `msb modify` on an already-existing sandbox gets a `$<ENV>` placeholder instead of the `$MSB_<ENV>` form, so a newly added secret is most reliable on a freshly created sandbox.

### Per-loop secrets

A loop can carry its own secret definitions in addition to `sandbox.network.secrets`, which is unchanged. The definitions travel over the plugin RPC: `FORGE_RPC.executePlan` accepts `sandbox.secrets` and an optional `sandbox.secretProvider` for `loop` mode, and `FORGE_RPC.loopRestart` accepts an optional `sandbox: { secrets, secretProvider }` that replaces the loop's stored definitions — an empty `secrets` array clears them, and omitting `sandbox` reuses them. Entries take the same `env`, `hosts`, and optional `substitution`, `passthrough`, `violationAction`, and `requireTlsIdentity` fields as `sandbox.network.secrets`, except `file`: per-loop definitions arrive over the HTTP-reachable plugin RPC, so a client must not be able to make Forge read an arbitrary host file. Only the definitions — names, hosts, and policy, never a value — are stored on the loop row. `hostSandboxSet` does not accept them, so host-session sandboxes cannot carry per-loop secrets yet.

`executePlan` returns an error and launches nothing when secrets are passed for `execute-here` or `new-session`, when the loop is not sandboxed, when a definition is invalid, when an entry sets `file`, when an `env` name repeats, or when the named provider is not registered. `loopRestart` rejects the same definition problems and secrets for a loop that is not sandboxed.

Values never cross the RPC. OpenCode serves every plugin RPC method over HTTP at `POST /api/rpc/:rpcID/:method`, so a method returning secret values would be reachable by any client of the server, including a sandbox with LAN access. Values therefore come from an in-process provider registered in Forge's process-shared store:

```ts
const shared = (globalThis.__opencodeForgeShared ??= {})
const providers = (shared['sandbox-secret-providers.v1'] ??= new Map())
providers.set('my-plugin', async ({ projectId, sandbox, directory, names }) => {
  return { MY_TOKEN: '...' }
})
```

Registration is order-independent: either plugin may load first. The request carries `projectId`, `sandbox` (the loop name), `directory` (the loop's worktree directory), and `names` (the env names Forge needs). The provider returns a name-to-value record and must return a non-empty value for every requested name. When `secretProvider` is omitted, per-loop secrets take their values from OpenCode's process environment exactly like config-file secrets, and an unset variable is skipped and logged.

Forge asks right before each msb call that needs the values: `msb create` (including its `--replace` retry), the `msb modify` secret refresh when an existing sandbox is adopted, and `msb start` for a stopped sandbox. The values are passed only in that child process's environment, never as arguments, never logged, and never stored by Forge. A running, already-converged sandbox causes no provider call, and `msb exec` on a running sandbox needs no value.

A stopped sandbox is normally started in place by `msb exec` using OpenCode's own environment, which lacks provider-supplied and file-supplied values, so for a sandbox with either kind of secret Forge runs `msb start` itself with the values before any command is routed into it. Sandboxes with neither keep the start-in-place behavior.

If the provider is not registered, throws, does not answer within 30 s, returns an invalid result, or omits a value, the sandbox does not start and the error names the provider and the missing variable names; the loop's routed commands fail rather than run without the secret. After an OpenCode restart, a provider that loads after Forge is picked up on the next routed call.

A per-loop definition replaces a config-file definition with the same `env` name. Per-loop secrets never switch a sandbox to restricted egress — only `sandbox.network.allow` and config-file secrets do — and their hosts are added to the allow-list when one is already active. The fixed-at-create fields described above apply unchanged: a restart that changes `requireTlsIdentity` or `violationAction`, or removes the last `passthrough` host, is refused with the `msb rm --force <name>` instruction.

Inside the sandbox the variable holds only the `$MSB_<ENV>` placeholder; msb substitutes the real value at the network boundary for the listed hosts.

Security notes:

- Only pass variables you are willing to expose to the sandbox. Plain variables listed in `network.env` are readable inside the guest.
- The previous per-sandbox plaintext env file under `<dataDir>/sandbox-env/` is **gone**: the real secret value is never written to disk and is stored only on the host. When a secret needs `requireTlsIdentity` or `violationAction`, a temporary file holding only names, hosts, and options exists for the duration of `msb create`.
- Provider-supplied values exist only in the environment of the msb call that needs them: Forge fetches them from the registered provider immediately before `msb create`, `start`, or `modify`, and never writes or logs them.

## Read-Only Project Mount

When enabled, Forge mounts the source project directory read-only at its identical host path. The mount is dropped when it overlaps a read-write mount with conflicting permissions (see below), so it is not guaranteed for every loop.

| Option | Default | Description |
|---|---:|---|
| `sandbox.mountProjectReadonly` | `true` | Enable the read-only source project mount. |

The loop worktree remains writable. The read-only project mount is dropped whenever it overlaps an accepted read-write mount with conflicting permissions: inside the sandbox the outermost mount's read-only flag applies to the whole subtree, so a read-only ancestor would silently make a read-write descendant read-only. Loop worktrees live under `<dataDir>/worktrees/<slug>`, outside the source project, so the worktree itself does not nest under the project mount; the usual conflict is the worktree's git metadata directory — the source repository's `.git`, inside the source project — which is mounted read-write. When the git directory lives outside the source project, the read-only mount can be kept. The worktree and the shared git metadata directory are mounted read-write.

## Git Metadata and Hooks

The worktree's git metadata directory is mounted read-write so git works inside the sandbox (`status`, `log`, `diff`, and commits all resolve against the real repository). Two guards keep that from becoming a path out of the sandbox:

- `<git-common-dir>/hooks` is mounted **read-only**, so a sandboxed agent cannot plant a hook that the user's own git would later execute on the host.
- Every git command Forge itself runs is invoked with `core.hooksPath` disabled, so no repository hook runs on the host — including one reached through a `core.hooksPath` entry in the repo-local config, which cannot be mounted read-only because msb workspaces are directories, not files.

Consequences: tools that install hooks into `.git/hooks` (for example `pre-commit install`, or Husky v4) fail inside the sandbox — hook managers that keep hooks in the working tree and point `core.hooksPath` at them still work. Forge's own scratch-branch commits never run repository hooks.

## Custom Bind Mounts

Configure additional bind mounts with `sandbox.mounts`. Each entry is a host directory mounted at its identical host path — there is no `container` field, because the path is the same on both sides:

```jsonc
{
  "sandbox": {
    "mounts": [
      { "host": "/abs/host/reference" },
      { "host": "/abs/host/cache", "readonly": false }
    ]
  }
}
```

Rules:

- `host` may be absolute or use `~`/`~/...`, which expand to the current user's home directory.
- Mounts default to read-only.
- Invalid entries are skipped and logged.
- Mounts cannot equal or nest inside reserved paths such as the worktree, the project mount, git metadata, or earlier custom mounts.

Security note: read-write custom mounts give the sandbox write access to host paths. Use them only for trusted directories.

## Nested Docker

The sandbox image ships an in-VM Docker Engine, enabled by default. `container/Dockerfile` installs it from Docker's official apt repository — `docker-ce`, `docker-ce-cli`, `containerd.io`, `docker-buildx-plugin`, `docker-compose-plugin` — and the `agent` user is in the `docker` group.

msb runs its own `agentd` as PID 1 and ignores the image's `ENTRYPOINT`/`CMD`, so the daemon cannot start at boot. Instead the image ships `/usr/local/bin/forge-dockerd-start`: idempotent and safe to run concurrently (an `flock` serializes starts), self-elevating via the passwordless sudo rule so `agent` can call it bare, it starts `dockerd` detached with `setsid` and waits up to 60s for readiness, exiting non-zero with the daemon log tail on failure.

`/var/lib/docker` is backed by a real block device, because Docker's `overlayfs` driver cannot run on a virtiofs workspace mount. Forge passes `--mount-named <sandbox>-docker-data:/var/lib/docker:kind=disk,size=<size>`, configurable via `sandbox.resources.dockerDisk` (default `16g`). The disk is sparse, so the default costs no real disk up front.

Named volumes **survive `msb rm`**, so Forge explicitly removes the sandbox's docker data and cache data volumes when it removes the sandbox (including leftover folder sandboxes from a previous run) — otherwise a multi-gigabyte volume would leak per loop.

Verified working inside the sandbox: `docker info` reports server 29.7.2 with `storage=overlayfs`, `docker run --rm hello-world` succeeds, `docker compose version` works, and `docker build` works. The daemon survives across separate `msb exec` calls.

Registry pulls work with the default allow-public egress posture and need no extra configuration. Under an opt-in restriction, pulling from Docker Hub requires allow-listing `registry-1.docker.io`, `auth.docker.io`, `production.cloudfront.docker.com`, and the CloudFront blob host (`*.cloudfront.net`).

The image derives from a plain OCI base, keeps the final `USER agent`, and declares no `ENTRYPOINT`/`CMD`. Docker remains required on the **host** to build the image. The built image is roughly 1.65 GB, up from about 1 GB, because Docker Engine is heavy.

## Tool Caches and Disk Space

Forge creates the sandbox root filesystem with `--root-disk 6g` (sparse, so no real disk is allocated up front), while package-manager caches grow unbounded: real loops accumulated multi-gigabyte pnpm stores, uv wheel caches, and Rust sdist bootstrap caches (puccinialin) until the root filesystem hit 100%. The image therefore pins every tool cache under `/opt/forge/cache` (`XDG_CACHE_HOME`), and Forge mounts that directory as a dedicated sparse block device at create time — the same mechanism as the Docker data disk: `--mount-named <sandbox>-cache-data:/opt/forge/cache:kind=disk,size=<size>`, configurable via `sandbox.resources.cacheDisk` (default `16g`).

`/tmp` lives on the sandbox's root disk, so it shares that filesystem's roughly 6 GB with everything else the sandbox writes: a large image and many installs leave less room there. Forge passes no separate tmpfs flag for it, so `/tmp` costs no guest memory, and large artifacts still belong on the cache disk (`/tmp/opencode` is also bind-mounted from the host for scratch files that should survive a sandbox restart). Sandboxes created before this sizing keep their original root disk; `msb modify <sandbox> --root-disk <size>` grows it in place.

msb formats a fresh named disk as root-owned `0755` while `msb exec` runs as `agent`, so Forge makes the mount root `agent`-owned and world-writable (`chown agent:agent` plus `chmod 0777`, non-recursive) in a single exec before the sandbox is registered. World-writable matches the image's build-time posture for `/opt/forge`, which the runtime mount would otherwise shadow, and keeps the tree usable when a command is run under `sudo`. The step is memoized per sandbox and re-applied on adoption, so a sandbox whose preparation failed — or one created by an older Forge build — is healed on the next start instead of being adopted with an unwritable cache.

Every bind mount also carries a guest-write quota: msb gives a mount a 4 GiB budget by default, which large build output (for example a Rust `target` directory) exhausts long before the host disk is full, and guest `df` reports that budget rather than the host filesystem's free space. Forge therefore passes `quota=100g` on writable workspace mounts (`-v <host>:<guest>:quota=100g`), so a workspace build has room while the host disk still bounds it; read-only mounts keep the plain `:ro` suffix. msb has no way to change a mount on an existing sandbox, so sandboxes created by an earlier Forge build keep their 4 GiB quota — recreate them (`msb rm <sandbox>`) to pick up the larger one.

Caches that do not honor `XDG_CACHE_HOME` are routed into that directory by image environment variables:

| Cache | Variable |
|---|---|
| pnpm content store (pnpm 11 / pnpm 10) | `PNPM_CONFIG_STORE_DIR` / `npm_config_store_dir` = `/opt/forge/cache/pnpm/store` |
| npm cache | `npm_config_cache=/opt/forge/cache/npm` |
| uv-managed Pythons | `UV_PYTHON_INSTALL_DIR=/opt/forge/cache/uv-python` |
| uv-installed tools | `UV_TOOL_DIR=/opt/forge/cache/uv-tools` |
| uv tool executables | `UV_TOOL_BIN_DIR=/opt/forge/cache/uv-bin` (on `PATH`) |
| cargo registry and git caches | `CARGO_HOME=/opt/forge/cache/cargo` (the Rust toolchain itself ships in the image at `RUSTUP_HOME=/opt/forge/.rustup`) |
| Go modules | `GOPATH=/opt/forge/cache/go` |

CLIs installed globally at image-build time (`playwright-core`, `rea-agents`) are a deliberate exception: they are installed with an explicit `--store-dir` under `/opt/forge/.local/share/pnpm/store`. pnpm does not copy a global package into `PNPM_HOME` — the global `node_modules` entry is a symlink chain into the store — so a global built against the cache-disk store would resolve to a dangling symlink the moment the disk is mounted over that path, and the CLI would fail with `Cannot find module`. The build-time store therefore stays on a path no mount shadows, while the environment keeps agent installs on the cache disk.

uv, pip, puccinialin, and pnpm's own cache resolve under `XDG_CACHE_HOME` unchanged. Playwright is deliberately pinned off it with `PLAYWRIGHT_BROWSERS_PATH=/opt/forge/.local/share/ms-playwright`: the image ships Chromium there at build time, and a browser under the cache disk would be hidden by the mount. The Rust toolchain is pinned off it the same way, at `RUSTUP_HOME=/opt/forge/.rustup`, because the image ships it at build time; only `CARGO_HOME` stays on the cache disk so cargo's registry and git caches land there. The uv-managed interpreters deliberately sit at `uv-python`, *outside* uv's own cache directory (`$XDG_CACHE_HOME/uv`), because `uv cache clean` clears that directory entirely and would otherwise delete interpreters that project virtualenvs link against. Because the store sits on a different filesystem than the mounted project, pnpm copies packages into `node_modules` instead of hard-linking — the same trade the container-internal store already made against the virtiofs project mount.

The image ships `forge-cache-prune`, safe to run as `agent` whenever the sandbox is idle. It clears re-downloadable caches — the pnpm store, npm and uv caches, `cargo/registry`, `cargo/git`, `go/pkg/mod`, and any unrecognized entry (including a loop's `codegraph` index, which Forge rebuilds at the next snapshot) — while preserving installed toolchains: the uv-managed Pythons, uv tool environments and executable links (`uv-tools` and `uv-bin`), and the `cargo/bin` and `go/bin` binaries. It then runs `apt-get clean` and `fstrim`, so the freed space is returned to the host's sparse disk image rather than only to the guest. The sandbox context note tells agents about it, so a full cache disk is reclaimed by running it instead of hand-hunting `du`.

The cache volume keeps its contents across msb's `--replace` recovery (the retry Forge uses when `msb create` reports an already-existing orphaned sandbox), because the named volume is reused. It does not survive the remove-and-recreate path a LAN-access change takes, which deletes the sandbox's named Docker and cache volumes. Sandboxes created before this feature keep their caches on the root filesystem; as a stopgap their root disk can be grown in place (`msb modify <sandbox> --root-disk <size>`, grow-only), but the cache disk itself requires recreating the sandbox (`msb rm <sandbox>`). Changing `sandbox.resources.cacheDisk` does not resize an existing sandbox — see [Resource Defaults](#resource-defaults).

## Sandbox Lifecycle

msb sandboxes are reusable: `msb exec` resolves a stopped or crashed sandbox by starting it in place, so a stop is never a correctness problem — only a restart. A stop is a full VM reboot that destroys in-memory state while on-disk state persists. Forge adopts an existing running or stopped sandbox without recreating it (reusing the same `forge-<worktree>` name), and relies on msb's start-in-place resolution instead of holding a separate keep-alive exec open.

Host-session sandboxes follow the project's sessions rather than one selected session. While `sandbox.hostSessions` is on — or any session's explicit preference is on — the project-root sandbox is started in the background when the plugin loads; otherwise the first host-session sandbox is created when a session is toggled on. A session created after a `Toggle sandbox` choice starts with that choice, and an existing session without its own or a parent's preference follows `sandbox.hostSessions`. A folder sandbox is created when a session in that folder first routes a call and adopted if it already exists; folder sandboxes left over from a previous run are removed when the plugin starts and recreated on first use. Folder sandboxes are created with msb's native idle timeout of 30 minutes, so a folder sandbox that sees no activity stops itself; a running command counts as activity, so it is never stopped mid-command. The next call in that folder starts it again in place: files and installed packages are kept, running processes (including the Docker daemon and its containers) are not. The project-root sandbox has no idle timeout. Every host-session sandbox of the project is stopped when `sandbox.hostSessions` is off and no session's explicit preference wants it, and when OpenCode exits. A folder sandbox whose directory is deleted is stopped and forgotten on the next reconcile tick.

All host-session sandboxes of a project share its one desired state: the stored project default (applied to sessions created afterward), the per-session `Toggle sandbox` preferences, and the `Sandbox settings` overrides. Startup failure is fail-closed: when the root sandbox cannot start, routed calls in the sessions that want it are refused (with an error asking for a toggle off/on retry, or a toggle off to run the session on the host), never falling back to the host, and opted-out sessions are unaffected. A folder sandbox that fails to start stops only itself and fails that session's routed calls, leaving the root sandbox and the project-wide state untouched.

## Large Command Output

Shell output truncation is handled by opencode's native shell tool: when output exceeds the tool limit, the full output is spilled to opencode's tool-output directory on the host (readable from loop sessions, see below). The worktree `.forge/` scratch directory is added to git exclude so forge-written files are not committed.

## Tool-Output Access

opencode spills large tool outputs to its truncation directory (`<opencode-data>/tool-output`, e.g. `~/.local/share/opencode/tool-output`) and references the saved file by absolute host path. Forge makes those overflow files readable from loop and review sessions in two complementary ways:

- **Sandbox tools** (`bash`, `glob`, `grep`): the directory is bind-mounted **read-only at the identical sandbox path**, so the same absolute path opencode reports resolves inside the sandbox. The mount is added automatically when the directory exists; it is skipped when missing or already covered by the workspace mount.
- **Host file tools** (`read`): the same mount is what the [file-tool boundary](#file-tool-boundary) checks, so `read` of an overflow file succeeds, and loop permission rulesets never ask about external directories.

opencode's temp directory (`<os-tmp>/opencode` — the path opencode's bash tool advertises to agents as pre-approved scratch space) is handled the same way, but bind-mounted **read-write** at the identical sandbox path, so scratch files an agent writes at that path, from the shell or with `write`, resolve identically on the host and inside the sandbox. It is opencode's own directory — Forge provides no separate scratch directory, and agents can use the advertised OS temp path without issue.

The skill directories opencode actually loaded are bind-mounted **read-only** at their identical sandbox paths. The skill tool runs on the host and reports a skill's base directory and companion files as host paths, so without these mounts every `read` of a companion file hits the [file-tool boundary](#file-tool-boundary). Forge asks opencode's skill list for each skill's `SKILL.md` path when it creates or first adopts a sandbox, so per-machine locations (`OPENCODE_CONFIG_DIR`, `~/.claude/skills`, `~/.agents/skills`, configured `skills` paths) all work. A directory named `skills` or `skill` that holds a skill is mounted once as a whole; any other skill directory is mounted on its own, while a symlinked skill whose real path lies outside its skills directory is skipped. When the skill list is unavailable, Forge reuses the directories it resolved earlier for that project, or falls back to `<config>/opencode/skills`.

## File-Tool Boundary

In a sandboxed session (a sandbox loop's lead, minions, and reviewer, or a host session whose sandbox preference is on), the sandbox mounts are the boundary for every tool, including the file tools that run on the host. Before `read`, `write`, `edit`, or `patch` runs, Forge resolves each target path (relative paths against the workspace, `~` against the home directory, symlinks followed to their real location) and:

- refuses it when it lies outside every sandbox mount, so a symlink in the worktree pointing at `~/.ssh` is refused like the direct path;
- refuses `write`, `edit`, and `patch` when the path lies in a read-only mount;
- fails closed, like the shell, when the session's sandbox cannot be resolved or restored.

Because the mounts are the boundary, loop and review permission rulesets contain no `external_directory` rules: external directories fall under the blanket allow, so an unattended loop never waits on an approval. A loop with the sandbox disabled (`sandbox.enabled: false`) has no boundary and full host file access.

## External Directory Access

`loop.allowExternalDirectories` entries become **read-only** bind mounts at their identical host paths, added automatically, so in-container `bash`/`glob`/`grep` and the host file tools see the same tree. Entries may be absolute or use `~`/`~/...`, which expand to the current user's home directory. Entries that do not exist on the host are skipped with a log line.

The mount is read-only because the setting exists to grant read access. To make an external directory writable, add it to `sandbox.mounts` with `"readonly": false`; explicit `sandbox.mounts` entries are resolved first, so they win for any path listed in both.

## Resource Defaults

| Option | Default | msb flag |
|---|---:|---|
| `sandbox.resources.memory` | `"8g"` | `msb create -m` |
| `sandbox.resources.cpus` | `"4"` | `msb create -c` (integer-only) |
| `sandbox.resources.dockerDisk` | `"16g"` | `msb create --mount-named <sandbox>-docker-data:/var/lib/docker:kind=disk,size=<size>` |
| `sandbox.resources.cacheDisk` | `"16g"` | `msb create --mount-named <sandbox>-cache-data:/opt/forge/cache:kind=disk,size=<size>` |

The TUI execution dialog can override these for a single loop when launching in Loop mode, and can turn the sandbox off for that loop. The overrides are persisted on the loop row and read back whenever its sandbox is (re)created, so a restarted loop keeps its resources and a loop launched with the sandbox off stays off. They apply when the loop's sandbox is created, and a per-loop setting can turn the sandbox off, never on when the server has `sandbox.enabled: false`. See [TUI → Loop Settings](tui.md#loop-settings).

The `Sandbox settings` dialog overrides `cpus` and `memory` (and LAN access) for every host-session sandbox of the project, so they affect every session using them. The overrides are stored with the project's host-sandbox desired state, so they survive restarts. Unlike a loop's, they are also applied to host sandboxes that already exist: a CPU or memory change runs `msb modify <sandbox> --cpus <n> --memory <size> --restart`. msb cannot resize a running microVM live, so each running sandbox restarts. Its root filesystem and the Docker and cache disks are kept; running processes, including the Docker daemon and its containers, are not. See [TUI → Host Sandbox](tui.md#host-sandbox). A failed resize of the root sandbox is handled like a failed start: it is removed and the sessions that want it are blocked until a session is toggled off and on again; a failed resize of a folder sandbox stops that sandbox only.

A sandboxed session's context note states the sandbox's CPUs, memory, and LAN access. Forge stores it as the session's `forge-sandbox` OpenCode instruction entry rather than editing the system prompt, so a change is appended to the history and the cached prompt prefix is kept. After the sandbox a session was using restarts (a resize) or is recreated (a LAN change, or turned off and on between two requests), the next update says so and names what was lost, so the agent restarts services or reinstalls tooling instead of assuming they are still there.

Both the container and host notes also say the project directory is shared between the host and the container, so dependency directories and native build output created in the other environment may be built for the wrong OS or architecture and must be deleted and rebuilt rather than only reinstalled. The note sent when the sandbox is turned on or off leads, right after the environment change line, with an explicit line naming the switch and telling the agent to delete and reinstall dependency directories such as `node_modules`, so the warning is not missed in the body of the note. The previous note is read back from the session, so the switch is still announced after the plugin or server restarts. When a session's sandbox preference is turned off, its requests keep the host note — leading with the container-to-host change, probed once — on every request until it is turned back on, so the agent is not left reading container output as if it described the host.

`memory` and `cpus` are exactly what the guest gets. There is no autoscaling: nothing observes memory pressure, so a build needing more than `memory` is OOM-killed rather than given more. Size `memory` for the peak of the heaviest command the sandbox will run.

msb's `--max-memory`/`--max-cpus` ceilings are deliberately not exposed. They only reserve hotplug capacity that must be claimed explicitly with `msb modify --memory <size>` from the **host**; agents run inside the sandbox and cannot call `msb`, so a ceiling never rescues a failing in-sandbox build.

Forge reuses existing running or stopped sandboxes rather than recreating them. Changing these config values does not resize an existing loop sandbox; remove it (`msb rm <sandbox>`) so the next run creates it with the new values, or resize it in place with `msb modify`. The host sandbox converges to its overrides over config the next time it is validated after a restart.
