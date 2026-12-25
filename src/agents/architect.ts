import type { AgentDefinition } from './types'
import { loadPrompt } from '../prompts/loader'
import { LOOP_CHECK_TOOL_NAME, LOOP_PHASE_TOOL_NAMES } from '../constants/loop'

const ARCHITECT_TOOL_EXCLUDES = [
  'edit',
  'write',
  'patch',
  'task',
  ...LOOP_PHASE_TOOL_NAMES,
  LOOP_CHECK_TOOL_NAME,
]

export function buildArchitectAgent(promptsDir?: string): AgentDefinition {
  return {
    role: 'architect',
    id: 'opencode-architect',
    displayName: 'architect',
    mode: 'primary',
    color: '#ef4444',
    permission: {
      question: 'allow',
    },
    tools: {
      exclude: ARCHITECT_TOOL_EXCLUDES,
    },
    systemPrompt: loadPrompt(['agents', 'architect.md'], promptsDir),
  }
}
