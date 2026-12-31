import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest'
import type { Session } from '../../src/client/port'
import {
  createTeamBoardRepo,
  type TeamBoardEntryRecord,
} from '../../src/storage/repos/team-board-repo'
import { createFakeForgeClient } from '../helpers/fake-client'
import { createMockLogger } from '../helpers/logger'
import { createTestDb } from '../helpers/test-db'
import { processShared } from '../../src/utils/process-shared'
import {
  beginFileWrites,
  captureFileReadRevisions,
  captureSessionReadRevs,
  captureSnapshotToken,
  clearPendingReadRevisions,
  endFileWrites,
  filesNeedingBeforeWriteSnapshot,
  filesNeedingStaleDiffSnapshot,
  findReservedFilesForWrite,
  findStaleFilesForWrite,
  forgetTeamSession,
  formatReservedWriteError,
  formatStaleWriteError,
  formatTeamEvents,
  formatTeamStartupContext,
  getSessionEditedFiles,
  hasPendingStaleNotices,
  hasTeam,
  hasTeamContextSeeded,
  hasUnseenTeamEvents,
  isSnapshotTokenValid,
  listActiveEdits,
  markTeamContextSeeded,
  MAX_DISPLAYED_EDITS_PER_SIBLING,
  MAX_EDITED_FILES_PER_SESSION,
  MAX_EDITS_PER_FILE,
  MAX_FILE_HISTORIES_PER_TEAM,
  postNote,
  readTeamBoard,
  recordFileEdits,
  recordFileReads,
  recordSnapshotIfRevisionMatches,
  registerTeamBoardRepo,
  releaseSessionReservations,
  resetTeamBoard,
  resolveTeamLiveness,
  resolveTeamMember,
  STALE_RESERVATION_TTL_MS,
  takeStaleReads,
  takeTeamEvents,
  teamIdFor,
  TEAM_ENTRY_DETAILS_MAX_LENGTH,
  TEAM_ENTRY_MAX_FILES,
  truncateMemberLabel,
} from '../../src/services/team-board'

function sessionInfo(overrides: Partial<Session> & { id: string }): Session {
  return {
    id: overrides.id,
    slug: overrides.id,
    projectID: 'proj',
    directory: '/repo',
    title: 'worker',
    version: '2.0.0',
    time: { created: 0, updated: 0 },
    ...overrides,
  }
}

function sessionLookup(sessions: Record<string, Session | undefined>) {
  return vi.fn(async ({ sessionID }: { sessionID: string }) => {
    const session = sessions[sessionID]
    if (session === undefined) throw new Error('missing')
    return session
  })
}

function boardStore() {
  return processShared('team-board.v8', () => {
    throw new Error('team board store missing')
  })
}

const liveAlways = () => true
const fileA = { key: 'f1', display: 'src/a.ts' }
const fileB = { key: 'f2', display: 'src/b.ts' }
const fileC = { key: 'f3', display: 'src/c.ts' }

describe('team-board', () => {
  beforeEach(() => {
    resetTeamBoard()
  })

  afterEach(() => {
    vi.useRealTimers()
  })

  test('resolveTeamMember caches and maps an undefined parentID to null', async () => {
    const get = vi.fn(async () => sessionInfo({ id: 'ses_child', title: 'Child' }))
    const { client, calls } = createFakeForgeClient({ session: { get } })

    const first = await resolveTeamMember(client, 'ses_child')
    const second = await resolveTeamMember(client, 'ses_child')

    expect(first).toEqual({
      sessionID: 'ses_child',
      parentID: null,
      rootID: 'ses_child',
      title: 'Child',
      createdAt: 0,
    })
    expect(second).toBe(first)
    expect(calls.filter((call) => call.method === 'session.get')).toHaveLength(1)
  })

  test('resolveTeamMember maps the session creation time to createdAt', async () => {
    const get = vi.fn(async () =>
      sessionInfo({ id: 'ses_child', time: { created: 1234, updated: 0 } }),
    )
    const { client } = createFakeForgeClient({ session: { get } })

    expect((await resolveTeamMember(client, 'ses_child'))?.createdAt).toBe(1234)
  })

  test('resolveTeamMember does not cache a failed lookup', async () => {
    const get = vi.fn(async () => {
      throw new Error('missing')
    })
    const { client, calls } = createFakeForgeClient({ session: { get } })

    expect(await resolveTeamMember(client, 'ses_missing')).toBeNull()
    expect(await resolveTeamMember(client, 'ses_missing')).toBeNull()
    expect(calls.filter((call) => call.method === 'session.get')).toHaveLength(2)
  })

  test('teamIdFor returns the parent for a child and the session itself for a root', () => {
    expect(
      teamIdFor({
        sessionID: 'ses_child',
        parentID: 'ses_root',
        rootID: 'ses_root',
        title: '',
        createdAt: 0,
      }),
    ).toBe('ses_root')
    expect(
      teamIdFor({ sessionID: 'ses_root', parentID: null, rootID: 'ses_root', title: '', createdAt: 0 }),
    ).toBe('ses_root')
  })

  test('hasTeam reports an existing team and does not create one', () => {
    expect(hasTeam('root')).toBe(false)
    expect(hasTeam('ghost')).toBe(false)

    postNote('root', 'a', 'hello')

    expect(hasTeam('root')).toBe(true)
    expect(hasTeam('ghost')).toBe(false)
  })
})

describe('team-board pending read revisions', () => {
  beforeEach(() => {
    resetTeamBoard()
  })

  test('clearPendingReadRevisions clears pending read revisions for a failed read call', () => {
    captureFileReadRevisions('root', 'read_1', [fileA.key])

    expect(boardStore().pendingReadRevs.has('read_1')).toBe(true)

    clearPendingReadRevisions('read_1')

    expect(boardStore().pendingReadRevs.has('read_1')).toBe(false)

    captureFileReadRevisions('root', 'read_2', [fileA.key])
    clearPendingReadRevisions('read_2')
    expect(boardStore().pendingReadRevs.has('read_2')).toBe(false)
  })
})

describe('team-board root scoping', () => {
  beforeEach(() => {
    resetTeamBoard()
  })

  test('resolveTeamMember resolves the root through nested parents and caches every walk step', async () => {
    const get = sessionLookup({
      ses_root: sessionInfo({ id: 'ses_root', title: 'Root' }),
      ses_child: sessionInfo({ id: 'ses_child', parentID: 'ses_root', title: 'Child' }),
      ses_grand: sessionInfo({ id: 'ses_grand', parentID: 'ses_child', title: 'Grand' }),
    })
    const { client, calls } = createFakeForgeClient({ session: { get } })

    const grand = await resolveTeamMember(client, 'ses_grand')

    expect(grand).toMatchObject({ sessionID: 'ses_grand', parentID: 'ses_child', rootID: 'ses_root' })
    expect(teamIdFor(grand!)).toBe('ses_root')

    const child = await resolveTeamMember(client, 'ses_child')

    expect(child).toMatchObject({ sessionID: 'ses_child', parentID: 'ses_root', rootID: 'ses_root' })
    expect(calls.filter((call) => call.method === 'session.get')).toHaveLength(3)
  })

  test('resolveTeamMember reuses a cached ancestor root', async () => {
    const get = sessionLookup({
      ses_root: sessionInfo({ id: 'ses_root' }),
      ses_child: sessionInfo({ id: 'ses_child', parentID: 'ses_root' }),
      ses_grand: sessionInfo({ id: 'ses_grand', parentID: 'ses_child' }),
    })
    const { client } = createFakeForgeClient({ session: { get } })

    await resolveTeamMember(client, 'ses_child')
    const grand = await resolveTeamMember(client, 'ses_grand')

    expect(grand?.rootID).toBe('ses_root')
    expect(get).toHaveBeenCalledTimes(3)
  })

  test('resolveTeamMember falls back to the best known ancestor when a parent lookup fails', async () => {
    const get = sessionLookup({
      ses_child: sessionInfo({ id: 'ses_child', parentID: 'ses_missing' }),
    })
    const { client, calls } = createFakeForgeClient({ session: { get } })

    const member = await resolveTeamMember(client, 'ses_child')

    expect(member).toMatchObject({ sessionID: 'ses_child', parentID: 'ses_missing', rootID: 'ses_missing' })

    const callsBefore = calls.filter((call) => call.method === 'session.get').length
    const again = await resolveTeamMember(client, 'ses_child')

    expect(again).toMatchObject({
      sessionID: 'ses_child',
      parentID: 'ses_missing',
      rootID: 'ses_missing',
    })
    expect(calls.filter((call) => call.method === 'session.get')).toHaveLength(callsBefore + 2)
  })

  test('resolveTeamMember stops at a parent cycle', async () => {
    const get = sessionLookup({
      ses_a: sessionInfo({ id: 'ses_a', parentID: 'ses_b' }),
      ses_b: sessionInfo({ id: 'ses_b', parentID: 'ses_a' }),
    })
    const { client } = createFakeForgeClient({ session: { get } })

    const member = await resolveTeamMember(client, 'ses_a')

    expect(member?.rootID).toBe('ses_b')
    expect(get).toHaveBeenCalledTimes(2)
  })

  test('resolveTeamMember caps the ancestor walk at MAX_SESSION_ANCESTOR_DEPTH', async () => {
    const sessions: Record<string, Session> = {}
    for (let index = 0; index < 20; index += 1) {
      sessions[`s${index}`] = sessionInfo({
        id: `s${index}`,
        parentID: index === 0 ? undefined : `s${index - 1}`,
      })
    }
    const get = sessionLookup(sessions)
    const { client } = createFakeForgeClient({ session: { get } })

    const member = await resolveTeamMember(client, 's19')

    expect(member?.rootID).toBe('s9')
    expect(get).toHaveBeenCalledTimes(11)
  })

  test('resolveTeamLiveness treats a missing entry as not live', async () => {
    const status = vi.fn(async () => ({
      ses_busy: { type: 'busy' as const },
      ses_idle: { type: 'idle' as const },
      ses_retry: { type: 'retry' as const, attempt: 1 },
    }))
    const { client } = createFakeForgeClient({ session: { status } })

    const isLive = await resolveTeamLiveness(client)

    expect(isLive('ses_busy')).toBe(true)
    expect(isLive('ses_retry')).toBe(true)
    expect(isLive('ses_idle')).toBe(false)
    expect(isLive('ses_missing')).toBe(false)
  })
})

