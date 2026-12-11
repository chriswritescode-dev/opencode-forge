import { z } from 'zod'
import { mkdtempSync, rmSync, writeFileSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'
import type {
  Logger,
  SandboxResources,
  SandboxSecretConfig,
  SandboxSecretViolationAction,
} from '../types'
import { runCommand, COMMAND_TIMEOUT_EXIT_CODE, type CommandResult } from './process'
import { MSB_SIZE_RE, SANDBOX_RESOURCE_DEFAULTS, type SandboxRuntimeSettings } from './loop-settings'
import { resolveSandboxSecret } from './secrets'
import { errorMessage } from '../utils/error-message'

export function sanitizeMsbName(raw: string): string {
  const name = raw
    .toLowerCase()
    .replace(/[^a-z0-9.+-]+/g, '-')
    .replace(/^[-.]+|[-.]+$/g, '')
    .substring(0, 60)
    .replace(/[-.]+$/g, '')
  return name || 'sandbox'
}

export function sandboxContainerName(worktreeName: string): string {
  return `forge-${sanitizeMsbName(worktreeName)}`
}

export interface SandboxWorkspace {
  hostDir: string
  containerDir: string
  readOnly?: boolean
}

export interface BuildMsbExecOpts {
  workdir?: string
  timeoutMs?: number
}

export function buildMsbExecArgs(name: string, command: string, opts?: BuildMsbExecOpts): string[] {
  const args = ['exec', name, '--no-tty', '--quiet']
  if (opts?.workdir) args.push('-w', opts.workdir)
  if (opts?.timeoutMs) args.push('--timeout', `${Math.ceil(opts.timeoutMs / 1000)}s`)
  args.push('--', 'sh', '-c', command)
  return args
}

export const SANDBOX_CACHE_DIR = '/opt/forge/cache'

export const SANDBOX_ROOT_DISK = '6g'

export const SANDBOX_WORKSPACE_QUOTA = '100g'

export function parseMsbCpus(raw: string | undefined, logger: Logger): number | undefined {
  if (raw === undefined || raw.trim() === '') return undefined
  const value = Number(raw)
  if (Number.isNaN(value) || !Number.isFinite(value)) {
    logger.log(`Sandbox: non-numeric --cpus value ${JSON.stringify(raw)} ignored`)
    return undefined
  }
  const floored = Math.floor(value)
  if (floored !== value) {
    logger.log(`Sandbox: msb --cpus is integer-only; rounding cpus="${raw}" down to ${floored}`)
  }
  return Math.max(1, floored)
}

export function normalizeMsbSize(raw: string | undefined, logger: Logger): string | undefined {
  if (raw === undefined || raw.trim() === '') return undefined
  if (!MSB_SIZE_RE.test(raw)) {
    logger.log(`Sandbox: unrecognized size value ${JSON.stringify(raw)} ignored`)
    return undefined
  }
  return raw.toLowerCase().replace(/b$/, '')
}

const MIB_PER_UNIT = new Map<string, number>([['k', 1 / 1024], ['m', 1], ['g', 1024]])

export function msbSizeToMib(size: string): number | undefined {
  const match = /^(?<amount>\d+(?:\.\d+)?)(?<unit>[kmg])b?$/i.exec(size.trim())
  const amount = match?.groups?.amount
  const unit = match?.groups?.unit
  if (amount === undefined || unit === undefined) return undefined
  const factor = MIB_PER_UNIT.get(unit.toLowerCase())
  if (factor === undefined) return undefined
  return Math.round(Number(amount) * factor)
}

const MSB_DEFAULT_SECRET_VIOLATION_ACTION: SandboxSecretViolationAction = 'block-and-log'

function normalizeSecrets(secrets: SandboxSecretConfig[] | undefined): SandboxSecretConfig[] {
  const out: SandboxSecretConfig[] = []
  for (const raw of secrets ?? []) {
    const resolved = resolveSandboxSecret(raw)
    if ('secret' in resolved) out.push(resolved.secret)
  }
  return out
}

function buildSecretFlags(secrets: SandboxSecretConfig[] | undefined): string[] {
  const flags: string[] = []
  for (const secret of normalizeSecrets(secrets)) {
    const options: string[] = []
    const headerFields = secret.substitution?.headerFields ?? []
    if (secret.substitution?.headers === false) options.push('no-headers')
    else if (headerFields.length > 0) options.push(`headers=[${headerFields.join(',')}]`)
    else options.push('headers=*')
    if (secret.substitution?.query) options.push('query')
    if (secret.substitution?.body) options.push('body')
    if (secret.passthrough && secret.passthrough.length > 0) {
      options.push(`passthrough=[${secret.passthrough.join(',')}]`)
    }
    flags.push('--secret', `${secret.env}:${options.join(',')}@${secret.hosts.join(',')}`)
  }
  return flags
}

interface MsbSecretConfDefinition {
  allow: string[]
  substitution: {
    headers: boolean
    query: boolean
    body: boolean
    header_fields?: string[]
  }
  passthrough?: string[]
  violation_action?: SandboxSecretViolationAction
  require_tls_identity?: boolean
}

function buildSecretConf(secrets: SandboxSecretConfig[] | undefined) {
  const entries = normalizeSecrets(secrets).map((secret) => {
    const headerFields = secret.substitution?.headerFields ?? []
    const substitution: MsbSecretConfDefinition['substitution'] = {
      headers: secret.substitution?.headers ?? true,
      query: secret.substitution?.query ?? false,
      body: secret.substitution?.body ?? false,
    }
    if (headerFields.length > 0) substitution.header_fields = headerFields
    const definition: MsbSecretConfDefinition = {
      allow: secret.hosts,
      substitution,
    }
    if (secret.passthrough && secret.passthrough.length > 0) definition.passthrough = secret.passthrough
    if (secret.violationAction !== undefined) definition.violation_action = secret.violationAction
    if (secret.requireTlsIdentity !== undefined) definition.require_tls_identity = secret.requireTlsIdentity
    return [secret.env, definition] as const
  })
  return Object.fromEntries<MsbSecretConfDefinition>(entries)
}

const EGRESS_ALLOW_ALL_TOKENS = new Set(['*', '**'])

export function egressAllowsAll(allow: string[] | undefined): boolean {
  return (allow ?? []).some((entry) => EGRESS_ALLOW_ALL_TOKENS.has(entry.trim()))
}

function egressHostRejectionReason(host: string): string | undefined {
  if (host.includes(',')) return 'commas separate rule tokens, not hosts'
  if (host.includes(':')) return 'port-qualified hosts need the tcp/udp rule form'
  if (host.includes('@')) return 'the @ character is reserved for rule targets'
  if (host === '*') return 'the bare wildcard is not a valid egress host'
  if (host.startsWith('*.') && host.slice(2).split('.').filter(Boolean).length < 2) {
    return 'wildcard suffixes need at least two labels'
  }
  if (host.startsWith('suffix=') && host.slice(7).split('.').filter(Boolean).length < 2) {
    return 'suffix= domains need at least two labels'
  }
  if (!host.includes('.') && !host.startsWith('domain=')) {
    return 'bare single-label hosts are ambiguous; use domain=name'
  }
  return undefined
}

function collectEgressHostTokens(allow: string[] | undefined, secrets: SandboxSecretConfig[] | undefined): string[] {
  const tokens: string[] = []
  for (const raw of allow ?? []) {
    const host = raw.trim()
    if (host) tokens.push(host)
  }
  for (const secret of normalizeSecrets(secrets)) {
    for (const host of secret.hosts) {
      const trimmed = host.trim()
      if (trimmed) tokens.push(trimmed)
    }
  }
  return tokens
}

export function buildNetworkAllow(
  allow: string[] | undefined,
  secrets: SandboxSecretConfig[] | undefined,
  logger?: Logger,
): string[] {
  if (egressAllowsAll(allow)) {
    logger?.log('Sandbox: wildcard allow-list leaves sandbox egress unrestricted')
    return []
  }
  const tokens = collectEgressHostTokens(allow, secrets)
  const hosts = new Set<string>()
  for (const host of tokens) {
    const reason = egressHostRejectionReason(host)
    if (reason) {
      logger?.log(`Sandbox: skipping egress host ${JSON.stringify(host)}: ${reason}`)
      continue
    }
    hosts.add(host)
  }
  const result = [...hosts]
  if (logger && tokens.length > 0 && result.length === 0) {
    logger.log('Sandbox: every configured egress host was rejected as invalid; sandbox egress is fully denied')
  }
  return result
}

export function egressRestrictionRequested(
  allow: string[] | undefined,
  secrets: SandboxSecretConfig[] | undefined,
): boolean {
  if (egressAllowsAll(allow)) return false
  return collectEgressHostTokens(allow, secrets).length > 0
}

export function dockerDataVolumeName(containerName: string): string {
  return `${sanitizeMsbName(containerName)}-docker-data`
}

export function cacheDiskVolumeName(containerName: string): string {
  return `${sanitizeMsbName(containerName)}-cache-data`
}

export function buildMsbCreateArgs(
  name: string,
  workspaces: SandboxWorkspace[],
  opts: {
    image: string
    memory?: string
    cpus?: number
    networkAllow?: string[]
    restrictEgress?: boolean
    dockerDisk?: string
    cacheDisk?: string
    env?: string[]
    vars?: Record<string, string>
    secrets?: SandboxSecretConfig[]
    secretConfPath?: string
    allowLan?: boolean
    idleTimeout?: string
    publishedPorts?: number[]
  },
): string[] {
  if (workspaces.length === 0) {
    throw new Error('buildMsbCreateArgs requires at least one workspace')
  }
  const args = ['create', opts.image, '--name', name, '--quiet', '--root-disk', SANDBOX_ROOT_DISK]
  if (opts.cpus !== undefined) args.push('-c', String(opts.cpus))
  if (opts.memory) args.push('-m', opts.memory)
  if (opts.idleTimeout) args.push('--idle-timeout', opts.idleTimeout)
  if (opts.publishedPorts !== undefined && opts.publishedPorts.length > 0) {
    for (const port of opts.publishedPorts) {
      args.push('-p', `127.0.0.1:${port}:${port}`)
    }
  }
  for (const ws of workspaces) {
    args.push(
      '-v',
      ws.readOnly
        ? `${ws.hostDir}:${ws.containerDir}:ro`
        : `${ws.hostDir}:${ws.containerDir}:quota=${SANDBOX_WORKSPACE_QUOTA}`,
    )
  }
  const dockerDisk = opts.dockerDisk || SANDBOX_RESOURCE_DEFAULTS.dockerDisk
  args.push('--mount-named', `${dockerDataVolumeName(name)}:/var/lib/docker:kind=disk,size=${dockerDisk}`)
  const cacheDisk = opts.cacheDisk || SANDBOX_RESOURCE_DEFAULTS.cacheDisk
  args.push('--mount-named', `${cacheDiskVolumeName(name)}:${SANDBOX_CACHE_DIR}:kind=disk,size=${cacheDisk}`)
  const restrictEgress =
    opts.restrictEgress === true || (opts.networkAllow ?? []).some((host) => host.trim() !== '')
  if (restrictEgress) {
    if (opts.publishedPorts !== undefined && opts.publishedPorts.length > 0) args.push('--net-default-egress', 'deny')
    else args.push('--net-default', 'deny')
    for (const host of opts.networkAllow ?? []) {
      const trimmed = host.trim()
      if (trimmed) args.push('--net-rule', `allow@${trimmed}`)
    }
    if (opts.allowLan) args.push('--net-rule', 'allow@private')
  } else if (opts.allowLan) {
    args.push('--net', 'public,private')
  }
  const vars = opts.vars ?? {}
  for (const rawName of opts.env ?? []) {
    const name = rawName.trim()
    if (!name || name.includes('=') || Object.hasOwn(vars, name)) continue
    args.push('-e', name)
  }
  for (const [name, value] of Object.entries(vars)) {
    args.push('-e', `${name}=${value}`)
  }
  if (opts.secretConfPath) args.push('--secret-conf', opts.secretConfPath)
  else args.push(...buildSecretFlags(opts.secrets))
  return args
}

export type SandboxState = 'running' | 'stopped' | 'transient' | 'missing' | 'unknown'

export interface ImageReferenceParts {
  repository: string
  tag: string
}

const jsonValueSchema = z.json()

export interface MsbSandboxEntry {
  name: string
  status: string
  state: SandboxState
}

export function mapMsbStatus(status: string): SandboxState {
  switch (status.toLowerCase()) {
    case 'running':
      return 'running'
    case 'stopped':
    case 'crashed':
      return 'stopped'
    case 'created':
    case 'starting':
    case 'draining':
    case 'paused':
      return 'transient'
    default:
      return 'unknown'
  }
}

const msbSandboxEntrySchema = z.looseObject({
  name: z.string().min(1),
  status: z.string().optional().catch(undefined),
})

function decodeMsbJson(stdout: string): z.infer<typeof jsonValueSchema> | undefined {
  try {
    const parsed = jsonValueSchema.safeParse(JSON.parse(stdout))
    return parsed.success ? parsed.data : undefined
  } catch {
    return undefined
  }
}

export function parseMsbSandboxListOrNull(stdout: string): MsbSandboxEntry[] | null {
  if (stdout.trim() === '') return []
  const data = decodeMsbJson(stdout)
  if (data === undefined) return null
  const entries = z.array(z.unknown()).safeParse(data)
  if (!entries.success) return null
  const out: MsbSandboxEntry[] = []
  for (const raw of entries.data) {
    const entry = msbSandboxEntrySchema.safeParse(raw)
    if (!entry.success) continue
    const status = entry.data.status ?? ''
    out.push({ name: entry.data.name, status, state: mapMsbStatus(status) })
  }
  return out
}

export function parseMsbSandboxList(stdout: string): MsbSandboxEntry[] {
  return parseMsbSandboxListOrNull(stdout) ?? []
}

const msbInspectEnvelopeSchema = z.looseObject({
  config: z.looseObject({
    network: z.looseObject({
      secrets: jsonValueSchema.optional(),
    }),
  }),
})

const msbSecretListSchema = z.looseObject({
  secrets: z.array(z.unknown()),
})

const msbSecretEntrySchema = z.looseObject({
  env_var: z.string().min(1).optional().catch(undefined),
  require_tls_identity: z.boolean().optional().catch(undefined),
  violation_action: z.string().nullable().optional().catch(undefined),
  passthrough_hosts: z.array(z.unknown()).optional().catch(undefined),
})

export interface MsbBoundSecret {
  env: string
  requireTlsIdentity: boolean
  violationAction?: string
  hasPassthrough: boolean
}

export function parseMsbInspectSecrets(stdout: string): MsbBoundSecret[] | null {
  const data = decodeMsbJson(stdout)
  if (data === undefined) return null
  const envelope = msbInspectEnvelopeSchema.safeParse(data)
  if (!envelope.success) return null
  const secrets = envelope.data.config.network.secrets
  if (secrets === undefined || secrets === null) return []
  const list = msbSecretListSchema.safeParse(secrets)
  if (!list.success) return null
  const out: MsbBoundSecret[] = []
  for (const raw of list.data.secrets) {
    const entry = msbSecretEntrySchema.safeParse(raw)
    if (!entry.success || entry.data.env_var === undefined) continue
    const bound: MsbBoundSecret = {
      env: entry.data.env_var,
      requireTlsIdentity: entry.data.require_tls_identity ?? true,
      hasPassthrough: (entry.data.passthrough_hosts?.length ?? 0) > 0,
    }
    const violationAction = entry.data.violation_action ?? undefined
    if (violationAction !== undefined) bound.violationAction = violationAction
    out.push(bound)
  }
  return out
}

const msbInspectEnvEnvelopeSchema = z.looseObject({
  config: z.looseObject({
    env: jsonValueSchema.optional(),
  }),
})

const msbEnvEntrySchema = z.looseObject({
  key: z.string().min(1).optional().catch(undefined),
  value: z.string().optional().catch(undefined),
})

export function parseMsbInspectEnv(stdout: string): Record<string, string> | null {
  const data = decodeMsbJson(stdout)
  if (data === undefined) return null
  const envelope = msbInspectEnvEnvelopeSchema.safeParse(data)
  if (!envelope.success) return null
  const env = envelope.data.config.env
  if (env === undefined || env === null) return {}
  const entries = z.array(z.unknown()).safeParse(env)
  if (!entries.success) return null
  const out: Record<string, string> = {}
  for (const raw of entries.data) {
    const entry = msbEnvEntrySchema.safeParse(raw)
    if (!entry.success || entry.data.key === undefined || entry.data.value === undefined) return null
    out[entry.data.key] = entry.data.value
  }
  return out
}

const msbRuntimeSettingsEnvelopeSchema = z.looseObject({
  config: z.looseObject({
    resources: z.looseObject({
      cpus: z.number(),
      memory_mib: z.number(),
    }),
    network: jsonValueSchema.optional(),
  }),
})

const msbNetworkPolicySchema = z.looseObject({
  policy: z.looseObject({
    rules: z.array(jsonValueSchema),
  }),
})

const msbPolicyRuleSchema = z.looseObject({
  action: z.string(),
  direction: z.string().optional(),
  destination: z.looseObject({
    group: z.string().optional(),
  }),
})

const msbPublishedPortSchema = z.looseObject({
  host_port: z.number(),
  protocol: z.string().optional(),
})

function resolvePublishedPorts(network: z.infer<typeof jsonValueSchema> | undefined): number[] | undefined {
  const withPorts = z.looseObject({ ports: z.array(z.unknown()) }).safeParse(network)
  if (!withPorts.success) return undefined
  const ports: number[] = []
  for (const raw of withPorts.data.ports) {
    const entry = msbPublishedPortSchema.safeParse(raw)
    if (entry.success && (entry.data.protocol === undefined || entry.data.protocol.toLowerCase() === 'tcp')) {
      ports.push(entry.data.host_port)
    }
  }
  if (ports.length === 0) return undefined
  return ports.sort((a, b) => a - b)
}

function isAllowLanRule(rule: z.infer<typeof jsonValueSchema>): boolean {
  const parsed = msbPolicyRuleSchema.safeParse(rule)
  return (
    parsed.success
    && parsed.data.action === 'allow'
    && parsed.data.direction !== 'ingress'
    && parsed.data.destination.group === 'private'
  )
}

export function parseMsbInspectRuntimeSettings(stdout: string): SandboxRuntimeSettings | null {
  const data = decodeMsbJson(stdout)
  if (data === undefined) return null
  const envelope = msbRuntimeSettingsEnvelopeSchema.safeParse(data)
  if (!envelope.success) return null
  const { resources, network } = envelope.data.config
  const policy = msbNetworkPolicySchema.safeParse(network)
  const rules = policy.success ? policy.data.policy.rules : []
  const allowLan = rules.some((rule) => isAllowLanRule(rule))
  const settings: SandboxRuntimeSettings = {
    cpus: resources.cpus,
    memoryMib: resources.memory_mib,
    allowLan,
  }
  const publishedPorts = resolvePublishedPorts(network)
  if (publishedPorts !== undefined) settings.publishedPorts = publishedPorts
  return settings
}

const msbImageEntrySchema = z.looseObject({
  reference: z.string().min(1).optional().catch(undefined),
})

export function parseMsbImageList(stdout: string): string[] {
  const data = decodeMsbJson(stdout)
  if (data === undefined) return []
  const entries = z.array(z.unknown()).safeParse(data)
  if (!entries.success) return []
  const references: string[] = []
  for (const raw of entries.data) {
    const entry = msbImageEntrySchema.safeParse(raw)
    if (!entry.success || entry.data.reference === undefined) continue
    references.push(entry.data.reference)
  }
  return references
}

function splitImageReference(ref: string): ImageReferenceParts {
  const lastSlash = ref.lastIndexOf('/')
  const lastColon = ref.lastIndexOf(':')
  if (lastColon > lastSlash) {
    return { repository: ref.slice(0, lastColon), tag: ref.slice(lastColon + 1) }
  }
  return { repository: ref, tag: 'latest' }
}

export function msbImageMatches(references: string[], ref: string): boolean {
  const { repository: name, tag } = splitImageReference(ref)
  return references.some((reference) => {
    const { repository, tag: entryTag } = splitImageReference(reference)
    return entryTag === tag && (repository === name || repository.endsWith(`/${name}`))
  })
}

export type MsbAvailability =
  | { available: true }
  | { available: false; reason: 'not-installed' | 'host-unsupported' | 'unknown'; detail?: string }

export type MsbTemplateStatus =
  | { kind: 'present' }
  | { kind: 'missing' }
  | { kind: 'failed'; detail: string }
  | { kind: 'unknown'; detail: string }

export type CommandRunner = (
  args: string[],
  opts?: { timeout?: number; stdin?: string; abort?: AbortSignal; env?: Record<string, string> },
) => Promise<CommandResult>

export const MSB_INSTALL_COMMAND = 'curl -fsSL https://install.microsandbox.dev | sh'

const MSB_QUERY_TIMEOUT = 30000
const MSB_NOT_INSTALLED_RE = /ENOENT|command not found/i

export async function checkMsbAvailability(run: CommandRunner): Promise<MsbAvailability> {
  let result: CommandResult
  try {
    result = await run(['doctor'], { timeout: MSB_QUERY_TIMEOUT })
  } catch {
    return { available: false, reason: 'unknown' }
  }
  if (result.exitCode === 0) {
    return { available: true }
  }
  if (result.exitCode === COMMAND_TIMEOUT_EXIT_CODE) {
    return {
      available: false,
      reason: 'unknown',
      detail: `\`msb doctor\` did not answer within ${MSB_QUERY_TIMEOUT}ms`,
    }
  }
  const combined = `${result.stdout}\n${result.stderr}`
  if (MSB_NOT_INSTALLED_RE.test(combined)) {
    return { available: false, reason: 'not-installed' }
  }
  return { available: false, reason: 'host-unsupported', detail: combined.trim() }
}

export function describeMsbUnavailable(
  result: Extract<MsbAvailability, { available: false }>,
): string {
  switch (result.reason) {
    case 'not-installed':
      return `The msb sandbox CLI is not installed. Install it with \`${MSB_INSTALL_COMMAND}\`, then try again.`
    case 'host-unsupported':
      return 'This host cannot run microVMs. Run `msb doctor` for details, then try again.'
    case 'unknown':
      return `Could not determine sandbox availability. ${result.detail ?? 'Unknown error.'}`
  }
}

export const MSB_DEFAULT_TIMEOUT = 120000

export interface CreateSandboxOpts {
  image: string
  resources?: SandboxResources
  networkAllow?: string[]
  restrictEgress?: boolean
  env?: string[]
  vars?: Record<string, string>
  secrets?: SandboxSecretConfig[]
  secretEnv?: Record<string, string>
  allowLan?: boolean
  idleTimeout?: string
  publishedPorts?: number[]
}

export interface SandboxExecOpts {
  timeout?: number
  cwd?: string
  abort?: AbortSignal
}

export type SecretRefreshResult = { ok: true } | { ok: false; reason: string }

export interface SandboxRuntime {
  checkAvailable(): Promise<MsbAvailability>
  checkTemplate(ref: string): Promise<MsbTemplateStatus>
  loadTemplate(tarPath: string, ref: string): Promise<void>
  createSandbox(name: string, workspaces: SandboxWorkspace[], opts: CreateSandboxOpts): Promise<void>
  removeSandbox(name: string): Promise<void>
  exec(name: string, command: string, opts?: SandboxExecOpts): Promise<CommandResult>
  getSandboxState(name: string): Promise<SandboxState>
  sandboxContainerName(worktreeName: string): string
  listSandboxesByPrefix(prefix: string): Promise<string[]>
  refreshSandboxSecrets(
    name: string,
    secrets: SandboxSecretConfig[],
    secretEnv?: Record<string, string>,
  ): Promise<SecretRefreshResult>
  startSandbox(name: string, secretEnv?: Record<string, string>): Promise<void>
  readSandboxSettings(name: string): Promise<SandboxRuntimeSettings | null>
  readSandboxEnv(name: string): Promise<Record<string, string> | null>
  resizeSandbox(name: string, resources: Pick<SandboxResources, 'cpus' | 'memory'>): Promise<void>
}

const MSB_TEMPLATE_LOAD_TIMEOUT = 600000
const MSB_REMOVE_MISSING_RE = /not found|no such sandbox|unknown sandbox|does not exist/i
const MSB_VOLUME_REMOVE_MISSING_RE = /not found|no such volume|unknown volume|does not exist/i

const MSB_CREATE_EXISTS_RE = /already exists/i
const MSB_PORT_IN_USE_RE = /address already in use|port is already bound/i

export class MsbPortInUseError extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'MsbPortInUseError'
  }
}

