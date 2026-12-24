#!/usr/bin/env bun

import { spawn, spawnSync, type ChildProcess } from 'node:child_process'
import { createConnection, createServer } from 'node:net'
import {
  chmodSync,
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  truncateSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { delimiter, dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { z } from 'zod'
import type { AgentRole } from '../src/agents/types'
import { readFlagValue } from '../src/utils/cli-flags'
import { errorMessage } from '../src/utils/error-message'

const REPO_ROOT = join(dirname(fileURLToPath(import.meta.url)), '..')
const FORGE_AGENTS: readonly AgentRole[] = ['architect', 'auditor', 'auditor-loop', 'code', 'code-loop', 'lead-loop', 'minion']

export interface VerifyArgs {
  version?: string
  bin?: string
  skipBuild: boolean
  skipTypes: boolean
  skipTui: boolean
  keepTemp: boolean
  help: boolean
}

export interface EventLogSummary {
  total: number
  statusCount: number
  idleCount: number
  executionStarted: number
  executionSucceeded: number
  hostSawWorktreeEvents: boolean
  ok: boolean
}

export interface AgentsCheck {
  ok: boolean
  missing: string[]
}

export interface ServerLogCheck {
  ok: boolean
  hasPluginLoad: boolean
  errorLines: string[]
  warnLines: string[]
}

export function parseVerifyArgs(argv: string[]): VerifyArgs {
  const bin = readFlagValue(argv, 'bin')
  let version: string | undefined
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]
    if (arg === '--bin') {
      i++
      continue
    }
    if (arg.startsWith('-')) continue
    version = arg
    break
  }
  return {
    version: version ?? (bin ? undefined : 'latest'),
    bin,
    skipBuild: argv.includes('--skip-build'),
    skipTypes: argv.includes('--skip-types'),
    skipTui: argv.includes('--skip-tui'),
    keepTemp: argv.includes('--keep-temp'),
    help: argv.includes('--help') || argv.includes('-h'),
  }
}

export function resolveCliPackage(platform: NodeJS.Platform, arch: string): string {
  const key = `${platform}-${arch}`
  switch (key) {
    case 'darwin-arm64':
      return '@opencode/cli-darwin-arm64'
    case 'darwin-x64':
      return '@opencode/cli-darwin-x64'
    case 'linux-arm64':
      return '@opencode/cli-linux-arm64'
    case 'linux-x64':
      return '@opencode/cli-linux-x64'
    default:
      throw new Error(`Unsupported platform/arch for OpenCode CLI: ${platform}/${arch}`)
  }
}

export function parseOpencodeVersion(output: string): string {
  const match = /(\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?)/.exec(output)
  if (!match) throw new Error(`Could not parse an OpenCode version from: ${output.trim()}`)
  return match[1]
}

export function checkAgentsOutput(output: string, expectedAgents: readonly string[]): AgentsCheck {
  const tokens = new Set(output.split(/[^A-Za-z0-9_-]+/).filter(Boolean))
  const missing = expectedAgents.filter(agent => !tokens.has(agent))
  return { ok: missing.length === 0, missing }
}

export function checkServerLog(logText: string): ServerLogCheck {
  const lines = logText.split('\n')
  const hasPluginLoad = lines.some(line => line.includes('loading plugin') && line.includes('opencode-forge.js'))
  const errorLines = lines.filter(line => line.includes('level=ERROR'))
  const warnLines = lines.filter(line => line.includes('level=WARN'))
  return {
    ok: hasPluginLoad && errorLines.length === 0 && warnLines.length === 0,
    hasPluginLoad,
    errorLines,
    warnLines,
  }
}

function normalizePath(value: string): string {
  try {
    return realpathSync(value)
  } catch {
    return value
  }
}

function instanceCandidates(value: string): Set<string> {
  return new Set([value, normalizePath(value)])
}

function directoryKeys(dir: string): Set<string> {
  return instanceCandidates(dir)
}

function matchesDirectory(instance: string, keys: Set<string>): boolean {
  for (const candidate of instanceCandidates(instance)) {
    if (keys.has(candidate)) return true
  }
  return false
}

const eventLogEntrySchema = z.looseObject({
  instance: z.string().optional(),
  type: z.string().optional(),
  sid: z.string().optional(),
})

type EventLogEntry = z.infer<typeof eventLogEntrySchema>

function parseEventLogEntry(line: string): EventLogEntry | undefined {
  try {
    const parsed = eventLogEntrySchema.safeParse(JSON.parse(line))
    return parsed.success ? parsed.data : undefined
  } catch {
    return undefined
  }
}