describe('team-board nested orchestrators', () => {
  beforeEach(() => {
    resetTeamBoard()
  })

  async function resolveNestedChain() {
    const get = sessionLookup({
      ses_root: sessionInfo({ id: 'ses_root', title: 'Root' }),
      ses_orch: sessionInfo({ id: 'ses_orch', parentID: 'ses_root', title: 'Nested Orchestrator' }),
      ses_child: sessionInfo({ id: 'ses_child', parentID: 'ses_orch', title: 'Child' }),
      ses_grand: sessionInfo({ id: 'ses_grand', parentID: 'ses_child', title: 'Grand' }),
      ses_peer: sessionInfo({ id: 'ses_peer', parentID: 'ses_orch', title: 'Peer' }),
      ses_sibling: sessionInfo({ id: 'ses_sibling', parentID: 'ses_root', title: 'Sibling' }),
    })
    const { client } = createFakeForgeClient({ session: { get } })
    await resolveTeamMember(client, 'ses_grand')
    await resolveTeamMember(client, 'ses_sibling')
    return { client }
  }

  test('a nested orchestrator renders as orchestrator for its descendant only', async () => {
    await resolveNestedChain()

    expect(
      formatTeamEvents(
        'ses_root',
        [{ seq: 1, at: 0, sessionID: 'ses_orch', kind: 'note', text: 'brief update' }],
        [],
        'ses_grand',
      ),
    ).toContain('- orchestrator: brief update')
    expect(
      formatTeamEvents(
        'ses_root',
        [{ seq: 1, at: 0, sessionID: 'ses_orch', kind: 'note', text: 'brief update' }],
        [],
        'ses_sibling',
      ),
    ).toContain('- Nested Orchestrator: brief update')
  })

  test('a nested orchestrator label flows through startup context and team-read', async () => {
    await resolveNestedChain()
    postNote('ses_root', 'ses_orch', 'brief update')

    expect(
      formatTeamStartupContext({ teamID: 'ses_root', sessionID: 'ses_grand' }),
    ).toContain('- #1 orchestrator: brief update')
    expect(
      readTeamBoard({ teamID: 'ses_root', isLive: liveAlways, readerSessionID: 'ses_grand' }),
    ).toContain('#1 [note] orchestrator: brief update')
    expect(
      readTeamBoard({ teamID: 'ses_root', isLive: liveAlways, readerSessionID: 'ses_sibling' }),
    ).toContain('#1 [note] Nested Orchestrator: brief update')
  })

  test('a nested orchestrator does not receive completed events from its direct child', async () => {
    await resolveNestedChain()
    postNote('ses_root', 'ses_child', 'child done', { kind: 'completed' })

    expect(
      takeTeamEvents({ teamID: 'ses_root', sessionID: 'ses_orch', isLive: liveAlways, since: 0 }),
    ).toEqual([])
    expect(
      takeTeamEvents({ teamID: 'ses_root', sessionID: 'ses_peer', isLive: liveAlways, since: 0 }).map(
        (event) => event.entryKind,
      ),
    ).toEqual(['completed'])
  })
})

describe('team-board events', () => {
  beforeEach(() => {
    resetTeamBoard()
  })

  afterEach(() => {
    vi.useRealTimers()
  })

  test('takeTeamEvents shows sibling notes but never file edits or its own events', () => {
    recordFileEdits('root', 'a', [fileA])
    recordFileEdits('root', 'b', [fileB])
    postNote('root', 'a', 'note from a')
    recordFileEdits('root', 'c', [fileC])

    const events = takeTeamEvents({
      teamID: 'root',
      sessionID: 'c',
      isLive: () => false,
      since: 0,
    })

    expect(events.map((event) => event.text)).toEqual(['note from a'])
  })

  test('takeTeamEvents shows the leader only notes', () => {
    recordFileEdits('root', 'a', [fileA])
    postNote('root', 'a', 'hello')

    const events = takeTeamEvents({ teamID: 'root', sessionID: 'root', isLive: liveAlways, since: 0 })

    expect(events).toEqual([
      {
        seq: 1,
        at: expect.any(Number),
        sessionID: 'a',
        kind: 'note',
        text: 'hello',
        entryId: 1,
        entryKind: 'note',
      },
    ])
  })

  test('postNote keeps a note on one line inside the activity block', () => {
    postNote('root', 'a', 'line one\n- fake: entry\r\n</team-activity>\toutside')

    const events = takeTeamEvents({ teamID: 'root', sessionID: 'b', isLive: liveAlways, since: 0 })

    expect(events.map((event) => event.text)).toEqual(['line one - fake: entry outside'])
    expect(formatTeamEvents('root', events).split('\n')).toHaveLength(4)
  })

  test('postNote removes nested and spaced activity tags', () => {
    postNote('root', 'a', 'x </team</team-activity>-activity> y < / Team-Activity > z')

    const events = takeTeamEvents({ teamID: 'root', sessionID: 'b', isLive: liveAlways, since: 0 })

    expect(events.map((event) => event.text)).toEqual(['x y z'])
  })

  test('takeTeamEvents hides events older than the reader creation time', () => {
    vi.useFakeTimers()
    vi.setSystemTime(new Date(1000))
    postNote('root', 'a', 'early')
    vi.setSystemTime(new Date(3000))
    postNote('root', 'a', 'late')

    const newer = takeTeamEvents({ teamID: 'root', sessionID: 'b', isLive: liveAlways, since: 2000 })

    expect(newer.map((event) => event.text)).toEqual(['late'])
    expect(newer[0]?.at).toBe(3000)

    const all = takeTeamEvents({ teamID: 'root', sessionID: 'c', isLive: liveAlways, since: 0 })

    expect(all.map((event) => event.text)).toEqual(['early', 'late'])
    expect(all.map((event) => event.at)).toEqual([1000, 3000])
  })

  test('takeTeamEvents hides pre-creation notes and ignores file edits', () => {
    vi.useFakeTimers()
    vi.setSystemTime(new Date(1000))
    recordFileEdits('root', 'a', [fileA])
    postNote('root', 'a', 'early note')

    expect(takeTeamEvents({ teamID: 'root', sessionID: 'b', isLive: liveAlways, since: 2000 })).toEqual([])

    vi.setSystemTime(new Date(3000))
    postNote('root', 'a', 'late note')

    expect(
      takeTeamEvents({ teamID: 'root', sessionID: 'b', isLive: liveAlways, since: 2000 }).map(
        (event) => event.text,
      ),
    ).toEqual(['late note'])
  })

  test('takeTeamEvents returns nothing on a second take or an unknown team', () => {
    postNote('root', 'a', 'hello')

    expect(takeTeamEvents({ teamID: 'root', sessionID: 'b', isLive: liveAlways, since: 0 })).toHaveLength(1)
    expect(takeTeamEvents({ teamID: 'root', sessionID: 'b', isLive: liveAlways, since: 0 })).toEqual([])
    expect(takeTeamEvents({ teamID: 'ghost', sessionID: 'b', isLive: liveAlways, since: 0 })).toEqual([])
    expect(hasUnseenTeamEvents('ghost', 'b')).toBe(false)
  })

  test('hasUnseenTeamEvents reflects the cursor', () => {
    postNote('root', 'a', 'hello')

    expect(hasUnseenTeamEvents('root', 'b')).toBe(true)
    takeTeamEvents({ teamID: 'root', sessionID: 'b', isLive: liveAlways, since: 0 })
    expect(hasUnseenTeamEvents('root', 'b')).toBe(false)

    postNote('root', 'a', 'again')
    expect(hasUnseenTeamEvents('root', 'b')).toBe(true)
  })

  test('keeps only the newest 100 events', () => {
    for (let index = 1; index <= 105; index += 1) {
      postNote('root', 'a', `n${index}`)
    }

    const events = takeTeamEvents({ teamID: 'root', sessionID: 'root', isLive: liveAlways, since: 0 })

    expect(events).toHaveLength(100)
    expect(events[0]?.seq).toBe(6)
    expect(events[99]?.seq).toBe(105)
  })

  test('formatTeamEvents renders nothing for an empty list', () => {
    expect(formatTeamEvents('root', [])).toBe('')
    expect(formatTeamEvents('root', [], [])).toBe('')
  })

  test('formatTeamEvents labels the leader as orchestrator', () => {
    expect(
      formatTeamEvents('root', [
        { seq: 1, at: 0, sessionID: 'root', kind: 'note', text: 'update' },
      ]),
    ).toBe(
      [
        '<team-activity>',
        'Activity from the other agents in this batch:',
        '- orchestrator: update',
        '</team-activity>',
      ].join('\n'),
    )
  })

  test('formatTeamEvents renders stale reads alongside notes', () => {
    recordFileReads('root', 'a', [fileA, fileB])
    recordFileEdits('root', 'b', [fileA, fileB])
    postNote('root', 'b', 'changed b')
    const events = takeTeamEvents({ teamID: 'root', sessionID: 'a', isLive: liveAlways, since: 0 })
    const stale = takeStaleReads('root', 'a').filter((item) => item.file.key === 'f1')

    const text = formatTeamEvents('root', events, stale, 'a')

    expect(text).toContain(
      '- src/a.ts was edited by b since you read it: re-read before relying on or editing it',
    )
    expect(text).toContain('- #1 b: changed b')
    expect(text).not.toContain('- b: edited')
  })

  test('formatTeamEvents truncates a cached title to 60 characters', async () => {
    const longTitle = 'x'.repeat(70)
    const get = vi.fn(async () => sessionInfo({ id: 'ses_worker', title: longTitle }))
    const { client } = createFakeForgeClient({ session: { get } })
    await resolveTeamMember(client, 'ses_worker')

    const text = formatTeamEvents('root', [
      { seq: 1, at: 0, sessionID: 'ses_worker', kind: 'note', text: 'hello' },
    ])

    expect(text).toContain(`- ${'x'.repeat(59)}…: hello`)
    expect(text).not.toContain('x'.repeat(60))
  })

  test('formatTeamEvents falls back to the session id when no member is cached', () => {
    expect(
      formatTeamEvents('root', [
        { seq: 1, at: 0, sessionID: 'ses_unknown', kind: 'note', text: 'hi' },
      ]),
    ).toBe(
      [
        '<team-activity>',
        'Activity from the other agents in this batch:',
        '- ses_unknown: hi',
        '</team-activity>',
      ].join('\n'),
    )
  })
})

