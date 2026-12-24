# Modules Reference

A source-backed reference for every module in the `src/` directory. Each section lists its purpose, key files, public exports, and relationships.

See also: [Architecture](architecture.md), [Loop System](loop-system.md), [API Reference](api/README.md).

## Source Tree Overview

```
src/
├── index.ts                 # Server plugin entry point (V2 setup)
├── tui.tsx                  # TUI plugin entry point (V2 setup)
├── config.ts                # Agent/command configuration handler
├── setup.ts                 # Config loading, skill installation
├── types.ts                 # Core type definitions (PluginConfig, etc.)
├── version.ts               # VERSION constant generated from package.json
│
├── agents/                  # AI agent definitions
├── client/                  # ForgeClient port + V2 host adapter
├── host/                    # Host-neutral core + V2 composition adapter
├── hooks/                   # Plugin event/lifecycle hooks
├── loop/                    # Core loop state machine & runtime
├── services/                # Business logic services
├── sandbox/                 # msb sandbox management
├── storage/                 # SQLite persistence layer
├── tools/                   # Plugin tools callable by AI agents
├── tui/                     # TUI-specific components
├── utils/                   # Shared utility modules (~40 files)
└── workspace/               # Git worktree / workspace management
```

---

## Entry Points

### `src/index.ts` — Server Plugin Entry

The server plugin entry. The default export is the OpenCode 2.x module (`id` + `setup`) built with `define`.

**Public API** (`src/index.ts`):

| Export | Type | Description |
|--------|------|-------------|
| `setupForgeV2(ctx)` | Function | OpenCode 2.x `setup` entry, exported for the module and tests |
| `createParentSessionLookup(options)` | Function | Resolves parent sessions across worktrees |
| `createSessionDirectoryLookup(options)` | Function | Resolves session directory across worktrees |
| `PluginConfig` | Interface | Complete plugin configuration |
| `CompactionConfig` | Interface | Session compaction settings |
| `VERSION` | Constant | Plugin version string |

Source: [src/index.ts](../src/index.ts)

### `src/tui.tsx` — TUI Plugin Entry

The TUI plugin entry, providing the sidebar widget and dialog system. It talks to the server plugin through the V2 plugin RPC port.

- Exports `{ id: 'oc-forge', setup: setupForgeTuiV2 }`
- Registers commands: `Execute plan`, `Open dashboard`, `Build sandbox template`, `Toggle sandbox`, and `Sandbox settings`
- Provides the loop sidebar, loop-session following, and the missing-build-context toast
- `src/tui/dashboard/` holds the dashboard: `store.ts` keeps all state, performs every `FORGE_RPC` fetch, and tracks staleness because pages remount on navigation; `view-model.ts` and `machine-diagram.ts` hold pure computations; `pages.tsx` renders the `forge-dashboard` and `forge-dashboard-loop` pages. Every value comes from `FORGE_RPC`; nothing is read from a local database.

Source: [src/tui.tsx](../src/tui.tsx), [src/tui/v2.tsx](../src/tui/v2.tsx)

---

## `host/` — Core and V2 Composition

Host-neutral core plus the thin adapter that maps the OpenCode V2 plugin context onto it.

### Files

| File | Purpose |
|------|---------|
| `forge-core.ts` | `createForgeCore()` — shared services, handlers, tools, cleanup, sandbox resolution, lookups |
| `v2.ts` | `setupForgeV2(ctx)` — V2 setup: client, registrations, event pump, cleanup |
| `v2-events.ts` | Normalizes V2 events into Forge's event shape; busy, idle, and retry derive only from `session.execution.*` and `session.retry.scheduled` |
| `forge-rpc.ts` | `FORGE_RPC` contract: the TUI methods (`executePlan`, `loopDefaults`, `autoApproveState`/`autoApproveSet`, `loops`, `loopSidebar`, `sessionPlan`, `loopRestart`, `loopPause`/`loopResume`/`loopCancel`, `hostSandboxState`/`hostSandboxSet`, `worktrees`, `dashboardSummary`, `loopDetail`, `projectFindings`, `amendmentDiff`, `planDelete`, `version`); `loopPause`/`loopResume`/`loopCancel` are served by `src/services/tui-rpc-service.ts` through the execution service, and `version` reports the plugin version plus a `capabilities` list (currently `loopPause`, `loopCancel`, `modelFallback`) so callers can detect pause, cancel, and in-session model fallback support; `executePlan` takes the optional `branch` and `baseRef` (validated before any side effect) and reports the loop's `branch` in its result, and an optional `requestKey` makes a launch idempotent (the same key returns the existing loop's row as `deduped: true` with its `status` before plan resolution or any side effect, while a fresh launch returns `status: 'running'`), and `loops` reports each loop's `branch`, whether its first prompt was sent (`firstPromptSent`), and its optional `requestKey`; `sessionPlan` accepts an optional `projectId`; it also declares the `toast`/`sessionDelete`/`loopsChanged`/`plansChanged`/`autoApproveChanged`/`hostSandboxChanged` events the V2 server emits and the V2 TUI consumes |
| `forge-rpc-dashboard.ts` | Dashboard RPC method schemas, null-free DTOs, and result readers |
| `v2-hooks.ts` | Registers the core handlers through V2's hook API |
| `v2-tools.ts` | Registers the shared Forge tools on V2 |
| `v2-shell.ts` | `runHostShell()` — runs a command through the location's registered OpenCode `shell` tool and returns its exit code and full output |
| `v2-config.ts` | Resolves and registers agents and commands on V2 |

