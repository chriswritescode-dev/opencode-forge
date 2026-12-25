import type { JsonObject } from './utils/json-schema'

export interface LoggingConfig {
  enabled: boolean
  file: string
  debug?: boolean
}
export interface Logger {
  log: (message: string, ...args: unknown[]) => void
  error: (message: string, ...args: unknown[]) => void
  debug: (message: string, ...args: unknown[]) => void
}

export interface WorktreeLoggingConfig {
  enabled?: boolean
  directory?: string
}

export interface PostActionConfig {
  enabled?: boolean
  skill?: string
  prompt?: string
  model?: string
  variant?: string
  agent?: string
}

export interface CodeGraphConfig {
  install?: boolean
  enabled?: boolean
}

export type LoopPermissionRuleConfig = string | { permission: string; pattern?: string }

export interface LoopPermissionsConfig {
  deny?: LoopPermissionRuleConfig[]
}

export interface LoopConfig {
  enabled?: boolean
  defaultMaxIterations?: number
  cleanupWorktree?: boolean
  stallTimeoutMs?: number
  worktreeLogging?: WorktreeLoggingConfig
  postAction?: PostActionConfig
  maxConsecutiveStalls?: number
  busyStallTimeoutMs?: number
  modelInputLimit?: number
  allowExternalDirectories?: string[]
  worktreeOpencodeConfig?: JsonObject
  permissions?: LoopPermissionsConfig
  executionAgent?: string
  auditorAgent?: string
}

export type SandboxSecretViolationAction = 'block' | 'block-and-log' | 'block-and-terminate'

export interface SandboxSecretSubstitution {
  headers?: boolean
  headerFields?: string[]
  query?: boolean
  body?: boolean
}

export interface SandboxSecretConfig {
  env: string
  file?: string
  hosts: string[]
  vars?: Record<string, string>
  substitution?: SandboxSecretSubstitution
  passthrough?: string[]
  violationAction?: SandboxSecretViolationAction
  requireTlsIdentity?: boolean
}

export interface SandboxNetworkConfig {
  env?: string[]
  envFiles?: Record<string, string>
  vars?: Record<string, string>
  allow?: string[]
  secrets?: SandboxSecretConfig[]
  allowLan?: boolean
  publishedPorts?: { start: number; end: number } | false
}

export interface SandboxResources {
  memory?: string
  cpus?: string
  dockerDisk?: string
  cacheDisk?: string
}

export interface SandboxOverrides {
  resources?: SandboxResources
  allowLan?: boolean
  secrets?: SandboxSecretConfig[]
  secretProvider?: string
}

export interface LoopSandboxSettings extends SandboxOverrides {
  enabled?: boolean
}

export interface SandboxMountConfig {
  host: string
  readonly?: boolean
}

export interface SandboxModeDenyConfig {
  deny?: AutoApproveDenyRule[]
}

export interface SandboxPermissionsConfig {
  sandboxed?: SandboxModeDenyConfig
  host?: SandboxModeDenyConfig
}

export interface SandboxImageExtensionConfig {
  dockerfile: string
  context: string
}

export interface SandboxConfig {
  mode?: 'msb'
  enabled?: boolean
  image?: string
  resources?: SandboxResources
  mountProjectReadonly?: boolean
  mounts?: SandboxMountConfig[]
  network?: SandboxNetworkConfig
  autoApprovePermissions?: boolean
  permissions?: SandboxPermissionsConfig
  hostSessions?: boolean
  imageExtensions?: SandboxImageExtensionConfig[]
}

export interface AutoApproveDenyRule {
  action: string
  resource: string
}

export interface AutoApproveConfig {
  deny?: AutoApproveDenyRule[]
}

export interface CompactionConfig {
  customPrompt?: boolean
  maxContextTokens?: number
}

export interface MessagesTransformConfig {
  enabled?: boolean
  debug?: boolean
}

export interface TuiConfig {
  sidebar?: boolean
  showVersion?: boolean
  keybinds?: Record<string, string>
}

export interface AgentOverrideConfig {
  model?: string
  variant?: string
  temperature?: number
  steps?: number
  hidden?: boolean
  description?: string
  prompt?: string
  mode?: 'primary' | 'subagent' | 'all'
  color?: string
}

export interface AuditorFallbackModel {
  model: string
  variant?: string
}

export interface LoopModelChoices {
  executionModel?: string
  auditorModel?: string
  executionVariant?: string
  auditorVariant?: string
  executionAgent?: string
  auditorAgent?: string
  postActionAgent?: string
  postActionModel?: string
  postActionVariant?: string
}

export interface LoopFallbackModels {
  auditorFallbackModels?: Array<string | AuditorFallbackModel>
  executionFallbackModels?: Array<string | AuditorFallbackModel>
}

export interface PluginConfig {
  dataDir?: string
  logging?: LoggingConfig
  compaction?: CompactionConfig
  messagesTransform?: MessagesTransformConfig
  executionModel?: string
  auditorModel?: string
  executionVariant?: string
  auditorVariant?: string
  executionFallbackModels?: Array<string | AuditorFallbackModel>
  auditorFallbackModels?: Array<string | AuditorFallbackModel>
  loop?: LoopConfig
  completedLoopTtlMs?: number
  tui?: TuiConfig
  agents?: Record<string, AgentOverrideConfig>
  sandbox?: SandboxConfig
  codeGraph?: CodeGraphConfig
  autoApprove?: AutoApproveConfig
}