describe('team-board file edits and reads', () => {
  beforeEach(() => {
    resetTeamBoard()
  })

  afterEach(() => {
    vi.useRealTimers()
  })

  test('recordFileEdits bumps revision, records history and edited files without pushing edit events', () => {
    recordFileEdits('root', 'a', [fileA])

    const team = boardStore().teams.get('root')!
    const history = team.fileHistory.get('f1')!
    expect(history.display).toBe('src/a.ts')
    expect(history.rev).toBe(1)
    expect(history.lastEditor).toBe('a')
    expect(history.lastEditAt).toEqual(expect.any(Number))
    expect(history.edits).toEqual([
      { rev: 1, at: expect.any(Number), sessionID: 'a' },
    ])

    expect(getSessionEditedFiles('root', 'a')).toEqual(['src/a.ts'])
    expect(getSessionEditedFiles('root', 'b')).toEqual([])
    expect(listActiveEdits('root', liveAlways)).toEqual([
      { file: fileA, editorSessionID: 'a' },
    ])
    expect(listActiveEdits('root', liveAlways, 'a')).toEqual([])
    expect(listActiveEdits('root', () => false)).toEqual([])

    const events = takeTeamEvents({ teamID: 'root', sessionID: 'b', isLive: liveAlways, since: 0 })
    expect(events).toEqual([])
  })

  test('recordFileEdits tracks the latest edited file per session and dedupes displays', () => {
    recordFileEdits('root', 'a', [fileA])
    recordFileEdits('root', 'a', [{ key: 'f1', display: 'src/a-renamed.ts' }])

    expect(getSessionEditedFiles('root', 'a')).toEqual(['src/a-renamed.ts'])
    expect(listActiveEdits('root', liveAlways)).toEqual([
      { file: { key: 'f1', display: 'src/a-renamed.ts' }, editorSessionID: 'a' },
    ])
  })

  test('recordFileEdits updates the editor read state and clears its pending stale notices', () => {
    recordFileReads('root', 'a', [fileA])
    recordFileEdits('root', 'b', [fileA])
    expect(hasPendingStaleNotices('root', 'a')).toBe(true)

    recordFileEdits('root', 'a', [fileA])

    const team = boardStore().teams.get('root')!
    expect(team.fileHistory.get('f1')?.rev).toBe(2)
    expect(team.reads.get('a')?.get('f1')?.readRev).toBe(2)
    expect(hasPendingStaleNotices('root', 'a')).toBe(false)
    expect(takeStaleReads('root', 'a')).toEqual([])

    recordFileEdits('root', 'a', [fileA])
    expect(
      findStaleFilesForWrite({
        teamID: 'root',
        sessionID: 'a',
        files: [fileA],
        memberCreatedAt: 0,
      }),
    ).toEqual([])
  })

  test('recordFileEdits prunes edit records to MAX_EDITS_PER_FILE', () => {
    for (let index = 0; index < MAX_EDITS_PER_FILE + 5; index += 1) {
      recordFileEdits('root', 'a', [fileA])
    }

    const history = boardStore().teams.get('root')!.fileHistory.get('f1')!
    expect(history.rev).toBe(MAX_EDITS_PER_FILE + 5)
    expect(history.edits).toHaveLength(MAX_EDITS_PER_FILE)
    expect(history.edits[0]?.rev).toBe(6)
    expect(history.edits[history.edits.length - 1]?.rev).toBe(MAX_EDITS_PER_FILE + 5)
  })

  test('file histories are LRU-capped per team', () => {
    for (let index = 0; index <= MAX_FILE_HISTORIES_PER_TEAM; index += 1) {
      const file = { key: `k${index}`, display: `src/f${index}.ts` }
      recordFileEdits('root', 'a', [file])
    }

    const histories = boardStore().teams.get('root')!.fileHistory
    expect(histories.size).toBe(MAX_FILE_HISTORIES_PER_TEAM)
    expect(histories.has('k0')).toBe(false)
    expect(histories.has(`k${MAX_FILE_HISTORIES_PER_TEAM}`)).toBe(true)
  })

  test('edited files are LRU-capped per session', () => {
    for (let index = 0; index <= MAX_EDITED_FILES_PER_SESSION; index += 1) {
      recordFileEdits('root', 'a', [{ key: `k${index}`, display: `src/f${index}.ts` }])
    }

    const edited = boardStore().teams.get('root')!.editedFiles.get('a')!
    expect(edited.size).toBe(MAX_EDITED_FILES_PER_SESSION)
    expect(edited.has('k0')).toBe(false)
    expect(edited.has(`k${MAX_EDITED_FILES_PER_SESSION}`)).toBe(true)
  })

  test('recordFileReads tracks current revisions and clears pending stale notices', () => {
    recordFileReads('root', 'a', [fileA])
    recordFileEdits('root', 'b', [fileA])

    expect(hasPendingStaleNotices('root', 'a')).toBe(true)
    expect(hasPendingStaleNotices('root', 'b')).toBe(false)
    expect(takeStaleReads('root', 'a')).toEqual([{ file: fileA, editorSessionIDs: ['b'] }])
    expect(hasPendingStaleNotices('root', 'a')).toBe(false)
    expect(takeStaleReads('root', 'a')).toEqual([])

    recordFileEdits('root', 'b', [fileA])
    expect(hasPendingStaleNotices('root', 'a')).toBe(true)
    recordFileReads('root', 'a', [fileA])

    expect(hasPendingStaleNotices('root', 'a')).toBe(false)
    const readState = boardStore().teams.get('root')!.reads.get('a')?.get('f1')
    expect(readState?.readRev).toBe(2)
    expect(
      findStaleFilesForWrite({
        teamID: 'root',
        sessionID: 'a',
        files: [fileA],
        memberCreatedAt: 0,
      }),
    ).toEqual([])
  })

  test('recordFileReads with a captured revision catches an edit made while the read was in flight', () => {
    recordFileEdits('root', 'a', [fileA])
    captureFileReadRevisions('root', 'read_1', [fileA.key])
    recordFileEdits('root', 'b', [fileA])

    recordFileReads('root', 'a', [fileA], 'read_1')

    const readState = boardStore().teams.get('root')!.reads.get('a')?.get('f1')
    expect(readState?.readRev).toBe(1)
    expect(boardStore().pendingReadRevs.has('read_1')).toBe(false)
    expect(hasPendingStaleNotices('root', 'a')).toBe(true)
    expect(takeStaleReads('root', 'a')).toEqual([{ file: fileA, editorSessionIDs: ['b'] }])
    expect(
      findStaleFilesForWrite({
        teamID: 'root',
        sessionID: 'a',
        files: [fileA],
        memberCreatedAt: 0,
      }),
    ).toEqual([
      { file: fileA, editorSessionIDs: ['b'], readRevAdvanced: false, reservedMs: 15000 },
    ])
  })
})

describe('team-board stale writes', () => {
  beforeEach(() => {
    resetTeamBoard()
  })

  afterEach(() => {
    vi.useRealTimers()
  })

  test('findStaleFilesForWrite reports sibling editors after a read', () => {
    recordFileReads('root', 'a', [fileA])
    recordFileEdits('root', 'b', [fileA])

    expect(
      findStaleFilesForWrite({
        teamID: 'root',
        sessionID: 'a',
        files: [fileA],
        memberCreatedAt: 0,
      }),
    ).toEqual([
      { file: fileA, editorSessionIDs: ['b'], readRevAdvanced: false, reservedMs: 15000 },
    ])
  })

  test('findStaleFilesForWrite collects all foreign editors since the last read', () => {
    recordFileReads('root', 'a', [fileA])
    recordFileEdits('root', 'b', [fileA])
    recordFileEdits('root', 'c', [fileA])

    expect(
      findStaleFilesForWrite({
        teamID: 'root',
        sessionID: 'a',
        files: [fileA],
        memberCreatedAt: 0,
      }),
    ).toEqual([
      { file: fileA, editorSessionIDs: ['b', 'c'], readRevAdvanced: false, reservedMs: 15000 },
    ])

    recordFileReads('root', 'a', [fileA])
    recordFileEdits('root', 'd', [fileA])

    expect(
      findStaleFilesForWrite({
        teamID: 'root',
        sessionID: 'a',
        files: [fileA],
        memberCreatedAt: 0,
      }),
    ).toEqual([
      { file: fileA, editorSessionIDs: ['d'], readRevAdvanced: false, reservedMs: 15000 },
    ])
  })

  test('an unread sibling is stale only when a foreign edit happened after it was created', () => {
    vi.useFakeTimers()
    vi.setSystemTime(new Date(1000))
    recordFileEdits('root', 'b', [fileA])

    expect(
      findStaleFilesForWrite({
        teamID: 'root',
        sessionID: 'newcomer',
        files: [fileA],
        memberCreatedAt: 1000,
      }),
    ).toEqual([
      { file: fileA, editorSessionIDs: ['b'], readRevAdvanced: false, reservedMs: 15000 },
    ])
    expect(
      findStaleFilesForWrite({
        teamID: 'root',
        sessionID: 'latecomer',
        files: [fileA],
        memberCreatedAt: 2000,
      }),
    ).toEqual([])
  })

  test('own consecutive edits are never stale', () => {
    recordFileReads('root', 'a', [fileA])
    recordFileEdits('root', 'a', [fileA])
    recordFileEdits('root', 'a', [fileA])

    expect(
      findStaleFilesForWrite({
        teamID: 'root',
        sessionID: 'a',
        files: [fileA],
        memberCreatedAt: 0,
      }),
    ).toEqual([])

    recordFileEdits('root', 'b', [fileB])
    recordFileEdits('root', 'b', [fileB])
    expect(
      findStaleFilesForWrite({
        teamID: 'root',
        sessionID: 'b',
        files: [fileB],
        memberCreatedAt: 0,
      }),
    ).toEqual([])
  })

  test('recordFileReads clears staleness for a previously edited file', () => {
    recordFileReads('root', 'a', [fileA])
    recordFileEdits('root', 'b', [fileA])
    expect(
      findStaleFilesForWrite({
        teamID: 'root',
        sessionID: 'a',
        files: [fileA],
        memberCreatedAt: 0,
      }),
    ).toHaveLength(1)

    recordFileReads('root', 'a', [fileA])

    expect(
      findStaleFilesForWrite({
        teamID: 'root',
        sessionID: 'a',
        files: [fileA],
        memberCreatedAt: 0,
      }),
    ).toEqual([])
  })

  test('findStaleFilesForWrite ignores unknown teams and files without history', () => {
    expect(
      findStaleFilesForWrite({
        teamID: 'ghost',
        sessionID: 'a',
        files: [fileA],
        memberCreatedAt: 0,
      }),
    ).toEqual([])
    postNote('root', 'a', 'hello')
    expect(
      findStaleFilesForWrite({
        teamID: 'root',
        sessionID: 'a',
        files: [fileA],
        memberCreatedAt: 0,
      }),
    ).toEqual([])
  })

  test('takeStaleReads requires a foreign edit newer than the read revision', () => {
    recordFileEdits('root', 'a', [fileA])
    const team = boardStore().teams.get('root')!
    team.pendingStaleNotices.set('a', new Map([['f1', fileA]]))
    expect(takeStaleReads('root', 'a')).toEqual([])

    team.pendingStaleNotices.set('a', new Map([['f1', fileA]]))
    team.reads.get('a')!.set('f1', { file: fileA, readRev: 0 })
    expect(takeStaleReads('root', 'a')).toEqual([])
  })
})

describe('team-board stale write formatting', () => {
  beforeEach(() => {
    resetTeamBoard()
  })

  test('formatStaleWriteError renders a single file', () => {
    recordFileReads('root', 'a', [fileA])
    recordFileEdits('root', 'b', [fileA])
    const stale = findStaleFilesForWrite({
      teamID: 'root',
      sessionID: 'a',
      files: [fileA],
      memberCreatedAt: 0,
    })

    expect(formatStaleWriteError({ teamID: 'root', tool: 'edit', staleFiles: stale })).toBe(
      'Refusing to edit src/a.ts: edited by b since you last read it. Re-read the file (or the section you are editing) and retry — the file is not locked. It is briefly reserved for you for 15s.',
    )
  })

  test('formatStaleWriteError renders multiple files', () => {
    recordFileReads('root', 'a', [fileA, fileB])
    recordFileEdits('root', 'b', [fileA, fileB])
    const stale = findStaleFilesForWrite({
      teamID: 'root',
      sessionID: 'a',
      files: [fileA, fileB],
      memberCreatedAt: 0,
    })

    expect(formatStaleWriteError({ teamID: 'root', tool: 'edit', staleFiles: stale })).toBe(
      [
        'Refusing to edit: files edited by siblings since you last read them. Re-read them and retry — none of these files are locked.',
        '- src/a.ts (edited by b)',
        'Re-read the file (or the section you are editing) and retry — the file is not locked. It is briefly reserved for you for 15s.',
        '- src/b.ts (edited by b)',
        'Re-read the file (or the section you are editing) and retry — the file is not locked. It is briefly reserved for you for 15s.',
      ].join('\n'),
    )
  })

  test('formatStaleWriteError ignores an empty stale list', () => {
    expect(formatStaleWriteError({ teamID: 'root', tool: 'edit', staleFiles: [] })).toBe('')
  })
})