### Public API

```typescript
createForgeCore(config: PluginConfig, host: ForgeHostInput): Promise<ForgeCore>
buildArchitectReminder(): string
createParentSessionLookup(options): ...
createSessionDirectoryLookup(options): ...
setupForgeV2(ctx: Plugin.Context): Promise<() => Promise<void>>
```

Source: [src/host/forge-core.ts](../src/host/forge-core.ts), [src/host/v2.ts](../src/host/v2.ts)

---

## `client/` — ForgeClient Port and Adapter

The port every Forge service depends on, plus the V2 adapter.

### Files

| File | Purpose |
|------|---------|
| `port.ts` | `ForgeClient` interface |
| `v2-adapter.ts` | Adapter over the V2 plugin context |
| `v2-workspaces.ts` | V2 worktree/location workspace implementation |
| `errors.ts` | Shared error classification and `unavailableError()` |

Source: [src/client/port.ts](../src/client/port.ts)

---

## `agents/` — AI Agent Definitions

Defines roles and system prompts for each AI agent used in the forge pipeline.

### Files

| File | Purpose |
|------|---------|
| `index.ts` | `buildAgents()` factory, barrel exports |
| `types.ts` | `AgentRole`, `AgentDefinition`, `AgentConfig` types |
| `code.ts` | Code, code-loop (post-action default), and lead-loop agents |
| `architect.ts` | Read-only planning/design agent |
| `auditor.ts` | Code review agent and whole-branch reviewer (`auditor-loop`) |
| `minion.ts` | Scoped implementation subagent |

### Public API

```typescript
buildAgents(): Record<AgentRole, AgentDefinition>

type AgentRole = 'code' | 'code-loop' | 'lead-loop' | 'architect' | 'auditor' | 'auditor-loop' | 'minion'
```

Source: [src/agents/index.ts](../src/agents/index.ts)

---

## `hooks/` — Plugin Event Hooks

Translates OpenCode events into loop actions and manages lifecycle side-effects.

### Files

| File | Purpose |
|------|---------|
| `index.ts` | Barrel exports |
| `session.ts` | Session lifecycle (message, compacting) |
| `loop.ts` | LoopEventHandler adapter (events → Loop runtime) |
| `host-side-effects.ts` | Termination side-effects (teardown, toast, log) |
| `watchdog.ts` | Stall detection and recovery |
| `plan-approval.ts` | Plan approval dedup/event gating + tool execute before/after hooks |
| `plan-capture.ts` | Marked-plan capture from streaming assistant message parts |
| `forge-session-attach.ts` | Auto-attach loops on `session.created` and `chat.message` events |
| `loop-permission.ts` | Patches child session permission rulesets on `session.created` for active-loop sessions; drops the lead's `edit`/`write` denies for a coding lead's children while keeping other denies |
| `sandbox-tools.ts` | Sandbox tool before/after redirection hooks |
| `sandbox-message.ts` | Adds the container note to every sandboxed request and, once a session's sandbox preference is turned off, the host note to every request until it is turned back on |
| `tool-hook-types.ts` | Shared tool before/after hook types |

### Public API (barrel exports from `hooks/index.ts`)

```typescript
createSessionHooks(): SessionHooks          // Session lifecycle hooks (session.ts)
createLoopEventHandler(): LoopEventHandler  // Loop event handling adapter (loop.ts)
createToolExecuteBeforeHook()              // Pre-tool execution hook (plan-approval.ts)
createToolExecuteAfterHook()               // Post-tool execution hook (plan-approval.ts)
createPlanApprovalEventHook()              // Plan approval event hook (plan-approval.ts)
```

Additional hooks available via direct imports (not re-exported by the barrel):
- `createSandboxToolBeforeHook()` / `createSandboxToolAfterHook()` — sandbox tool redirection (`sandbox-tools.ts`)
- `createSandboxMessageHook()` — container note injection (`sandbox-message.ts`)
- `createForgeSessionAttachHook()` / `createForgeSessionMessageAttachHook()` — auto-attach loops on session events (`forge-session-attach.ts`)
- `createLoopPermissionPatcher()` — patch subagent permissions on `session.created` (`loop-permission.ts`)
- `createPlanCaptureEventHook()` — plan marker extraction from streaming parts (`plan-capture.ts`)

Source: [src/hooks/index.ts](../src/hooks/index.ts)

---

## `loop/` — Core Loop State Machine

The heart of Forge. Implements autonomous iterative development with phases: `coding` (a fresh lead session per section or fix round), `auditing` (one fresh read-only whole-branch review), and `post_action`.

### Files