export function analyzeEventLog(
  lines: string[],
  hostDir: string,
  worktreeDir: string,
  minRuns = 1,
): EventLogSummary {
  let total = 0
  let statusCount = 0
  let idleCount = 0
  let executionStarted = 0
  let executionSucceeded = 0
  const hostSessions = new Set<string>()
  const worktreeSessions = new Set<string>()
  const hostKeys = directoryKeys(hostDir)
  const worktreeKeys = directoryKeys(worktreeDir)

  for (const line of lines) {
    const trimmed = line.trim()
    if (!trimmed) continue
    const record = parseEventLogEntry(trimmed)
    if (!record) continue
    total++
    const type = record.type
    const sid = record.sid
    const instance = record.instance
    if (type === 'session.status') statusCount++
    if (type === 'session.idle') idleCount++
    if (type === 'session.execution.started') executionStarted++
    if (type === 'session.execution.succeeded') executionSucceeded++
    if (!instance || !sid) continue
    if (matchesDirectory(instance, hostKeys)) hostSessions.add(sid)
    if (matchesDirectory(instance, worktreeKeys)) worktreeSessions.add(sid)
  }

  let hostSawWorktreeEvents = false
  for (const sid of worktreeSessions) {
    if (hostSessions.has(sid)) {
      hostSawWorktreeEvents = true
      break
    }
  }

  return {
    total,
    statusCount,
    idleCount,
    executionStarted,
    executionSucceeded,
    hostSawWorktreeEvents,
    ok: statusCount === 0 && idleCount === 0 && executionStarted >= minRuns && executionSucceeded >= minRuns,
  }
}

interface ExecOptions {
  cwd?: string
  env?: NodeJS.ProcessEnv
  timeout?: number
}

interface ExecResult {
  status: number | null
  stdout: string
  stderr: string
}

function execSyncCommand(command: string, args: string[], options: ExecOptions = {}): ExecResult {
  const result = spawnSync(command, args, {
    cwd: options.cwd,
    env: options.env,
    encoding: 'utf-8',
    timeout: options.timeout ?? 600_000,
    maxBuffer: 20 * 1024 * 1024,
  })
  return {
    status: result.status,
    stdout: result.stdout ?? '',
    stderr: result.stderr ?? '',
  }
}

function exec(command: string, args: string[], options: ExecOptions = {}): Promise<ExecResult> {
  return new Promise((resolve, reject) => {
    const child = spawn(command, args, {
      cwd: options.cwd,
      env: options.env,
      stdio: ['ignore', 'pipe', 'pipe'],
    })
    let stdout = ''
    let stderr = ''
    let settled = false
    const timer = setTimeout(() => {
      if (!settled) child.kill('SIGKILL')
    }, options.timeout ?? 600_000)
    child.stdout?.on('data', chunk => {
      stdout += chunk.toString()
    })
    child.stderr?.on('data', chunk => {
      stderr += chunk.toString()
    })
    child.on('error', cause => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      reject(cause)
    })
    child.on('close', status => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      resolve({ status, stdout, stderr })
    })
  })
}

async function execChecked(command: string, args: string[], options: ExecOptions = {}): Promise<ExecResult> {
  const result = await exec(command, args, options)
  if (result.status !== 0) {
    throw new Error(`${command} ${args.join(' ')} exited ${result.status}: ${(result.stderr || result.stdout).trim()}`)
  }
  return result
}

function commandExists(command: string, env: NodeJS.ProcessEnv): boolean {
  const pathValue = env.PATH ?? process.env.PATH ?? ''
  return pathValue.split(delimiter).filter(Boolean).some(dir => existsSync(join(dir, command)))
}

interface IsolatedPaths {
  home: string
  config: string
  data: string
  state: string
  cache: string
}

function createIsolatedPaths(root: string): IsolatedPaths {
  const paths: IsolatedPaths = {
    home: join(root, 'home'),
    config: join(root, 'config'),
    data: join(root, 'data'),
    state: join(root, 'state'),
    cache: join(root, 'cache'),
  }
  for (const dir of Object.values(paths)) mkdirSync(dir, { recursive: true })
  return paths
}

function isolatedEnv(paths: IsolatedPaths, extra: NodeJS.ProcessEnv = {}): NodeJS.ProcessEnv {
  return {
    ...process.env,
    HOME: paths.home,
    XDG_CONFIG_HOME: paths.config,
    XDG_DATA_HOME: paths.data,
    XDG_STATE_HOME: paths.state,
    XDG_CACHE_HOME: paths.cache,
    ...extra,
  }
}

interface StubServer {
  port: number
  stop: (force?: boolean) => void
}

const chatMessageSchema = z.looseObject({
  role: z.string(),
  content: z.string().or(z.array(z.looseObject({}))).nullable().optional(),
})