describe('team-board STORM stale writes', () => {
  beforeEach(() => {
    resetTeamBoard()
  })

  afterEach(() => {
    vi.useRealTimers()
  })

  test('findStaleFilesForWrite includes the exact unified diff and grants a 15s reservation', () => {
    const before = 'line1\nline2\nline3\n'
    const after = 'line1\nline2 changed\nline3\n'
    recordFileReads('root', 'a', [fileA], undefined, new Map([[fileA.key, before]]))
    recordFileEdits('root', 'b', [fileA], {
      beforeContentByFile: new Map([[fileA.key, before]]),
      afterContentByFile: new Map([[fileA.key, after]]),
    })
    const now = 10_000
    const stale = findStaleFilesForWrite({
      teamID: 'root',
      sessionID: 'a',
      files: [fileA],
      memberCreatedAt: 0,
      currentContentByFile: new Map([[fileA.key, after]]),
      now,
    })
    const expectedDiff = [
      '--- a/src/a.ts',
      '+++ b/src/a.ts',
      '@@ -1,3 +1,3 @@',
      ' line1',
      '-line2',
      '+line2 changed',
      ' line3',
    ].join('\n')

    expect(stale).toEqual([
      {
        file: fileA,
        editorSessionIDs: ['b'],
        diff: expectedDiff,
        diffTruncated: false,
        readRevAdvanced: true,
        reservedMs: STALE_RESERVATION_TTL_MS,
      },
    ])
    expect(boardStore().teams.get('root')!.reservations.get(fileA.key)).toEqual({
      sessionID: 'a',
      expiresAt: now + STALE_RESERVATION_TTL_MS,
    })
    const message = formatStaleWriteError({ teamID: 'root', tool: 'edit', staleFiles: stale })
    expect(message).toContain('Refusing to edit src/a.ts: edited by b since you last read it.')
    expect(message).toContain(`\`\`\`diff\n${expectedDiff}\n\`\`\``)
    expect(message).toContain(
      'Adjust your edit from the diff above and retry directly — no full re-read needed.',
    )
    expect(message).toContain('It is briefly reserved for you for 15s.')
  })

  test('an untruncated diff advances readRev so an immediate retry succeeds and releases the reservation', () => {
    const before = 'a\nb\nc\n'
    const after = 'a\nB\nc\n'
    recordFileReads('root', 'a', [fileA], undefined, new Map([[fileA.key, before]]))
    recordFileEdits('root', 'b', [fileA], {
      beforeContentByFile: new Map([[fileA.key, before]]),
      afterContentByFile: new Map([[fileA.key, after]]),
    })
    const stale = findStaleFilesForWrite({
      teamID: 'root',
      sessionID: 'a',
      files: [fileA],
      memberCreatedAt: 0,
      currentContentByFile: new Map([[fileA.key, after]]),
    })

    expect(stale[0]?.readRevAdvanced).toBe(true)
    expect(boardStore().teams.get('root')!.reads.get('a')?.get('f1')?.readRev).toBe(1)
    expect(boardStore().teams.get('root')!.reservations.has(fileA.key)).toBe(true)
    expect(
      findStaleFilesForWrite({
        teamID: 'root',
        sessionID: 'a',
        files: [fileA],
        memberCreatedAt: 0,
        currentContentByFile: new Map([[fileA.key, after]]),
      }),
    ).toEqual([])

    recordFileEdits('root', 'a', [fileA], {
      afterContentByFile: new Map([[fileA.key, 'a\nB2\nc\n']]),
    })

    expect(boardStore().teams.get('root')!.reservations.has(fileA.key)).toBe(false)
  })

  test('a post-rejection reservation blocks sibling writes with the holder label and remaining seconds', async () => {
    const get = vi.fn(async ({ sessionID }: { sessionID: string }) => {
      if (sessionID === 'a') return sessionInfo({ id: 'a', title: 'Theater' })
      throw new Error('missing')
    })
    const { client } = createFakeForgeClient({ session: { get } })
    await resolveTeamMember(client, 'a')
    recordFileReads('root', 'a', [fileA])
    recordFileEdits('root', 'b', [fileA])
    const now = 10_000
    findStaleFilesForWrite({
      teamID: 'root',
      sessionID: 'a',
      files: [fileA],
      memberCreatedAt: 0,
      now,
    })
    const conflicts = findReservedFilesForWrite({
      teamID: 'root',
      sessionID: 'b',
      files: [fileA],
      now: now + 3000,
    })

    expect(conflicts).toEqual([
      { file: fileA, holderSessionID: 'a', remainingMs: 12_000 },
    ])
    expect(
      formatReservedWriteError({
        teamID: 'root',
        tool: 'edit',
        reservedFiles: conflicts,
        readerSessionID: 'b',
      }),
    ).toBe(
      'Refusing to edit src/a.ts: briefly reserved by Theater (12s left) while retrying after a conflict. Work on another file or retry in a moment.',
    )
    expect(
      findReservedFilesForWrite({
        teamID: 'root',
        sessionID: 'a',
        files: [fileA],
        now: now + 3000,
      }),
    ).toEqual([])
  })

  test('reservations expire after the TTL and release on explicit release or session forget', () => {
    const now = 5000
    recordFileReads('root', 'a', [fileA])
    recordFileEdits('root', 'b', [fileA])
    findStaleFilesForWrite({
      teamID: 'root',
      sessionID: 'a',
      files: [fileA],
      memberCreatedAt: 0,
      now,
    })

    expect(
      findReservedFilesForWrite({
        teamID: 'root',
        sessionID: 'b',
        files: [fileA],
        now: now + STALE_RESERVATION_TTL_MS - 1,
      }),
    ).toHaveLength(1)
    expect(
      findReservedFilesForWrite({
        teamID: 'root',
        sessionID: 'b',
        files: [fileA],
        now: now + STALE_RESERVATION_TTL_MS,
      }),
    ).toEqual([])
    expect(boardStore().teams.get('root')!.reservations.has(fileA.key)).toBe(false)

    resetTeamBoard()
    recordFileReads('root', 'a', [fileA])
    recordFileEdits('root', 'b', [fileA])
    findStaleFilesForWrite({
      teamID: 'root',
      sessionID: 'a',
      files: [fileA],
      memberCreatedAt: 0,
      now,
    })
    releaseSessionReservations('root', 'a')
    expect(boardStore().teams.get('root')!.reservations.has(fileA.key)).toBe(false)

    resetTeamBoard()
    recordFileReads('root', 'a', [fileA])
    recordFileEdits('root', 'b', [fileA])
    findStaleFilesForWrite({
      teamID: 'root',
      sessionID: 'a',
      files: [fileA],
      memberCreatedAt: 0,
      now,
    })
    forgetTeamSession('a')
    expect(boardStore().teams.get('root')!.reservations.has(fileA.key)).toBe(false)
  })

  test('a truncated diff does not advance readRev and still grants the reservation', () => {
    const before = Array.from({ length: 300 }, (_, index) => `old line ${index}`).join('\n')
    const after = Array.from({ length: 300 }, (_, index) => `new line ${index}`).join('\n')
    recordFileReads('root', 'a', [fileA], undefined, new Map([[fileA.key, before]]))
    recordFileEdits('root', 'b', [fileA], {
      beforeContentByFile: new Map([[fileA.key, before]]),
      afterContentByFile: new Map([[fileA.key, after]]),
    })
    const stale = findStaleFilesForWrite({
      teamID: 'root',
      sessionID: 'a',
      files: [fileA],
      memberCreatedAt: 0,
      currentContentByFile: new Map([[fileA.key, after]]),
    })

    expect(stale).toHaveLength(1)
    expect(stale[0]?.diffTruncated).toBe(true)
    expect(stale[0]?.diff?.endsWith('\n... (diff truncated)')).toBe(true)
    expect(stale[0]?.readRevAdvanced).toBe(false)
    expect(stale[0]?.reservedMs).toBe(STALE_RESERVATION_TTL_MS)
    expect(boardStore().teams.get('root')!.reads.get('a')?.get('f1')?.readRev).toBe(0)
    const message = formatStaleWriteError({ teamID: 'root', tool: 'edit', staleFiles: stale })
    expect(message).toContain('The diff above was truncated; re-read the affected section and retry.')
    expect(message).toContain('It is briefly reserved for you for 15s.')
    expect(
      findStaleFilesForWrite({
        teamID: 'root',
        sessionID: 'a',
        files: [fileA],
        memberCreatedAt: 0,
        currentContentByFile: new Map([[fileA.key, after]]),
      }),
    ).toHaveLength(1)
  })

  test('an unread file gets no diff and no read state while still granting a reservation', () => {
    recordFileEdits('root', 'b', [fileA], {
      afterContentByFile: new Map([[fileA.key, 'now']]),
    })
    const stale = findStaleFilesForWrite({
      teamID: 'root',
      sessionID: 'a',
      files: [fileA],
      memberCreatedAt: 0,
      currentContentByFile: new Map([[fileA.key, 'now']]),
    })

    expect(stale).toEqual([
      { file: fileA, editorSessionIDs: ['b'], readRevAdvanced: false, reservedMs: 15000 },
    ])
    expect(boardStore().teams.get('root')!.reads.get('a')).toBeUndefined()
    expect(boardStore().teams.get('root')!.reservations.has(fileA.key)).toBe(true)
  })

  test('binary and oversized snapshots are skipped without a diff while still reserving the file', () => {
    const binaryBefore = 'a\u0000b'
    const binaryAfter = 'c\u0000d'
    recordFileReads('root', 'a', [fileA], undefined, new Map([[fileA.key, binaryBefore]]))
    recordFileEdits('root', 'b', [fileA], {
      beforeContentByFile: new Map([[fileA.key, binaryBefore]]),
      afterContentByFile: new Map([[fileA.key, binaryAfter]]),
    })
    const binaryStale = findStaleFilesForWrite({
      teamID: 'root',
      sessionID: 'a',
      files: [fileA],
      memberCreatedAt: 0,
      currentContentByFile: new Map([[fileA.key, binaryAfter]]),
    })

    expect(binaryStale[0]?.diff).toBeUndefined()
    expect(binaryStale[0]?.reservedMs).toBe(15000)
    expect(binaryStale[0]?.readRevAdvanced).toBe(false)
    const team = boardStore().teams.get('root')!
    expect(team.baselineSnapshots.get(fileA.key)).toBeUndefined()
    expect(team.fileHistory.get(fileA.key)?.snapshots.size).toBe(0)

    resetTeamBoard()
    const oversized = 'x'.repeat(256 * 1024 + 1)
    recordFileReads('root', 'a', [fileB], undefined, new Map([[fileB.key, oversized]]))
    recordFileEdits('root', 'b', [fileB], {
      beforeContentByFile: new Map([[fileB.key, oversized]]),
      afterContentByFile: new Map([[fileB.key, `${oversized}y`]]),
    })
    const oversizedStale = findStaleFilesForWrite({
      teamID: 'root',
      sessionID: 'a',
      files: [fileB],
      memberCreatedAt: 0,
      currentContentByFile: new Map([[fileB.key, `${oversized}y`]]),
    })

    expect(oversizedStale[0]?.diff).toBeUndefined()
    expect(oversizedStale[0]?.reservedMs).toBe(15000)
    expect(oversizedStale[0]?.readRevAdvanced).toBe(false)
    const oversizedTeam = boardStore().teams.get('root')!
    expect(oversizedTeam.baselineSnapshots.get(fileB.key)).toBeUndefined()
    expect(oversizedTeam.fileHistory.get(fileB.key)?.snapshots.size).toBe(0)
  })

  test('file snapshots stay bounded keeping rev 0 and the latest revisions', () => {
    const contents = (rev: number): string => `content ${rev}`
    recordFileReads('root', 'a', [fileA], undefined, new Map([[fileA.key, contents(0)]]))
    for (let rev = 1; rev <= 12; rev += 1) {
      recordFileEdits('root', 'z', [fileA], {
        beforeContentByFile: new Map([[fileA.key, contents(rev - 1)]]),
        afterContentByFile: new Map([[fileA.key, contents(rev)]]),
      })
    }
    const history = boardStore().teams.get('root')!.fileHistory.get(fileA.key)!

    expect(history.snapshots.size).toBe(8)
    expect(history.snapshots.has(0)).toBe(true)
    expect(history.snapshots.has(12)).toBe(true)
    expect(history.snapshots.has(6)).toBe(true)
    expect(history.snapshots.has(5)).toBe(false)
  })

  test('a readRev advance stays stale for the same messageID until a new messageID arrives', () => {
    const before = 'line1\nline2\n'
    const after = 'line1\nline2 changed\n'
    recordFileReads('root', 'a', [fileA], undefined, new Map([[fileA.key, before]]))
    recordFileEdits('root', 'b', [fileA], {
      beforeContentByFile: new Map([[fileA.key, before]]),
      afterContentByFile: new Map([[fileA.key, after]]),
    })
    expect(captureSessionReadRevs('root', 'a', [fileA])).toEqual(new Map([[fileA.key, 0]]))
    expect(captureSessionReadRevs('root', 'ghost', [fileA])).toEqual(new Map())

    const first = findStaleFilesForWrite({
      teamID: 'root',
      sessionID: 'a',
      files: [fileA],
      memberCreatedAt: 0,
      currentContentByFile: new Map([[fileA.key, after]]),
      messageID: 'msg_1',
    })
    expect(first).toHaveLength(1)
    expect(first[0]?.readRevAdvanced).toBe(true)
    expect(boardStore().teams.get('root')!.reads.get('a')?.get('f1')).toMatchObject({
      readRev: 1,
      advancedFromRev: 0,
      advancedFromMessageID: 'msg_1',
    })

    const sameTurn = findStaleFilesForWrite({
      teamID: 'root',
      sessionID: 'a',
      files: [fileA],
      memberCreatedAt: 0,
      currentContentByFile: new Map([[fileA.key, after]]),
      messageID: 'msg_1',
    })
    expect(sameTurn).toHaveLength(1)
    expect(sameTurn[0]?.readRevAdvanced).toBe(true)
    expect(sameTurn[0]?.diff).toContain('+line2 changed')

    const concurrent = findStaleFilesForWrite({
      teamID: 'root',
      sessionID: 'a',
      files: [fileA],
      memberCreatedAt: 0,
      currentContentByFile: new Map([[fileA.key, after]]),
      entryReadRevByFile: new Map([[fileA.key, 0]]),
    })
    expect(concurrent).toHaveLength(1)

    const nextTurn = findStaleFilesForWrite({
      teamID: 'root',
      sessionID: 'a',
      files: [fileA],
      memberCreatedAt: 0,
      currentContentByFile: new Map([[fileA.key, after]]),
      messageID: 'msg_2',
      entryReadRevByFile: new Map([[fileA.key, 1]]),
    })
    expect(nextTurn).toEqual([])
  })
})

