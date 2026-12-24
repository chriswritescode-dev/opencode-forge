import type { Database } from 'bun:sqlite'
import { z } from 'zod'
import type { Logger, LoopSandboxSettings, AuditorFallbackModel } from '../../types'
import { readLoopSandboxSettings } from '../../sandbox/loop-settings'
import { statementChanges } from '../sqlite-open'
import { LOOP_STATUSES, type LoopStatus } from '../../constants/loop'
import { findPartialMatch } from '../../utils/partial-match'
import {
  auditorHandoffStoredSchema,
  coderHandoffStoredSchema,
  LOOP_HANDOFF_PHASES,
  LOOP_HANDOFF_ROLES,
  LOOP_HANDOFF_STATUSES,
  postActionCompleteStoredSchema,
  type LoopHandoffPhase,
  type LoopHandoffRecord,
  type LoopHandoffRecordFor,
  type LoopHandoffRole,
  type LoopHandoffStatus,
  type LoopHandoffWriteInput,
} from '../../loop/handoff'

const loopStatusSchema = z.enum(LOOP_STATUSES)
const loopPhaseSchema = z.enum(['coding', 'auditing', 'post_action'])
const fallbackModelsSchema = z.array(
  z.union([z.string(), z.object({ model: z.string(), variant: z.string().optional() })]),
)

const loopRowSchema = z.object({
  project_id: z.string(),
  loop_name: z.string(),
  status: loopStatusSchema,
  current_session_id: z.string(),
  worktree: z.number(),
  worktree_dir: z.string(),
  worktree_branch: z.string().nullable(),
  project_dir: z.string(),
  max_iterations: z.number(),
  iteration: z.number(),
  audit_count: z.number(),
  error_count: z.number(),
  phase: loopPhaseSchema,
  execution_model: z.string().nullable(),
  auditor_model: z.string().nullable(),
  model_failed: z.number(),
  sandbox: z.number(),
  sandbox_container: z.string().nullable(),
  started_at: z.number(),
  completed_at: z.number().nullable(),
  termination_reason: z.string().nullable(),
  completion_summary: z.string().nullable(),
  workspace_id: z.string().nullable(),
  host_session_id: z.string().nullable(),
  current_section_index: z.number(),
  total_sections: z.number(),
  execution_variant: z.string().nullable(),
  auditor_variant: z.string().nullable(),
  auditor_fallback_index: z.number(),
  auditor_fallback_models: z.string().nullable(),
  execution_fallback_index: z.number(),
  execution_fallback_models: z.string().nullable(),
  sandbox_settings: z.string().nullable(),
  base_commit: z.string().nullable(),
  standby_session_id: z.string().nullable(),
  execution_agent: z.string().nullable(),
  auditor_agent: z.string().nullable(),
  post_action_agent: z.string().nullable(),
  post_action_model: z.string().nullable(),
  post_action_variant: z.string().nullable(),
  request_key: z.string().nullable(),
  first_prompt_sent_at: z.number().nullable(),
  start_owner: z.string().nullable(),
})
const loopRowsSchema = z.array(loopRowSchema)

const loopLargeFieldsRowSchema = z.object({
  last_audit_result: z.string().nullable(),
  post_action_report: z.string().nullable(),
})

const sidebarRowSchema = z.object({
  loop_name: z.string(),
  status: loopStatusSchema,
  iteration: z.number(),
  max_iterations: z.number(),
  started_at: z.number(),
  phase: loopPhaseSchema,
  current_section_index: z.number(),
  total_sections: z.number(),
  phase_changed_at: z.number().nullable(),
})
const sidebarRowsSchema = z.array(sidebarRowSchema)

const loopHandoffRowSchema = z.object({
  id: z.number(),
  project_id: z.string(),
  loop_name: z.string(),
  session_id: z.string(),
  role: z.string(),
  phase: z.string(),
  section_index: z.number().nullable(),
  iteration: z.number(),
  payload: z.string(),
  status: z.string(),
  created_at: z.number(),
  resolved_at: z.number().nullable(),
})
const loopHandoffRowsSchema = z.array(loopHandoffRowSchema)

const errorCountRowSchema = z.object({ error_count: z.number() })
const auditorFallbackIndexRowSchema = z.object({ auditor_fallback_index: z.number() })
const executionFallbackIndexRowSchema = z.object({ execution_fallback_index: z.number() })

export interface LoopRow {
  projectId: string
  loopName: string
  status: LoopStatus
  currentSessionId: string
  worktree: boolean
  worktreeDir: string
  worktreeBranch: string | null
  projectDir: string
  maxIterations: number
  iteration: number
  auditCount: number
  errorCount: number
  phase: 'coding' | 'auditing' | 'post_action'
  executionModel: string | null
  auditorModel: string | null
  modelFailed: boolean
  sandbox: boolean
  sandboxContainer: string | null
  startedAt: number
  completedAt: number | null
  terminationReason: string | null
  completionSummary: string | null
  workspaceId: string | null
  hostSessionId: string | null
  auditorFallbackIndex?: number
  auditorFallbackModels?: Array<string | AuditorFallbackModel> | null
  executionFallbackIndex?: number
  executionFallbackModels?: Array<string | AuditorFallbackModel> | null
  currentSectionIndex: number
  totalSections: number
  executionVariant: string | null
  auditorVariant: string | null
  sandboxSettings?: LoopSandboxSettings | null
  baseCommit: string | null
  standbySessionId: string | null
  executionAgent?: string | null
  auditorAgent?: string | null
  postActionAgent?: string | null
  postActionModel?: string | null
  postActionVariant?: string | null
  requestKey: string | null
  firstPromptSentAt: number | null
  startOwner: string | null
}