const chatRequestSchema = z.looseObject({
  model: z.string().optional(),
  stream: z.boolean().optional(),
  messages: z.array(chatMessageSchema),
})

type ChatRequest = z.infer<typeof chatRequestSchema>

interface ChatToolCall {
  index?: number
  id: string
  type: 'function'
  function: { name: string; arguments: string }
}

interface ChatDelta {
  role?: string
  content?: string
  tool_calls?: ChatToolCall[]
}

interface ChatCompletionChunk {
  id: string
  object: 'chat.completion.chunk'
  created: number
  model: string
  choices: Array<{ index: number; delta: ChatDelta; finish_reason: string | null }>
}

interface ChatCompletionMessage {
  role: string
  content?: string
  tool_calls?: ChatToolCall[]
}

interface ChatCompletionResponse {
  id: string
  object: 'chat.completion'
  created: number
  model: string
  choices: Array<{ index: number; message: ChatCompletionMessage; finish_reason: string }>
  usage: { prompt_tokens: number; completion_tokens: number; total_tokens: number }
}

type SsePayload = ChatCompletionChunk | ChatCompletionResponse

function completionChunk(model: string, delta: ChatDelta, finishReason: string | null): ChatCompletionChunk {
  return {
    id: 'chatcmpl-probe',
    object: 'chat.completion.chunk',
    created: 0,
    model,
    choices: [{ index: 0, delta, finish_reason: finishReason }],
  }
}

function completionResponse(
  model: string,
  message: ChatCompletionMessage,
  finishReason: string,
): ChatCompletionResponse {
  return {
    id: 'chatcmpl-probe',
    object: 'chat.completion',
    created: 0,
    model,
    choices: [{ index: 0, message, finish_reason: finishReason }],
    usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 },
  }
}

function sseResponse(chunks: SsePayload[]): Response {
  const body = `${chunks.map(chunk => `data: ${JSON.stringify(chunk)}\n\n`).join('')}data: [DONE]\n\n`
  return new Response(body, { headers: { 'content-type': 'text/event-stream', 'cache-control': 'no-cache' } })
}

function chatCompletionResponse(request: ChatRequest): Response {
  const model = request.model ?? 'm'
  const stream = request.stream !== false
  const hasToolMessage = request.messages.some(message => message.role === 'tool')
  if (hasToolMessage) {
    if (!stream) return Response.json(completionResponse(model, { role: 'assistant', content: 'ok' }, 'stop'))
    return sseResponse([
      completionChunk(model, { role: 'assistant', content: 'ok' }, null),
      completionChunk(model, {}, 'stop'),
    ])
  }
  const toolCall = {
    id: 'call_1',
    type: 'function',
    function: { name: 'execute', arguments: JSON.stringify({ code: 'return await tools["loop-status"]({})' }) },
  }
  if (!stream) {
    return Response.json(completionResponse(model, { role: 'assistant', tool_calls: [toolCall] }, 'tool_calls'))
  }
  return sseResponse([
    completionChunk(model, { role: 'assistant', tool_calls: [{ index: 0, ...toolCall }] }, null),
    completionChunk(model, {}, 'tool_calls'),
  ])
}

function serveModels(): Response {
  return Response.json({ object: 'list', data: [{ id: 'm', object: 'model' }] })
}

function startChatStub(record: (content: string) => void): StubServer {
  const server = Bun.serve({
    hostname: '127.0.0.1',
    port: 0,
    fetch: async request => {
      const url = new URL(request.url)
      if (request.method === 'GET' && url.pathname === '/v1/models') return serveModels()
      if (request.method === 'POST' && url.pathname === '/v1/chat/completions') {
        const body = chatRequestSchema.parse(await request.json())
        const toolMessage = [...body.messages].reverse().find(message => message.role === 'tool')
        const content = toolMessage?.content
        if (content !== undefined) {
          record(Array.isArray(content) ? JSON.stringify(content) : String(content))
        }
        return chatCompletionResponse(body)
      }
      return new Response('not found', { status: 404 })
    },
  })
  return {
    port: server.port ?? 0,
    stop: force => {
      void server.stop(force)
    },
  }
}

function startPongStub(): StubServer {
  const server = Bun.serve({
    hostname: '127.0.0.1',
    port: 0,
    fetch: async request => {
      const url = new URL(request.url)
      if (request.method === 'GET' && url.pathname === '/v1/models') return serveModels()
      if (request.method === 'POST' && url.pathname === '/v1/chat/completions') {
        const body = chatRequestSchema.parse(await request.json())
        const model = body.model ?? 'm'
        if (body.stream === false) {
          return Response.json(completionResponse(model, { role: 'assistant', content: 'pong' }, 'stop'))
        }
        return sseResponse([
          completionChunk(model, { role: 'assistant', content: 'pong' }, null),
          completionChunk(model, {}, 'stop'),
        ])
      }
      return new Response('not found', { status: 404 })
    },
  })
  return {
    port: server.port ?? 0,
    stop: force => {
      void server.stop(force)
    },
  }
}