describe('team-board lazy snapshot queries', () => {
  beforeEach(() => {
    resetTeamBoard()
  })

  test('filesNeedingStaleDiffSnapshot selects stale read files with a cached base snapshot', () => {
    expect(
      filesNeedingStaleDiffSnapshot({
        teamID: 'ghost',
        sessionID: 'a',
        files: [fileA],
      }),
    ).toEqual([])

    const before = 'one\ntwo\n'
    recordFileReads('root', 'a', [fileA], undefined, new Map([[fileA.key, before]]))
    recordFileEdits('root', 'b', [fileA])

    expect(
      filesNeedingStaleDiffSnapshot({
        teamID: 'root',
        sessionID: 'a',
        files: [fileA],
      }),
    ).toEqual([{ file: fileA, rev: 1 }])
    expect(
      filesNeedingStaleDiffSnapshot({
        teamID: 'root',
        sessionID: 'newcomer',
        files: [fileA],
      }),
    ).toEqual([])

    recordSnapshotIfRevisionMatches('root', fileA.key, 1, 'cached')
    expect(
      filesNeedingStaleDiffSnapshot({
        teamID: 'root',
        sessionID: 'a',
        files: [fileA],
      }),
    ).toEqual([])

    recordFileReads('root', 'c', [fileB], undefined, new Map([[fileB.key, before]]))
    recordFileEdits('root', 'c', [fileB])
    expect(
      filesNeedingStaleDiffSnapshot({
        teamID: 'root',
        sessionID: 'c',
        files: [fileB],
      }),
    ).toEqual([])

    resetTeamBoard()
    recordFileReads('root', 'a', [fileA])
    recordFileEdits('root', 'b', [fileA])
    expect(
      filesNeedingStaleDiffSnapshot({
        teamID: 'root',
        sessionID: 'a',
        files: [fileA],
      }),
    ).toEqual([])
  })

  test('filesNeedingBeforeWriteSnapshot only asks when another reader lacks the current snapshot', () => {
    expect(filesNeedingBeforeWriteSnapshot('ghost', 'c', [fileA])).toEqual([])

    recordFileEdits('root', 'b', [fileA])
    expect(filesNeedingBeforeWriteSnapshot('root', 'b', [fileA])).toEqual([])

    recordFileReads('root', 'a', [fileA])
    for (const writer of ['a', 'b', 'c', 'root']) {
      expect(filesNeedingBeforeWriteSnapshot('root', writer, [fileA])).toEqual([
        { file: fileA, rev: 1 },
      ])
    }

    recordSnapshotIfRevisionMatches('root', fileA.key, 1, 'tree')
    for (const writer of ['a', 'b', 'c', 'root']) {
      expect(filesNeedingBeforeWriteSnapshot('root', writer, [fileA])).toEqual([])
    }

    resetTeamBoard()
    recordFileReads('root', 'a', [fileB])
    expect(filesNeedingBeforeWriteSnapshot('root', 'c', [fileB])).toEqual([
      { file: fileB, rev: 0 },
    ])
    recordSnapshotIfRevisionMatches('root', fileB.key, 0, 'base')
    expect(filesNeedingBeforeWriteSnapshot('root', 'c', [fileB])).toEqual([])
  })

  test('recordSnapshotIfRevisionMatches caches only when the revision still matches', () => {
    recordSnapshotIfRevisionMatches('ghost', fileA.key, 0, 'ignored')

    recordFileEdits('root', 'b', [fileA])
    recordFileEdits('root', 'b', [fileA])
    recordSnapshotIfRevisionMatches('root', fileA.key, 1, 'stale')
    recordSnapshotIfRevisionMatches('root', fileA.key, 2, 'latest')
    recordSnapshotIfRevisionMatches('root', fileA.key, 2, 'overwrite')

    const history = boardStore().teams.get('root')!.fileHistory.get(fileA.key)!
    expect(history.snapshots.get(1)).toBeUndefined()
    expect(history.snapshots.get(2)).toBe('latest')

    recordSnapshotIfRevisionMatches('root', fileB.key, 1, 'wrong-rev')
    expect(boardStore().teams.get('root')!.baselineSnapshots.get(fileB.key)).toBeUndefined()
    recordSnapshotIfRevisionMatches('root', fileB.key, 0, 'base')
    recordSnapshotIfRevisionMatches('root', fileB.key, 0, 'overwrite')
    expect(boardStore().teams.get('root')!.baselineSnapshots.get(fileB.key)).toBe('base')
  })

  test('in-flight writes and write epoch bumps reject snapshot tokens and contents', () => {
    postNote('root', 'a', 'seed')
    const initial = captureSnapshotToken('root', fileA.key)
    expect(initial).toEqual({ rev: 0, writeEpoch: 0 })
    expect(isSnapshotTokenValid('root', fileA.key, initial!)).toBe(true)

    beginFileWrites('root', 'write_1', [fileA.key])
    expect(captureSnapshotToken('root', fileA.key)).toBeNull()
    expect(isSnapshotTokenValid('root', fileA.key, initial!)).toBe(false)
    recordSnapshotIfRevisionMatches('root', fileA.key, 0, 'during', initial!.writeEpoch)
    expect(boardStore().teams.get('root')!.baselineSnapshots.get(fileA.key)).toBeUndefined()

    endFileWrites('write_1')
    expect(captureSnapshotToken('root', fileA.key)).toEqual({ rev: 0, writeEpoch: 1 })
    expect(isSnapshotTokenValid('root', fileA.key, initial!)).toBe(false)
    recordSnapshotIfRevisionMatches('root', fileA.key, 0, 'stale-epoch', initial!.writeEpoch)
    expect(boardStore().teams.get('root')!.baselineSnapshots.get(fileA.key)).toBeUndefined()

    const fresh = captureSnapshotToken('root', fileA.key)!
    recordSnapshotIfRevisionMatches('root', fileA.key, 0, 'fresh', fresh.writeEpoch)
    expect(boardStore().teams.get('root')!.baselineSnapshots.get(fileA.key)).toBe('fresh')

    beginFileWrites('root', 'write_2', [fileB.key])
    expect(captureSnapshotToken('root', fileB.key)).toBeNull()
    clearPendingReadRevisions('write_2')
    expect(captureSnapshotToken('root', fileB.key)).toEqual({ rev: 0, writeEpoch: 1 })

    beginFileWrites('root', 'write_3', [fileC.key])
    recordFileReads('root', 'a', [fileC], 'read_c', new Map([[fileC.key, 'during']]))
    expect(boardStore().teams.get('root')!.baselineSnapshots.get(fileC.key)).toBeUndefined()
    clearPendingReadRevisions('write_3')
  })

  test('findStaleFilesForWrite caches currentContent at the history revision', () => {
    const before = 'one\ntwo\n'
    const after = 'one\nTWO\n'
    recordFileReads('root', 'a', [fileA], undefined, new Map([[fileA.key, before]]))
    recordFileEdits('root', 'b', [fileA])

    const stale = findStaleFilesForWrite({
      teamID: 'root',
      sessionID: 'a',
      files: [fileA],
      memberCreatedAt: 0,
      currentContentByFile: new Map([[fileA.key, after]]),
    })

    expect(stale[0]?.diff).toContain('-two')
    expect(stale[0]?.diff).toContain('+TWO')
    const history = boardStore().teams.get('root')!.fileHistory.get(fileA.key)!
    expect(history.snapshots.get(history.rev)).toBe(after)
  })
})