export interface LoopLargeFields {
  lastAuditResult: string | null
  postActionReport?: string | null
}

export interface LoopSidebarRow {
  loopName: string
  status: LoopRow['status']
  iteration: number
  maxIterations: number
  startedAt: number
  phase: LoopRow['phase']
  phaseStartedAt: number
  currentSectionIndex: number
  totalSections: number
}

export interface LoopsRepo {
  insert(row: LoopRow, large: LoopLargeFields): boolean
  restore(row: LoopRow, large: LoopLargeFields): void
  get(projectId: string, loopName: string): LoopRow | null
  getLarge(projectId: string, loopName: string): LoopLargeFields | null
  getBySessionId(projectId: string, sessionId: string): LoopRow | null
  getByRequestKey(projectId: string, requestKey: string): LoopRow | null
  listByStatus(projectId: string, statuses: readonly LoopStatus[]): LoopRow[]
  listAll(projectId: string): LoopRow[]
  listSidebarRows(projectId: string, limit: number): LoopSidebarRow[]
  updatePhase(projectId: string, loopName: string, phase: LoopRow['phase']): void
  updateIteration(projectId: string, loopName: string, iteration: number): void
  incrementError(projectId: string, loopName: string): number
  resetError(projectId: string, loopName: string): void
  advanceAuditorFallbackIndex(projectId: string, loopName: string, fromIndex: number, toIndex: number): number | null
  resetAuditorFallbackIndex(projectId: string, loopName: string): boolean
  advanceExecutionFallbackIndex(projectId: string, loopName: string, fromIndex: number, toIndex: number): number | null
  resetExecutionFallbackIndex(projectId: string, loopName: string): boolean
  setCurrentSessionId(projectId: string, loopName: string, sessionId: string): void
  setFirstPromptSentAt(projectId: string, loopName: string, at: number): void
  setWorkspaceId(projectId: string, loopName: string, workspaceId: string): void
  clearWorkspaceId(projectId: string, loopName: string): void
  setAuditCount(projectId: string, loopName: string, auditCount: number): void
  setLastAuditResult(projectId: string, loopName: string, text: string): void
  clearLastAuditResult(projectId: string, loopName: string): void
  setPostActionReport(projectId: string, loopName: string, text: string): void
  setSandboxContainer(projectId: string, loopName: string, containerName: string | null): void
  setPhaseAndResetError(projectId: string, loopName: string, phase: LoopRow['phase']): void
  setStatus(projectId: string, loopName: string, status: LoopRow['status']): void
  replaceSession(
    projectId: string,
    loopName: string,
    opts: {
      sessionId: string
      phase: LoopRow['phase']
      iteration?: number
      resetError?: boolean
      auditCount?: number
      lastAuditResult?: string | null
    }
  ): void
  restart(
    projectId: string,
    loopName: string,
    opts: {
      sessionId: string
      phase: LoopRow['phase']
      iteration: number
      auditCount: number
      sandbox: boolean
      sandboxContainer: string | null
      workspaceId: string | null
      currentSectionIndex: number
      totalSections: number
      startedAt: number
      startOwner: string
      auditorModel: string | null
      auditorVariant?: string | null
      auditorFallbackModels?: Array<string | AuditorFallbackModel> | null
      executionFallbackModels?: Array<string | AuditorFallbackModel> | null
      executionModel?: string | null
      executionVariant?: string | null
      sandboxSettings?: LoopSandboxSettings | null
      executionAgent?: string | null
      auditorAgent?: string | null
      postActionAgent?: string | null
      postActionModel?: string | null
      postActionVariant?: string | null
    }
  ): void
  terminate(
    projectId: string,
    loopName: string,
    opts: {
      status: Exclude<LoopRow['status'], 'running'>
      reason: string
      completedAt: number
      summary?: string
    }
  ): void
  delete(projectId: string, loopName: string): void
  findPartial(projectId: string, name: string): { match: LoopRow | null; candidates: LoopRow[] }
  setCurrentSectionIndex(projectId: string, loopName: string, index: number): void
  setTotalSections(projectId: string, loopName: string, total: number): void
  upsertPendingHandoff(input: LoopHandoffWriteInput & { projectId: string }): { record: LoopHandoffRecord; replaced: boolean }
  getPendingHandoff(projectId: string, loopName: string): LoopHandoffRecord | null
  applyPendingHandoff<R extends LoopHandoffRole>(
    projectId: string,
    loopName: string,
    sessionId: string,
    role: R,
  ): LoopHandoffRecordFor<R> | null
  discardPendingHandoff(projectId: string, loopName: string): void
  listHandoffs(projectId: string, loopName: string, limit?: number): LoopHandoffRecord[]
}

