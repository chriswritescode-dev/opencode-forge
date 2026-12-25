import type { LoopRow, LoopLargeFields } from '../storage/repos/loops-repo'
import type { LoopSandboxSettings, AuditorFallbackModel } from '../types'

interface LoopStateBase {
  active: boolean
  sessionId: string
  loopName: string
  worktreeDir: string
  projectDir?: string
  worktreeBranch?: string
  iteration: number
  maxIterations: number
  startedAt: string
  prompt?: string
  lastAuditResult?: string
  postActionReport?: string
  errorCount: number
  auditCount: number
  status: LoopRow['status']
  terminationReason?: string
  completedAt?: string
  worktree?: boolean
  modelFailed?: boolean
  sandbox?: boolean
  sandboxContainer?: string
  completionSummary?: string
  executionModel?: string
  auditorModel?: string
  workspaceId?: string
  hostSessionId?: string
  executionFallbackIndex?: number
  executionFallbackModels?: Array<string | AuditorFallbackModel>
  auditorFallbackIndex?: number
  auditorFallbackModels?: Array<string | AuditorFallbackModel>
  currentSectionIndex: number
  totalSections: number
  executionVariant?: string
  auditorVariant?: string
  sandboxSettings?: LoopSandboxSettings
  baseCommit?: string
  executionAgent?: string
  auditorAgent?: string
  postActionAgent?: string
  postActionModel?: string
  postActionVariant?: string
  requestKey?: string
  firstPromptSentAt?: string
  startOwner?: string
}

export interface CodingState extends LoopStateBase {
  phase: 'coding'
}

export interface AuditingState extends LoopStateBase {
  phase: 'auditing'
}

export interface PostActionState extends LoopStateBase {
  phase: 'post_action'
}

export type LoopState = CodingState | AuditingState | PostActionState

export const REVIEW_SCOPE = 'plan'

export function loopRowToState(row: LoopRow, large?: LoopLargeFields | null): LoopState {
  const base = {
    active: row.status === 'running',
    sessionId: row.currentSessionId,
    loopName: row.loopName,
    worktreeDir: row.worktreeDir,
    projectDir: row.projectDir,
    worktreeBranch: row.worktreeBranch ?? undefined,
    iteration: row.iteration,
    maxIterations: row.maxIterations,
    startedAt: new Date(row.startedAt).toISOString(),
    lastAuditResult: large?.lastAuditResult ?? undefined,
    postActionReport: large?.postActionReport ?? undefined,
    errorCount: row.errorCount,
    auditCount: row.auditCount,
    status: row.status,
    terminationReason: row.terminationReason ?? undefined,
    completedAt: row.completedAt ? new Date(row.completedAt).toISOString() : undefined,
    worktree: row.worktree,
    modelFailed: row.modelFailed,
    sandbox: row.sandbox,
    sandboxContainer: row.sandboxContainer ?? undefined,
    completionSummary: row.completionSummary ?? undefined,
    executionModel: row.executionModel ?? undefined,
    auditorModel: row.auditorModel ?? undefined,
    workspaceId: row.workspaceId ?? undefined,
    hostSessionId: row.hostSessionId ?? undefined,
    executionFallbackIndex: row.executionFallbackIndex ?? 0,
    executionFallbackModels: row.executionFallbackModels ?? undefined,
    auditorFallbackIndex: row.auditorFallbackIndex ?? 0,
    auditorFallbackModels: row.auditorFallbackModels ?? undefined,
    currentSectionIndex: row.currentSectionIndex,
    totalSections: row.totalSections,
    executionVariant: row.executionVariant ?? undefined,
    auditorVariant: row.auditorVariant ?? undefined,
    sandboxSettings: row.sandboxSettings ?? undefined,
    baseCommit: row.baseCommit ?? undefined,
    executionAgent: row.executionAgent ?? undefined,
    auditorAgent: row.auditorAgent ?? undefined,
    postActionAgent: row.postActionAgent ?? undefined,
    postActionModel: row.postActionModel ?? undefined,
    postActionVariant: row.postActionVariant ?? undefined,
    requestKey: row.requestKey ?? undefined,
    firstPromptSentAt: row.firstPromptSentAt ? new Date(row.firstPromptSentAt).toISOString() : undefined,
    startOwner: row.startOwner ?? undefined,
  }

  switch (row.phase) {
    case 'coding':
      return { ...base, phase: 'coding' } satisfies CodingState
    case 'auditing':
      return { ...base, phase: 'auditing' } satisfies AuditingState
    case 'post_action':
      return { ...base, phase: 'post_action' } satisfies PostActionState
  }
}

export function transitionSectionIndex(state: Pick<LoopState, 'totalSections' | 'currentSectionIndex'>): number | null {
  return state.totalSections > 0 ? (state.currentSectionIndex ?? 0) : null
}

export function loopStateToRow(state: LoopState, projectId: string): Omit<LoopRow, 'createdAt' | 'updatedAt'> {
  return {
    projectId,
    loopName: state.loopName,
    status: state.status,
    currentSessionId: state.sessionId,
    worktree: state.worktree ?? false,
    worktreeDir: state.worktreeDir,
    worktreeBranch: state.worktreeBranch ?? null,
    projectDir: state.projectDir ?? state.worktreeDir,
    maxIterations: state.maxIterations,
    iteration: state.iteration,
    auditCount: state.auditCount,
    errorCount: state.errorCount,
    phase: state.phase,
    executionModel: state.executionModel ?? null,
    auditorModel: state.auditorModel ?? null,
    modelFailed: state.modelFailed ?? false,
    sandbox: state.sandbox ?? false,
    sandboxContainer: state.sandboxContainer ?? null,
    startedAt: new Date(state.startedAt).getTime(),
    completedAt: state.completedAt ? new Date(state.completedAt).getTime() : null,
    terminationReason: state.terminationReason ?? null,
    completionSummary: state.completionSummary ?? null,
    workspaceId: state.workspaceId ?? null,
    hostSessionId: state.hostSessionId ?? null,
    executionFallbackIndex: state.executionFallbackIndex ?? 0,
    executionFallbackModels: state.executionFallbackModels ?? null,
    auditorFallbackIndex: state.auditorFallbackIndex ?? 0,
    auditorFallbackModels: state.auditorFallbackModels ?? null,
    currentSectionIndex: state.currentSectionIndex,
    totalSections: state.totalSections,
    executionVariant: state.executionVariant ?? null,
    auditorVariant: state.auditorVariant ?? null,
    sandboxSettings: state.sandboxSettings ?? null,
    baseCommit: state.baseCommit ?? null,
    standbySessionId: null,
    executionAgent: state.executionAgent ?? null,
    auditorAgent: state.auditorAgent ?? null,
    postActionAgent: state.postActionAgent ?? null,
    postActionModel: state.postActionModel ?? null,
    postActionVariant: state.postActionVariant ?? null,
    requestKey: state.requestKey ?? null,
    firstPromptSentAt: state.firstPromptSentAt ? new Date(state.firstPromptSentAt).getTime() : null,
    startOwner: state.startOwner ?? null,
  }
}