| File | Purpose |
|------|---------|
| `index.ts` | Public API barrel (all re-exports) |
| `runtime.ts` | `createLoop()` factory, `Loop` interface, fresh session creation per section, fix round, and review, child-session cleanup before aborting the loop session, check-claim validation on coder handoff, and `continueAfterCodeGraphSnapshot`: code-graph snapshots run outside the state lock and the transition resumes under it only when the loop is still at the planned state |
| `service.ts` | DB-backed `LoopService` (`createLoopService`) |
| `state.ts` | Discriminated union `LoopState` (3 phases: `coding`, `auditing`, `post_action`), row↔state converters, `REVIEW_SCOPE = 'plan'` |
| `transitions.ts` | Pure `nextTransition()` table — no side effects; includes `'post-action-complete'` event and `handlePostActionEvent` |
| `termination.ts` | `TerminationReason` union, `terminationStatusFor()` |
| `handoff.ts` | Per-role handoff schemas (`coderHandoffSchema`, `auditorHandoffSchema`, `postActionCompleteSchema`), record types, renderers (`formatCoderHandoff`, `formatSectionSummary`, `formatReviewResult`, `formatPostActionReport`, `formatPostActionSummary`), `parseHandoffWriteInput()`, `handoffSchemaForRole()`, `handoffRoleForPhase()`, `handoffCompletionKey()` |
| `prompts.ts` | Prompt builders: `buildLeadPrompt()` (section, whole-plan, or fix round), `buildReviewPrompt()`, `buildPostActionPrompt()`, `buildHandoffNudgePrompt()`, `buildLoopResumePrompt()`, `buildBackgroundStallPrompt()`, `buildModelSwitchPrompt()`, `buildAttemptHistoryBlock()` |
| `checks.ts` | `normalizeCheck()`, `toWorktreeCwd()`, `extractRequiredCheckCommands()`, `validateCheckClaims()`, and `runLoopCheck()` — runs `loop-check` commands through the OpenCode `shell` tool, records exit code and worktree state in `loop_checks`, appends the full output to `.forge/checks/<sessionId>.md`, and validates coder handoff claims |
| `finding-recurrence.ts` | Recurrence keys and `RECURRENCE_ESCALATION_THRESHOLD`, shared by prompt escalation and review-round recurrence tracking |
| `post-action-config.ts` | `ResolvedPostActionConfig` interface and `resolvePostActionConfig()` resolver |
| `idle-gate.ts` | Session busy detection and timeout tracking |
| `in-flight-guard.ts` | Single-flight guard for concurrent loop start attempts |
| `start-owner.ts` | Start ownership: `currentStartOwner()` returns `<hostname>:<pid>:<process-shared random token>`; `markStartInFlight()`/`clearStartInFlight()`/`isStartInFlight()` track in-flight starts in process-shared state keyed by `projectLoopKey`; `START_INTERRUPTED_BACKSTOP_MS` and `isInterruptedStart()` decide when a `running` loop that never sent its first prompt is `interrupted` (the owner process is gone, this process's own token has no in-flight start, or the backstop elapsed; a legacy NULL `start_owner` never matches) |
| `code-graph.ts` | Sole owner of `codegraph` execution in loop sandboxes: `resolveLoopCodeGraphTarget()`, `createCodeGraphSnapshotter()` (installation probe, the `.codegraph` cache link, exactly one runner exec per snapshot, report formatting with tests that import each file directly and, at review checkpoints, the callers of changed symbols plus the code still referencing removed or renamed symbols; no `codegraph` CLI call), report paths under `.forge/codegraph/` with the in-sandbox report write (the host never writes into the agent-writable worktree), and the `## Code graph` prompt block, which points at the report and, at review checkpoints, also inlines the changed files, the tests that import them, the callers of changed symbols, and the references to removed or renamed symbols |
| `code-graph-runner.ts` | The in-sandbox half of a snapshot: `runCodeGraphSnapshot()` runs under codegraph's bundled Node against the pinned codegraph library (creates a missing index, syncs an existing one and rebuilds it when the sync fails, holding codegraph's `rebuild.pid` while it creates or rebuilds; reports `locked` and leaves the index alone when another live process holds it; exits with a `deadline` result at `deadlineMs`; then per-file symbols and dependents, the `affected`-style reverse-import walk to test files) and must stay self-contained because `buildCodeGraphRunnerScript()` serializes it with `toString()`; `parseCodeGraphRunnerResult()` validates the typed JSON result on the host |
| `restartability.ts` | `getRestartability()` — decides whether a non-completed loop can restart, blocked, or requires force |
| `token-usage.ts` | Extract and normalize per-message usage from session output |
| `name-uniqueness.ts` | Reserve a unique loop identity before any side effects, refusing a name whose `forge/<slug>` branch already exists |
| `session-output.ts` | Fetch session output for loop display |

### Key Types

```typescript
type Phase = 'coding' | 'auditing' | 'post_action'

type LoopState =
  | CodingState
  | AuditingState
  | PostActionState

type TerminationReason =
  | { kind: 'completed' }
  | { kind: 'cancelled' }
  | { kind: 'user_aborted' }
  | { kind: 'shutdown' }
  | { kind: 'max_iterations' }
  | { kind: 'stall_timeout' }
  | { kind: 'missing_worktree_dir' }
  | { kind: 'session_creation_failed' }
  | { kind: 'handoff_missing' }
  | { kind: 'restart_prompt_failed' }
  | { kind: 'worktree_failed'; message: string }
  | { kind: 'error_max_retries'; message: string }
  | { kind: 'provider_limit'; message: string }
  | { kind: 'start_interrupted' }
  | { kind: 'first_prompt_failed'; message: string }
```