function mapRow(row: z.infer<typeof loopRowSchema>): LoopRow {
  return {
    projectId: row.project_id,
    loopName: row.loop_name,
    status: row.status,
    currentSessionId: row.current_session_id,
    worktree: row.worktree === 1,
    worktreeDir: row.worktree_dir,
    worktreeBranch: row.worktree_branch,
    projectDir: row.project_dir,
    maxIterations: row.max_iterations,
    iteration: row.iteration,
    auditCount: row.audit_count,
    errorCount: row.error_count,
    phase: row.phase,
    executionModel: row.execution_model,
    auditorModel: row.auditor_model,
    modelFailed: row.model_failed === 1,
    sandbox: row.sandbox === 1,
    sandboxContainer: row.sandbox_container,
    startedAt: row.started_at,
    completedAt: row.completed_at,
    terminationReason: row.termination_reason,
    completionSummary: row.completion_summary,
    workspaceId: row.workspace_id,
    hostSessionId: row.host_session_id,
    currentSectionIndex: row.current_section_index,
    totalSections: row.total_sections,
    executionVariant: row.execution_variant,
    auditorVariant: row.auditor_variant,
    auditorFallbackIndex: row.auditor_fallback_index ?? 0,
    auditorFallbackModels: parseFallbackModels(row.auditor_fallback_models),
    executionFallbackIndex: row.execution_fallback_index ?? 0,
    executionFallbackModels: parseFallbackModels(row.execution_fallback_models),
    sandboxSettings: parseSandboxSettings(row.sandbox_settings),
    baseCommit: row.base_commit,
    standbySessionId: row.standby_session_id,
    executionAgent: row.execution_agent,
    auditorAgent: row.auditor_agent,
    postActionAgent: row.post_action_agent,
    postActionModel: row.post_action_model,
    postActionVariant: row.post_action_variant,
    requestKey: row.request_key,
    firstPromptSentAt: row.first_prompt_sent_at,
    startOwner: row.start_owner,
  }
}

function parseSandboxSettings(value: string | null): LoopSandboxSettings | null {
  if (!value) return null
  try {
    return readLoopSandboxSettings(JSON.parse(value)) ?? null
  } catch {
    return null
  }
}

function serializeSandboxSettings(settings: LoopSandboxSettings | null | undefined): string | null {
  return settings ? JSON.stringify(settings) : null
}

function parseFallbackModels(value: string | null): Array<string | AuditorFallbackModel> | null {
  if (value === null) return null
  try {
    const parsed = fallbackModelsSchema.safeParse(JSON.parse(value))
    return parsed.success ? parsed.data : null
  } catch {
    return null
  }
}

function serializeFallbackModels(models: Array<string | AuditorFallbackModel> | null | undefined): string | null {
  return models != null ? JSON.stringify(models) : null
}

const LOOP_COLUMNS = `project_id, loop_name, status, current_session_id, worktree, worktree_dir,
  worktree_branch, project_dir, max_iterations, iteration, audit_count,
  error_count, phase, execution_model, auditor_model,
  model_failed, sandbox, sandbox_container, started_at, completed_at,
  termination_reason, completion_summary, workspace_id, host_session_id,
  current_section_index, total_sections,
  execution_variant, auditor_variant, auditor_fallback_index, sandbox_settings, base_commit,
  standby_session_id, execution_agent, auditor_agent, post_action_agent, post_action_model,
  post_action_variant, request_key, first_prompt_sent_at, start_owner, auditor_fallback_models,
  execution_fallback_index, execution_fallback_models`

const LOOP_COLUMN_PLACEHOLDERS = LOOP_COLUMNS.split(',').map(() => '?').join(', ')

const HANDOFF_COLUMNS = `id, project_id, loop_name, session_id, role, phase, section_index,
  iteration, payload, status, created_at, resolved_at`

function parseHandoffRole(value: string): LoopHandoffRole | null {
  return LOOP_HANDOFF_ROLES.find((role) => role === value) ?? null
}

function parseHandoffPhase(value: string): LoopHandoffPhase | null {
  return LOOP_HANDOFF_PHASES.find((phase) => phase === value) ?? null
}

function parseHandoffStatus(value: string): LoopHandoffStatus | null {
  return LOOP_HANDOFF_STATUSES.find((status) => status === value) ?? null
}

function mapHandoffRow(raw: z.infer<typeof loopHandoffRowSchema>, logger?: Logger): LoopHandoffRecord | null {
  const role = parseHandoffRole(raw.role)
  if (!role) {
    logger?.error(`LoopsRepo: invalid handoff role "${raw.role}" for handoff ${String(raw.id)}`)
    return null
  }
  const phase = parseHandoffPhase(raw.phase)
  if (!phase) {
    logger?.error(`LoopsRepo: invalid handoff phase "${raw.phase}" for handoff ${String(raw.id)}`)
    return null
  }
  const status = parseHandoffStatus(raw.status)
  if (!status) {
    logger?.error(`LoopsRepo: invalid handoff status "${raw.status}" for handoff ${String(raw.id)}`)
    return null
  }
  let parsedPayload: unknown
  try {
    parsedPayload = JSON.parse(raw.payload)
  } catch (err) {
    logger?.error(`LoopsRepo: invalid handoff payload JSON for handoff ${String(raw.id)}`, err)
    return null
  }
  const base = {
    id: raw.id,
    projectId: raw.project_id,
    loopName: raw.loop_name,
    sessionId: raw.session_id,
    phase,
    sectionIndex: raw.section_index,
    iteration: raw.iteration,
    status,
    createdAt: raw.created_at,
    resolvedAt: raw.resolved_at,
  }
  const roleLabel = role === 'post_action' ? 'post-action' : role
  switch (role) {
    case 'coder': {
      const parsed = coderHandoffStoredSchema.safeParse(parsedPayload)
      if (!parsed.success) {
        logger?.error(`LoopsRepo: invalid ${roleLabel} handoff payload for handoff ${String(raw.id)}`, parsed.error)
        return null
      }
      return { ...base, role, payload: parsed.data }
    }
    case 'auditor': {
      const parsed = auditorHandoffStoredSchema.safeParse(parsedPayload)
      if (!parsed.success) {
        logger?.error(`LoopsRepo: invalid ${roleLabel} handoff payload for handoff ${String(raw.id)}`, parsed.error)
        return null
      }
      return { ...base, role, payload: parsed.data }
    }
    case 'post_action': {
      const parsed = postActionCompleteStoredSchema.safeParse(parsedPayload)
      if (!parsed.success) {
        logger?.error(`LoopsRepo: invalid ${roleLabel} handoff payload for handoff ${String(raw.id)}`, parsed.error)
        return null
      }
      return { ...base, role, payload: parsed.data }
    }
  }
}

