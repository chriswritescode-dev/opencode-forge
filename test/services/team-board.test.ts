import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest'
import type { Session } from '../../src/client/port'
import { createFakeForgeClient } from '../helpers/fake-client'
import { processShared } from '../../src/utils/process-shared'
import {
  claimFiles,
  forgetTeamSession,
  formatTeamEvents,
  formatTeamStartupContext,
  foreignClaimOwners,
  getSessionEditedFiles,
  hasStaleReads,
  hasTeam,
  hasTeamContextSeeded,
  hasTeamWaits,
  hasUnseenTeamEvents,
  listActiveClaims,
  markTeamContextSeeded,
  postNote,
  readTeamBoard,
  recordFileEdits,
  recordFileReads,
  recordWait,
  releaseFailedClaims,
  resetTeamBoard,
  resolveTeamLiveness,
  resolveTeamMember,
  takeFreedFiles,
  takeStaleReads,
  takeTeamEvents,
  teamIdFor,
  TEAM_ENTRY_DETAILS_MAX_LENGTH,
  TEAM_ENTRY_MAX_FILES,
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

const liveAlways = () => true

function sessionLookup(sessions: Record<string, Session | undefined>) {
  return vi.fn(async ({ sessionID }: { sessionID: string }) => {
    const session = sessions[sessionID]
    if (session === undefined) throw new Error('missing')
    return session
  })
}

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

  test('claimFiles records the first claim', () => {
    const conflict = claimFiles({
      teamID: 'root',
      sessionID: 'a',
      files: [{ key: 'f1', display: 'src/a.ts' }],
      isLive: liveAlways,
    })

    expect(conflict).toBeNull()
    expect(foreignClaimOwners('root', 'b', ['f1'])).toEqual(['a'])
  })

  test('claimFiles returns the conflict for a live sibling', () => {
    claimFiles({
      teamID: 'root',
      sessionID: 'a',
      files: [{ key: 'f1', display: 'src/a.ts' }],
      isLive: liveAlways,
    })

    const conflict = claimFiles({
      teamID: 'root',
      sessionID: 'b',
      files: [{ key: 'f1', display: 'src/a.ts' }],
      isLive: liveAlways,
    })

    expect(conflict).toEqual({ file: { key: 'f1', display: 'src/a.ts' }, ownerSessionID: 'a' })
    expect(foreignClaimOwners('root', 'b', ['f1'])).toEqual(['a'])
  })

  test('claimFiles claims none of a multi-file request that conflicts on one file', () => {
    claimFiles({
      teamID: 'root',
      sessionID: 'a',
      files: [{ key: 'f1', display: 'src/a.ts' }],
      isLive: liveAlways,
    })

    const conflict = claimFiles({
      teamID: 'root',
      sessionID: 'b',
      files: [
        { key: 'f2', display: 'src/b.ts' },
        { key: 'f1', display: 'src/a.ts' },
      ],
      isLive: liveAlways,
    })

    expect(conflict).toEqual({ file: { key: 'f1', display: 'src/a.ts' }, ownerSessionID: 'a' })
    expect(foreignClaimOwners('root', 'b', ['f2'])).toEqual([])
  })

  test('claimFiles takes over a non-live owner', () => {
    claimFiles({
      teamID: 'root',
      sessionID: 'a',
      files: [{ key: 'f1', display: 'src/a.ts' }],
      isLive: liveAlways,
    })

    const conflict = claimFiles({
      teamID: 'root',
      sessionID: 'b',
      files: [{ key: 'f1', display: 'src/a.ts' }],
      isLive: (sessionID) => sessionID !== 'a',
    })

    expect(conflict).toBeNull()
    expect(foreignClaimOwners('root', 'a', ['f1'])).toEqual(['b'])
  })

  test('claimFiles does not append a second event when re-claiming an owned file', () => {
    const files = [{ key: 'f1', display: 'src/a.ts' }]
    claimFiles({ teamID: 'root', sessionID: 'a', files, isLive: liveAlways })
    claimFiles({ teamID: 'root', sessionID: 'a', files, isLive: liveAlways })

    const events = takeTeamEvents({ teamID: 'root', sessionID: 'b', isLive: liveAlways, since: 0 })

    expect(events).toEqual([
      { seq: 1, at: expect.any(Number), sessionID: 'a', kind: 'edit', text: 'src/a.ts', key: 'f1' },
    ])
  })

  test('releaseFailedClaims releases only the files that call newly claimed', () => {
    const owned = { key: 'f1', display: 'src/a.ts' }
    const added = { key: 'f2', display: 'src/b.ts' }
    claimFiles({ teamID: 'root', sessionID: 'a', files: [owned], isLive: liveAlways })
    claimFiles({ teamID: 'root', sessionID: 'a', files: [owned, added], isLive: liveAlways, callID: 'call_1' })

    releaseFailedClaims('call_1')

    expect(foreignClaimOwners('root', 'b', ['f1'])).toEqual(['a'])
    expect(foreignClaimOwners('root', 'b', ['f2'])).toEqual([])
  })

  test('releaseFailedClaims removes the edit events that call appended', () => {
    claimFiles({
      teamID: 'root',
      sessionID: 'a',
      files: [{ key: 'f1', display: 'src/a.ts' }],
      isLive: liveAlways,
      callID: 'call_1',
    })

    releaseFailedClaims('call_1')

    expect(takeTeamEvents({ teamID: 'root', sessionID: 'b', isLive: liveAlways, since: 0 })).toEqual([])
  })

  test('releaseFailedClaims ignores an unknown call id', () => {
    claimFiles({
      teamID: 'root',
      sessionID: 'a',
      files: [{ key: 'f1', display: 'src/a.ts' }],
      isLive: liveAlways,
      callID: 'call_1',
    })

    releaseFailedClaims('call_unknown')

    expect(foreignClaimOwners('root', 'b', ['f1'])).toEqual(['a'])
    expect(takeTeamEvents({ teamID: 'root', sessionID: 'b', isLive: liveAlways, since: 0 })).toHaveLength(1)
  })

  test('foreignClaimOwners returns other owners only and does not create a team', () => {
    claimFiles({
      teamID: 'root',
      sessionID: 'a',
      files: [{ key: 'f1', display: 'src/a.ts' }],
      isLive: liveAlways,
    })
    claimFiles({
      teamID: 'root',
      sessionID: 'b',
      files: [{ key: 'f2', display: 'src/b.ts' }],
      isLive: liveAlways,
    })

    expect(foreignClaimOwners('root', 'c', ['f1', 'f2', 'unknown'])).toEqual(['a', 'b'])
    expect(foreignClaimOwners('root', 'a', ['f1', 'f2'])).toEqual(['b'])
    expect(foreignClaimOwners('ghost', 'c', ['f1'])).toEqual([])
    expect(hasUnseenTeamEvents('ghost', 'c')).toBe(false)
  })

  test('takeTeamEvents shows a sibling live edits and notes but never its own events', () => {
    claimFiles({
      teamID: 'root',
      sessionID: 'a',
      files: [{ key: 'f1', display: 'src/a.ts' }],
      isLive: liveAlways,
    })
    claimFiles({
      teamID: 'root',
      sessionID: 'b',
      files: [{ key: 'f2', display: 'src/b.ts' }],
      isLive: liveAlways,
    })
    postNote('root', 'a', 'note from a')
    claimFiles({
      teamID: 'root',
      sessionID: 'c',
      files: [{ key: 'f3', display: 'src/c.ts' }],
      isLive: liveAlways,
    })

    const events = takeTeamEvents({
      teamID: 'root',
      sessionID: 'c',
      isLive: (sessionID) => sessionID === 'a',
      since: 0,
    })

    expect(events.map((event) => event.text)).toEqual(['src/a.ts', 'note from a'])
  })

  test('takeTeamEvents shows the leader only notes', () => {
    claimFiles({
      teamID: 'root',
      sessionID: 'a',
      files: [{ key: 'f1', display: 'src/a.ts' }],
      isLive: liveAlways,
    })
    postNote('root', 'a', 'hello')

    const events = takeTeamEvents({ teamID: 'root', sessionID: 'root', isLive: liveAlways, since: 0 })

    expect(events).toEqual([
      {
        seq: 2,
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

  test('takeTeamEvents delivers a live pre-creation edit but not a pre-creation note', () => {
    vi.useFakeTimers()
    vi.setSystemTime(new Date(1000))
    postNote('root', 'a', 'early note')
    claimFiles({
      teamID: 'root',
      sessionID: 'a',
      files: [{ key: 'f1', display: 'src/a.ts' }],
      isLive: liveAlways,
    })

    const events = takeTeamEvents({ teamID: 'root', sessionID: 'b', isLive: liveAlways, since: 2000 })

    expect(events.map((event) => event.text)).toEqual(['src/a.ts'])
  })

  test('takeTeamEvents drops a pre-creation edit whose claim is gone', () => {
    vi.useFakeTimers()
    vi.setSystemTime(new Date(1000))
    claimFiles({
      teamID: 'root',
      sessionID: 'a',
      files: [{ key: 'f1', display: 'src/a.ts' }],
      isLive: liveAlways,
      callID: 'call_1',
    })
    releaseFailedClaims('call_1')

    expect(takeTeamEvents({ teamID: 'root', sessionID: 'b', isLive: liveAlways, since: 2000 })).toEqual([])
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
  })

  test('formatTeamEvents labels the leader as orchestrator', () => {
    expect(
      formatTeamEvents('root', [
        { seq: 1, at: 0, sessionID: 'root', kind: 'edit', text: 'src/a.ts' },
      ]),
    ).toBe(
      [
        '<team-activity>',
        'Activity from the other agents in this batch:',
        '- orchestrator: editing src/a.ts',
        '</team-activity>',
      ].join('\n'),
    )
  })

  test('formatTeamEvents truncates a cached title to 60 characters', async () => {
    const longTitle = 'x'.repeat(70)
    const get = vi.fn(async () => sessionInfo({ id: 'ses_worker', title: longTitle }))
    const { client } = createFakeForgeClient({ session: { get } })
    await resolveTeamMember(client, 'ses_worker')

    const text = formatTeamEvents('root', [
      { seq: 1, at: 0, sessionID: 'ses_worker', kind: 'note', text: 'hello' },
    ])

    expect(text).toContain(`- ${'x'.repeat(60)}: hello`)
    expect(text).not.toContain('x'.repeat(61))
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

  test('recordWait appends one wait event per file and does not duplicate it', () => {
    const file = { key: 'f1', display: 'src/a.ts' }
    recordWait('root', 'b', file, 'a')
    recordWait('root', 'b', file, 'a')

    expect(takeTeamEvents({ teamID: 'root', sessionID: 'a', isLive: liveAlways, since: 0 })).toEqual([
      { seq: 1, at: expect.any(Number), sessionID: 'b', kind: 'wait', text: 'src/a.ts', to: 'a' },
    ])

    recordWait('root', 'b', { key: 'f2', display: 'src/b.ts' }, 'a')

    expect(takeTeamEvents({ teamID: 'root', sessionID: 'a', isLive: liveAlways, since: 0 })).toEqual([
      { seq: 2, at: expect.any(Number), sessionID: 'b', kind: 'wait', text: 'src/b.ts', to: 'a' },
    ])
  })

  test('a wait event is visible to the owner only while the waiter is live', () => {
    const file = { key: 'f1', display: 'src/a.ts' }

    recordWait('owner', 'b', file, 'a')
    expect(takeTeamEvents({ teamID: 'owner', sessionID: 'a', isLive: liveAlways, since: 0 })).toHaveLength(1)

    recordWait('sibling', 'b', file, 'a')
    expect(takeTeamEvents({ teamID: 'sibling', sessionID: 'c', isLive: liveAlways, since: 0 })).toEqual([])

    recordWait('leader', 'b', file, 'a')
    expect(takeTeamEvents({ teamID: 'leader', sessionID: 'leader', isLive: liveAlways, since: 0 })).toEqual([])

    recordWait('dead', 'b', file, 'a')
    expect(takeTeamEvents({ teamID: 'dead', sessionID: 'a', isLive: () => false, since: 0 })).toEqual([])
  })

  test('hasTeamWaits reports waits without creating a team', () => {
    expect(hasTeamWaits('root', 'b')).toBe(false)

    recordWait('root', 'b', { key: 'f1', display: 'src/a.ts' }, 'a')

    expect(hasTeamWaits('root', 'b')).toBe(true)
    expect(hasTeamWaits('root', 'c')).toBe(false)
    expect(hasTeamWaits('ghost', 'b')).toBe(false)
    expect(hasUnseenTeamEvents('ghost', 'b')).toBe(false)
  })

  test('hasTeam reports an existing team and does not create one', () => {
    expect(hasTeam('root')).toBe(false)
    expect(hasTeam('ghost')).toBe(false)

    postNote('root', 'a', 'hello')

    expect(hasTeam('root')).toBe(true)
    expect(hasTeam('ghost')).toBe(false)
  })

  test('takeFreedFiles keeps a file held by a live owner', () => {
    const file = { key: 'f1', display: 'src/a.ts' }
    claimFiles({ teamID: 'root', sessionID: 'a', files: [file], isLive: liveAlways })
    recordWait('root', 'b', file, 'a')

    expect(takeFreedFiles({ teamID: 'root', sessionID: 'b', isLive: liveAlways })).toEqual([])
    expect(hasTeamWaits('root', 'b')).toBe(true)
  })

  test('takeFreedFiles frees a file when the owner is not live', () => {
    const file = { key: 'f1', display: 'src/a.ts' }
    claimFiles({ teamID: 'root', sessionID: 'a', files: [file], isLive: liveAlways })
    recordWait('root', 'b', file, 'a')

    expect(
      takeFreedFiles({ teamID: 'root', sessionID: 'b', isLive: (sessionID) => sessionID !== 'a' }),
    ).toEqual([file])
    expect(hasTeamWaits('root', 'b')).toBe(false)
  })

  test('takeFreedFiles frees a file whose claim is gone or owned by the waiter', () => {
    recordWait('root', 'b', { key: 'f1', display: 'src/a.ts' }, 'a')

    const own = { key: 'f2', display: 'src/b.ts' }
    claimFiles({ teamID: 'root', sessionID: 'b', files: [own], isLive: liveAlways })
    recordWait('root', 'b', own, 'b')

    expect(takeFreedFiles({ teamID: 'root', sessionID: 'b', isLive: liveAlways })).toEqual([
      { key: 'f1', display: 'src/a.ts' },
      own,
    ])
  })

  test('takeFreedFiles returns a freed file once', () => {
    recordWait('root', 'b', { key: 'f1', display: 'src/a.ts' }, 'a')

    expect(takeFreedFiles({ teamID: 'root', sessionID: 'b', isLive: liveAlways })).toHaveLength(1)
    expect(takeFreedFiles({ teamID: 'root', sessionID: 'b', isLive: liveAlways })).toEqual([])
  })

  test('takeFreedFiles returns only freed files and keeps the rest', () => {
    const held = { key: 'f1', display: 'src/a.ts' }
    const freed = { key: 'f2', display: 'src/b.ts' }
    claimFiles({ teamID: 'root', sessionID: 'a', files: [held], isLive: liveAlways })
    recordWait('root', 'b', held, 'a')
    recordWait('root', 'b', freed, 'a')

    expect(
      takeFreedFiles({ teamID: 'root', sessionID: 'b', isLive: (sessionID) => sessionID === 'a' }),
    ).toEqual([freed])
    expect(hasTeamWaits('root', 'b')).toBe(true)
  })

  test('a successful claimFiles clears the waiter waits', () => {
    const file = { key: 'f1', display: 'src/a.ts' }
    claimFiles({ teamID: 'root', sessionID: 'a', files: [file], isLive: liveAlways })
    recordWait('root', 'b', file, 'a')

    claimFiles({ teamID: 'root', sessionID: 'b', files: [file], isLive: (sessionID) => sessionID !== 'a' })

    expect(hasTeamWaits('root', 'b')).toBe(false)
    expect(takeFreedFiles({ teamID: 'root', sessionID: 'b', isLive: liveAlways })).toEqual([])
  })

  test('formatTeamEvents renders a wait line', () => {
    expect(
      formatTeamEvents('root', [
        { seq: 1, at: 0, sessionID: 'b', kind: 'wait', text: 'src/a.ts', to: 'a' },
      ]),
    ).toBe(
      [
        '<team-activity>',
        'Activity from the other agents in this batch:',
        '- b: waiting for src/a.ts, which you are editing',
        '</team-activity>',
      ].join('\n'),
    )
  })

  test('formatTeamEvents renders freed files', () => {
    expect(formatTeamEvents('root', [], [{ key: 'f1', display: 'src/a.ts' }])).toBe(
      [
        '<team-activity>',
        'Activity from the other agents in this batch:',
        '- src/a.ts is free now: read it again, then retry your edit',
        '</team-activity>',
      ].join('\n'),
    )
  })

  test('formatTeamEvents renders events and freed files together', () => {
    expect(
      formatTeamEvents(
        'root',
        [{ seq: 1, at: 0, sessionID: 'a', kind: 'note', text: 'hello' }],
        [{ key: 'f1', display: 'src/a.ts' }],
      ),
    ).toBe(
      [
        '<team-activity>',
        'Activity from the other agents in this batch:',
        '- a: hello',
        '- src/a.ts is free now: read it again, then retry your edit',
        '</team-activity>',
      ].join('\n'),
    )
  })

  test('formatTeamEvents renders nothing only when both lists are empty', () => {
    expect(formatTeamEvents('root', [])).toBe('')
    expect(formatTeamEvents('root', [], [])).toBe('')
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
        [],
        'ses_grand',
      ),
    ).toContain('- orchestrator: brief update')
    expect(
      formatTeamEvents(
        'ses_root',
        [{ seq: 1, at: 0, sessionID: 'ses_orch', kind: 'note', text: 'brief update' }],
        [],
        [],
        'ses_sibling',
      ),
    ).toContain('- Nested Orchestrator: brief update')
  })

  test('a nested orchestrator label flows through startup context and team-read', async () => {
    await resolveNestedChain()
    postNote('ses_root', 'ses_orch', 'brief update')

    expect(
      formatTeamStartupContext({ teamID: 'ses_root', sessionID: 'ses_grand', isLive: liveAlways }),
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
    expect(formatTeamStartupContext({ teamID: 'root', sessionID: 'a', isLive: liveAlways })).toContain(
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

    const store = processShared('team-board.v4', () => {
      throw new Error('team board store missing')
    })
    const team = store.teams.get('root')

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

describe('team-board stale reads', () => {
  beforeEach(() => {
    resetTeamBoard()
  })

  test('recordFileReads and recordFileEdits mark stale reads for the reader only', () => {
    const file = { key: 'f1', display: 'src/a.ts' }

    recordFileReads('root', 'a', [file])
    expect(hasStaleReads('root', 'a')).toBe(false)

    recordFileEdits('root', 'b', [file])

    expect(hasStaleReads('root', 'a')).toBe(true)
    expect(hasStaleReads('root', 'b')).toBe(false)
    expect(takeStaleReads('root', 'a')).toEqual([{ file, editorSessionID: 'b' }])
    expect(hasStaleReads('root', 'a')).toBe(false)
    expect(takeStaleReads('root', 'a')).toEqual([])
  })

  test('recordFileEdits does not mark the editor its own read as stale', () => {
    const file = { key: 'f1', display: 'src/a.ts' }

    recordFileReads('root', 'a', [file])
    recordFileEdits('root', 'a', [file])

    expect(hasStaleReads('root', 'a')).toBe(false)
  })

  test('recording a fresh read clears that file from stale state', () => {
    const file = { key: 'f1', display: 'src/a.ts' }

    recordFileReads('root', 'a', [file])
    recordFileEdits('root', 'b', [file])
    expect(hasStaleReads('root', 'a')).toBe(true)

    recordFileReads('root', 'a', [file])

    expect(hasStaleReads('root', 'a')).toBe(false)
  })

  test('recordFileEdits does not create a team for an unknown board', () => {
    recordFileEdits('ghost', 'b', [{ key: 'f1', display: 'src/a.ts' }])

    expect(hasTeam('ghost')).toBe(false)
  })

  test('formatTeamEvents drops stale reads for files already freed', () => {
    const file = { key: 'f1', display: 'src/a.ts' }

    const freed = formatTeamEvents('root', [], [file], [{ file, editorSessionID: 'b' }])

    expect(freed).toContain('is free now')
    expect(freed).not.toContain('was edited by')

    const stale = formatTeamEvents('root', [], [], [{ file, editorSessionID: 'b' }])

    expect(stale).toContain(
      '- src/a.ts was edited by b since you read it: read it again before relying on or editing it',
    )
  })
})

describe('team-board readTeamBoard', () => {
  beforeEach(() => {
    resetTeamBoard()
  })

  test('reports an empty board', () => {
    expect(readTeamBoard({ teamID: 'ghost', isLive: liveAlways })).toBe(
      'No team board entries or active file claims.',
    )
    expect(readTeamBoard({ teamID: 'ghost', isLive: liveAlways, kind: 'note' })).toBe(
      'No matching team board entries.',
    )
  })

  test('lists active claims and entries', () => {
    claimFiles({
      teamID: 'root',
      sessionID: 'a',
      files: [{ key: 'f1', display: 'src/a.ts' }],
      isLive: liveAlways,
    })
    postNote('root', 'a', 'hello')
    postNote('root', 'b', 'world', { kind: 'fact' })

    const text = readTeamBoard({ teamID: 'root', isLive: liveAlways })

    expect(text).toContain('Active file claims:')
    expect(text).toContain('- src/a.ts (a)')
    expect(text).toContain('Team board entries:')
    expect(text).toContain('- #1 [note] a: hello')
    expect(text).toContain('- #2 [fact] b: world')
  })

  test('omits the claims section when filtering', () => {
    claimFiles({
      teamID: 'root',
      sessionID: 'a',
      files: [{ key: 'f1', display: 'src/a.ts' }],
      isLive: liveAlways,
    })
    postNote('root', 'a', 'hello')

    const text = readTeamBoard({ teamID: 'root', isLive: liveAlways, kind: 'note' })

    expect(text).not.toContain('Active file claims:')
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

  test('getSessionEditedFiles and listActiveClaims report ownership', () => {
    claimFiles({
      teamID: 'root',
      sessionID: 'a',
      files: [
        { key: 'f1', display: 'src/a.ts' },
        { key: 'f2', display: 'src/b.ts' },
      ],
      isLive: liveAlways,
    })
    claimFiles({
      teamID: 'root',
      sessionID: 'b',
      files: [{ key: 'f3', display: 'src/c.ts' }],
      isLive: liveAlways,
    })

    expect(getSessionEditedFiles('root', 'a')).toEqual(['src/a.ts', 'src/b.ts'])
    expect(getSessionEditedFiles('root', 'c')).toEqual([])
    expect(getSessionEditedFiles('ghost', 'a')).toEqual([])
    expect(listActiveClaims('root', liveAlways, 'a')).toEqual([
      { file: { key: 'f3', display: 'src/c.ts' }, ownerSessionID: 'b' },
    ])
    expect(listActiveClaims('root', () => false)).toEqual([])
    expect(listActiveClaims('ghost', liveAlways)).toEqual([])
  })
})

describe('team-board startup context', () => {
  beforeEach(() => {
    resetTeamBoard()
  })

  test('renders guidance for an empty team without creating it', () => {
    const text = formatTeamStartupContext({ teamID: 'ghost', sessionID: 'a', isLive: liveAlways })

    expect(text.startsWith('<team-context>')).toBe(true)
    expect(text.endsWith('</team-context>')).toBe(true)
    expect(text).not.toContain('Active sibling file claims:')
    expect(text).not.toContain('Current team board entries:')
    expect(hasTeam('ghost')).toBe(false)
  })

  test('shows sibling claims and entries and advances the cursor', () => {
    claimFiles({
      teamID: 'root',
      sessionID: 'b',
      files: [{ key: 'f1', display: 'src/a.ts' }],
      isLive: liveAlways,
    })
    postNote('root', 'b', 'sibling fact', { kind: 'fact', details: 'more' })
    postNote('root', 'a', 'own note')

    const text = formatTeamStartupContext({ teamID: 'root', sessionID: 'a', isLive: liveAlways })

    expect(text).toContain('Active sibling file claims:')
    expect(text).toContain('- b: editing src/a.ts')
    expect(text).toContain('Current team board entries:')
    expect(text).toContain('- #1 [fact] b: sibling fact (team-read id=1)')
    expect(text).not.toContain('own note')
    expect(text).not.toContain('more')
    expect(takeTeamEvents({ teamID: 'root', sessionID: 'a', isLive: liveAlways, since: 0 })).toEqual([])
  })

  test('limits the recent entries it lists', () => {
    for (let index = 0; index < 20; index += 1) postNote('root', 'b', `n${index}`)

    const text = formatTeamStartupContext({
      teamID: 'root',
      sessionID: 'a',
      isLive: liveAlways,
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

  test('forgetTeamSession clears seeded markers, reads and the cached member', async () => {
    const get = sessionLookup({
      ses_root: sessionInfo({ id: 'ses_root' }),
      ses_child: sessionInfo({ id: 'ses_child', parentID: 'ses_root' }),
    })
    const { client } = createFakeForgeClient({ session: { get } })

    markTeamContextSeeded('ses_child')
    const first = await resolveTeamMember(client, 'ses_child')
    recordFileReads('ses_root', 'ses_child', [{ key: 'f1', display: 'src/a.ts' }])
    recordFileEdits('ses_root', 'ses_other', [{ key: 'f1', display: 'src/a.ts' }])
    expect(hasStaleReads('ses_root', 'ses_child')).toBe(true)

    forgetTeamSession('ses_child')

    expect(hasTeamContextSeeded('ses_child')).toBe(false)

    recordFileEdits('ses_root', 'ses_other', [{ key: 'f1', display: 'src/a.ts' }])
    expect(hasStaleReads('ses_root', 'ses_child')).toBe(false)

    const second = await resolveTeamMember(client, 'ses_child')
    expect(second).not.toBe(first)
  })
})
