import { describe, test, expect, beforeEach, afterEach } from 'vitest'
import { z } from 'zod'
import type { Database } from 'bun:sqlite'
import type { Session, SessionStatus } from '../../src/client/port'
import { createTeamNoteTool, createTeamReadTool } from '../../src/tools/team-note'
import { createToolManifest } from '../../src/tools'
import {
  claimFiles,
  hasTeam,
  postNote,
  readTeamBoard,
  resetTeamBoard,
  takeTeamEvents,
} from '../../src/services/team-board'
import { createFakeForgeClient } from '../helpers/fake-client'
import { buildToolContext } from '../helpers/tool-context'
import { createTestDb } from '../helpers/test-db'

function sessionInfo(id: string, parentID?: string): Session {
  return {
    id,
    slug: id,
    projectID: 'proj',
    directory: '/repo',
    title: id,
    version: '2.0.0',
    time: { created: 0, updated: 0 },
    ...(parentID === undefined ? {} : { parentID }),
  }
}

function callContext(sessionID: string) {
  return {
    sessionID,
    messageID: 'msg_team_note',
    agent: 'code',
    signal: new AbortController().signal,
  }
}

type SessionLookup = (sessionID: string) => Promise<Session | never>

describe('team-note tool', () => {
  let db: Database
  let testDb: ReturnType<typeof createTestDb>

  beforeEach(() => {
    resetTeamBoard()
    testDb = createTestDb()
    db = testDb.db
  })

  afterEach(() => {
    testDb.cleanup()
  })

  function teamToolFor(session: SessionLookup) {
    const { client } = createFakeForgeClient({
      session: { get: async ({ sessionID }: { sessionID: string }) => session(sessionID) },
    })
    return createTeamNoteTool(buildToolContext({ db, client }))
  }

  test("a child session's note lands in its root team", async () => {
    const tool = teamToolFor(async (sessionID) =>
      sessionID === 'ses_child' ? sessionInfo(sessionID, 'ses_parent') : sessionInfo(sessionID),
    )

    const result = await tool.execute({ text: 'the shared type moved to types.ts' }, callContext('ses_child'))

    expect(result).toBe('Note #1 posted to the team.')
    expect(
      takeTeamEvents({ teamID: 'ses_parent', sessionID: 'ses_sibling', isLive: () => true, since: 0 }),
    ).toEqual([
      {
        seq: 1,
        at: expect.any(Number),
        sessionID: 'ses_child',
        kind: 'note',
        text: 'the shared type moved to types.ts',
        entryId: 1,
        entryKind: 'note',
      },
    ])
  })

  test("a root session's note lands in its own team", async () => {
    const tool = teamToolFor(async (sessionID) => sessionInfo(sessionID))

    await tool.execute({ text: 'run the node project only' }, callContext('ses_root'))

    expect(
      takeTeamEvents({ teamID: 'ses_root', sessionID: 'ses_child', isLive: () => true, since: 0 }),
    ).toEqual([
      {
        seq: 1,
        at: expect.any(Number),
        sessionID: 'ses_root',
        kind: 'note',
        text: 'run the node project only',
        entryId: 1,
        entryKind: 'note',
      },
    ])
  })

  test('a grandchild note lands in the root team through ancestor resolution', async () => {
    const parents: Record<string, string | undefined> = {
      ses_child: 'ses_root',
      ses_grandchild: 'ses_child',
    }
    const tool = teamToolFor(async (sessionID) => sessionInfo(sessionID, parents[sessionID]))

    const result = await tool.execute({ text: 'shared through the root' }, callContext('ses_grandchild'))

    expect(result).toBe('Note #1 posted to the team.')
    expect(
      takeTeamEvents({ teamID: 'ses_root', sessionID: 'ses_sibling', isLive: () => true, since: 0 }).map(
        (event) => [event.sessionID, event.text],
      ),
    ).toEqual([['ses_grandchild', 'shared through the root']])
    expect(
      takeTeamEvents({ teamID: 'ses_child', sessionID: 'ses_sibling', isLive: () => true, since: 0 }),
    ).toEqual([])
  })

  test('a child posts only to the root team and does not create a team for itself', async () => {
    const tool = teamToolFor(async (sessionID) => sessionInfo(sessionID, 'ses_parent'))

    await tool.execute({ text: 'only the root team' }, callContext('ses_child'))

    expect(hasTeam('ses_child')).toBe(false)
    expect(
      takeTeamEvents({ teamID: 'ses_parent', sessionID: 'ses_other', isLive: () => true, since: 0 }).map(
        (event) => event.text,
      ),
    ).toEqual(['only the root team'])
  })

  test('a failed session lookup posts nothing and reports it', async () => {
    const tool = teamToolFor(async () => {
      throw new Error('missing session')
    })

    const result = await tool.execute({ text: 'never delivered' }, callContext('ses_child'))

    expect(result).toBe('Could not resolve this session, so the note was not posted.')
    expect(
      takeTeamEvents({ teamID: 'ses_child', sessionID: 'ses_sibling', isLive: () => true, since: 0 }),
    ).toEqual([])
    expect(
      takeTeamEvents({ teamID: 'ses_parent', sessionID: 'ses_sibling', isLive: () => true, since: 0 }),
    ).toEqual([])
  })

  test('posts kind, details, key, and files', async () => {
    const tool = teamToolFor(async (sessionID) => sessionInfo(sessionID))

    const result = await tool.execute(
      {
        text: 'changed signature',
        kind: 'interface',
        details: 'export type X = { a: string }',
        key: 'x-sig',
        files: ['src/types.ts'],
      },
      callContext('ses_root'),
    )

    expect(result).toBe('Note #1 posted to the team.')
    const board = readTeamBoard({ teamID: 'ses_root', isLive: () => true, id: 1 })
    expect(board).toContain('#1 [interface] orchestrator: changed signature')
    expect(board).toContain('(files: src/types.ts)')
    expect(board).toContain('export type X = { a: string }')
  })

  test('key updates the same entry in place', async () => {
    const tool = teamToolFor(async (sessionID) => sessionInfo(sessionID))

    const first = await tool.execute({ text: 'first', key: 'k' }, callContext('ses_root'))
    const second = await tool.execute({ text: 'second', key: 'k' }, callContext('ses_root'))

    expect(first).toBe('Note #1 posted to the team.')
    expect(second).toBe('Note #1 posted to the team.')
    const board = readTeamBoard({ teamID: 'ses_root', isLive: () => true })
    expect(board).toContain('#1 [note] orchestrator: second')
    expect(board).not.toContain('first')
  })

  test('the args schema rejects empty, whitespace-only, and over-long text', () => {
    const schema = z.object(createTeamNoteTool(buildToolContext({ db })).args)

    expect(schema.safeParse({ text: '' }).success).toBe(false)
    expect(schema.safeParse({ text: '   \n\t ' }).success).toBe(false)
    expect(schema.safeParse({ text: 'x'.repeat(501) }).success).toBe(false)
    expect(schema.safeParse({ text: 'x'.repeat(500) }).success).toBe(true)
  })

  test('the args schema bounds optional fields', () => {
    const schema = z.object(createTeamNoteTool(buildToolContext({ db })).args)

    expect(schema.safeParse({ text: 'x', kind: 'bogus' }).success).toBe(false)
    expect(schema.safeParse({ text: 'x', details: 'd'.repeat(4001) }).success).toBe(false)
    expect(schema.safeParse({ text: 'x', details: 'd'.repeat(4000) }).success).toBe(true)
    expect(schema.safeParse({ text: 'x', key: 'k'.repeat(101) }).success).toBe(false)
    expect(schema.safeParse({ text: 'x', key: 'k'.repeat(100) }).success).toBe(true)
    expect(schema.safeParse({ text: 'x', files: ['f'.repeat(201)] }).success).toBe(false)
    expect(
      schema.safeParse({ text: 'x', files: Array.from({ length: 21 }, (_, index) => `f${index}`) }).success,
    ).toBe(false)
    expect(
      schema.safeParse({ text: 'x', files: Array.from({ length: 20 }, (_, index) => `f${index}`) }).success,
    ).toBe(true)
  })

  test('createToolManifest includes team-note and team-read', () => {
    const names = Object.keys(createToolManifest())
    expect(names).toContain('team-note')
    expect(names).toContain('team-read')
  })
})