const opencodeConfigSchema = z.looseObject({
  provider: z.looseObject({}).optional(),
  model: z.string().optional(),
})

type OpencodeConfig = z.infer<typeof opencodeConfigSchema>

export function readOpencodeConfig(path: string): OpencodeConfig {
  if (!existsSync(path)) return {}
  let raw: unknown
  try {
    raw = JSON.parse(readFileSync(path, 'utf-8'))
  } catch (err) {
    throw new Error(`Failed to parse ${path}: ${err instanceof Error ? err.message : String(err)}`, { cause: err })
  }
  const parsed = opencodeConfigSchema.safeParse(raw)
  if (!parsed.success) throw new Error(`Invalid opencode config in ${path}`)
  return parsed.data
}

function writeStubConfig(configDir: string, baseURL: string): void {
  const dir = join(configDir, 'opencode')
  mkdirSync(dir, { recursive: true })
  const path = join(dir, 'opencode.json')
  const current = readOpencodeConfig(path)
  const provider = {
    ...current.provider,
    stub: {
      npm: '@ai-sdk/openai-compatible',
      name: 'Stub',
      options: { baseURL: `${baseURL}/v1`, apiKey: 'x' },
      models: { m: { name: 'm' } },
    },
  }
  const config = { ...current, provider, model: current.model ?? 'stub/m' }
  writeFileSync(path, JSON.stringify(config, null, 2))
}

function writeEventProbe(configDir: string, logPath: string): void {
  const pluginDir = join(configDir, 'opencode', 'plugin')
  mkdirSync(pluginDir, { recursive: true })
  const content = [
    `const LOG = ${JSON.stringify(logPath)}`,
    '',
    'export default {',
    "  id: 'event-probe',",
    '  setup: async (ctx) => {',
    "    const { appendFileSync } = await import('node:fs')",
    "    const write = (line) => appendFileSync(LOG, JSON.stringify(line) + '\\n')",
    '    void (async () => {',
    '      for await (const e of ctx.event.subscribe({})) {',
    '        write({ instance: ctx.location?.directory, type: e.type, sid: e.data?.sessionID ?? e.properties?.sessionID })',
    '      }',
    '    })()',
    '    return () => {}',
    '  },',
    '}',
    '',
  ].join('\n')
  writeFileSync(join(pluginDir, 'event-probe.js'), content)
}

async function initGitProject(dir: string, env: NodeJS.ProcessEnv): Promise<void> {
  mkdirSync(dir, { recursive: true })
  await execChecked('git', ['init', '-q'], { cwd: dir, env })
  await execChecked(
    'git',
    ['-c', 'user.email=probe@example.com', '-c', 'user.name=probe', 'commit', '--allow-empty', '-qm', 'init'],
    { cwd: dir, env },
  )
}

function readEventLines(path: string): string[] {
  if (!existsSync(path)) return []
  return readFileSync(path, 'utf-8').split('\n')
}

function describeEvents(summary: EventLogSummary): string {
  return `total=${summary.total} status=${summary.statusCount} idle=${summary.idleCount} started=${summary.executionStarted} succeeded=${summary.executionSucceeded}`
}

function formatMs(ms: number): string {
  return ms >= 1000 ? `${(ms / 1000).toFixed(1)}s` : `${Math.round(ms)}ms`
}

interface CleanupState {
  servers: StubServer[]
  serveProcess?: ChildProcess
  tmuxSession?: string
  temp: string
  keepTemp: boolean
  cleaned: boolean
  env: NodeJS.ProcessEnv
}

function stopServeProcess(state: CleanupState): void {
  const child = state.serveProcess
  if (!child) return
  state.serveProcess = undefined
  try {
    child.kill('SIGTERM')
  } catch {}
}

async function stopServeProcessAsync(state: CleanupState): Promise<void> {
  const child = state.serveProcess
  if (!child) return
  state.serveProcess = undefined
  if (child.exitCode !== null || child.signalCode !== null) return
  await new Promise<void>(resolve => {
    let settled = false
    const finish = (): void => {
      if (settled) return
      settled = true
      clearTimeout(killTimer)
      resolve()
    }
    const killTimer = setTimeout(() => {
      try {
        child.kill('SIGKILL')
      } catch {}
      finish()
    }, 5000)
    child.once('close', finish)
    try {
      child.kill('SIGTERM')
    } catch {}
    if (child.exitCode !== null || child.signalCode !== null) finish()
  })
}

