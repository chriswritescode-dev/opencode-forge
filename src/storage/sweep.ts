import type { Database } from 'bun:sqlite'
import { statementChanges } from './sqlite-open'

export function sweepExpiredTeamEntries(db: Database, ttlMs: number): number {
  const table = db
    .prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'team_board_entries'")
    .get()
  if (!table) return 0

  const cutoff = Date.now() - ttlMs
  const deleteTeams = db.prepare(`
    DELETE FROM team_board_entries
    WHERE team_id IN (
      SELECT team_id FROM team_board_entries
      GROUP BY team_id
      HAVING MAX(at) < ?
    )
  `)

  return statementChanges(deleteTeams.run(cutoff))
}

export function sweepExpiredLoops(db: Database, ttlMs: number): number {
  const cutoff = Date.now() - ttlMs

  const deletePlans = db.prepare(`
    DELETE FROM plans
    WHERE (project_id, loop_name) IN (
      SELECT project_id, loop_name FROM loops
      WHERE status != 'running'
        AND completed_at IS NOT NULL
        AND completed_at < ?
    )
  `)

  const deleteLoops = db.prepare(`
    DELETE FROM loops
    WHERE status != 'running'
      AND completed_at IS NOT NULL
      AND completed_at < ?
  `)

  const run = db.transaction(() => {
    deletePlans.run(cutoff)
    return statementChanges(deleteLoops.run(cutoff))
  })

  return run()
}

