import { z } from 'zod'
import type { PluginConfig, Logger } from '../types'
import type { LoopService, LoopState } from '../loop'
import { parseModelString } from './model-fallback'
import { DEFAULT_LOOP_AUDITOR_AGENT, DEFAULT_LOOP_EXECUTION_AGENT, DEFAULT_LOOP_POST_ACTION_AGENT } from '../constants/loop'
import type { UsageRole } from '../loop/token-usage'

const fallbackModelRefSchema = z.looseObject({
  model: z.string(),
  variant: z.string().optional(),
})

type ModelRef = { providerID: string; modelID: string }
type LoopModelRole = 'code' | 'auditor'

interface LoopModelSelection {
  model: ModelRef | undefined
  source: string
}

export interface AuditorModelChoice {
  model: ModelRef | undefined
  variant: string | undefined
  source: string
}

export function normalizeAgentName(value?: string | null): string | undefined {
  const trimmed = value?.trim()
  return trimmed ? trimmed : undefined
}

function leadAgentName(value?: string | null): string | undefined {
  const name = normalizeAgentName(value)
  return name && name !== DEFAULT_LOOP_POST_ACTION_AGENT ? name : undefined
}

export function resolveLoopExecutionAgent(
  config: PluginConfig,
  state?: Pick<LoopState, 'executionAgent'> | null,
): string {
  return leadAgentName(state?.executionAgent)
    ?? leadAgentName(config.loop?.executionAgent)
    ?? DEFAULT_LOOP_EXECUTION_AGENT
}

export function resolveLoopAuditorAgent(
  config: PluginConfig,
  state?: Pick<LoopState, 'auditorAgent'> | null,
): string {
  return normalizeAgentName(state?.auditorAgent)
    ?? normalizeAgentName(config.loop?.auditorAgent)
    ?? DEFAULT_LOOP_AUDITOR_AGENT
}

export function resolveLoopPostActionAgent(
  config: PluginConfig,
  state?: Pick<LoopState, 'postActionAgent'> | null,
): string {
  return normalizeAgentName(state?.postActionAgent)
    ?? normalizeAgentName(config.loop?.postAction?.agent)
    ?? DEFAULT_LOOP_POST_ACTION_AGENT
}

type FallbackModelEntry = string | { model: string; variant?: string }

interface FallbackModelList {
  fallbacks: ReadonlyArray<FallbackModelEntry>
  sourcePrefix: string
}

function fallbackModelsFor(
  config: PluginConfig,
  state: LoopState | null | undefined,
  role: 'auditor' | 'execution',
): FallbackModelList {
  if (role === 'execution') {
    const own = state?.executionFallbackModels
    if (own !== undefined) return { fallbacks: own, sourcePrefix: 'state.executionFallbackModels' }
    if (config.executionFallbackModels !== undefined) {
      return { fallbacks: config.executionFallbackModels, sourcePrefix: 'config.executionFallbackModels' }
    }
  }
  const stateFallbacks = state?.auditorFallbackModels
  if (stateFallbacks !== undefined) return { fallbacks: stateFallbacks, sourcePrefix: 'state.auditorFallbackModels' }
  return { fallbacks: config.auditorFallbackModels ?? [], sourcePrefix: 'config.auditorFallbackModels' }
}

function buildModelChain(
  primary: AuditorModelChoice,
  fallbacks: ReadonlyArray<FallbackModelEntry>,
  sourcePrefix: string,
): AuditorModelChoice[] {
  const chain: AuditorModelChoice[] = [primary]

  const seen = new Set<string>()
  if (primary.model) {
    seen.add(`${primary.model.providerID}/${primary.model.modelID}`)
  }

  for (let i = 0; i < fallbacks.length; i++) {
    const entry = fallbacks[i]
    const asString = z.string().safeParse(entry)
    const asModel = fallbackModelRefSchema.safeParse(entry)
    const raw = asString.success ? asString.data : asModel.success ? asModel.data.model : undefined
    const variant = asModel.success ? asModel.data.variant || undefined : undefined
    const model = parseModelString(raw)
    if (!model) continue
    const key = `${model.providerID}/${model.modelID}`
    if (seen.has(key)) continue
    seen.add(key)
    chain.push({
      model,
      variant,
      source: `${sourcePrefix}[${i}]=${raw}${variant ? ` variant=${variant}` : ''}`,
    })
  }

  return chain
}

export function buildAuditorModelChain(
  config: PluginConfig,
  state: LoopState | null | undefined,
): AuditorModelChoice[] {
  const selection = resolveLoopModelSelection(config, state, 'auditor')
  const { fallbacks, sourcePrefix } = fallbackModelsFor(config, state, 'auditor')
  return buildModelChain({
    model: selection.model,
    variant: state?.auditorVariant,
    source: selection.source,
  }, fallbacks, sourcePrefix)
}

