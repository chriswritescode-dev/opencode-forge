import { describe, test, expect, beforeEach, afterEach } from 'vitest'
import { z } from 'zod'
import type { Database } from 'bun:sqlite'
import type { Session } from '../../src/client/port'
import { createTeamNoteTool } from '../../src/tools/team-note'
import { createToolManifest } from '../../src/tools'
import { resetTeamBoard, hasTeam, postNote, takeTeamEvents } from '../../src/services/team-board'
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

  function teamToolFor(session: (sessionID: string) => Promise<Session | never>) {
    const { client } = createFakeForgeClient({
      session: { get: async ({ sessionID }: { sessionID: string }) => session(sessionID) },
    })
    return createTeamNoteTool(buildToolContext({ db, client }))
  }

  test("a child session's note lands in its parent's team", async () => {
    const tool = teamToolFor(async (sessionID) => sessionInfo(sessionID, 'ses_parent'))

    const result = await tool.execute({ text: 'the shared type moved to types.ts' }, callContext('ses_child'))

    expect(result).toBe('Note posted to the team.')
    expect(
      takeTeamEvents({ teamID: 'ses_parent', sessionID: 'ses_sibling', isLive: () => true, since: 0 }),
    ).toEqual([
      {
        seq: 1,
        at: expect.any(Number),
        sessionID: 'ses_child',
        kind: 'note',
        text: 'the shared type moved to types.ts',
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
      },
    ])
  })

  test('a nested orchestrator posts to its own team and its parent team', async () => {
    postNote('ses_child', 'ses_grandchild', 'seed')
    const tool = teamToolFor(async (sessionID) => sessionInfo(sessionID, 'ses_parent'))

    const result = await tool.execute({ text: 'shared note' }, callContext('ses_child'))

    expect(result).toBe('Note posted to the team.')
    expect(
      takeTeamEvents({ teamID: 'ses_parent', sessionID: 'ses_other', isLive: () => true, since: 0 }).map(
        (event) => event.text,
      ),
    ).toEqual(['shared note'])
    expect(
      takeTeamEvents({ teamID: 'ses_child', sessionID: 'ses_other', isLive: () => true, since: 0 }).map(
        (event) => event.text,
      ),
    ).toEqual(['seed', 'shared note'])
  })

  test('a child without its own team posts only to the parent team and does not create one', async () => {
    const tool = teamToolFor(async (sessionID) => sessionInfo(sessionID, 'ses_parent'))

    await tool.execute({ text: 'only the parent team' }, callContext('ses_child'))

    expect(hasTeam('ses_child')).toBe(false)
    expect(
      takeTeamEvents({ teamID: 'ses_parent', sessionID: 'ses_other', isLive: () => true, since: 0 }).map(
        (event) => event.text,
      ),
    ).toEqual(['only the parent team'])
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

  test('the args schema rejects empty, whitespace-only, and over-long text', () => {
    const schema = z.object(createTeamNoteTool(buildToolContext({ db })).args)

    expect(schema.safeParse({ text: '' }).success).toBe(false)
    expect(schema.safeParse({ text: '   \n\t ' }).success).toBe(false)
    expect(schema.safeParse({ text: 'x'.repeat(501) }).success).toBe(false)
    expect(schema.safeParse({ text: 'x'.repeat(500) }).success).toBe(true)
  })

  test('createToolManifest includes team-note', () => {
    expect(Object.keys(createToolManifest())).toContain('team-note')
  })
})
