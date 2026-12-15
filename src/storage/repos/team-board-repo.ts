import type { Database } from 'bun:sqlite'
import { z } from 'zod'

const teamBoardEntryRowSchema = z.object({
  id: z.number(),
  at: z.number(),
  session_id: z.string(),
  author_label: z.string().nullable(),
  kind: z.string(),
  text: z.string(),
  details: z.string().nullable(),
  entry_key: z.string().nullable(),
  files: z.string().nullable(),
})
const teamBoardEntryRowsSchema = z.array(teamBoardEntryRowSchema)
const filesSchema = z.array(z.string())

export interface TeamBoardEntryRecord {
  id: number
  at: number
  sessionID: string
  authorLabel?: string
  kind: string
  text: string
  details?: string
  key?: string
  files?: string[]
}

export interface TeamBoardRepo {
  listEntries(teamID: string): TeamBoardEntryRecord[]
  upsertEntry(teamID: string, entry: TeamBoardEntryRecord, maxEntries: number): void
  deleteTeam(teamID: string): void
}

function parseFiles(raw: string | null): string[] | undefined {
  if (raw === null) return undefined
  let parsed: unknown
  try {
    parsed = JSON.parse(raw)
  } catch {
    return undefined
  }
  const validated = filesSchema.safeParse(parsed)
  return validated.success ? validated.data : undefined
}

export function createTeamBoardRepo(db: Database): TeamBoardRepo {
  const stmtList = db.prepare(`
    SELECT id, at, session_id, author_label, kind, text, details, entry_key, files
    FROM team_board_entries
    WHERE team_id = ?
    ORDER BY at ASC, id ASC
  `)

  const stmtUpsert = db.prepare(`
    INSERT INTO team_board_entries (
      team_id, id, at, session_id, author_label, kind, text, details, entry_key, files
    )
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(team_id, id) DO UPDATE SET
      at = excluded.at,
      session_id = excluded.session_id,
      author_label = excluded.author_label,
      kind = excluded.kind,
      text = excluded.text,
      details = excluded.details,
      entry_key = excluded.entry_key,
      files = excluded.files
  `)

  const stmtPrune = db.prepare(`
    DELETE FROM team_board_entries
    WHERE team_id = ?
      AND id != ?
      AND id < (SELECT MAX(id) FROM team_board_entries WHERE team_id = ?)
      AND id NOT IN (
        SELECT id FROM team_board_entries
        WHERE team_id = ?
        ORDER BY at DESC, id DESC
        LIMIT ?
      )
  `)

  const stmtDeleteKeyConflict = db.prepare(
    'DELETE FROM team_board_entries WHERE team_id = ? AND entry_key = ? AND id != ?',
  )

  const stmtDeleteTeam = db.prepare('DELETE FROM team_board_entries WHERE team_id = ?')

  function mapRow(row: z.infer<typeof teamBoardEntryRowSchema>): TeamBoardEntryRecord {
    const record: TeamBoardEntryRecord = {
      id: row.id,
      at: row.at,
      sessionID: row.session_id,
      kind: row.kind,
      text: row.text,
    }
    if (row.author_label !== null) record.authorLabel = row.author_label
    if (row.details !== null) record.details = row.details
    if (row.entry_key !== null) record.key = row.entry_key
    const files = parseFiles(row.files)
    if (files !== undefined) record.files = files
    return record
  }

  return {
    listEntries(teamID) {
      const rows = teamBoardEntryRowsSchema.parse(stmtList.all(teamID))
      return rows.map(mapRow)
    },

    upsertEntry(teamID, entry, maxEntries) {
      const run = db.transaction(() => {
        if (entry.key !== undefined) {
          stmtDeleteKeyConflict.run(teamID, entry.key, entry.id)
        }
        stmtUpsert.run(
          teamID,
          entry.id,
          entry.at,
          entry.sessionID,
          entry.authorLabel ?? null,
          entry.kind,
          entry.text,
          entry.details ?? null,
          entry.key ?? null,
          entry.files ? JSON.stringify(entry.files) : null,
        )
        if (maxEntries > 0) {
          stmtPrune.run(teamID, entry.id, teamID, teamID, maxEntries)
        }
      })
      run()
    },

    deleteTeam(teamID) {
      stmtDeleteTeam.run(teamID)
    },
  }
}