function resolveExecutionPrimary(
  config: PluginConfig,
  state: LoopState | null | undefined,
): AuditorModelChoice {
  const stateValue = state?.executionModel
  const value = stateValue ?? config.executionModel
  const sourceName = stateValue !== undefined ? 'state.executionModel' : 'config.executionModel'
  const trimmed = value?.trim()
  if (!trimmed) {
    return {
      model: undefined,
      variant: undefined,
      source: value !== undefined ? `${sourceName}=${value}` : 'default/session model',
    }
  }
  const hashIndex = trimmed.indexOf('#')
  const modelPart = hashIndex >= 0 ? trimmed.slice(0, hashIndex).trim() : trimmed
  const embeddedVariant = hashIndex >= 0 ? trimmed.slice(hashIndex + 1).trim() || undefined : undefined
  const model = parseModelString(modelPart)
  const source = `${sourceName}=${value}`
  if (!model) return { model: undefined, variant: undefined, source }
  if (embeddedVariant !== undefined) {
    return { model, variant: embeddedVariant, source }
  }
  const rawVariant = (stateValue ? state?.executionVariant : config.executionVariant) ?? ''
  return { model, variant: rawVariant.trim() || undefined, source }
}

export function buildExecutionModelChain(
  config: PluginConfig,
  state: LoopState | null | undefined,
): AuditorModelChoice[] {
  const primary = resolveExecutionPrimary(config, state)
  const { fallbacks, sourcePrefix } = fallbackModelsFor(config, state, 'execution')
  return buildModelChain(primary, fallbacks, sourcePrefix)
}

export function auditorModelChoiceAt(chain: AuditorModelChoice[], index: number): AuditorModelChoice {
  return chain[Math.min(Math.max(index, 0), chain.length - 1)]
}

export function nextAuditorFallbackIndex(chain: AuditorModelChoice[], index: number): number | null {
  return index + 1 < chain.length ? index + 1 : null
}

function firstParsedModel(candidates: Array<[string, string | undefined]>): LoopModelSelection {
  for (const [source, value] of candidates) {
    const model = parseModelString(value)
    if (model) return { model, source: `${source}=${value}` }
  }
  return { model: undefined, source: 'default/session model' }
}

function resolveLoopModelSelection(
  config: PluginConfig,
  state: LoopState | null | undefined,
  role: LoopModelRole,
): LoopModelSelection {
  let candidates: Array<[string, string | undefined]>

  switch (role) {
    case 'auditor':
      candidates = [
        ['state.auditorModel', state?.auditorModel],
        ['state.executionModel', state?.executionModel],
        ['config.executionModel', config.executionModel],
      ]
      break
    case 'code':
      candidates = [
        ['state.executionModel', state?.executionModel],
        ['config.executionModel', config.executionModel],
      ]
      break
  }

  return firstParsedModel(candidates)
}

export function resolveLoopModel(
  config: PluginConfig,
  loopService: LoopService,
  loopName: string,
): { providerID: string; modelID: string } | undefined {
  const state = loopService.getActiveState(loopName)
  return resolveLoopModelSelection(config, state, 'code').model
}

export function resolveLoopAuditorChoice(
  config: PluginConfig,
  loopService: LoopService,
  loopName: string,
  logger?: Logger,
): AuditorModelChoice {
  const state = loopService.getActiveState(loopName)
  const chain = buildAuditorModelChain(config, state)
  const index = state?.auditorFallbackIndex ?? 0
  const choice = auditorModelChoiceAt(chain, index)

  if (logger) {
    logger.log(`resolveLoopAuditorChoice(${loopName}): index=${index}/${chain.length - 1} from ${choice.source} → ${choice.model ? `${choice.model.providerID}/${choice.model.modelID}` : 'undefined (session model)'}`)
  }
  return choice
}

export function usesAuditorModel(phase: LoopState['phase'] | undefined): boolean {
  return phase === 'coding' || phase === 'auditing'
}

export function usageRoleForPhase(phase: LoopState['phase'] | undefined): UsageRole {
  if (phase === 'coding') return 'lead'
  if (phase === 'auditing') return 'auditor'
  return 'code'
}

export function resolveUsageFallbackModelLabel(
  config: PluginConfig,
  state: LoopState,
  phase: LoopState['phase'],
): string | undefined {
  if (usesAuditorModel(phase)) {
    const choice = auditorModelChoiceAt(buildAuditorModelChain(config, state), state.auditorFallbackIndex ?? 0)
    if (choice.model) {
      return `${choice.model.providerID}/${choice.model.modelID}`
    }
    return state.auditorModel ?? state.executionModel ?? config.auditorModel ?? config.executionModel
  }
  return state.executionModel ?? config.executionModel
}

export { formatDuration, computeElapsedSeconds } from './duration'
