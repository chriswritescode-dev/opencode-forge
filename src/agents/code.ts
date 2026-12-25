import type { AgentDefinition } from './types'
import { loadPrompt } from '../prompts/loader'
import {
  LOOP_CHECK_TOOL_NAME,
  LOOP_COMPLETE_TOOL_NAME,
  LOOP_ONLY_STRUCTURAL_DENY_PERMISSIONS,
  PLAN_AUTHORING_TOOL_NAMES,
  READ_ONLY_SESSION_DENY_PERMISSIONS,
  SHARED_STRUCTURAL_DENY_PERMISSIONS,
} from '../constants/loop'

const CODE_TOOL_EXCLUDES = [...LOOP_ONLY_STRUCTURAL_DENY_PERMISSIONS, ...PLAN_AUTHORING_TOOL_NAMES]
const CODE_AGENT_TOOL_EXCLUDES = [...CODE_TOOL_EXCLUDES, LOOP_CHECK_TOOL_NAME]
const LEAD_LOOP_TOOL_EXCLUDES = [
  ...READ_ONLY_SESSION_DENY_PERMISSIONS,
  'patch',
  ...LOOP_ONLY_STRUCTURAL_DENY_PERMISSIONS,
  ...SHARED_STRUCTURAL_DENY_PERMISSIONS,
  LOOP_COMPLETE_TOOL_NAME,
]

export function buildCodeAgent(promptsDir?: string): AgentDefinition {
  return {
    role: 'code',
    id: 'opencode-code',
    displayName: 'code',
    mode: 'all',
    color: '#3b82f6',
    permission: {
      question: 'allow',
    },
    tools: {
      exclude: CODE_AGENT_TOOL_EXCLUDES
    },
    systemAddendum: loadPrompt(['agents', 'code.md'], promptsDir),
  }
}

export function buildCodeLoopAgent(promptsDir?: string): AgentDefinition {
  return {
    role: 'code-loop',
    id: 'opencode-code-loop',
    displayName: 'code-loop',
    mode: 'primary',
    hidden: true,
    color: '#3b82f6',
    permission: {
      question: 'allow',
    },
    tools: {
      exclude: CODE_TOOL_EXCLUDES
    },
    systemAddendum: loadPrompt(['agents', 'code-loop.md'], promptsDir),
  }
}

export function buildLeadLoopAgent(promptsDir?: string): AgentDefinition {
  return {
    role: 'lead-loop',
    id: 'opencode-lead-loop',
    displayName: 'lead-loop',
    mode: 'primary',
    hidden: true,
    color: '#3b82f6',
    tools: {
      exclude: LEAD_LOOP_TOOL_EXCLUDES,
    },
    systemPrompt: loadPrompt(['agents', 'lead-loop.md'], promptsDir),
  }
}