function waitForPort(port: number, child: ChildProcess, getStderr: () => string, timeoutMs = 30_000): Promise<void> {
  return new Promise((resolve, reject) => {
    let settled = false
    let retryTimer: ReturnType<typeof setTimeout> | undefined
    const cleanupListeners = (): void => {
      if (retryTimer) clearTimeout(retryTimer)
      child.off('exit', onExit)
      child.off('error', onError)
    }
    const onExit = (code: number | null, signal: NodeJS.Signals | null): void => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      cleanupListeners()
      reject(new Error(`Server exited (${code ?? signal}) before port ${port} opened: ${getStderr().trim()}`))
    }
    const onError = (cause: Error): void => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      cleanupListeners()
      reject(new Error(`Server failed to start: ${cause.message}: ${getStderr().trim()}`))
    }
    const timer = setTimeout(() => {
      if (settled) return
      settled = true
      cleanupListeners()
      reject(new Error(`Timed out waiting for port ${port}: ${getStderr().trim()}`))
    }, timeoutMs)
    child.once('exit', onExit)
    child.once('error', onError)
    const attempt = (): void => {
      if (settled) return
      const socket = createConnection({ host: '127.0.0.1', port })
      socket.once('connect', () => {
        socket.destroy()
        if (settled) return
        settled = true
        clearTimeout(timer)
        cleanupListeners()
        resolve()
      })
      socket.once('error', () => {
        socket.destroy()
        if (settled) return
        retryTimer = setTimeout(attempt, 100)
      })
    }
    attempt()
  })
}

async function startIsolatedServer(
  bin: string,
  port: number,
  cwd: string,
  env: NodeJS.ProcessEnv,
): Promise<ChildProcess> {
  const child = spawn(bin, ['serve', '--hostname', '127.0.0.1', '--port', String(port)], {
    cwd,
    env,
    stdio: ['ignore', 'ignore', 'pipe'],
  })
  let stderr = ''
  child.stderr?.on('data', chunk => {
    stderr += chunk.toString()
  })
  try {
    await waitForPort(port, child, () => stderr)
    return child
  } catch (cause) {
    child.kill('SIGKILL')
    throw cause
  }
}

function cleanup(state: CleanupState): void {
  if (state.cleaned) return
  state.cleaned = true
  for (const server of state.servers) {
    try {
      server.stop(true)
    } catch {}
  }
  stopServeProcess(state)
  if (state.tmuxSession) {
    try {
      execSyncCommand('tmux', ['-L', state.tmuxSession, 'kill-server'], { env: state.env, timeout: 30_000 })
    } catch {}
  }
  if (state.keepTemp) {
    console.log(`Kept probe directory: ${state.temp}`)
  } else {
    rmSync(state.temp, { recursive: true, force: true })
  }
}

interface CheckOutcome {
  name: string
  status: 'pass' | 'fail' | 'skip'
  message?: string
  ms: number
}

async function runCheck(
  outcomes: CheckOutcome[],
  name: string,
  action: () => Promise<string | undefined> | string | undefined,
  skipReason?: string,
): Promise<boolean> {
  if (skipReason) {
    outcomes.push({ name, status: 'skip', message: skipReason, ms: 0 })
    console.log(`[SKIP] ${name} — ${skipReason}`)
    return true
  }
  const startedAt = performance.now()
  try {
    const detail = await action()
    const ms = performance.now() - startedAt
    outcomes.push({ name, status: 'pass', message: detail, ms })
    console.log(`[PASS] ${name} (${formatMs(ms)})${detail ? ` — ${detail}` : ''}`)
    return true
  } catch (cause) {
    const ms = performance.now() - startedAt
    const message = errorMessage(cause)
    outcomes.push({ name, status: 'fail', message, ms })
    console.log(`[FAIL] ${name} (${formatMs(ms)}) — ${message}`)
    return false
  }
}

function printSummary(outcomes: CheckOutcome[]): void {
  const passed = outcomes.filter(outcome => outcome.status === 'pass').length
  const failed = outcomes.filter(outcome => outcome.status === 'fail').length
  const skipped = outcomes.filter(outcome => outcome.status === 'skip').length
  console.log(`\nSummary: ${passed} passed, ${failed} failed, ${skipped} skipped`)
  for (const outcome of outcomes.filter(item => item.status === 'fail')) {
    console.log(`  [FAIL] ${outcome.name}: ${outcome.message ?? ''}`)
  }
}

function printHelp(): void {
  console.log(`Usage: pnpm verify:opencode [version] [options]

Options:
  --bin <path>     Use an existing OpenCode CLI binary
  --skip-build     Reuse dist/index.js and dist/tui.js
  --skip-types     Skip the scratch typecheck
  --skip-tui       Skip the tmux TUI load check
  --keep-temp      Keep the probe directory
  -h, --help       Show this help`)
}

