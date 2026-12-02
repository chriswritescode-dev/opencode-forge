import { z } from 'zod'
import type { WorkspaceExtra } from '../client/port'
import type { Logger, LoopSandboxSettings, SandboxOverrides, SandboxResources, SandboxSecretConfig } from '../types'
import { resolveSandboxSecret } from './secrets'
import { PUBLISHED_PORTS_PER_SANDBOX, type PublishedPortRange } from './published-port'

export const MSB_SIZE_RE = /^\d+(\.\d+)?[kmg]b?$/i

export const SANDBOX_RESOURCE_DEFAULTS: Readonly<Required<SandboxResources>> = {
  memory: '8g',
  cpus: '4',
  dockerDisk: '16g',
  cacheDisk: '16g',
}

export const LOOP_SANDBOX_EXTRA_KEY = 'loopSandbox'

const SIZE_RESOURCE_KEYS = ['memory', 'dockerDisk', 'cacheDisk'] as const

export function isSandboxSize(value: string): boolean {
  return MSB_SIZE_RE.test(value.trim())
}

export function isSandboxCpuCount(value: string): boolean {
  return /^[1-9]\d*$/.test(value.trim())
}

export type LoopSandboxSettingsInput = WorkspaceExtra['loopSandbox']

const rawLoopSandboxResourcesSchema = z.looseObject({
  memory: z.string().optional().catch(undefined),
  cpus: z.string().optional().catch(undefined),
  dockerDisk: z.string().optional().catch(undefined),
  cacheDisk: z.string().optional().catch(undefined),
})

const rawLoopSandboxSettingsSchema = z.looseObject({
  enabled: z.boolean().optional().catch(undefined),
  allowLan: z.boolean().optional().catch(undefined),
  resources: rawLoopSandboxResourcesSchema.optional().catch(undefined),
  secrets: z.array(z.unknown()).optional().catch(undefined),
  secretProvider: z.string().optional().catch(undefined),
})

export function readLoopSandboxSettings(value: LoopSandboxSettingsInput): LoopSandboxSettings | undefined {
  const parsed = rawLoopSandboxSettingsSchema.safeParse(value)
  if (!parsed.success) return undefined
  const rawSettings = parsed.data
  const resources: SandboxResources = {}
  const rawResources = rawSettings.resources
  if (rawResources?.cpus !== undefined && isSandboxCpuCount(rawResources.cpus)) resources.cpus = rawResources.cpus.trim()
  for (const key of SIZE_RESOURCE_KEYS) {
    const size = rawResources?.[key]
    if (size !== undefined && isSandboxSize(size)) resources[key] = size.trim().toLowerCase()
  }
  const settings: LoopSandboxSettings = {}
  if (rawSettings.enabled !== undefined) settings.enabled = rawSettings.enabled
  if (Object.keys(resources).length > 0) settings.resources = resources
  if (rawSettings.allowLan !== undefined) settings.allowLan = rawSettings.allowLan
  const secrets: SandboxSecretConfig[] = []
  for (const raw of rawSettings.secrets ?? []) {
    const resolved = resolveSandboxSecret(raw)
    if ('secret' in resolved) secrets.push(resolved.secret)
  }
  if (secrets.length > 0) settings.secrets = secrets
  const secretProvider = rawSettings.secretProvider?.trim() ?? ''
  if (secretProvider) settings.secretProvider = secretProvider
  return Object.keys(settings).length > 0 ? settings : undefined
}

export function readSandboxOverrides(value: LoopSandboxSettingsInput): SandboxOverrides | undefined {
  const { enabled: _enabled, ...overrides } = readLoopSandboxSettings(value) ?? {}
  return Object.keys(overrides).length > 0 ? overrides : undefined
}

export function resolveSandboxAllowLan(configAllowLan?: boolean, override?: SandboxOverrides): boolean {
  return override?.allowLan ?? configAllowLan ?? false
}

export interface SandboxRuntimeSettings {
  cpus: number
  memoryMib: number
  allowLan: boolean
  publishedPorts?: number[]
}

export const DEFAULT_PUBLISHED_PORT_RANGE: PublishedPortRange = { start: 28100, end: 28129 }

export function resolvePublishedPortRange(
  config: { start: number; end: number } | false | null | undefined,
  logger: Logger,
): PublishedPortRange | undefined {
  if (config === undefined) return { ...DEFAULT_PUBLISHED_PORT_RANGE }
  if (config === false) return undefined
  if (
    config !== null &&
    Number.isInteger(config.start) &&
    Number.isInteger(config.end) &&
    config.start >= 1024 &&
    config.start <= config.end &&
    config.end <= 65535 &&
    config.end - config.start + 1 >= PUBLISHED_PORTS_PER_SANDBOX
  ) {
    return { start: config.start, end: config.end }
  }
  logger.log(
    `Sandbox: invalid sandbox.network.publishedPorts ${JSON.stringify(config)}; using ${DEFAULT_PUBLISHED_PORT_RANGE.start}-${DEFAULT_PUBLISHED_PORT_RANGE.end}`,
  )
  return { ...DEFAULT_PUBLISHED_PORT_RANGE }
}

export function resolveSandboxResources(config?: SandboxResources, override?: SandboxResources): Required<SandboxResources> {
  return {
    memory: override?.memory ?? config?.memory ?? SANDBOX_RESOURCE_DEFAULTS.memory,
    cpus: override?.cpus ?? config?.cpus ?? SANDBOX_RESOURCE_DEFAULTS.cpus,
    dockerDisk: override?.dockerDisk ?? config?.dockerDisk ?? SANDBOX_RESOURCE_DEFAULTS.dockerDisk,
    cacheDisk: override?.cacheDisk ?? config?.cacheDisk ?? SANDBOX_RESOURCE_DEFAULTS.cacheDisk,
  }
}

export function loopSandboxWorkspaceExtra(settings: LoopSandboxSettings | undefined): WorkspaceExtra {
  return settings ? { [LOOP_SANDBOX_EXTRA_KEY]: settings } : {}
}