### Public API

```typescript
// Runtime
createLoop(deps: LoopRuntimeDeps): Loop
isWorkspaceNotFoundError(error): boolean

// State
loopRowToState(row, largeFields?): LoopState
loopStateToRow(state, projectId): LoopRow
MAX_RETRIES: number

// Transitions
nextTransition(state, event): Transition

// Prompts
buildLeadPrompt(ctx, state, notice?): string
buildReviewPrompt(ctx, state): string
buildPostActionPrompt(ctx, state, opts): string
buildHandoffNudgePrompt(role): string
buildLoopResumePrompt(role): string
buildBackgroundStallPrompt(role, jobs, elapsedMs): string
buildModelSwitchPrompt(phasePrompt): string

// Termination
terminationStatusFor(reason: TerminationReason): TerminationStatus
terminationReasonToString(reason): string
parseTerminationReasonString(str): TerminationReason

// Handoff (imported directly from ./handoff; not re-exported by the barrel)
coderHandoffSchema, auditorHandoffSchema, postActionCompleteSchema: z.ZodType
CoderHandoffPayload, AuditorHandoffPayload, PostActionCompletePayload: types
LoopHandoffRole, LoopHandoffPhase, LoopHandoffStatus, LoopHandoffRecord: types
parseHandoffWriteInput(role, base, raw): ParsedHandoffWriteInput
handoffSchemaForRole(role: LoopHandoffRole): z.ZodType
handoffRoleForPhase(phase: string): LoopHandoffRole | null
formatCoderHandoff(payload): string
formatSectionSummary(payload): { done, deviations, followUps }
formatReviewResult(payload, verdict): string
formatPostActionReport(payload): string
formatPostActionSummary(payload): string
handoffCompletionKey(record): string

// Idle gate
sessionsAwaitingBusy: Map<string, ...>
AWAITING_BUSY_TIMEOUT_MS: number
markPromptSent(sessionId, loopName): void
clearPromptPending(sessionId): void
isAwaitingBusy(sessionId): boolean
isAwaitingBusyExpired(sessionId): boolean

// Name uniqueness
generateUniqueName(baseName: string, existingNames: readonly string[], isTaken?: (name: string) => boolean): string

// Session output
fetchSessionOutput(client, sessionId, directory, logger?, options?): LoopSessionOutput | null
```

All external consumers import through the barrel: `src/loop/index.ts`

Source: [src/loop/index.ts](../src/loop/index.ts)

---

## `services/` — Business Logic Services

Higher-level orchestration services coordinating between hooks, loop runtime, and storage.

### Files

| File | Purpose |
|------|---------|
| `execution.ts` | Unified command bus for plan execution (`createForgeExecutionService()`); validates and threads the caller-chosen `branch`/`baseRef` through start, restart, and workspace recovery |
| `session-loop-resolver.ts` | Resolve which loop owns a given session |
| `unified-sandbox-resolver.ts` | Loop-first sandbox resolution shared by the shell wrapper and tool hooks |
| `deterministic-decomposer.ts` | Slice a plan into milestones (`section_plans` rows) deterministically — called once at loop start by `execution.ts`, not a runtime loop phase |
| `section-bootstrap.ts` | Build the initial milestone rows for a loop |
| `plan-capture.ts` | The single write path into a session-scoped `plans` row (`writeSessionPlanContent`), marked-plan capture from messages, and `resolveSessionPlanOfRecord` — the one implementation of "stored plan wins, chat capture is the fallback" |
| `tui-rpc-service.ts` | Server-side TUI RPC service: loop list/sidebar, session plan, loop restart (rejected when the loop was restarted after the dialog read it, checked under the shared loop lock), loop pause/resume, host-sandbox desired/applied state, and the worktree list |
| `dashboard-service.ts` | Bulk per-project read model for the dashboard (`dashboardSummary`, loop detail, project findings, amendment diff, plan delete) |
| `worktree-log.ts` | Log worktree completions |

### Key Interfaces

```typescript
type ForgeExecutionSurface = 'tool' | 'approval-hook' | 'api' | 'tui'

interface ForgeExecutionRequestContext {
  surface: ForgeExecutionSurface
  projectId: string
  directory: string
  sourceSessionId?: string
  requestId?: string
}

type PlanSource =
  | { kind: 'inline'; planText: string }
  | { kind: 'stored'; sessionId: string }
  | { kind: 'loop-state'; loopName: string }
```

Source: [src/services/execution.ts](../src/services/execution.ts)

---

## `sandbox/` — msb Sandboxing

Drives the `msb` CLI to provision isolated sandboxes for loop execution.

### Files

