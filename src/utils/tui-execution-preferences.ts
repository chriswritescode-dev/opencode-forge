import type { PluginConfig } from '../types'
import { recentForgeLoopExtras, type WorkspaceForRecents } from './tui-models'

export interface ExecutionPreferences {
  mode: 'New session' | 'Execute here' | 'Loop'
  executionModel?: string
  auditorModel?: string
  executionVariant?: string
  auditorVariant?: string
  executionAgent?: string
  auditorAgent?: string
  postActionAgent?: string
}

export type ExecutionSelectionOverride = Partial<Omit<ExecutionPreferences, 'mode'>>

export interface ExecutionDialogDefaults {
  mode: string
  executionModel: string
  auditorModel: string
  executionVariant: string
  auditorVariant: string
  executionAgent: string
  auditorAgent: string
  postActionAgent: string
}

function normalizeMode(mode: ExecutionPreferences['mode']): ExecutionPreferences['mode'] {
  const lower = mode.toLowerCase()
  if (lower === 'loop' || lower.startsWith('loop ') || lower.startsWith('loop-')) {
    return 'Loop'
  }
  return mode === 'New session' || mode === 'Execute here' ? mode : 'Loop'
}

function nonEmpty(value: string | undefined): string | undefined {
  return value !== undefined && value.length > 0 ? value : undefined
}

export function deriveExecutionPreferencesFromWorkspaces(
  projectId: string,
  workspaces: ReadonlyArray<WorkspaceForRecents>,
): ExecutionPreferences | null {
  const forgeLoop = recentForgeLoopExtras(projectId, workspaces)[0]
  if (!forgeLoop) return null

  return {
    mode: 'Loop',
    executionModel: nonEmpty(forgeLoop.executionModel),
    auditorModel: nonEmpty(forgeLoop.auditorModel),
    executionVariant: nonEmpty(forgeLoop.executionVariant),
    auditorVariant: nonEmpty(forgeLoop.auditorVariant),
    executionAgent: nonEmpty(forgeLoop.executionAgent),
    auditorAgent: nonEmpty(forgeLoop.auditorAgent),
    postActionAgent: nonEmpty(forgeLoop.postActionAgent),
  }
}

export function resolveExecutionDialogDefaults(
  config: PluginConfig,
  storedPrefs: ExecutionPreferences | null,
  overrides?: ExecutionSelectionOverride,
): ExecutionDialogDefaults {
  const mode = normalizeMode(storedPrefs?.mode ?? 'Loop')

  const pick = (override: string | undefined, ...fallbacks: Array<string | undefined>): string => {
    if (override !== undefined) return override
    for (const f of fallbacks) if (f) return f
    return ''
  }

  const executionModel = pick(overrides?.executionModel, config.executionModel, storedPrefs?.executionModel)
  const auditorModel = pick(overrides?.auditorModel, config.auditorModel, config.executionModel, storedPrefs?.auditorModel, storedPrefs?.executionModel)
  const executionVariant = pick(overrides?.executionVariant, config.executionVariant, storedPrefs?.executionVariant)
  const auditorVariant = pick(overrides?.auditorVariant, config.auditorVariant, storedPrefs?.auditorVariant)

  const executionAgent = overrides?.executionAgent !== undefined
    ? overrides.executionAgent
    : config.loop?.executionAgent
      ? ''
      : (storedPrefs?.executionAgent ?? '')
  const auditorAgent = overrides?.auditorAgent !== undefined
    ? overrides.auditorAgent
    : config.loop?.auditorAgent
      ? ''
      : (storedPrefs?.auditorAgent ?? '')
  const postActionAgent = overrides?.postActionAgent !== undefined
    ? overrides.postActionAgent
    : config.loop?.postAction?.agent
      ? ''
      : (storedPrefs?.postActionAgent ?? '')

  return { mode, executionModel, auditorModel, executionVariant, auditorVariant, executionAgent, auditorAgent, postActionAgent }
}