const registryLatestSchema = z.looseObject({ version: z.string().min(1) })

async function fetchLatestVersion(): Promise<string> {
  const response = await fetch('https://registry.npmjs.org/@opencode/plugin/latest')
  if (!response.ok) throw new Error(`Registry request failed: ${response.status}`)
  const parsed = registryLatestSchema.safeParse(await response.json())
  if (!parsed.success) throw new Error('Registry response did not include a version')
  return parsed.data.version
}

async function downloadFile(url: string, destination: string): Promise<void> {
  const response = await fetch(url)
  if (!response.ok) throw new Error(`GET ${url} failed: ${response.status}`)
  writeFileSync(destination, Buffer.from(await response.arrayBuffer()))
}

async function checkCliBinary(
  args: VerifyArgs,
  temp: string,
  env: NodeJS.ProcessEnv,
): Promise<{ bin: string; version: string }> {
  if (args.bin) {
    const result = await execChecked(args.bin, ['--version'], { env })
    return { bin: args.bin, version: parseOpencodeVersion(`${result.stdout}${result.stderr}`) }
  }
  const requested = args.version ?? 'latest'
  const version = requested === 'latest' ? await fetchLatestVersion() : requested
  const pkg = resolveCliPackage(process.platform, process.arch)
  const unscoped = pkg.slice('@opencode/'.length)
  const extractDir = join(temp, 'cli')
  const archive = join(extractDir, `${unscoped}-${version}.tgz`)
  mkdirSync(extractDir, { recursive: true })
  await downloadFile(`https://registry.npmjs.org/${pkg}/-/${unscoped}-${version}.tgz`, archive)
  await execChecked('tar', ['xzf', archive, '-C', extractDir], { env })
  const bin = join(extractDir, 'package', 'bin', 'opencode')
  if (!existsSync(bin)) throw new Error(`CLI binary missing at ${bin}`)
  chmodSync(bin, 0o755)
  const result = await execChecked(bin, ['--version'], { env })
  const reported = parseOpencodeVersion(`${result.stdout}${result.stderr}`)
  if (reported !== version) throw new Error(`binary reported ${reported}, expected ${version}`)
  return { bin, version }
}

async function checkBuild(args: VerifyArgs, env: NodeJS.ProcessEnv): Promise<string> {
  const server = join(REPO_ROOT, 'dist', 'index.js')
  const tui = join(REPO_ROOT, 'dist', 'tui.js')
  if (args.skipBuild) {
    if (!existsSync(server) || !existsSync(tui)) {
      throw new Error('--skip-build requires dist/index.js and dist/tui.js')
    }
    return 'reused dist (--skip-build)'
  }
  await execChecked('pnpm', ['build'], { cwd: REPO_ROOT, env, timeout: 900_000 })
  return 'built'
}

const packageJsonSchema = z.looseObject({
  dependencies: z.record(z.string(), z.string()).optional(),
  devDependencies: z.record(z.string(), z.string()).optional(),
})

async function checkTypes(
  args: VerifyArgs,
  targetVersion: string,
  temp: string,
  env: NodeJS.ProcessEnv,
): Promise<string> {
  if (args.skipTypes) return 'skipped'
  if (!targetVersion) throw new Error('target OpenCode version is unknown')
  const dir = join(temp, 'types-check')
  mkdirSync(dir, { recursive: true })
  for (const file of ['package.json', 'tsconfig.json', 'tsconfig.build.json']) {
    cpSync(join(REPO_ROOT, file), join(dir, file))
  }
  cpSync(join(REPO_ROOT, 'src'), join(dir, 'src'), { recursive: true })
  const packagePath = join(dir, 'package.json')
  const pkg = packageJsonSchema.parse(JSON.parse(readFileSync(packagePath, 'utf-8')))
  const dependencies = { ...pkg.dependencies, '@opencode/plugin': targetVersion }
  const devDependencies = { ...pkg.devDependencies, '@opencode/client': targetVersion }
  writeFileSync(packagePath, JSON.stringify({ ...pkg, dependencies, devDependencies }, null, 2))
  const installEnv = { ...env, CI: 'true' }
  await execChecked('pnpm', ['install', '--no-frozen-lockfile', '--ignore-scripts'], {
    cwd: dir,
    env: installEnv,
    timeout: 1_200_000,
  })
  await execChecked('pnpm', ['exec', 'tsc', '--noEmit'], { cwd: dir, env: installEnv, timeout: 600_000 })
  return `typechecked @opencode/plugin@${targetVersion}`
}