| File | Purpose |
|------|---------|
| `msb.ts` | `SandboxRuntime` facade over the `msb` CLI (create/exec/remove/list, availability probe) |
| `process.ts` | Child-process runner (`runCommand`) shared by the sandbox helpers |
| `template.ts` | Image build/save/load helper (`docker build`/`docker save`/`msb load`) |
| `config-warnings.ts` | Warnings for legacy Docker-era sandbox config keys |
| `manager.ts` | `SandboxManager` lifecycle management (start/stop/ensureRunning/isLive, orphan cleanup) |
| `reconcile.ts` | Sandbox reconciliation with loop states |
| `context.ts` | `SandboxContext`, `isSandboxEnabled()` |
| `path.ts` | Sandbox path utilities |
| `exec-fs.ts` | Filesystem operations through `msb exec` |
| `shell-shim.ts` | Generated shim routing the native `shell` tool through `msb exec` |
| `session-controller.ts` | Per-folder host-session sandbox keys, restore/routing, and per-session preference reconciliation |
| `loop-settings.ts` | Per-loop sandbox overrides: validation, workspace `extra` carrier, and the effective-resource resolver shared by creation and the TUI |
| `secrets.ts` | Sandbox secret definition validation and the in-process secret value provider registry |
| `env-probe.ts` | Bounded environment probe for the container note |

### SandboxRuntime Interface

```typescript
interface SandboxRuntime {
  checkAvailable(): Promise<MsbAvailability>
  checkTemplate(ref: string): Promise<MsbTemplateStatus>
  loadTemplate(tarPath: string, ref: string): Promise<void>
  createSandbox(name: string, workspaces: SandboxWorkspace[], opts: CreateSandboxOpts): Promise<void>
  removeSandbox(name: string): Promise<void>
  exec(name: string, command: string, opts?: SandboxExecOpts): Promise<CommandResult>
  getSandboxState(name: string): Promise<SandboxState>
  sandboxContainerName(worktreeName: string): string
  listSandboxesByPrefix(prefix: string): Promise<string[]>
  refreshSandboxSecrets(name: string, secrets: SandboxSecretConfig[]): Promise<boolean>
  readSandboxSettings(name: string): Promise<SandboxRuntimeSettings | null>
  resizeSandbox(name: string, resources: Pick<SandboxResources, 'cpus' | 'memory'>): Promise<void>
}
```

`checkTemplate` resolves `'present'` when `msb images` lists the reference, `'missing'` when the query succeeds without it, and `'failed'` with the `msb images` stderr (falling back to stdout, then the exit code) on a non-zero exit. A query that throws or exceeds the command timeout resolves `'unknown'` with a detail instead, because no answer is not evidence that the template is absent.

### SandboxManager Interface

```typescript
interface SandboxManager {
  runtime: SandboxRuntime
  start(worktreeName: string, projectDir: string, startedAt?: string, overrides?: SandboxOverrides): Promise<{ containerName: string }>
  stop(worktreeName: string): Promise<void>
  getActive(worktreeName: string): ActiveSandbox | null
  isActive(worktreeName: string): boolean
  isLive(worktreeName: string): Promise<boolean>
  cleanupOrphans(preserveWorktrees?: string[]): Promise<number>
  restore(worktreeName: string, projectDir: string, startedAt: string): Promise<void>
  ensureRunning(worktreeName: string, projectDir: string, startedAt?: string): Promise<string>
  applyOverrides(worktreeName: string, projectDir: string): Promise<ApplyOverridesOutcome>
}
```

`applyOverrides` converges an existing sandbox to its effective settings (persisted overrides over config) and returns whether it was `unchanged`, `resized` (a CPU or memory change restarts the sandbox in place, keeping its disks), or `recreated` (a LAN-access change recreates it, because msb fixes network policy at create time). It rejects when the current settings cannot be read, so a LAN restriction is never assumed to hold.

`SandboxManagerConfig` no longer carries a `dataDir` field — its only reader was the deleted per-sandbox env-file writer. The overlapping-workspace drop rule is a single shared implementation used by both the mount plan and the workspace builder, so a mount conflict resolves identically on either path. `removeSandbox` also removes both of the sandbox's named volumes in one bulk `msb volume rm` — `<container>-docker-data`, which backs `/var/lib/docker` for the in-VM Docker Engine, and `<container>-cache-data`, which backs `/opt/forge/cache`. Because named volumes survive `msb rm`, `stop` routes through the same removal path even when the sandbox is already gone, so a container destroyed out of band still has its disks reclaimed.

Source: [src/sandbox/msb.ts](../src/sandbox/msb.ts), [src/sandbox/manager.ts](../src/sandbox/manager.ts)

---

## `storage/` — SQLite Persistence Layer

All data persistence via `bun:sqlite`. Organized as:

### Database

| Export | Description |
|--------|-------------|
| `initializeDatabase(dataDir, options)` | Creates SQLite DB with migrations |
| `closeDatabase(db: Database)` | Closes database connections |
| `resolveDataDir()` | Platform-appropriate data directory |
| `resolveLogPath()` | Default log file path |

### Repositories

Each created via `createXxxRepo(db)` factory with project-scoped queries:

