import { describe, test, expect, beforeEach, afterEach } from 'vitest'
import { Database } from 'bun:sqlite'
import type { TeamBoardEntryRecord, TeamBoardRepo } from '../../src/storage/repos/team-board-repo'
import { createTeamBoardRepo } from '../../src/storage/repos/team-board-repo'
import { sweepExpiredTeamEntries } from '../../src/storage/sweep'
import { createTestDb, type TestDb } from '../helpers/test-db'

describe('TeamBoardRepo', () => {
  let db: Database
  let repo: TeamBoardRepo
  let testDb: TestDb
  const teamId = 'team-1'

  function entry(overrides: Partial<TeamBoardEntryRecord> = {}): TeamBoardEntryRecord {
    return {
      id: 1,
      at: 1000,
      sessionID: 'sess-1',
      kind: 'message',
      text: 'hello',
      ...overrides,
    }
  }

  beforeEach(() => {
    testDb = createTestDb()
    db = testDb.db
    repo = createTeamBoardRepo(db)
  })

  afterEach(() => {
    testDb.cleanup()
  })

  test('upserts a new entry and lists it', () => {
    repo.upsertEntry(teamId, entry(), 10)

    const rows = repo.listEntries(teamId)
    expect(rows).toEqual([
      {
        id: 1,
        at: 1000,
        sessionID: 'sess-1',
        kind: 'message',
        text: 'hello',
      },
    ])
    expect('authorLabel' in rows[0]).toBe(false)
    expect('details' in rows[0]).toBe(false)
    expect('key' in rows[0]).toBe(false)
    expect('files' in rows[0]).toBe(false)
  })

  test('updates an existing entry by id, preserving key and moving it to the end by at', () => {
    repo.upsertEntry(teamId, entry({ id: 1, at: 1000, key: 'first', text: 'v1' }), 10)
    repo.upsertEntry(teamId, entry({ id: 2, at: 2000, key: 'second', text: 'other' }), 10)
    repo.upsertEntry(teamId, entry({ id: 1, at: 3000, key: 'first', text: 'v2' }), 10)

    const rows = repo.listEntries(teamId)
    expect(rows.map((r) => r.id)).toEqual([2, 1])
    expect(rows[1]).toEqual({
      id: 1,
      at: 3000,
      sessionID: 'sess-1',
      kind: 'message',
      text: 'v2',
      key: 'first',
    })
    const count = db.prepare('SELECT COUNT(*) AS count FROM team_board_entries WHERE team_id = ?').get(teamId) as { count: number }
    expect(count.count).toBe(2)
  })

  test('prunes rows beyond maxEntries oldest first', () => {
    repo.upsertEntry(teamId, entry({ id: 1, at: 1000, text: 'oldest' }), 2)
    repo.upsertEntry(teamId, entry({ id: 2, at: 2000, text: 'middle' }), 2)
    repo.upsertEntry(teamId, entry({ id: 3, at: 3000, text: 'newest' }), 2)

    const rows = repo.listEntries(teamId)
    expect(rows.map((r) => r.id)).toEqual([2, 3])
  })

  test('pruning never deletes the just-upserted row', () => {
    repo.upsertEntry(teamId, entry({ id: 1, at: 1000 }), 3)
    repo.upsertEntry(teamId, entry({ id: 2, at: 2000 }), 3)
    repo.upsertEntry(teamId, entry({ id: 3, at: 3000 }), 3)
    repo.upsertEntry(teamId, entry({ id: 4, at: 500 }), 2)

    const rows = repo.listEntries(teamId)
    expect(rows.map((r) => r.id)).toEqual([4, 2, 3])
  })

  test('deleteTeam removes only that team entries', () => {
    repo.upsertEntry(teamId, entry({ id: 1 }), 10)
    repo.upsertEntry(teamId, entry({ id: 2 }), 10)
    repo.upsertEntry('team-2', entry({ id: 1 }), 10)

    repo.deleteTeam(teamId)

    expect(repo.listEntries(teamId)).toEqual([])
    expect(repo.listEntries('team-2')).toHaveLength(1)
  })

  test('round-trips authorLabel and files', () => {
    repo.upsertEntry(
      teamId,
      entry({
        authorLabel: 'coder',
        details: 'some details',
        key: 'entry-key',
        files: ['src/a.ts', 'src/b.ts'],
      }),
      10,
    )

    const rows = repo.listEntries(teamId)
    expect(rows[0]).toEqual({
      id: 1,
      at: 1000,
      sessionID: 'sess-1',
      authorLabel: 'coder',
      kind: 'message',
      text: 'hello',
      details: 'some details',
      key: 'entry-key',
      files: ['src/a.ts', 'src/b.ts'],
    })
  })

  test('ignores corrupt files JSON', () => {
    db.prepare(`
      INSERT INTO team_board_entries (
        team_id, id, at, session_id, author_label, kind, text, details, entry_key, files
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(teamId, 1, 1000, 'sess-1', null, 'message', 'hello', null, null, '{not json')

    const rows = repo.listEntries(teamId)
    expect(rows).toHaveLength(1)
    expect('files' in rows[0]).toBe(false)
  })

  test('sweepExpiredTeamEntries sweeps stale teams and preserves active teams', () => {
    const now = Date.now()
    const day = 24 * 60 * 60 * 1000
    repo.upsertEntry('stale-team', entry({ id: 1, at: now - 9 * day }), 10)
    repo.upsertEntry('stale-team', entry({ id: 2, at: now - 8 * day }), 10)
    repo.upsertEntry('active-team', entry({ id: 1, at: now - 9 * day }), 10)
    repo.upsertEntry('active-team', entry({ id: 2, at: now - 1000 }), 10)
    repo.upsertEntry('fresh-team', entry({ id: 1, at: now - 1000 }), 10)

    const deleted = sweepExpiredTeamEntries(db, 7 * day)

    expect(deleted).toBe(2)
    expect(repo.listEntries('stale-team')).toEqual([])
    expect(repo.listEntries('active-team').map((r) => r.id)).toEqual([1, 2])
    expect(repo.listEntries('fresh-team')).toHaveLength(1)
  })

  test('sweepExpiredTeamEntries returns 0 when the table does not exist', () => {
    const bareDb = new Database(':memory:')
    expect(sweepExpiredTeamEntries(bareDb, 1000)).toBe(0)
    bareDb.close()
  })

  test('pruning never deletes the team max-id row when older keyed rows get newer timestamps', () => {
    repo.upsertEntry('team-a', entry({ id: 1, at: 100, key: 'k1', text: 'first' }), 2)
    repo.upsertEntry('team-a', entry({ id: 2, at: 200, key: 'k2', text: 'second' }), 2)
    repo.upsertEntry('team-a', entry({ id: 3, at: 300, text: 'highest id' }), 3)
    repo.upsertEntry('team-a', entry({ id: 1, at: 400, key: 'k1', text: 'first updated' }), 2)
    repo.upsertEntry('team-a', entry({ id: 2, at: 500, key: 'k2', text: 'second updated' }), 2)

    const ids = repo.listEntries('team-a').map((row) => row.id)
    expect(ids).toContain(3)
    expect(Math.max(...ids)).toBe(3)
  })
})