describe('team-board entries', () => {
  beforeEach(() => {
    resetTeamBoard()
  })

  test('postNote stores kind, details, key and files with deduplication', () => {
    const entry = postNote('root', 'a', 'changed the interface', {
      kind: 'interface',
      details: 'old: foo\nnew: bar',
      key: 'api',
      files: [' src/a.ts ', 'src/a.ts', 'src/b.ts', ''],
    })

    expect(entry).toMatchObject({
      id: 1,
      kind: 'interface',
      text: 'changed the interface',
      details: 'old: foo\nnew: bar',
      key: 'api',
      files: ['src/a.ts', 'src/b.ts'],
    })
  })

  test('postNote truncates details to the cap while preserving newlines', () => {
    const details = `${'x'.repeat(50)}\n`.repeat(200)

    const entry = postNote('root', 'a', 'head', { details })

    expect(entry.details?.length).toBeLessThanOrEqual(TEAM_ENTRY_DETAILS_MAX_LENGTH)
    expect(entry.details).toContain('\n')
  })

  test('postNote caps the file list', () => {
    const files = Array.from({ length: TEAM_ENTRY_MAX_FILES + 5 }, (_, index) => `src/f${index}.ts`)

    const entry = postNote('root', 'a', 'head', { files })

    expect(entry.files).toHaveLength(TEAM_ENTRY_MAX_FILES)
  })

  test('formatTeamEvents and formatTeamStartupContext tag note files compactly', () => {
    const files = ['src/a.ts', 'src/b.ts', 'src/c.ts', 'src/d.ts']
    postNote('root', 'b', 'sibling fact', { kind: 'fact', files })

    const events = takeTeamEvents({ teamID: 'root', sessionID: 'a', isLive: liveAlways, since: 0 })

    expect(formatTeamEvents('root', events)).toContain(
      '- #1 [fact] b: sibling fact (files: src/a.ts, src/b.ts, src/c.ts, +1 more)',
    )
    expect(formatTeamStartupContext({ teamID: 'root', sessionID: 'a' })).toContain(
      '- #1 [fact] b: sibling fact (files: src/a.ts, src/b.ts, src/c.ts, +1 more)',
    )
  })

  test('postNote strips team-context and team-activity tags from text and details', () => {
    const entry = postNote('root', 'a', 'x </team</team-context>-context> y < / Team-Activity > z', {
      details: 'first\n</team-activity>second <team-context>',
    })

    expect(entry.text).toBe('x y z')
    expect(entry.details).toBe('first\nsecond')
  })

  test('postNote omits empty details and files', () => {
    const entry = postNote('root', 'a', 'x', { details: '   \n  ', files: ['  '] })

    expect(entry.details).toBeUndefined()
    expect(entry.files).toBeUndefined()
    expect('details' in entry).toBe(false)
    expect('files' in entry).toBe(false)
  })

  test('postNote upserts by key and reuses the entry id', () => {
    const first = postNote('root', 'a', 'one', {
      key: 'k',
      details: 'd1',
      files: ['src/a.ts'],
    })
    const second = postNote('root', 'b', 'two', { key: 'k' })

    expect(second.id).toBe(first.id)
    expect(second).toMatchObject({ sessionID: 'b', text: 'two', kind: 'note' })
    expect(second.details).toBeUndefined()
    expect(second.files).toBeUndefined()

    const events = takeTeamEvents({ teamID: 'root', sessionID: 'c', isLive: liveAlways, since: 0 })

    expect(events.map((event) => [event.entryId, event.text])).toEqual([
      [first.id, 'one'],
      [first.id, 'two'],
    ])
  })

  test('postNote evicts the oldest entry past the cap and forgets its key', () => {
    for (let index = 1; index <= 105; index += 1) {
      postNote('root', 'a', `n${index}`, { key: `k${index}` })
    }

    expect(readTeamBoard({ teamID: 'root', isLive: liveAlways, id: 6 })).toContain('#6 ')
    expect(readTeamBoard({ teamID: 'root', isLive: liveAlways, id: 5 })).toBe(
      'No team board entries found for IDs: #5',
    )

    const team = boardStore().teams.get('root')

    expect(team?.entries).toHaveLength(100)
    expect(team?.entriesByKey.has('k1')).toBe(false)
    expect(team?.entriesByKey.get('k6')).toBe(6)

    const refreshed = postNote('root', 'b', 'again', { key: 'k1' })

    expect(refreshed.id).toBe(106)
  })

  test('postNote keeps an updated keyed entry out of the eviction window', () => {
    const contract = postNote('root', 'a', 'contract', { kind: 'interface', key: 'contract' })
    for (let index = 0; index < 99; index += 1) postNote('root', 'a', `n${index}`)

    postNote('root', 'a', 'contract updated', { kind: 'interface', key: 'contract' })
    for (let index = 0; index < 5; index += 1) postNote('root', 'a', `m${index}`)

    const board = readTeamBoard({ teamID: 'root', isLive: liveAlways })

    expect(board).toContain(`#${contract.id} [interface] a: contract updated`)
    expect(readTeamBoard({ teamID: 'root', isLive: liveAlways, id: contract.id })).toContain(
      'contract updated',
    )
  })

  test('a completed entry is hidden from the leader but visible to siblings and readable', () => {
    postNote('root', 'a', 'finished the task', { kind: 'completed' })

    expect(takeTeamEvents({ teamID: 'root', sessionID: 'root', isLive: liveAlways, since: 0 })).toEqual([])

    const sibling = takeTeamEvents({ teamID: 'root', sessionID: 'b', isLive: liveAlways, since: 0 })

    expect(sibling.map((event) => event.entryKind)).toEqual(['completed'])
    expect(readTeamBoard({ teamID: 'root', isLive: liveAlways, kind: 'completed' })).toContain(
      'finished the task',
    )
  })
})

describe('team-board readTeamBoard', () => {
  beforeEach(() => {
    resetTeamBoard()
  })

  test('reports an empty board', () => {
    expect(readTeamBoard({ teamID: 'ghost', isLive: liveAlways })).toBe(
      'No team board entries or active sibling edits.',
    )
    expect(readTeamBoard({ teamID: 'ghost', isLive: liveAlways, kind: 'note' })).toBe(
      'No matching team board entries.',
    )
  })

  test('lists active sibling edits and entries', () => {
    recordFileEdits('root', 'a', [fileA])
    postNote('root', 'a', 'hello')
    postNote('root', 'b', 'world', { kind: 'fact' })

    const text = readTeamBoard({ teamID: 'root', isLive: liveAlways })

    expect(text).toContain('Recently edited files (active siblings):')
    expect(text).toContain('- src/a.ts (a)')
    expect(text).toContain('Team board entries:')
    expect(text).toContain('- #1 [note] a: hello')
    expect(text).toContain('- #2 [fact] b: world')
  })

  test('omits active edits when filtering or when siblings are not live', () => {
    recordFileEdits('root', 'a', [fileA])
    postNote('root', 'a', 'hello')

    const filtered = readTeamBoard({ teamID: 'root', isLive: liveAlways, kind: 'note' })
    expect(filtered).not.toContain('Recently edited files (active siblings):')

    const notLive = readTeamBoard({ teamID: 'root', isLive: () => false })
    expect(notLive).not.toContain('Recently edited files (active siblings):')
    expect(notLive).toContain('Team board entries:')
  })

  test('caps active sibling edits per sibling and keeps the most recent files and board entries', () => {
    for (let index = 0; index < MAX_DISPLAYED_EDITS_PER_SIBLING + 2; index += 1) {
      recordFileEdits('root', 'b', [{ key: `b${index}`, display: `src/b-${index}.ts` }])
    }
    for (let index = 0; index < MAX_DISPLAYED_EDITS_PER_SIBLING + 1; index += 1) {
      recordFileEdits('root', 'c', [{ key: `c${index}`, display: `src/c-${index}.ts` }])
    }
    postNote('root', 'a', 'hello')

    const text = readTeamBoard({ teamID: 'root', isLive: liveAlways })

    expect(text).toContain('Recently edited files (active siblings):')
    expect(text).toContain('- src/b-2.ts (b)')
    expect(text).toContain('- src/b-11.ts (b)')
    expect(text).not.toContain('- src/b-1.ts (b)')
    expect(text).not.toContain('- src/b-0.ts (b)')
    expect(text).toContain('- +2 more edited files (b)')
    expect(text).toContain('- src/c-1.ts (c)')
    expect(text).toContain('- src/c-10.ts (c)')
    expect(text).not.toContain('- src/c-0.ts (c)')
    expect(text).toContain('- +1 more edited file (c)')
    expect(text).toContain('Team board entries:')
    expect(text).toContain('- #1 [note] a: hello')
  })

  test('caps total displayed active sibling edits across siblings', () => {
    for (let sibling = 0; sibling < 6; sibling += 1) {
      for (let index = 0; index < MAX_DISPLAYED_EDITS_PER_SIBLING; index += 1) {
        recordFileEdits('root', `s${sibling}`, [
          { key: `s${sibling}-${index}`, display: `src/s${sibling}-${index}.ts` },
        ])
      }
    }
    postNote('root', 'a', 'hello')

    const text = readTeamBoard({ teamID: 'root', isLive: liveAlways })

    expect(text).toContain('- src/s0-9.ts (s0)')
    expect(text).toContain('- src/s3-9.ts (s3)')
    expect(text).not.toContain('- src/s4-')
    expect(text).not.toContain('- src/s5-')
    expect(text).toContain('- (+20 more edited files from other active siblings)')
    expect(text).toContain('Team board entries:')
    expect(text).toContain('- #1 [note] a: hello')
  })

  test('returns requested entries with details and reports missing ids', () => {
    const first = postNote('root', 'a', 'headline', {
      kind: 'interface',
      details: 'body line',
      files: ['src/a.ts'],
    })
    const second = postNote('root', 'b', 'other', { key: 'k2' })

    const text = readTeamBoard({
      teamID: 'root',
      isLive: liveAlways,
      ids: [first.id, second.id, 99],
    })

    expect(text).toContain(`#${first.id} [interface] a: headline (files: src/a.ts)`)
    expect(text).toContain('body line')
    expect(text).toContain(`#${second.id} [note] b: other`)
    expect(text).toContain('Missing entry IDs: #99')
    expect(readTeamBoard({ teamID: 'root', isLive: liveAlways, id: 99 })).toBe(
      'No team board entries found for IDs: #99',
    )
  })

  test('can omit details bodies from requested entries', () => {
    const entry = postNote('root', 'a', 'head', { details: 'body' })

    const text = readTeamBoard({
      teamID: 'root',
      isLive: liveAlways,
      id: entry.id,
      includeDetails: false,
    })

    expect(text).not.toContain('body')
    expect(text).toContain(`(details available — call team-read with id=${entry.id})`)
  })

  test('filters by kind, file and query', () => {
    postNote('root', 'a', 'interface change', {
      kind: 'interface',
      key: 'api',
      files: ['src/a.ts'],
      details: 'detail text',
    })
    postNote('root', 'b', 'a blocker', { kind: 'blocker' })

    expect(readTeamBoard({ teamID: 'root', isLive: liveAlways, kind: 'blocker' })).toContain('a blocker')
    expect(readTeamBoard({ teamID: 'root', isLive: liveAlways, kind: 'blocker' })).not.toContain(
      'interface change',
    )
    expect(readTeamBoard({ teamID: 'root', isLive: liveAlways, file: 'SRC/A.TS' })).toContain(
      'interface change',
    )
    expect(readTeamBoard({ teamID: 'root', isLive: liveAlways, file: 'src/a.ts' })).not.toContain(
      'a blocker',
    )
    expect(readTeamBoard({ teamID: 'root', isLive: liveAlways, query: 'detail text' })).toContain(
      'interface change',
    )
    expect(readTeamBoard({ teamID: 'root', isLive: liveAlways, query: 'api' })).toContain(
      'interface change',
    )
    expect(readTeamBoard({ teamID: 'root', isLive: liveAlways, query: 'nope' })).toBe(
      'No matching team board entries.',
    )
  })

  test('notes when it shows only the latest entries', () => {
    for (let index = 0; index < 30; index += 1) postNote('root', 'a', `n${index}`)

    const text = readTeamBoard({ teamID: 'root', isLive: liveAlways, limit: 5 })

    expect(text).toContain('(showing last 5 of 30 matching entries)')
    expect(text).toContain('- #30 [note] a: n29')
    expect(text).not.toContain('- #24 [note] a: n23')
  })

  test('truncates oversized output', () => {
    for (let index = 0; index < 4; index += 1) {
      postNote('root', 'a', `entry ${index}`, { details: 'x'.repeat(4000) })
    }

    const text = readTeamBoard({ teamID: 'root', isLive: liveAlways, includeDetails: true, limit: 50 })

    expect(text.length).toBeLessThanOrEqual(12000)
    expect(text.endsWith('...(truncated; pass specific id/ids or narrower filters)')).toBe(true)
  })

  test('getSessionEditedFiles and listActiveEdits track edits per session', () => {
    recordFileEdits('root', 'a', [fileA, fileB])
    recordFileEdits('root', 'b', [fileC])

    expect(getSessionEditedFiles('root', 'a')).toEqual(['src/a.ts', 'src/b.ts'])
    expect(getSessionEditedFiles('root', 'b')).toEqual(['src/c.ts'])
    expect(getSessionEditedFiles('root', 'c')).toEqual([])
    expect(getSessionEditedFiles('ghost', 'a')).toEqual([])

    expect(listActiveEdits('root', liveAlways, 'a')).toEqual([
      { file: fileC, editorSessionID: 'b' },
    ])
    expect(listActiveEdits('root', (sessionID) => sessionID === 'a')).toEqual([
      { file: fileA, editorSessionID: 'a' },
      { file: fileB, editorSessionID: 'a' },
    ])
    expect(listActiveEdits('root', () => false)).toEqual([])
    expect(listActiveEdits('ghost', liveAlways)).toEqual([])
  })
})