| Repository | Table(s) | Key Types |
|---|---|---|
| `LoopsRepo` | `loops`, `loop_large_fields`, `loop_handoffs` | `LoopRow`, `LoopLargeFields`, `LoopHandoffRecord` — `loop_handoffs` is the schema-validated phase handoff history with one pending row per loop |
| `PlansRepo` | `plans` | `PlanRow` |
| `ReviewFindingsRepo` | `review_findings` | `ReviewFindingRow` |
| `SectionPlansRepo` | `section_plans` | `SectionPlanRow` — one row per **milestone** (decomposed plan section). See [Loop System](loop-system.md#milestones-aka-sections). |
| `LoopTransitionsRepo` | `loop_transitions` | `LoopTransitionRow` — append-only phase-transition log per loop |
| `PlanAmendmentsRepo` | `plan_amendments` | `PlanAmendmentRow` — append-only plan-amendment log |
| `LoopSessionUsageRepo` | `loop_session_usage` | `LoopSessionUsageRow`, `LoopUsageAggregate` |
| `LoopAttemptsRepo` | `loop_attempts` | `LoopAttemptsRepo` — durable review-attempt history |
| `LoopChecksRepo` | `loop_checks` | `LoopCheckRow` — persisted `loop-check` runs with exit code, worktree state, and report path |
| `SessionSandboxPreferencesRepo` | `tui_preferences` (JSON keys `session-sandbox.desired` / `.applied` / `.controller`) | `SessionSandboxPreferencesRepo` — per-session host-sandbox preference and applied state |
| `SessionAutoApproveRepo` | `tui_preferences` (TTL-scoped JSON keys `session-auto-approve.<sessionId>`) | `SessionAutoApproveRepo` — per-session auto-approve state |

### Migrations

Migrations are registered explicitly, in execution order, in the `migrations` array (ids 100–168; inline migrations are valid, so not every id ships a `.sql` file) and tracked in a `migrations` table. `156` creates `loop_handoffs`; `157` drops the removed goals feature's `goals` and `goal_chunks` tables; `158` adds the nullable `code_graph` report column to `section_plans` and `loop_attempts`; `159` adds the nullable `checkpoint_commit` sha to `section_plans`; `166` creates `loop_checks`; `167` rebuilds `loop_session_usage` with the `lead` usage role; `168` adds `execution_fallback_models` and `execution_fallback_index` to `loops`.

See [storage/migrations/README.md](../src/storage/migrations/README.md) for migration details.

Source: [src/storage/index.ts](../src/storage/index.ts)

---

## `tools/` — Plugin Tools

Implements tools callable by AI agents during conversations.

### Tools Created by `createTools(ctx)`

| Tool | File | Description |
|------|------|-------------|
| `review-write` | `review.ts` | Store a code review finding (file, line, severity, description) |
| `review-read` | `review.ts` | Retrieve review findings, filter by file or regex pattern |
| `review-delete` | `review.ts` | Delete a review finding by file and line |
| `plan-write` | `plan-authoring.ts` | Architect agents create or overwrite the stored session plan; returns a structure report. Denied while the session owns a running loop. |
| `plan-edit` | `plan-authoring.ts` | Architect agents edit the stored session plan by exact string replacement (`oldString`/`newString`/`replaceAll`); returns a structure report. |
| `plan-read` | `plan-kv.ts` | Retrieve plans with pagination and pattern search |
| `section-read` | `section-read.ts` | Retrieve the current, specified, or (with `pending_suffix`) ordered pending sections of an active loop's plan; titles are display labels, section content is the executable requirement |
| `plan-adjust` | `plan-adjust.ts` | Lead-only, coding-only while the current section is open: revise the current section (`currentSection`) and/or pending sections (`patchSections` in place, or `sections` replacing and requiring `confirmRemoveIds` for removals) of the active loop plan's executable section instructions; the stored master plan row is unchanged. Logged as a plan amendment |
| `execute-plan` | `loop.ts` | Execute a plan using an iterative development loop, or `mode: new-session` for a fresh standalone session. Args: `title` required; `plan`, `loopName`, `hostSessionId`, `mode` optional. |
| `loop-status` | `loop.ts` | List active/recent loops, show cumulative usage for detailed status, or restart loops with `restart`/`force` arguments |
| `loop-cancel` | `loop.ts` | Cancel an active loop by worktree name |
| `loop-check` | `loop-check.ts` | Run a lint/test/typecheck/build command in the active loop worktree or sandbox; `src/loop/checks.ts` records the exit code and worktree state in `loop_checks` and appends full output to `.forge/checks/<sessionId>.md` |
| `loop-handoff` | `loop-handoff.ts` | Record the lead or reviewer handoff for the current loop phase (validated against the phase role's schema), then end the turn; only the loop's current session may call it |
| `loop-complete` | `loop-handoff.ts` | Record the post-action completion record (outcome, steps, follow-ups) for the current loop session, then end the turn; only the loop's current post-action session may call it |

`tool.ts` is the local `tool()` helper every definition uses; its `schema` is zod 4, and the V2 tool registrar converts each definition's args to JSON Schema.

### ToolContext

All tool implementations receive a shared context:

```typescript
interface ToolContext {
  projectId: string
  directory: string
  config: PluginConfig
  logger: Logger
  db: Database
  dataDir: string
  loopHandler: LoopEventHandler
  loop: Loop
  client: ForgeClient
  cleanup: () => Promise<void>
  sandboxManager: SandboxManager | null
  plansRepo: PlansRepo
  reviewFindingsRepo: ReviewFindingsRepo
  loopsRepo: LoopsRepo
  sectionPlansRepo: SectionPlansRepo
  loopSessionUsageRepo?: LoopSessionUsageRepo
  loopChecksRepo: LoopChecksRepo
  pendingTeardowns: PendingTeardownRegistry
  resolveActiveLoopForSession: (sessionID) => Promise<ResolvedLoop | null>
}
```

Source: [src/tools/index.ts](../src/tools/index.ts), [src/tools/types.ts](../src/tools/types.ts)

---

## `workspace/` — Git Worktree / Workspace Management

Creates and manages git worktrees for isolated loop execution, registered through the V2 worktree inventory.

### Files

| File | Purpose |
|------|---------|
| `forge-adapter.ts` | `createForgeWorkspaceAdapter()` — the host-neutral worktree adapter |
| `forge-worktree.ts` | `bindSessionToWorkspace()`, `createBuiltinWorktreeWorkspace()`, workspace permission rules |
| `forge-naming.ts` | Worktree/branch naming (`resolveLoopBranchName()`) and forge-worktree directory detection |
| `forge-workspace-metadata.ts` | `<worktree>/.forge/workspace.json` read/write/list |
| `loop-branch.ts` | `describeBranchInUse()`, `describeBranchReuseConflict()`, `validateLoopBranchRequest()` — branch reuse and `execute-plan` branch/base-ref validation |
| `pending-teardown.ts` | Registry of pending teardown contexts for commit message building |
| `worktree-commit.ts` | `commitWorktreeChanges`: the teardown and section checkpoint commits; strips the forge-written `opencode.jsonc`, unstages Forge's `.codegraph` cache link (`isForgeCodeGraphLink`), and commits only when something is staged. Section checkpoints commit the section's short title; the teardown commit uses the fixed subject `Apply remaining changes` |
| `worktree-opencode-config.ts` | Writes `opencode.jsonc` into a fresh worktree |
| `classify-stale.ts` | Decision function for stale forge workspace handling |
| `remove-with-context.ts` | Workspace removal with teardown context |
| `sweep-stale.ts` | Opportunistic same-project sweep of stale forge workspaces during loop teardown |

Source: [src/workspace/forge-adapter.ts](../src/workspace/forge-adapter.ts)

---

## `utils/` — Shared Utilities

Cross-cutting helpers (~40 files) organized by concern:

| Group | Files | Purpose |
|---|---|---|
| Logging | `logger.ts` | File logger with rotation (10MB max) |
| Caching | `lru-cache.ts` | Generic LRU cache |
| Paths | `opencode-paths.ts`, `shipped-paths.ts`, `resolve-project-root.ts` | Data/tool-output/tmp paths, bundled-asset root, project root |
| Plan | `plan-execution.ts`, `plan-structure.ts`, `marked-plan-parser.ts`, `markdown-fences.ts` | Plan parsing, structure reports, marker extraction |
| Sections | `section-capture.ts` | Parsed section shape (`ParsedSection`) shared by the decomposer and `SectionPlansRepo` |
| Loop | `loop-helpers.ts`, `loop-format.ts`, `loop-session.ts`, `loop-registry.ts`, `loop-permission-options.ts`, `loop-permission-warnings.ts` | Loop model/format/session/permission helpers |
| Sessions | `audit-session.ts`, `audit-snapshot.ts`, `session-ancestry.ts`, `session-titles.ts` | Session naming, ancestry, review snapshots |
| TUI | `tui-execution-preferences.ts`, `tui-execution-context-cache.ts`, `tui-models.ts` | TUI preferences and models |
| Workspace | `worktree-cleanup.ts`, `git-service.ts` | Worktree cleanup and git operations |
| Sandbox | `sandbox-ready.ts` | Sandbox readiness probe |
| Misc | `partial-match.ts`, `model-fallback.ts`, `busy-guard.ts`, `format.ts`, `duration.ts`, `is-record.ts`, `toast.ts`, `review-format.ts`, `cli-flags.ts`, `bundled-sync.ts` | Various helpers |

---

## `constants/` — Permission Rulesets

Security rules for loop and review sessions.

```typescript
buildPermissionRulesetForPhase(phase, options?): PermissionRule[] // Per-phase ruleset; coding also denies edit/write for the lead; other phases deny the phase tool they must not use (loop-handoff in post_action, loop-complete otherwise)
buildLoopPermissionRuleset(options?): PermissionRule[]  // Allow-all, then configured rules, then review/plan/loop structural denies; this is what child minion sessions get
buildAuditSessionPermissionRuleset(options?): PermissionRule[] // Allow-all, configured rules, then AUDIT_SESSION_DENIED_TOOL_NAMES: read-only review denies for edit/write plus the shared plan/loop denies and loop-complete
AUDIT_SESSION_DENIED_TOOL_NAMES: readonly string[]        // Every tool a review session denies
resolveLoopPermissionOptions(config?): LoopPermissionRulesetOptions // Local resolver: configured loop.permissions deny rules
DEFAULT_LOOP_EXECUTION_AGENT = 'lead-loop'               // Lead agent default; DEFAULT_LOOP_AUDITOR_AGENT = 'auditor-loop'; DEFAULT_LOOP_POST_ACTION_AGENT = 'code-loop'
LOOP_CHECK_TOOL_NAME = 'loop-check'
DEFAULT_LOOP_MODEL_INPUT_LIMIT = 300_000
```

Only `deny` entries are honoured; Forge-managed permissions and blanket denies of Forge-required
permissions (`FORGE_REQUIRED_PERMISSIONS`) are rejected with a warning.

Source: [src/constants/loop.ts](../src/constants/loop.ts)

Workspace-aware resolution (merges portable `extra.permissionRules` persisted in a workspace's metadata)
lives in `resolveLoopPermissionOptionsForWorkspace`.

Source: [src/utils/loop-permission-options.ts](../src/utils/loop-permission-options.ts)

---

## Architectural Patterns

### Factory Pattern

Every major component uses a factory function pattern with dependency injection:

```typescript
setupForgeV2(ctx)                 // Server plugin entry
createForgeCore(config, host)      // Host-neutral core
createLoop(deps)                  // Loop runtime
createLoopService(...)            // State management
createSandboxManager(runtime, config, logger, git?) // Sandbox
createTools(ctx)                  // Tool registry
createForgeWorkspaceAdapter(deps) // Workspace
createMsbRuntime(logger)          // Sandbox
createLogger(config)              // Logging
```

Dependencies are injected via parameter objects, not global singletons. The one deliberate exception is process-shared state (`processShared` in `src/utils/process-shared.ts`): OpenCode loads a separate module graph per location in one process, so state that must be one per process (host sandbox controllers, idle-gate markers, the loop registry) lives on `globalThis` under registered symbols, and every module copy resolves the same value.

### Barrel Exports

Five modules use barrel `index.ts` files:
- `src/hooks/index.ts`
- `src/storage/index.ts`
- `src/loop/index.ts`
- `src/agents/index.ts`
- `src/tools/index.ts`

Other modules do NOT have barrel files (utils, sandbox, services, workspace).

### Repository Pattern

All data access goes through typed repo interfaces:
- `LoopsRepo`, `PlansRepo`, `ReviewFindingsRepo`, `SectionPlansRepo`, `LoopSessionUsageRepo`
- Each created via `createXxxRepo(db)` with project-scoped queries.
- Rows are mapped to domain objects via `loopRowToState()` etc.

### State Machine Pattern

The loop follows a strict phase-based state machine:
- States: `coding`, `auditing`, `post_action`
- Transitions managed by `nextTransition()` in `transitions.ts`
- Each section, fix round, and whole-branch review runs in a fresh session; a lead handoff completes and commits the section, then starts a fresh lead on the next ready section or the whole-branch review; a dirty review starts a fresh lead fix round and then a new review
- A phase turn ends only on a persisted handoff (`loop-handoff`, or `loop-complete` in post-action); the runtime does not infer completion from assistant text
- State changes are persisted to SQLite after every mutation

### Fresh Sessions and Loop Model Settings

Every phase turn that moves to a new unit of work starts a fresh session. A new lead session is created for each section and each fix round, and a fresh reviewer session is created for each review; the previous session is queued for usage capture and deletion (`SESSION_RETENTION` is 0). Findings and review attempts are loop-wide (`REVIEW_SCOPE = 'plan'`); a finding's `sectionIndex` is only a label.

In a loop worktree instance, `registerLoopModelSettingsV2` in `src/host/v2-config.ts` caps each model's `limit.input` at `loop.modelInputLimit` (default 300,000, `0` disables the cap) when its input and context limits are higher, and enables `settings.cache.warming` for models with a cache-read price. Compaction uses the custom prompt when `compaction.customPrompt` is true (default), and `LOOP_COMPACTION_CONTEXT` is added to compaction for the active coding lead session.

`src/loop/checks.ts` owns `loop-check`: `runLoopCheck` runs the command through the OpenCode `shell` tool (the `runShell` of the tool call context, implemented by `runHostShell` in `src/host/v2-shell.ts`), which applies permission rules and sandbox routing, stores the exit code and before/after worktree state in `loop_checks`, and appends full output to `.forge/checks/<sessionId>.md`; `validateCheckClaims` validates a coder handoff's `verification` against the latest recorded run and the current worktree state and requires every command named in the section's Verification. `runtime.ts` `recordHandoff` calls `validateCheckClaims` before accepting a coding handoff.

### Notification Pattern

A `LoopChangeNotifier` callback is threaded through all state mutation calls. It fires on insert, delete, terminate, `settled`, rotate, phase, iteration, status, session, sandbox, workspace, `audit-result`, `post-action-report`, `model-failed`, error, sections-adjusted, and auditor-fallback events. `terminate` fires when the terminal status is persisted; `settled` fires once afterwards, after the termination side effects (teardown commit, sandbox stop, worktree cleanup) finish.

### Plugin Hook Pattern

`setup(ctx)` registers the core handlers through V2's hook API:
- `tool.transform` — register the Forge tools and wrap the built-in `shell` tool for sandbox routing
- `tool.hook('execute.before')` / `tool.hook('execute.after')` — pre/post tool execution
- `shell.hook('create.before')` — sandbox shell routing
- `session.hook('prompt')` — session message handling
- `session.hook('context')` — system context injection and the architect reminder
- `session.hook('compaction')` — context compaction
- `agent.transform` / `command.transform` — agent/command configuration injection
- `event.subscribe` — event dispatching