async function checkServerLoad(
  bin: string,
  temp: string,
  paths: IsolatedPaths,
  env: NodeJS.ProcessEnv,
): Promise<string> {
  await execChecked('bun', ['src/install/cli.ts', '--link', '-y'], { cwd: REPO_ROOT, env, timeout: 300_000 })
  const project = join(temp, 'proj')
  await initGitProject(project, env)
  const debug = await execChecked(bin, ['debug', 'agents', '--standalone'], { cwd: project, env, timeout: 180_000 })
  const agents = checkAgentsOutput(`${debug.stdout}${debug.stderr}`, FORGE_AGENTS)
  if (!agents.ok) throw new Error(`missing Forge agents in debug output: ${agents.missing.join(', ')}`)
  const dbPath = join(paths.data, 'opencode', 'forge', 'forge.db')
  if (!existsSync(dbPath)) throw new Error(`forge.db was not created at ${dbPath}`)
  const logPath = join(paths.data, 'opencode', 'log', 'opencode.log')
  if (!existsSync(logPath)) throw new Error(`opencode.log was not created at ${logPath}`)
  const log = checkServerLog(readFileSync(logPath, 'utf-8'))
  if (!log.ok) {
    if (!log.hasPluginLoad) throw new Error('opencode.log did not record the Forge plugin load')
    throw new Error(`opencode.log has errors: ${[...log.errorLines, ...log.warnLines].join(' | ')}`)
  }
  return `${FORGE_AGENTS.length} agents, plugin loaded`
}

async function checkLoopStatus(
  bin: string,
  temp: string,
  paths: IsolatedPaths,
  env: NodeJS.ProcessEnv,
  state: CleanupState,
): Promise<string> {
  const results: string[] = []
  const stub = startChatStub(content => results.push(content))
  state.servers.push(stub)
  try {
    writeStubConfig(paths.config, `http://127.0.0.1:${stub.port}`)
    const project = join(temp, 'proj')
    if (!existsSync(join(project, '.git'))) await initGitProject(project, env)
    const result = await exec(bin, ['run', '--standalone', '--model', 'stub/m', 'check forge status'], {
      cwd: project,
      env,
      timeout: 300_000,
    })
    if (result.status !== 0) {
      throw new Error(`opencode run exited ${result.status}: ${(result.stderr || result.stdout).trim()}`)
    }
    if (!results.some(content => content.includes('No loops found.'))) {
      throw new Error(`stub received ${results.length} tool result(s) without "No loops found."`)
    }
    return 'execute tool ran loop-status'
  } finally {
    stub.stop(true)
    state.servers = state.servers.filter(server => server !== stub)
  }
}

function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const server = createServer()
    server.once('error', reject)
    server.listen(0, '127.0.0.1', () => {
      const address = z.object({ port: z.number() }).safeParse(server.address())
      if (!address.success) {
        server.close()
        reject(new Error('Could not allocate a TCP port'))
        return
      }
      const port = address.data.port
      server.close(() => resolve(port))
    })
  })
}

async function checkEvents(bin: string, temp: string, state: CleanupState): Promise<string> {
  const root = join(temp, 'ev')
  const paths = createIsolatedPaths(root)
  const env = isolatedEnv(paths)
  const logPath = join(root, 'events.log')
  writeFileSync(logPath, '')
  writeEventProbe(paths.config, logPath)
  const stub = startPongStub()
  state.servers.push(stub)
  try {
    writeStubConfig(paths.config, `http://127.0.0.1:${stub.port}`)
    const project = join(root, 'proj')
    const worktree = join(root, 'wt')
    await initGitProject(project, env)

    truncateSync(logPath, 0)
    await execChecked(bin, ['run', '--standalone', '--model', 'stub/m', 'ping'], {
      cwd: project,
      env,
      timeout: 300_000,
    })
    const single = analyzeEventLog(readEventLines(logPath), project, worktree)
    if (!single.ok) throw new Error(`single-location event stream failed: ${describeEvents(single)}`)

    const port = await freePort()
    const serveEnv = { ...env, OPENCODE_PASSWORD: 'forge-verify-probe' }
    const serveProcess = await startIsolatedServer(bin, port, project, serveEnv)
    state.serveProcess = serveProcess
    const serverUrl = `http://127.0.0.1:${port}`
    await execChecked('git', ['worktree', 'add', '../wt', '-q'], { cwd: project, env })
    truncateSync(logPath, 0)
    await execChecked(bin, ['run', '--server', serverUrl, '--model', 'stub/m', 'ping host'], {
      cwd: project,
      env: serveEnv,
      timeout: 300_000,
    })
    await execChecked(bin, ['run', '--server', serverUrl, '--model', 'stub/m', 'ping wt'], {
      cwd: worktree,
      env: serveEnv,
      timeout: 300_000,
    })
    const two = analyzeEventLog(readEventLines(logPath), project, worktree, 2)
    if (!two.ok) throw new Error(`two-location event stream failed: ${describeEvents(two)}`)
    return `single ok, two ok, cross-location=${two.hostSawWorktreeEvents ? 'yes' : 'no'}`
  } finally {
    await stopServeProcessAsync(state)
    stub.stop(true)
    state.servers = state.servers.filter(server => server !== stub)
  }
}