type HandoffRecordNarrowers = {
  [R in LoopHandoffRole]: (record: LoopHandoffRecord) => LoopHandoffRecordFor<R> | null
}

const handoffRecordNarrowers: HandoffRecordNarrowers = {
  coder: (record) => record.role === 'coder' ? record : null,
  auditor: (record) => record.role === 'auditor' ? record : null,
  post_action: (record) => record.role === 'post_action' ? record : null,
}

function handoffRecordForRole<R extends LoopHandoffRole>(
  record: LoopHandoffRecord,
  role: R,
): LoopHandoffRecordFor<R> | null {
  return handoffRecordNarrowers[role](record)
}

export function createLoopsRepo(db: Database, logger?: Logger): LoopsRepo {
  const insertStmt = db.prepare(`
    INSERT INTO loops (${LOOP_COLUMNS})
    VALUES (${LOOP_COLUMN_PLACEHOLDERS})
  `)

  const upsertLargeStmt = db.prepare(`
    INSERT INTO loop_large_fields (project_id, loop_name, last_audit_result, post_action_report)
    VALUES (?, ?, ?, ?)
    ON CONFLICT (project_id, loop_name) DO UPDATE SET
      last_audit_result = excluded.last_audit_result,
      post_action_report = COALESCE(excluded.post_action_report, loop_large_fields.post_action_report)
  `)

  const getStmt = db.prepare(`
    SELECT ${LOOP_COLUMNS}
    FROM loops
    WHERE project_id = ? AND loop_name = ?
  `)

  const getLargeStmt = db.prepare(`
    SELECT last_audit_result, post_action_report
    FROM loop_large_fields
    WHERE project_id = ? AND loop_name = ?
  `)

  const getBySessionIdStmt = db.prepare(`
    SELECT ${LOOP_COLUMNS}
    FROM loops
    WHERE project_id = ? AND current_session_id = ? AND status = 'running'
  `)

  const getByRequestKeyStmt = db.prepare(`
    SELECT ${LOOP_COLUMNS}
    FROM loops
    WHERE project_id = ? AND request_key = ?
  `)

  const listByStatusBase = `
    SELECT ${LOOP_COLUMNS}
    FROM loops
    WHERE project_id = ? AND status IN
  `

  const listSidebarRowsSql = `
    SELECT l.loop_name, l.status, l.iteration, l.max_iterations, l.started_at, l.phase,
           l.current_section_index, l.total_sections,
           (
             SELECT MAX(t.created_at)
             FROM loop_transitions t
             WHERE t.project_id = l.project_id AND t.loop_name = l.loop_name
               AND t.event_type != 'restart' AND t.to_phase IS NOT NULL AND t.created_at >= l.started_at
           ) AS phase_changed_at
    FROM loops l
    WHERE l.project_id = ?
    ORDER BY l.status = 'running' DESC, l.started_at DESC
    LIMIT ?
  `
  let listSidebarRowsStmt: ReturnType<Database['prepare']> | null = null

  const updatePhaseStmt = db.prepare(`
    UPDATE loops SET phase = ? WHERE project_id = ? AND loop_name = ?
  `)

  const updateIterationStmt = db.prepare(`
    UPDATE loops SET iteration = ? WHERE project_id = ? AND loop_name = ?
  `)

  const incrementErrorStmt = db.prepare(`
    UPDATE loops SET error_count = error_count + 1
    WHERE project_id = ? AND loop_name = ?
    RETURNING error_count
  `)

  const resetErrorStmt = db.prepare(`
    UPDATE loops SET error_count = 0, model_failed = 0
    WHERE project_id = ? AND loop_name = ?
  `)

  const advanceAuditorFallbackIndexStmt = db.prepare(`
    UPDATE loops SET auditor_fallback_index = ?
    WHERE project_id = ? AND loop_name = ? AND status = 'running' AND auditor_fallback_index = ?
    RETURNING auditor_fallback_index
  `)

  const resetAuditorFallbackIndexStmt = db.prepare(`
    UPDATE loops SET auditor_fallback_index = 0
    WHERE project_id = ? AND loop_name = ? AND status = 'running' AND auditor_fallback_index != 0
  `)

  const advanceExecutionFallbackIndexStmt = db.prepare(`
    UPDATE loops SET execution_fallback_index = ?
    WHERE project_id = ? AND loop_name = ? AND status = 'running' AND execution_fallback_index = ?
    RETURNING execution_fallback_index
  `)

  const resetExecutionFallbackIndexStmt = db.prepare(`
    UPDATE loops SET execution_fallback_index = 0
    WHERE project_id = ? AND loop_name = ? AND status = 'running' AND execution_fallback_index != 0
  `)

  const setCurrentSessionIdStmt = db.prepare(`
    UPDATE loops SET current_session_id = ?
    WHERE project_id = ? AND loop_name = ?
  `)

  const setFirstPromptSentAtStmt = db.prepare(`
    UPDATE loops SET first_prompt_sent_at = ?
    WHERE project_id = ? AND loop_name = ?
  `)



  const setWorkspaceIdStmt = db.prepare(`
    UPDATE loops SET workspace_id = ?
    WHERE project_id = ? AND loop_name = ?
  `)

  const clearWorkspaceIdStmt = db.prepare(`
    UPDATE loops SET workspace_id = NULL
    WHERE project_id = ? AND loop_name = ?
  `)

  const setAuditCountStmt = db.prepare(`
    UPDATE loops SET audit_count = ?
    WHERE project_id = ? AND loop_name = ?
  `)

  const setLastAuditResultStmt = db.prepare(`
    UPDATE loop_large_fields SET last_audit_result = ?
    WHERE project_id = ? AND loop_name = ?
  `)

  const clearLastAuditResultStmt = db.prepare(`
    UPDATE loop_large_fields SET last_audit_result = NULL
    WHERE project_id = ? AND loop_name = ?
  `)

  const setPostActionReportStmt = db.prepare(`
    UPDATE loop_large_fields SET post_action_report = ?
    WHERE project_id = ? AND loop_name = ?
  `)

  const clearPostActionReportStmt = db.prepare(`
    UPDATE loop_large_fields SET post_action_report = NULL
    WHERE project_id = ? AND loop_name = ?
  `)

  const setSandboxContainerStmt = db.prepare(`
    UPDATE loops SET sandbox_container = ?
    WHERE project_id = ? AND loop_name = ?
  `)

  const setStatusStmt = db.prepare(`
    UPDATE loops SET status = ?
    WHERE project_id = ? AND loop_name = ?
  `)

  const setPhaseAndResetErrorStmt = db.prepare(`
    UPDATE loops SET phase = ?, error_count = 0, model_failed = 0
    WHERE project_id = ? AND loop_name = ?
  `)

  const replaceSessionStmt = db.prepare(`
    UPDATE loops SET
      current_session_id = ?,
      phase = ?,
      iteration = COALESCE(?, iteration),
      audit_count = COALESCE(?, audit_count)
    WHERE project_id = ? AND loop_name = ?
  `)

  const restartStmt = db.prepare(`
    UPDATE loops SET
      status = 'running',
      current_session_id = ?,
      phase = ?,
      iteration = ?,
      audit_count = ?,
      error_count = 0,
      model_failed = 0,
      auditor_fallback_index = 0,
      execution_fallback_index = 0,
      standby_session_id = NULL,
      first_prompt_sent_at = NULL,
      start_owner = ?,
      sandbox = ?,
      sandbox_container = ?,
      workspace_id = ?,
      auditor_model = ?,
      auditor_variant = CASE WHEN ? = 1 THEN ? ELSE auditor_variant END,
      execution_model = CASE WHEN ? = 1 THEN ? ELSE execution_model END,
      execution_variant = CASE WHEN ? = 1 THEN ? ELSE execution_variant END,
      sandbox_settings = CASE WHEN ? = 1 THEN ? ELSE sandbox_settings END,
      auditor_fallback_models = CASE WHEN ? = 1 THEN ? ELSE auditor_fallback_models END,
      execution_fallback_models = CASE WHEN ? = 1 THEN ? ELSE execution_fallback_models END,
      execution_agent = CASE WHEN ? = 1 THEN ? ELSE execution_agent END,
      auditor_agent = CASE WHEN ? = 1 THEN ? ELSE auditor_agent END,
      post_action_agent = CASE WHEN ? = 1 THEN ? ELSE post_action_agent END,
      post_action_model = CASE WHEN ? = 1 THEN ? ELSE post_action_model END,
      post_action_variant = CASE WHEN ? = 1 THEN ? ELSE post_action_variant END,
      started_at = ?,
      completed_at = NULL,
      termination_reason = NULL,
      completion_summary = NULL,
      current_section_index = ?,
      total_sections = ?
    WHERE project_id = ? AND loop_name = ?
  `)

  const terminateStmt = db.prepare(`
    UPDATE loops SET
      status = ?,
      completed_at = ?,
      termination_reason = ?,
      completion_summary = ?,
      standby_session_id = NULL
    WHERE project_id = ? AND loop_name = ?
  `)

  const restoreStmt = db.prepare(`
    UPDATE loops SET
      status = ?, current_session_id = ?, worktree = ?, worktree_dir = ?, worktree_branch = ?,
      project_dir = ?, max_iterations = ?, iteration = ?, audit_count = ?, error_count = ?,
      phase = ?, execution_model = ?, auditor_model = ?, model_failed = ?, sandbox = ?,
      sandbox_container = ?, started_at = ?, completed_at = ?, termination_reason = ?,
      completion_summary = ?, workspace_id = ?, host_session_id = ?,
      current_section_index = ?, total_sections = ?,
      execution_variant = ?, auditor_variant = ?, auditor_fallback_index = ?,
      sandbox_settings = ?, base_commit = ?, standby_session_id = ?,
      execution_agent = ?, auditor_agent = ?, post_action_agent = ?, post_action_model = ?,
      post_action_variant = ?, request_key = ?, first_prompt_sent_at = COALESCE(?, first_prompt_sent_at), start_owner = ?,
      auditor_fallback_models = ?,
      execution_fallback_index = ?, execution_fallback_models = ?
    WHERE project_id = ? AND loop_name = ?
  `)

  const deleteStmt = db.prepare(`
    DELETE FROM loops WHERE project_id = ? AND loop_name = ?
  `)

  const deleteLargeStmt = db.prepare(`
    DELETE FROM loop_large_fields WHERE project_id = ? AND loop_name = ?
  `)

  const updatePendingHandoffStmt = db.prepare(`
    UPDATE loop_handoffs
    SET session_id = ?, role = ?, phase = ?, section_index = ?, iteration = ?, payload = ?, created_at = ?
    WHERE project_id = ? AND loop_name = ? AND status = 'pending'
  `)

  const insertPendingHandoffStmt = db.prepare(`
    INSERT INTO loop_handoffs (
      project_id, loop_name, session_id, role, phase, section_index, iteration, payload, status, created_at, resolved_at
    )
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'pending', ?, NULL)
  `)

  const getPendingHandoffStmt = db.prepare(`
    SELECT ${HANDOFF_COLUMNS}
    FROM loop_handoffs
    WHERE project_id = ? AND loop_name = ? AND status = 'pending'
    ORDER BY id DESC
    LIMIT 1
  `)

  const applyPendingHandoffStmt = db.prepare(`
    UPDATE loop_handoffs
    SET status = 'applied', resolved_at = ?
    WHERE project_id = ? AND loop_name = ? AND session_id = ? AND role = ? AND status = 'pending'
    RETURNING ${HANDOFF_COLUMNS}
  `)

  const discardPendingHandoffStmt = db.prepare(`
    UPDATE loop_handoffs
    SET status = 'discarded', resolved_at = ?
    WHERE project_id = ? AND loop_name = ? AND status = 'pending'
  `)

  const listHandoffsStmt = db.prepare(`
    SELECT ${HANDOFF_COLUMNS}
    FROM loop_handoffs
    WHERE project_id = ? AND loop_name = ?
    ORDER BY id ASC
    LIMIT ?
  `)

  function loopRowValues(row: LoopRow): (string | number | null)[] {
    return [
      row.status,
      row.currentSessionId,
      row.worktree ? 1 : 0,
      row.worktreeDir,
      row.worktreeBranch,
      row.projectDir,
      row.maxIterations,
      row.iteration,
      row.auditCount,
      row.errorCount,
      row.phase,
      row.executionModel,
      row.auditorModel,
      row.modelFailed ? 1 : 0,
      row.sandbox ? 1 : 0,
      row.sandboxContainer,
      row.startedAt,
      row.completedAt,
      row.terminationReason,
      row.completionSummary,
      row.workspaceId,
      row.hostSessionId,
      row.currentSectionIndex ?? 0,
      row.totalSections ?? 0,
      row.executionVariant ?? null,
      row.auditorVariant ?? null,
      row.auditorFallbackIndex ?? 0,
      serializeSandboxSettings(row.sandboxSettings),
      row.baseCommit ?? null,
      row.standbySessionId ?? null,
      row.executionAgent ?? null,
      row.auditorAgent ?? null,
      row.postActionAgent ?? null,
      row.postActionModel ?? null,
      row.postActionVariant ?? null,
      row.requestKey ?? null,
      row.firstPromptSentAt ?? null,
      row.startOwner ?? null,
      serializeFallbackModels(row.auditorFallbackModels),
      row.executionFallbackIndex ?? 0,
      serializeFallbackModels(row.executionFallbackModels),
    ]
  }

  return {
    insert(row: LoopRow, large: LoopLargeFields): boolean {
      const runInsert = db.transaction(() => {
        const changes = statementChanges(insertStmt.run(
          row.projectId,
          row.loopName,
          ...loopRowValues(row),
        ))
        if (changes === 0) {
          return false
        }
        upsertLargeStmt.run(row.projectId, row.loopName, large.lastAuditResult, large.postActionReport ?? null)
        return true
      })
      return runInsert()
    },

    restore(row: LoopRow, large: LoopLargeFields): void {
      const runRestore = db.transaction(() => {
        const changes = statementChanges(restoreStmt.run(
          ...loopRowValues(row),
          row.projectId,
          row.loopName,
        ))
        if (changes === 0) {
          insertStmt.run(
            row.projectId,
            row.loopName,
            ...loopRowValues(row),
          )
        }
        upsertLargeStmt.run(row.projectId, row.loopName, large.lastAuditResult, large.postActionReport ?? null)
      })
      runRestore()
    },

    get(projectId: string, loopName: string): LoopRow | null {
      const row = loopRowSchema.nullish().parse(getStmt.get(projectId, loopName))
      return row ? mapRow(row) : null
    },

    getLarge(projectId: string, loopName: string): LoopLargeFields | null {
      const row = loopLargeFieldsRowSchema.nullish().parse(getLargeStmt.get(projectId, loopName))
      if (!row) return null
      return {
        lastAuditResult: row.last_audit_result,
        postActionReport: row.post_action_report,
      }
    },

    getBySessionId(projectId: string, sessionId: string): LoopRow | null {
      const row = loopRowSchema.nullish().parse(getBySessionIdStmt.get(projectId, sessionId))
      return row ? mapRow(row) : null
    },

    getByRequestKey(projectId: string, requestKey: string): LoopRow | null {
      const row = loopRowSchema.nullish().parse(getByRequestKeyStmt.get(projectId, requestKey))
      return row ? mapRow(row) : null
    },

    listByStatus(projectId: string, statuses: readonly LoopStatus[]): LoopRow[] {
      if (statuses.length === 0) return []
      const placeholders = statuses.map(() => '?').join(',')
      const sql = `${listByStatusBase} (${placeholders}) ORDER BY started_at DESC`
      const stmt = db.prepare(sql)
      const rows = loopRowsSchema.parse(stmt.all(projectId, ...statuses))
      return rows.map(mapRow)
    },

    listAll(projectId: string): LoopRow[] {
      return this.listByStatus(projectId, LOOP_STATUSES)
    },

    listSidebarRows(projectId: string, limit: number): LoopSidebarRow[] {
      listSidebarRowsStmt ??= db.prepare(listSidebarRowsSql)
      const rows = sidebarRowsSchema.parse(listSidebarRowsStmt.all(projectId, limit))
      return rows.map((row) => ({
        loopName: row.loop_name,
        status: row.status,
        iteration: row.iteration,
        maxIterations: row.max_iterations,
        startedAt: row.started_at,
        phase: row.phase,
        phaseStartedAt: row.phase_changed_at ?? row.started_at,
        currentSectionIndex: row.current_section_index,
        totalSections: row.total_sections,
      }))
    },

    updatePhase(projectId: string, loopName: string, phase: LoopRow['phase']): void {
      updatePhaseStmt.run(phase, projectId, loopName)
    },

    updateIteration(projectId: string, loopName: string, iteration: number): void {
      updateIterationStmt.run(iteration, projectId, loopName)
    },

    incrementError(projectId: string, loopName: string): number {
      const result = errorCountRowSchema.nullish().parse(incrementErrorStmt.get(projectId, loopName))
      return result?.error_count ?? 0
    },

    resetError(projectId: string, loopName: string): void {
      resetErrorStmt.run(projectId, loopName)
    },

    advanceAuditorFallbackIndex(projectId: string, loopName: string, fromIndex: number, toIndex: number): number | null {
      const result = auditorFallbackIndexRowSchema.nullish().parse(advanceAuditorFallbackIndexStmt.get(toIndex, projectId, loopName, fromIndex))
      return result?.auditor_fallback_index ?? null
    },

    resetAuditorFallbackIndex(projectId: string, loopName: string): boolean {
      const changes = statementChanges(resetAuditorFallbackIndexStmt.run(projectId, loopName))
      return changes > 0
    },

    advanceExecutionFallbackIndex(projectId: string, loopName: string, fromIndex: number, toIndex: number): number | null {
      const result = executionFallbackIndexRowSchema.nullish().parse(advanceExecutionFallbackIndexStmt.get(toIndex, projectId, loopName, fromIndex))
      return result?.execution_fallback_index ?? null
    },

    resetExecutionFallbackIndex(projectId: string, loopName: string): boolean {
      const changes = statementChanges(resetExecutionFallbackIndexStmt.run(projectId, loopName))
      return changes > 0
    },

    setCurrentSessionId(projectId: string, loopName: string, sessionId: string): void {
      setCurrentSessionIdStmt.run(sessionId, projectId, loopName)
    },

    setFirstPromptSentAt(projectId: string, loopName: string, at: number): void {
      setFirstPromptSentAtStmt.run(at, projectId, loopName)
    },

    setWorkspaceId(projectId: string, loopName: string, workspaceId: string): void {
      setWorkspaceIdStmt.run(workspaceId, projectId, loopName)
    },

    clearWorkspaceId(projectId: string, loopName: string): void {
      clearWorkspaceIdStmt.run(projectId, loopName)
    },

    setAuditCount(projectId: string, loopName: string, auditCount: number): void {
      setAuditCountStmt.run(auditCount, projectId, loopName)
    },

    setLastAuditResult(projectId: string, loopName: string, text: string): void {
      if (text === '') return
      setLastAuditResultStmt.run(text, projectId, loopName)
    },

    clearLastAuditResult(projectId: string, loopName: string): void {
      clearLastAuditResultStmt.run(projectId, loopName)
    },

    setPostActionReport(projectId: string, loopName: string, text: string): void {
      if (text === '') return
      setPostActionReportStmt.run(text, projectId, loopName)
    },

    setSandboxContainer(projectId: string, loopName: string, containerName: string | null): void {
      setSandboxContainerStmt.run(containerName, projectId, loopName)
    },

    setPhaseAndResetError(projectId: string, loopName: string, phase: LoopRow['phase']): void {
      setPhaseAndResetErrorStmt.run(phase, projectId, loopName)
    },

    replaceSession(
      projectId: string,
      loopName: string,
      opts: { sessionId: string; phase: LoopRow['phase']; iteration?: number; resetError?: boolean; auditCount?: number; lastAuditResult?: string | null }
    ): void {
      const runTxn = db.transaction(() => {
        replaceSessionStmt.run(
          opts.sessionId,
          opts.phase,
          opts.iteration ?? null,
          opts.auditCount ?? null,
          projectId,
          loopName
        )
        if (opts.lastAuditResult !== undefined && opts.lastAuditResult !== null && opts.lastAuditResult !== '') {
          setLastAuditResultStmt.run(opts.lastAuditResult, projectId, loopName)
        }
        if (opts.resetError) {
          resetErrorStmt.run(projectId, loopName)
        }
      })
      runTxn()
    },

    restart(projectId, loopName, opts) {
      const runTxn = db.transaction(() => {
        clearPostActionReportStmt.run(projectId, loopName)
        const setsAuditorVariant = opts.auditorVariant !== undefined ? 1 : 0
        const setsExecutionModel = opts.executionModel !== undefined ? 1 : 0
        const setsExecutionVariant = opts.executionVariant !== undefined ? 1 : 0
        const setsSandboxSettings = opts.sandboxSettings !== undefined ? 1 : 0
        const setsAuditorFallbackModels = opts.auditorFallbackModels !== undefined ? 1 : 0
        const setsExecutionFallbackModels = opts.executionFallbackModels !== undefined ? 1 : 0
        const setsExecutionAgent = opts.executionAgent !== undefined ? 1 : 0
        const setsAuditorAgent = opts.auditorAgent !== undefined ? 1 : 0
        const setsPostActionAgent = opts.postActionAgent !== undefined ? 1 : 0
        const setsPostActionModel = opts.postActionModel !== undefined ? 1 : 0
        const setsPostActionVariant = opts.postActionVariant !== undefined ? 1 : 0
        restartStmt.run(
          opts.sessionId,
          opts.phase,
          opts.iteration,
          opts.auditCount,
          opts.startOwner,
          opts.sandbox ? 1 : 0,
          opts.sandboxContainer,
          opts.workspaceId,
          opts.auditorModel,
          setsAuditorVariant,
          setsAuditorVariant ? (opts.auditorVariant ?? null) : null,
          setsExecutionModel,
          setsExecutionModel ? (opts.executionModel ?? null) : null,
          setsExecutionVariant,
          setsExecutionVariant ? (opts.executionVariant ?? null) : null,
          setsSandboxSettings,
          setsSandboxSettings ? serializeSandboxSettings(opts.sandboxSettings) : null,
          setsAuditorFallbackModels,
          setsAuditorFallbackModels ? serializeFallbackModels(opts.auditorFallbackModels) : null,
          setsExecutionFallbackModels,
          setsExecutionFallbackModels ? serializeFallbackModels(opts.executionFallbackModels) : null,
          setsExecutionAgent,
          setsExecutionAgent ? (opts.executionAgent ?? null) : null,
          setsAuditorAgent,
          setsAuditorAgent ? (opts.auditorAgent ?? null) : null,
          setsPostActionAgent,
          setsPostActionAgent ? (opts.postActionAgent ?? null) : null,
          setsPostActionModel,
          setsPostActionModel ? (opts.postActionModel ?? null) : null,
          setsPostActionVariant,
          setsPostActionVariant ? (opts.postActionVariant ?? null) : null,
          opts.startedAt,
          opts.currentSectionIndex,
          opts.totalSections,
          projectId,
          loopName,
        )
      })
      runTxn()
    },

    setStatus(projectId: string, loopName: string, status: LoopRow['status']): void {
      setStatusStmt.run(status, projectId, loopName)
    },

    terminate(
      projectId: string,
      loopName: string,
      opts: {
        status: Exclude<LoopRow['status'], 'running' | 'paused'>
        reason: string
        completedAt: number
        summary?: string
      }
    ): void {
      terminateStmt.run(opts.status, opts.completedAt, opts.reason, opts.summary ?? null, projectId, loopName)
    },

    delete(projectId: string, loopName: string): void {
      deleteStmt.run(projectId, loopName)
      deleteLargeStmt.run(projectId, loopName)
    },

    findPartial(projectId: string, name: string): { match: LoopRow | null; candidates: LoopRow[] } {
      const all = this.listByStatus(projectId, LOOP_STATUSES)
      return findPartialMatch(name, all, (row: LoopRow) => [row.loopName, row.worktreeBranch ?? undefined])
    },

    setCurrentSectionIndex(projectId, loopName, index) {
      db.prepare(`UPDATE loops SET current_section_index = ? WHERE project_id = ? AND loop_name = ?`).run(index, projectId, loopName)
    },

    setTotalSections(projectId, loopName, total) {
      db.prepare(`UPDATE loops SET total_sections = ? WHERE project_id = ? AND loop_name = ?`).run(total, projectId, loopName)
    },

    upsertPendingHandoff(input: LoopHandoffWriteInput & { projectId: string }): { record: LoopHandoffRecord; replaced: boolean } {
      const payload = JSON.stringify(input.payload)
      const runUpsert = db.transaction(() => {
        const now = Date.now()
        const updated = statementChanges(updatePendingHandoffStmt.run(
          input.sessionId,
          input.role,
          input.phase,
          input.sectionIndex,
          input.iteration,
          payload,
          now,
          input.projectId,
          input.loopName,
        ))
        const replaced = updated > 0
        if (!replaced) {
          insertPendingHandoffStmt.run(
            input.projectId,
            input.loopName,
            input.sessionId,
            input.role,
            input.phase,
            input.sectionIndex,
            input.iteration,
            payload,
            now,
          )
        }
        const row = loopHandoffRowSchema.nullish().parse(getPendingHandoffStmt.get(input.projectId, input.loopName))
        const record = row ? mapHandoffRow(row, logger) : null
        if (!record) {
          throw new Error(`LoopsRepo: failed to read back pending handoff for ${input.loopName}`)
        }
        return { record, replaced }
      })
      return runUpsert()
    },

    getPendingHandoff(projectId: string, loopName: string): LoopHandoffRecord | null {
      const row = loopHandoffRowSchema.nullish().parse(getPendingHandoffStmt.get(projectId, loopName))
      return row ? mapHandoffRow(row, logger) : null
    },

    applyPendingHandoff<R extends LoopHandoffRole>(
      projectId: string,
      loopName: string,
      sessionId: string,
      role: R,
    ): LoopHandoffRecordFor<R> | null {
      const row = loopHandoffRowSchema.nullish().parse(applyPendingHandoffStmt.get(Date.now(), projectId, loopName, sessionId, role))
      const record = row ? mapHandoffRow(row, logger) : null
      return record ? handoffRecordForRole(record, role) : null
    },

    discardPendingHandoff(projectId: string, loopName: string): void {
      discardPendingHandoffStmt.run(Date.now(), projectId, loopName)
    },

    listHandoffs(projectId: string, loopName: string, limit?: number): LoopHandoffRecord[] {
      const rows = loopHandoffRowsSchema.parse(listHandoffsStmt.all(projectId, loopName, limit ?? -1))
      const records: LoopHandoffRecord[] = []
      for (const row of rows) {
        const record = mapHandoffRow(row, logger)
        if (record) records.push(record)
      }
      return records
    },

  }
}