export function createMsbRuntime(logger: Logger, opts?: { run?: CommandRunner }): SandboxRuntime {
  const run: CommandRunner =
    opts?.run ?? ((args, o) => runCommand('msb', args, {
      ...o,
      env: o?.env ? { ...process.env, ...o.env } : undefined,
      logger,
      logLabel: 'msb',
    }))

  async function checkAvailable(): Promise<MsbAvailability> {
    return checkMsbAvailability(run)
  }

  async function checkTemplate(ref: string): Promise<MsbTemplateStatus> {
    let result: CommandResult
    try {
      result = await run(['images', '--format', 'json'])
    } catch (err) {
      return { kind: 'unknown', detail: errorMessage(err) }
    }
    if (result.exitCode === COMMAND_TIMEOUT_EXIT_CODE) {
      return { kind: 'unknown', detail: '`msb images` did not answer in time' }
    }
    if (result.exitCode !== 0) {
      return {
        kind: 'failed',
        detail: result.stderr.trim() || result.stdout.trim() || `msb images exited with code ${result.exitCode}`,
      }
    }
    return msbImageMatches(parseMsbImageList(result.stdout), ref) ? { kind: 'present' } : { kind: 'missing' }
  }

  async function loadTemplate(tarPath: string, ref: string): Promise<void> {
    const result = await run(['load', '--input', tarPath, '--tag', ref, '--quiet'], {
      timeout: MSB_TEMPLATE_LOAD_TIMEOUT,
    })
    if (result.exitCode !== 0) {
      throw new Error(`Failed to load sandbox template: ${result.stderr || result.stdout}`)
    }
  }

  async function createSandbox(
    name: string,
    workspaces: SandboxWorkspace[],
    opts: CreateSandboxOpts,
  ): Promise<void> {
    const needsSecretConf = normalizeSecrets(opts.secrets).some(
      (secret) => secret.requireTlsIdentity === false || secret.violationAction !== undefined,
    )
    let confDir: string | undefined
    try {
      let secretConfPath: string | undefined
      if (needsSecretConf) {
        confDir = mkdtempSync(join(tmpdir(), 'forge-msb-'))
        secretConfPath = join(confDir, 'secrets.yaml')
        writeFileSync(secretConfPath, JSON.stringify(buildSecretConf(opts.secrets)), { mode: 0o600 })
      }
      const args = buildMsbCreateArgs(name, workspaces, {
        image: opts.image,
        memory: normalizeMsbSize(opts.resources?.memory, logger),
        cpus: parseMsbCpus(opts.resources?.cpus, logger),
        networkAllow: opts.networkAllow,
        restrictEgress: opts.restrictEgress,
        dockerDisk: normalizeMsbSize(opts.resources?.dockerDisk, logger),
        cacheDisk: normalizeMsbSize(opts.resources?.cacheDisk, logger),
        env: opts.env,
        vars: opts.vars,
        secrets: opts.secrets,
        secretConfPath,
        allowLan: opts.allowLan,
        idleTimeout: opts.idleTimeout,
        publishedPorts: opts.publishedPorts,
      })
      const result = await run(args, { timeout: MSB_DEFAULT_TIMEOUT, env: opts.secretEnv })
      if (result.exitCode !== 0) {
        const combined = `${result.stdout}\n${result.stderr}`
        if (MSB_PORT_IN_USE_RE.test(combined)) {
          throw new MsbPortInUseError(`Failed to create sandbox: ${result.stderr}`)
        }
        if (!MSB_CREATE_EXISTS_RE.test(combined)) {
          throw new Error(`Failed to create sandbox: ${result.stderr}`)
        }
        logger.log(
          `Sandbox: msb reports ${name} already exists but it was not reusable (orphaned state); recreating with --replace`,
        )
        const replaced = await run([...args, '--replace'], { timeout: MSB_DEFAULT_TIMEOUT, env: opts.secretEnv })
        if (replaced.exitCode !== 0) {
          const replacedCombined = `${replaced.stdout}\n${replaced.stderr}`
          if (MSB_PORT_IN_USE_RE.test(replacedCombined)) {
            throw new MsbPortInUseError(`Failed to create sandbox: ${replaced.stderr}`)
          }
          throw new Error(`Failed to create sandbox: ${replaced.stderr}`)
        }
      }
    } finally {
      if (confDir) rmSync(confDir, { recursive: true, force: true })
    }
  }

  async function removeNamedVolumes(volumes: string[]): Promise<void> {
    const result = await run(['volume', 'rm', ...volumes])
    if (result.exitCode !== 0 && !MSB_VOLUME_REMOVE_MISSING_RE.test(`${result.stdout}\n${result.stderr}`)) {
      throw new Error(`Failed to remove named volumes: ${result.stderr || result.stdout}`)
    }
  }

  async function removeSandbox(name: string): Promise<void> {
    const result = await run(['rm', '--force', name])
    if (result.exitCode !== 0 && !MSB_REMOVE_MISSING_RE.test(`${result.stdout}\n${result.stderr}`)) {
      throw new Error(`Failed to remove sandbox: ${result.stderr || result.stdout}`)
    }
    const volumes = [dockerDataVolumeName(name), cacheDiskVolumeName(name)]
    try {
      await removeNamedVolumes(volumes)
    } catch (err) {
      const errMsg = err instanceof Error ? err.message : String(err)
      logger.log(`Sandbox: failed to remove named volumes ${volumes.join(', ')} for ${name}: ${errMsg}`)
    }
  }

  async function exec(name: string, command: string, opts?: SandboxExecOpts): Promise<CommandResult> {
    const timeout = opts?.timeout ?? MSB_DEFAULT_TIMEOUT
    const args = buildMsbExecArgs(name, command, { workdir: opts?.cwd, timeoutMs: timeout })
    return run(args, { timeout, abort: opts?.abort })
  }

  async function getSandboxState(name: string): Promise<SandboxState> {
    let result: CommandResult
    try {
      result = await run(['ls', '--format', 'json'], { timeout: MSB_QUERY_TIMEOUT })
    } catch {
      return 'unknown'
    }
    if (result.exitCode !== 0) return 'unknown'
    const entries = parseMsbSandboxListOrNull(result.stdout)
    if (!entries) return 'unknown'
    const entry = entries.find((e) => e.name === name)
    if (!entry) return 'missing'
    return entry.state
  }

  async function listSandboxesByPrefix(prefix: string): Promise<string[]> {
    try {
      const result = await run(['ls', '--format', 'json'], { timeout: MSB_QUERY_TIMEOUT })
      if (result.exitCode !== 0) return []
      return parseMsbSandboxList(result.stdout)
        .map((e) => e.name)
        .filter((n) => n.startsWith(prefix))
    } catch {
      return []
    }
  }

  async function refreshSandboxSecrets(
    name: string,
    secrets: SandboxSecretConfig[],
    secretEnv?: Record<string, string>,
  ): Promise<SecretRefreshResult> {
    const inspectFailure: SecretRefreshResult = {
      ok: false,
      reason: 'could not read the bound secrets from msb inspect',
    }
    let bound: MsbBoundSecret[]
    try {
      const inspect = await run(['inspect', name, '--format', 'json'], { timeout: MSB_QUERY_TIMEOUT })
      if (inspect.exitCode !== 0) return inspectFailure
      const parsed = parseMsbInspectSecrets(inspect.stdout)
      if (parsed === null) return inspectFailure
      bound = parsed
    } catch {
      return inspectFailure
    }

    const desired = normalizeSecrets(secrets)
    const desiredNames = new Set(desired.map((s) => s.env))
    const stale = bound.map((s) => s.env).filter((n) => !desiredNames.has(n))
    if (stale.length === 0 && desired.length === 0) return { ok: true }

    for (const secret of desired) {
      const current = bound.find((b) => b.env === secret.env)
      const frozen =
        (secret.requireTlsIdentity ?? true) !== (current?.requireTlsIdentity ?? true)
        || (secret.violationAction ?? MSB_DEFAULT_SECRET_VIOLATION_ACTION)
          !== (current?.violationAction ?? MSB_DEFAULT_SECRET_VIOLATION_ACTION)
        || (current?.hasPassthrough === true && (secret.passthrough === undefined || secret.passthrough.length === 0))
      if (frozen) {
        return {
          ok: false,
          reason: `secret ${secret.env}: requireTlsIdentity, violationAction, and removing every passthrough host are fixed when the sandbox is created; remove the sandbox with \`msb rm --force ${name}\` so it is recreated with the configured secrets`,
        }
      }
    }

    const args = [
      'modify',
      name,
      '--restart',
      ...stale.flatMap((staleName) => ['--secret-rm', staleName]),
      ...buildSecretFlags(secrets),
    ]
    try {
      const result = await run(args, { timeout: MSB_DEFAULT_TIMEOUT, env: secretEnv })
      if (result.exitCode !== 0) {
        return { ok: false, reason: (result.stderr || result.stdout).trim() || 'msb modify failed' }
      }
      return { ok: true }
    } catch (err) {
      return { ok: false, reason: err instanceof Error ? err.message : String(err) }
    }
  }

  async function startSandbox(name: string, secretEnv?: Record<string, string>): Promise<void> {
    const result = await run(['start', name], { timeout: MSB_DEFAULT_TIMEOUT, env: secretEnv })
    if (result.exitCode !== 0) {
      throw new Error(`Failed to start sandbox ${name}: ${result.stderr || result.stdout}`)
    }
  }

  async function readSandboxSettings(name: string): Promise<SandboxRuntimeSettings | null> {
    try {
      const result = await run(['inspect', name, '--format', 'json'], { timeout: MSB_QUERY_TIMEOUT })
      return result.exitCode === 0 ? parseMsbInspectRuntimeSettings(result.stdout) : null
    } catch {
      return null
    }
  }

  async function readSandboxEnv(name: string): Promise<Record<string, string> | null> {
    try {
      const result = await run(['inspect', name, '--format', 'json'], { timeout: MSB_QUERY_TIMEOUT })
      return result.exitCode === 0 ? parseMsbInspectEnv(result.stdout) : null
    } catch {
      return null
    }
  }

  async function resizeSandbox(name: string, resources: Pick<SandboxResources, 'cpus' | 'memory'>): Promise<void> {
    const cpus = parseMsbCpus(resources.cpus, logger)
    const memory = normalizeMsbSize(resources.memory, logger)
    if (cpus === undefined && memory === undefined) return
    const args = ['modify', name, '--restart']
    if (cpus !== undefined) args.push('--cpus', String(cpus))
    if (memory !== undefined) args.push('--memory', memory)
    const result = await run(args, { timeout: MSB_DEFAULT_TIMEOUT })
    if (result.exitCode !== 0) {
      throw new Error(`Failed to resize sandbox ${name}: ${result.stderr || result.stdout}`)
    }
  }

  return {
    checkAvailable,
    checkTemplate,
    loadTemplate,
    createSandbox,
    removeSandbox,
    exec,
    getSandboxState,
    sandboxContainerName,
    listSandboxesByPrefix,
    refreshSandboxSecrets,
    startSandbox,
    readSandboxSettings,
    readSandboxEnv,
    resizeSandbox,
  }
}