describe('team-board startup context', () => {
  beforeEach(() => {
    resetTeamBoard()
  })

  test('renders guidance for an empty team without creating it', () => {
    const text = formatTeamStartupContext({ teamID: 'ghost', sessionID: 'a' })

    expect(text.startsWith('<team-context>')).toBe(true)
    expect(text.endsWith('</team-context>')).toBe(true)
    expect(text).toContain(
      '- Files are never locked across turns; stale writes are refused immediately so you can re-read and retry without waiting. Never use `sleep` to wait on siblings.',
    )
    expect(text).toContain('team-read')
    expect(text).not.toContain('Files edited by active siblings:')
    expect(text).not.toContain('Current team board entries:')
    expect(hasTeam('ghost')).toBe(false)
  })

  test('shows entries without active sibling edits and advances the cursor', () => {
    recordFileEdits('root', 'b', [fileA])
    recordFileEdits('root', 'a', [fileB])
    postNote('root', 'b', 'sibling fact', { kind: 'fact', details: 'more' })
    postNote('root', 'a', 'own note')

    const text = formatTeamStartupContext({ teamID: 'root', sessionID: 'a' })

    expect(text).not.toContain('Files edited by active siblings:')
    expect(text).not.toContain('edited src/a.ts')
    expect(text).not.toContain('edited src/b.ts')
    expect(text).toContain('Current team board entries:')
    expect(text).toContain('- #1 [fact] b: sibling fact (team-read id=1)')
    expect(text).not.toContain('own note')
    expect(text).not.toContain('more')
    expect(readTeamBoard({ teamID: 'root', isLive: liveAlways })).toContain(
      'Recently edited files (active siblings):',
    )
    expect(readTeamBoard({ teamID: 'root', isLive: liveAlways })).toContain('- src/a.ts (b)')
    expect(takeTeamEvents({ teamID: 'root', sessionID: 'a', isLive: liveAlways, since: 0 })).toEqual([])
  })

  test('omits active sibling edits from startup context while team-read still lists them', () => {
    for (let index = 0; index < MAX_DISPLAYED_EDITS_PER_SIBLING + 2; index += 1) {
      recordFileEdits('root', 'b', [{ key: `b${index}`, display: `src/b-${index}.ts` }])
    }
    postNote('root', 'b', 'hello')

    const text = formatTeamStartupContext({ teamID: 'root', sessionID: 'a' })

    expect(text).not.toContain('Files edited by active siblings:')
    expect(text).not.toContain('edited src/b-2.ts')
    expect(text).toContain('active sibling edits')

    const board = readTeamBoard({ teamID: 'root', isLive: liveAlways })
    expect(board).toContain('Recently edited files (active siblings):')
    expect(board).toContain('- src/b-2.ts (b)')
    expect(board).toContain('- +2 more edited files (b)')
  })

  test('team-read caps total active sibling edits while startup context omits them', () => {
    for (let sibling = 0; sibling < 4; sibling += 1) {
      for (let index = 0; index < MAX_DISPLAYED_EDITS_PER_SIBLING; index += 1) {
        recordFileEdits('root', `s${sibling}`, [
          { key: `s${sibling}-${index}`, display: `src/s${sibling}-${index}.ts` },
        ])
      }
    }
    recordFileEdits('root', 's4', [{ key: 's4-0', display: 'src/s4-0.ts' }])

    const text = formatTeamStartupContext({ teamID: 'root', sessionID: 'a' })

    expect(text).not.toContain('Files edited by active siblings:')
    expect(text).not.toContain('edited src/s0-9.ts')

    const board = readTeamBoard({ teamID: 'root', isLive: liveAlways })
    expect(board).toContain('- src/s0-9.ts (s0)')
    expect(board).toContain('- src/s3-9.ts (s3)')
    expect(board).not.toContain('- src/s4-')
    expect(board).toContain('- (+1 more edited file from other active siblings)')
  })

  test('startup context guides readers to team-read for active sibling edits', () => {
    const text = formatTeamStartupContext({ teamID: 'root', sessionID: 'a' })

    expect(text).toContain(
      '- Pull full details, active sibling edits, or prior sibling notes/completions with `team-read` (`id`/`ids`, `kind`, `file`, `query`, or no args for an overview).',
    )
    expect(text).not.toContain('Files edited by active siblings:')
  })

  test('limits the recent entries it lists', () => {
    for (let index = 0; index < 20; index += 1) postNote('root', 'b', `n${index}`)

    const text = formatTeamStartupContext({
      teamID: 'root',
      sessionID: 'a',
      maxEntries: 5,
    })

    expect(text).toContain('n19')
    expect(text).not.toContain('n14')
  })

  test('marks a session context as seeded once', () => {
    expect(hasTeamContextSeeded('a')).toBe(false)

    markTeamContextSeeded('a')

    expect(hasTeamContextSeeded('a')).toBe(true)
    expect(hasTeamContextSeeded('b')).toBe(false)
  })

  test('forgetTeamSession clears seeded markers, reads, edits and the cached member', async () => {
    const get = sessionLookup({
      ses_root: sessionInfo({ id: 'ses_root' }),
      ses_child: sessionInfo({ id: 'ses_child', parentID: 'ses_root' }),
    })
    const { client } = createFakeForgeClient({ session: { get } })

    markTeamContextSeeded('ses_child')
    const first = await resolveTeamMember(client, 'ses_child')
    recordFileReads('ses_root', 'ses_child', [fileA])
    recordFileEdits('ses_root', 'ses_other', [fileA])
    expect(hasPendingStaleNotices('ses_root', 'ses_child')).toBe(true)

    forgetTeamSession('ses_child')

    expect(hasTeamContextSeeded('ses_child')).toBe(false)
    expect(hasPendingStaleNotices('ses_root', 'ses_child')).toBe(false)
    const team = boardStore().teams.get('ses_root')!
    expect(team.reads.has('ses_child')).toBe(false)
    expect(team.editedFiles.has('ses_child')).toBe(false)
    expect(team.cursors.has('ses_child')).toBe(false)

    const second = await resolveTeamMember(client, 'ses_child')
    expect(second).not.toBe(first)
  })

  test('root orchestrator never gets pending stale notices when a child edits a file', () => {
    recordFileReads('ses_root', 'ses_root', [fileA])
    recordFileEdits('ses_root', 'ses_child', [fileA])

    expect(hasPendingStaleNotices('ses_root', 'ses_root')).toBe(false)
    expect(takeStaleReads('ses_root', 'ses_root')).toEqual([])
  })

  test('truncateMemberLabel truncates cleanly at punctuation, words, paths, and long tokens', () => {
    expect(truncateMemberLabel('short label')).toBe('short label')
    expect(truncateMemberLabel('  spaced   out\tlabel  ')).toBe('spaced out label')
    expect(truncateMemberLabel('x', 0)).toBe('')
    expect(truncateMemberLabel('abcdef', 1)).toBe('a')

    expect(truncateMemberLabel('investigate auth middleware regression, please', 34)).toBe(
      'investigate auth middleware…',
    )
    expect(truncateMemberLabel('fix src/services/team-board persistence issue', 30)).toBe(
      'fix src/services/team-board…',
    )
    expect(truncateMemberLabel('investigate long-word-description', 14)).toBe(
      'investigate…',
    )
    expect(truncateMemberLabel('x'.repeat(70), 60)).toBe(`${'x'.repeat(59)}…`)
  })

  test('persists entries across a simulated restart and lazily hydrates them', async () => {
    const testDb = createTestDb()
    const repo = createTeamBoardRepo(testDb.db)
    const dispose = registerTeamBoardRepo(repo)
    try {
      const get = sessionLookup({
        ses_root: sessionInfo({ id: 'ses_root', title: 'Root' }),
        ses_child: sessionInfo({ id: 'ses_child', parentID: 'ses_root', title: 'Backend Coder' }),
      })
      const { client } = createFakeForgeClient({ session: { get } })
      await resolveTeamMember(client, 'ses_child')

      const first = postNote('ses_root', 'ses_child', 'persisted headline', {
        kind: 'interface',
        details: 'important details',
        key: 'api',
        files: ['src/a.ts'],
      })
      expect(first).toMatchObject({ id: 1, authorLabel: 'Backend Coder' })

      const updated = postNote('ses_root', 'ses_child', 'persisted updated', {
        kind: 'interface',
        details: 'updated details',
        key: 'api',
        files: ['src/a.ts'],
      })
      expect(updated.id).toBe(first.id)
      expect(updated.authorLabel).toBe('Backend Coder')

      boardStore().teams.clear()
      boardStore().members.clear()

      expect(boardStore().teams.has('ses_root')).toBe(false)
      expect(hasTeam('ses_root')).toBe(true)

      boardStore().teams.clear()
      const read = readTeamBoard({ teamID: 'ses_root', isLive: liveAlways, id: first.id })
      expect(read).toContain('#1 [interface] Backend Coder: persisted updated (files: src/a.ts)')
      expect(read).toContain('updated details')

      boardStore().teams.clear()
      const context = formatTeamStartupContext({ teamID: 'ses_root', sessionID: 'ses_other' })
      expect(context).toContain(
        '- #1 [interface] Backend Coder: persisted updated (files: src/a.ts) (team-read id=1)',
      )

      const next = postNote('ses_root', 'ses_child', 'second note', { key: 'other' })
      expect(next.id).toBe(2)

      forgetTeamSession('ses_root')
      expect(hasTeam('ses_root')).toBe(false)
      expect(repo.listEntries('ses_root')).toEqual([])

      dispose()
      dispose()
      expect(boardStore().repos).toEqual([])
    } finally {
      dispose()
      testDb.cleanup()
    }
  })
})

