import type { Database } from 'bun:sqlite'
import { z } from 'zod'

const loopCheckRowSchema = z.object({
  id: z.number(),
  project_id: z.string(),
  loop_name: z.string(),
  session_id: z.string(),
  section_index: z.number().nullable(),
  command: z.string(),
  cwd: z.string(),
  exit_code: z.number(),
  duration_ms: z.number(),
  state_before: z.string().nullable(),
  state_after: z.string().nullable(),
  report_path: z.string().nullable(),
  created_at: z.number(),
})
const loopCheckRowsSchema = z.array(loopCheckRowSchema)

export interface LoopCheckRow {
  id: number
  projectId: string
  loopName: string
  sessionId: string
  sectionIndex: number | null
  command: string
  cwd: string
  exitCode: number
  durationMs: number
  stateBefore: string | null
  stateAfter: string | null
  reportPath: string | null
  createdAt: number
}

export type LoopCheckRecordInput = Omit<LoopCheckRow, 'id' | 'createdAt'>

export interface LoopChecksRepo {
  record(input: LoopCheckRecordInput): LoopCheckRow
  latest(projectId: string, loopName: string, command: string, cwd: string): LoopCheckRow | null
  list(projectId: string, loopName: string, limit?: number): LoopCheckRow[]
}

const CHECK_COLUMNS = `id, project_id, loop_name, session_id, section_index, command, cwd,
  exit_code, duration_ms, state_before, state_after, report_path, created_at`

function mapRow(raw: z.infer<typeof loopCheckRowSchema>): LoopCheckRow {
  return {
    id: raw.id,
    projectId: raw.project_id,
    loopName: raw.loop_name,
    sessionId: raw.session_id,
    sectionIndex: raw.section_index,
    command: raw.command,
    cwd: raw.cwd,
    exitCode: raw.exit_code,
    durationMs: raw.duration_ms,
    stateBefore: raw.state_before,
    stateAfter: raw.state_after,
    reportPath: raw.report_path,
    createdAt: raw.created_at,
  }
}

export function createLoopChecksRepo(db: Database): LoopChecksRepo {
  const stmtInsert = db.prepare(`
    INSERT INTO loop_checks (
      project_id, loop_name, session_id, section_index, command, cwd,
      exit_code, duration_ms, state_before, state_after, report_path, created_at
    )
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `)
  const stmtLastInsertId = db.prepare('SELECT last_insert_rowid() AS id')
  const lastInsertIdRowSchema = z.object({ id: z.number() })
  const stmtGetById = db.prepare(`SELECT ${CHECK_COLUMNS} FROM loop_checks WHERE id = ?`)
  const stmtLatest = db.prepare(`
    SELECT ${CHECK_COLUMNS}
    FROM loop_checks
    WHERE project_id = ? AND loop_name = ? AND command = ? AND cwd = ?
    ORDER BY id DESC
    LIMIT 1
  `)
  const stmtList = db.prepare(`
    SELECT ${CHECK_COLUMNS}
    FROM loop_checks
    WHERE project_id = ? AND loop_name = ?
    ORDER BY id DESC
    LIMIT ?
  `)

  return {
    record(input: LoopCheckRecordInput): LoopCheckRow {
      return db.transaction(() => {
        stmtInsert.run(
          input.projectId,
          input.loopName,
          input.sessionId,
          input.sectionIndex,
          input.command,
          input.cwd,
          input.exitCode,
          input.durationMs,
          input.stateBefore,
          input.stateAfter,
          input.reportPath,
          Date.now(),
        )
        const inserted = lastInsertIdRowSchema.parse(stmtLastInsertId.get())
        const row = loopCheckRowSchema.parse(stmtGetById.get(inserted.id))
        return mapRow(row)
      })()
    },
    latest(projectId: string, loopName: string, command: string, cwd: string): LoopCheckRow | null {
      const row = loopCheckRowSchema.nullish().parse(stmtLatest.get(projectId, loopName, command, cwd))
      return row ? mapRow(row) : null
    },
    list(projectId: string, loopName: string, limit?: number): LoopCheckRow[] {
      const clamped = Math.min(100, Math.max(1, limit ?? 20))
      const rows = loopCheckRowsSchema.parse(stmtList.all(projectId, loopName, clamped))
      return rows.map(mapRow)
    },
  }
}