describe('team-read tool', () => {
  let db: Database
  let testDb: ReturnType<typeof createTestDb>

  beforeEach(() => {
    resetTeamBoard()
    testDb = createTestDb()
    db = testDb.db
  })

  afterEach(() => {
    testDb.cleanup()
  })

  function readToolFor(session: SessionLookup, status: () => Promise<SessionStatus> = async () => ({})) {
    const { client } = createFakeForgeClient({
      session: {
        get: async ({ sessionID }: { sessionID: string }) => session(sessionID),
        status: async () => status(),
      },
    })
    return createTeamReadTool(buildToolContext({ db, client }))
  }

  test('fetches an entry by id with its details', async () => {
    postNote('ses_root', 'ses_sibling', 'headline', { details: 'the long body' })
    const tool = readToolFor(async (sessionID) => sessionInfo(sessionID))

    const result = await tool.execute({ id: 1 }, callContext('ses_root'))

    expect(result).toContain('#1 [note] ses_sibling: headline')
    expect(result).toContain('the long body')
  })

  test('fetches multiple entries by ids', async () => {
    postNote('ses_root', 'ses_a', 'alpha')
    postNote('ses_root', 'ses_b', 'beta')
    const tool = readToolFor(async (sessionID) => sessionInfo(sessionID))

    const result = await tool.execute({ ids: [1, 2] }, callContext('ses_root'))

    expect(result).toContain('#1 [note] ses_a: alpha')
    expect(result).toContain('#2 [note] ses_b: beta')
  })

  test('filters entries by kind, file, and query', async () => {
    postNote('ses_root', 'ses_a', 'alpha note', {
      kind: 'fact',
      details: 'alpha details',
      files: ['src/a.ts'],
    })
    postNote('ses_root', 'ses_b', 'beta note', {
      kind: 'blocker',
      details: 'beta details',
      files: ['src/b.ts'],
    })
    const tool = readToolFor(async (sessionID) => sessionInfo(sessionID))

    const byKind = await tool.execute({ kind: 'blocker' }, callContext('ses_root'))
    expect(byKind).toContain('beta note')
    expect(byKind).not.toContain('alpha note')

    const byFile = await tool.execute({ file: 'src/a.ts' }, callContext('ses_root'))
    expect(byFile).toContain('alpha note')
    expect(byFile).not.toContain('beta note')

    const byQuery = await tool.execute({ query: 'beta details' }, callContext('ses_root'))
    expect(byQuery).toContain('beta note')
    expect(byQuery).not.toContain('alpha note')
  })

  test('lists active file claims when called with no arguments', async () => {
    claimFiles({
      teamID: 'ses_root',
      sessionID: 'ses_worker',
      files: [{ key: 'f1', display: 'src/a.ts' }],
      isLive: () => true,
    })
    const tool = readToolFor(
      async (sessionID) => sessionInfo(sessionID),
      async () => ({ ses_worker: { type: 'busy' } }),
    )

    const result = await tool.execute({}, callContext('ses_root'))

    expect(result).toContain('Active file claims:')
    expect(result).toContain('src/a.ts (ses_worker)')
  })

  test('falls back to no live sessions when the status lookup fails', async () => {
    postNote('ses_root', 'ses_a', 'still visible')
    const tool = readToolFor(async (sessionID) => sessionInfo(sessionID), async () => {
      throw new Error('status down')
    })

    const result = await tool.execute({}, callContext('ses_root'))

    expect(result).toContain('still visible')
  })

  test('a failed session lookup reports that the board could not be read', async () => {
    const tool = readToolFor(async () => {
      throw new Error('missing session')
    })

    const result = await tool.execute({}, callContext('ses_root'))

    expect(result).toBe('Could not resolve this session, so the team board could not be read.')
  })
})