describe('team-board persistence resilience', () => {
  beforeEach(() => {
    resetTeamBoard()
  })

  test('caches empty lookups and invalidates on team creation and repo registration', () => {
    const listEntries = vi.fn((): TeamBoardEntryRecord[] => [])
    const dispose = registerTeamBoardRepo({
      listEntries,
      upsertEntry: vi.fn(),
      deleteTeam: vi.fn(),
    })
    try {
      expect(hasTeam('solo')).toBe(false)
      expect(hasTeam('solo')).toBe(false)
      expect(listEntries).toHaveBeenCalledTimes(1)

      const secondListEntries = vi.fn((): TeamBoardEntryRecord[] => [])
      const disposeSecond = registerTeamBoardRepo({
        listEntries: secondListEntries,
        upsertEntry: vi.fn(),
        deleteTeam: vi.fn(),
      })
      expect(hasTeam('solo')).toBe(false)
      expect(secondListEntries).toHaveBeenCalledTimes(1)
      disposeSecond()

      expect(hasTeam('solo')).toBe(false)
      expect(listEntries).toHaveBeenCalledTimes(2)
      expect(boardStore().emptyTeams.has('solo')).toBe(true)

      postNote('solo', 'a', 'hello')
      expect(boardStore().emptyTeams.has('solo')).toBe(false)
      boardStore().teams.clear()
      expect(hasTeam('solo')).toBe(false)
      expect(listEntries).toHaveBeenCalledTimes(3)
    } finally {
      dispose()
    }
  })

  test('failed hydration keeps edits in memory and refuses to overwrite persisted entries', () => {
    let failing = true
    const persisted: TeamBoardEntryRecord[] = [
      { id: 1, at: 1000, sessionID: 'a', kind: 'note', text: 'persisted' },
    ]
    const upsertEntry = vi.fn()
    const listEntries = vi.fn((): TeamBoardEntryRecord[] => {
      if (failing) throw new Error('database is locked')
      return persisted.map((record) => ({ ...record }))
    })
    const dispose = registerTeamBoardRepo(
      {
        listEntries,
        upsertEntry,
        deleteTeam: vi.fn(),
      },
      createMockLogger(),
    )
    try {
      expect(() => postNote('root', 'b', 'blocked')).toThrow('Failed to load team board for root')
      expect(upsertEntry).not.toHaveBeenCalled()
      expect(boardStore().emptyTeams.has('root')).toBe(false)

      recordFileEdits('root', 'a', [fileA])
      const team = boardStore().teams.get('root')
      expect(team?.hydrated).toBe(false)
      expect(team?.fileHistory.get(fileA.key)?.rev).toBe(1)
      expect(boardStore().emptyTeams.has('root')).toBe(false)

      failing = false
      const recovered = postNote('root', 'b', 'after recovery')
      expect(recovered.id).toBe(2)
      expect(team?.hydrated).toBe(true)
      expect(team?.entries.map((entry) => [entry.id, entry.text])).toEqual([
        [1, 'persisted'],
        [2, 'after recovery'],
      ])
      expect(upsertEntry).toHaveBeenCalledTimes(1)
      expect(upsertEntry).toHaveBeenCalledWith(
        'root',
        expect.objectContaining({ id: 2, text: 'after recovery' }),
        expect.any(Number),
      )
    } finally {
      dispose()
    }
  })

  test('hydrates persisted entries when a team is created before a repo is registered', () => {
    recordFileEdits('root', 'a', [fileA])
    expect(boardStore().teams.get('root')?.hydrated).toBe(false)

    const upsertEntry = vi.fn()
    const dispose = registerTeamBoardRepo({
      listEntries: vi.fn((): TeamBoardEntryRecord[] => [
        { id: 4, at: 100, sessionID: 'root', kind: 'interface', text: 'existing contract' },
      ]),
      upsertEntry,
      deleteTeam: vi.fn(),
    })
    try {
      const posted = postNote('root', 'b', 'follow-up')
      expect(posted.id).toBe(5)
      expect(boardStore().teams.get('root')?.hydrated).toBe(true)
      expect(upsertEntry).toHaveBeenCalledWith(
        'root',
        expect.objectContaining({ id: 5, text: 'follow-up' }),
        expect.any(Number),
      )
      expect(readTeamBoard({ teamID: 'root', isLive: () => false, id: 4 })).toContain('existing contract')
    } finally {
      dispose()
    }
  })

  test('hydration preserves saved ids and merges pre-repo local notes without id or key collisions', () => {
    const { db, cleanup } = createTestDb()
    try {
      const repo = createTeamBoardRepo(db)
      repo.upsertEntry(
        'root',
        { id: 1, at: 100, sessionID: 'root', kind: 'interface', text: 'saved one' },
        100,
      )
      repo.upsertEntry(
        'root',
        { id: 2, at: 200, sessionID: 'root', kind: 'fact', key: 'shared', text: 'saved keyed' },
        100,
      )

      postNote('root', 'a', 'local unkeyed')
      postNote('root', 'a', 'local updated keyed', { kind: 'fact', key: 'shared' })

      const dispose = registerTeamBoardRepo(repo)
      try {
        const posted = postNote('root', 'b', 'after attach')
        expect(posted.id).toBe(4)

        const persisted = repo.listEntries('root')
        expect(persisted.map((entry) => [entry.id, entry.key ?? null, entry.text])).toEqual([
          [1, null, 'saved one'],
          [2, 'shared', 'local updated keyed'],
          [3, null, 'local unkeyed'],
          [4, null, 'after attach'],
        ])
        const events = takeTeamEvents({ teamID: 'root', sessionID: 'c', isLive: () => true, since: 0 })
        expect(events.map((event) => [event.entryId, event.text])).toEqual([
          [3, 'local unkeyed'],
          [2, 'local updated keyed'],
          [4, 'after attach'],
        ])
      } finally {
        dispose()
      }
    } finally {
      cleanup()
    }
  })

  test('logs repo failures instead of swallowing them', () => {
    const listLogger = createMockLogger()
    const disposeList = registerTeamBoardRepo(
      {
        listEntries: vi.fn((): TeamBoardEntryRecord[] => {
          throw new Error('locked')
        }),
        upsertEntry: vi.fn(),
        deleteTeam: vi.fn(),
      },
      listLogger,
    )
    try {
      expect(hasTeam('root')).toBe(false)
      expect(listLogger.error).toHaveBeenCalledWith(
        '[team] listEntries failed for team root: locked',
      )
    } finally {
      disposeList()
    }

    const upsertLogger = createMockLogger()
    const disposeUpsert = registerTeamBoardRepo(
      {
        listEntries: vi.fn((): TeamBoardEntryRecord[] => []),
        upsertEntry: vi.fn(() => {
          throw new Error('disk full')
        }),
        deleteTeam: vi.fn(),
      },
      upsertLogger,
    )
    try {
      postNote('root', 'a', 'hello')
      expect(upsertLogger.error).toHaveBeenCalledWith(
        '[team] upsertEntry failed for team root: disk full',
      )
    } finally {
      disposeUpsert()
    }

    const deleteLogger = createMockLogger()
    const disposeDelete = registerTeamBoardRepo(
      {
        listEntries: vi.fn((): TeamBoardEntryRecord[] => []),
        upsertEntry: vi.fn(),
        deleteTeam: vi.fn(() => {
          throw new Error('busy')
        }),
      },
      deleteLogger,
    )
    try {
      forgetTeamSession('root')
      expect(deleteLogger.error).toHaveBeenCalledWith(
        '[team] deleteTeam failed for team root: busy',
      )
    } finally {
      disposeDelete()
    }
  })

  test('keyed update preserves authorLabel for the same session when member title is uncached', () => {
    const { db, cleanup } = createTestDb()
    try {
      const repo = createTeamBoardRepo(db)
      repo.upsertEntry(
        'root',
        {
          id: 1,
          at: 100,
          sessionID: 'child-1',
          authorLabel: 'Saved Sibling',
          kind: 'fact',
          key: 'contract',
          text: 'v1',
        },
        100,
      )
      const dispose = registerTeamBoardRepo(repo)
      try {
        postNote('root', 'child-1', 'v2', { kind: 'fact', key: 'contract' })
        expect(readTeamBoard({ teamID: 'root', isLive: () => false, id: 1 })).toContain(
          '#1 [fact] Saved Sibling: v2',
        )
        expect(repo.listEntries('root')[0]?.authorLabel).toBe('Saved Sibling')

        postNote('root', 'child-2', 'v3', { kind: 'fact', key: 'contract' })
        expect(repo.listEntries('root')[0]?.authorLabel).toBeUndefined()
      } finally {
        dispose()
      }
    } finally {
      cleanup()
    }
  })
})