async function checkTui(bin: string, temp: string, env: NodeJS.ProcessEnv, state: CleanupState): Promise<string> {
  const project = join(temp, 'proj')
  if (!existsSync(join(project, '.git'))) await initGitProject(project, env)
  const session = `forge-verify-${process.pid}-${Date.now()}`
  state.tmuxSession = session
  try {
    await execChecked(
      'tmux',
      ['-L', session, 'new-session', '-d', '-s', session, '-x', '200', '-y', '50', bin, '--standalone', project],
      { env, timeout: 60_000 },
    )
    const deadline = Date.now() + 30_000
    let captured = ''
    while (Date.now() < deadline) {
      captured = (await exec('tmux', ['-L', session, 'capture-pane', '-p', '-t', session], { env })).stdout
      if (captured.trim().length > 0) break
      await Bun.sleep(1000)
    }
    for (let attempt = 0; attempt < 3; attempt++) {
      await exec('tmux', ['-L', session, 'send-keys', '-t', session, 'C-u'], { env })
      await exec('tmux', ['-L', session, 'send-keys', '-t', session, 'C-p'], { env })
      await Bun.sleep(1500)
      await exec('tmux', ['-L', session, 'send-keys', '-t', session, 'sandbox'], { env })
      await Bun.sleep(1500)
      captured = (await exec('tmux', ['-L', session, 'capture-pane', '-p', '-t', session], { env })).stdout
      if (
        captured.includes('Sandbox settings') &&
        captured.includes('Toggle sandbox') &&
        captured.includes('Build sandbox template')
      ) {
        return 'palette commands rendered'
      }
    }
    throw new Error(`TUI palette did not render Forge commands. Last pane:\n${captured.slice(-2000)}`)
  } finally {
    execSyncCommand('tmux', ['-L', session, 'kill-server'], { env, timeout: 30_000 })
    state.tmuxSession = undefined
  }
}

async function main(): Promise<void> {
  const args = parseVerifyArgs(process.argv.slice(2))
  if (args.help) {
    printHelp()
    return
  }

  const temp = mkdtempSync(join(tmpdir(), 'forge-verify-opencode-'))
  const paths = createIsolatedPaths(temp)
  const env = isolatedEnv(paths)
  const state: CleanupState = { servers: [], temp, keepTemp: args.keepTemp, cleaned: false, env }
  const outcomes: CheckOutcome[] = []
  const onSignal = (): void => {
    cleanup(state)
    process.exit(130)
  }
  process.once('SIGINT', onSignal)
  process.once('SIGTERM', onSignal)

  console.log(`Probe directory: ${temp}\n`)
  let bin = ''
  let targetVersion = ''

  try {
    await runCheck(outcomes, 'CLI binary', async () => {
      const resolved = await checkCliBinary(args, temp, env)
      bin = resolved.bin
      targetVersion = resolved.version
      return `opencode ${resolved.version}`
    })

    await runCheck(outcomes, 'Build Forge', () => checkBuild(args, env))

    await runCheck(
      outcomes,
      `Typecheck against @opencode/plugin@${targetVersion || 'target'}`,
      () => checkTypes(args, targetVersion, temp, env),
      args.skipTypes ? '--skip-types' : targetVersion ? undefined : 'CLI version unavailable',
    )

    const noBin = bin ? undefined : 'CLI binary unavailable'
    await runCheck(outcomes, 'Server plugin load', () => checkServerLoad(bin, temp, paths, env), noBin)
    await runCheck(outcomes, 'Code Mode loop-status tool', () => checkLoopStatus(bin, temp, paths, env, state), noBin)
    await runCheck(outcomes, 'Event stream and cross-location delivery', () => checkEvents(bin, temp, state), noBin)

    const tuiSkip = args.skipTui
      ? '--skip-tui'
      : !bin
        ? 'CLI binary unavailable'
        : commandExists('tmux', env)
          ? undefined
          : 'tmux not found in PATH'
    await runCheck(outcomes, 'TUI plugin load', () => checkTui(bin, temp, env, state), tuiSkip)
  } finally {
    cleanup(state)
  }

  printSummary(outcomes)
  if (outcomes.some(outcome => outcome.status === 'fail')) process.exitCode = 1
}

if (import.meta.main) {
  main().catch(err => {
    console.error(errorMessage(err))
    process.exit(1)
  })
}
