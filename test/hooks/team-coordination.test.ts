import { mkdtempSync, rmSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest'
import type { Session, SessionMessage, SessionStatus } from '../../src/client/port'
import { FORGE_EVENT_TYPES } from '../../src/host/v2-events'
import {
  createTeamEventHook,
  createTeamInstructionsSync,
  createTeamNoticeProvider,
  createTeamToolAfterHook,
  createTeamToolBeforeHook,
  extractCompletedHeadline,
  TEAM_INSTRUCTION_KEY,
} from '../../src/hooks/team-coordination'
import type { ToolArgs } from '../../src/hooks/tool-hook-types'
import {
  hasTeam,
  hasTeamContextSeeded,
  hasUnseenTeamEvents,
  markTeamContextSeeded,
  postNote,
  readTeamBoard,
  resetTeamBoard,
} from '../../src/services/team-board'
import { createFakeForgeClient } from '../helpers/fake-client'
import { createMockLogger } from '../helpers/logger'

const ROOT = 'ses_root'
const A = 'ses_a'
const B = 'ses_b'

function sessionInfo(directory: string, id: string, overrides: Partial<Session> = {}): Session {
  return {
    id,
    slug: id,
    projectID: 'proj',
    directory,
    title: id,
    version: '2.0.0',
    time: { created: 0, updated: 0 },
    ...overrides,
  }
}

describe('team coordination', () => {
  let directory: string

  beforeEach(() => {
    resetTeamBoard()
    directory = mkdtempSync(join(tmpdir(), 'forge-team-'))
  })

  afterEach(() => {
    vi.useRealTimers()
    rmSync(directory, { recursive: true, force: true })
  })

  function createDeps(options: {
    statuses?: SessionStatus
    statusImpl?: () => Promise<SessionStatus>
    createdAt?: Record<string, number>
    getSessionDirectory?: (sessionID: string) => Promise<string | null>
    extraSessions?: Session[]
    messages?: Record<string, SessionMessage[]>
  } = {}) {
    const createdAt = options.createdAt ?? {}
    const sessionFor = (id: string, overrides: Partial<Session> = {}): Session =>
      sessionInfo(directory, id, {
        ...overrides,
        time: { created: createdAt[id] ?? 0, updated: 0 },
      })
    const sessions = new Map([
      [ROOT, sessionFor(ROOT, { title: 'Orchestrator' })],
      [A, sessionFor(A, { title: 'Alice', parentID: ROOT })],
      [B, sessionFor(B, { title: 'Bob', parentID: ROOT })],
    ])
    for (const session of options.extraSessions ?? []) sessions.set(session.id, session)
    const get = vi.fn(async (params: { sessionID: string }) => {
      const session = sessions.get(params.sessionID)
      if (!session) throw new Error('not found')
      return session
    })
    const status = vi.fn(options.statusImpl ?? (async () => options.statuses ?? {}))
    const messages = vi.fn(async (params: { sessionID: string }) => options.messages?.[params.sessionID] ?? [])
    const { client } = createFakeForgeClient({ session: { get, status, messages } })
    const logger = createMockLogger()
    const getSessionDirectory = options.getSessionDirectory ?? (async () => directory)
    return { deps: { client, logger, getSessionDirectory }, get, status, messages, logger }
  }

  function input(tool: string, sessionID: string, args: ToolArgs, callID = 'call_1') {
    return { tool, sessionID, callID }
  }

  function afterInput(tool: string, sessionID: string, args: ToolArgs, callID = 'call_1') {
    return { tool, sessionID, callID, args }
  }

  test('a root session edit without a team does nothing', async () => {
    const { deps } = createDeps()
    const beforeHook = createTeamToolBeforeHook(deps)
    const afterHook = createTeamToolAfterHook(deps)

    await expect(
      beforeHook(input('edit', ROOT, { path: 'src/a.ts' }), { args: { path: 'src/a.ts' } }),
    ).resolves.toBeUndefined()
    await afterHook(afterInput('edit', ROOT, { path: 'src/a.ts' }))

    expect(hasTeam(ROOT)).toBe(false)
  })

  test('a root session edit never throws a stale-read refusal', async () => {
    const { deps } = createDeps()
    const beforeHook = createTeamToolBeforeHook(deps)
    const afterHook = createTeamToolAfterHook(deps)
    postNote(ROOT, A, 'seed the team')
    await afterHook(afterInput('read', ROOT, { path: 'src/a.ts' }))
    await afterHook(afterInput('edit', B, { path: 'src/a.ts' }))

    await expect(
      beforeHook(input('edit', ROOT, { path: 'src/a.ts' }, 'call_root'), { args: { path: 'src/a.ts' } }),
    ).resolves.toBeUndefined()
  })

  test('a non-file tool is ignored by the before-hook', async () => {
    const { deps, get } = createDeps()
    const hook = createTeamToolBeforeHook(deps)

    await expect(
      hook(input('grep', A, { path: 'src/a.ts' }), { args: { path: 'src/a.ts' } }),
    ).resolves.toBeUndefined()

    expect(get).not.toHaveBeenCalled()
  })

  test('a sibling edit during an in-flight read is detected as a stale read', async () => {
    const { deps } = createDeps()
    const beforeHook = createTeamToolBeforeHook(deps)
    const afterHook = createTeamToolAfterHook(deps)

    await beforeHook(
      input('read', B, { path: 'src/a.ts' }, 'read_b'),
      { args: { path: 'src/a.ts' } },
    )
    await beforeHook(
      input('edit', A, { path: 'src/a.ts' }, 'edit_a'),
      { args: { path: 'src/a.ts' } },
    )
    await afterHook(afterInput('edit', A, { path: 'src/a.ts' }, 'edit_a'))
    await afterHook(afterInput('read', B, { path: 'src/a.ts' }, 'read_b'))

    const notice = await createTeamNoticeProvider(deps)(B)

    expect(notice).toContain('src/a.ts was edited by Alice since you read it')
    await expect(
      beforeHook(
        input('edit', B, { path: 'src/a.ts' }, 'edit_b'),
        { args: { path: 'src/a.ts' } },
      ),
    ).rejects.toThrow('Refusing to edit src/a.ts: edited by Alice since you last read it')
  })

  test('child B is not blocked while child A edits and gets a stale-read refusal after A completes', async () => {
    const { deps } = createDeps({ statuses: { [A]: { type: 'busy' } } })
    const beforeHook = createTeamToolBeforeHook(deps)
    const afterHook = createTeamToolAfterHook(deps)

    await beforeHook(
      input('edit', A, { path: 'src/a.ts' }, 'call_a'),
      { args: { path: 'src/a.ts' } },
    )
    await expect(
      beforeHook(input('edit', B, { path: 'src/a.ts' }, 'call_b'), { args: { path: 'src/a.ts' } }),
    ).resolves.toBeUndefined()
    await afterHook(afterInput('edit', A, { path: 'src/a.ts' }, 'call_a'))

    await expect(
      beforeHook(input('edit', B, { path: 'src/a.ts' }, 'call_b'), { args: { path: 'src/a.ts' } }),
    ).rejects.toThrow(
      'Refusing to edit src/a.ts: edited by Alice since you last read it. Re-read the file (or the section you are editing) and retry — the file is not locked.',
    )

    await afterHook(afterInput('read', B, { path: 'src/a.ts' }, 'read_b'))
    await expect(
      beforeHook(input('edit', B, { path: 'src/a.ts' }, 'call_b'), { args: { path: 'src/a.ts' } }),
    ).resolves.toBeUndefined()
    await afterHook(afterInput('edit', B, { path: 'src/a.ts' }, 'call_b'))
  })

  test('relative and absolute paths resolve to the same file for stale reads', async () => {
    const { deps } = createDeps()
    const beforeHook = createTeamToolBeforeHook(deps)
    const afterHook = createTeamToolAfterHook(deps)
    const absolute = join(directory, 'src/a.ts')

    await afterHook(afterInput('read', B, { path: 'src/a.ts' }))
    await beforeHook(
      input('edit', A, { path: absolute }, 'call_a'),
      { args: { path: absolute } },
    )
    await afterHook(afterInput('edit', A, { path: absolute }, 'call_a'))

    await expect(
      beforeHook(input('edit', B, { path: 'src/a.ts' }, 'call_b'), { args: { path: 'src/a.ts' } }),
    ).rejects.toThrow('Refusing to edit src/a.ts: edited by Alice since you last read it')
  })

  test('a multi-file patch with a stale file throws without modifying state', async () => {
    const { deps } = createDeps()
    const beforeHook = createTeamToolBeforeHook(deps)
    const afterHook = createTeamToolAfterHook(deps)
    const patchText = [
      '*** Begin Patch',
      '*** Update File: src/b.ts',
      '@@',
      '*** Update File: src/a.ts',
      '*** End Patch',
    ].join('\n')

    await afterHook(afterInput('read', B, { path: 'src/a.ts' }))
    await afterHook(afterInput('edit', A, { path: 'src/a.ts' }))

    await expect(
      beforeHook(input('patch', B, { patchText }, 'call_patch'), { args: { patchText } }),
    ).rejects.toThrow(/Refusing to patch src\/a\.ts: edited by Alice/)

    expect(readTeamBoard({ teamID: ROOT, isLive: () => true })).not.toContain('Bob')

    await expect(
      beforeHook(
        input('edit', A, { path: 'src/b.ts' }, 'call_a_b'),
        { args: { path: 'src/b.ts' } },
      ),
    ).resolves.toBeUndefined()
    await afterHook(afterInput('edit', A, { path: 'src/b.ts' }, 'call_a_b'))
    await expect(
      beforeHook(
        input('edit', A, { path: 'src/a.ts' }, 'call_a_a'),
        { args: { path: 'src/a.ts' } },
      ),
    ).resolves.toBeUndefined()
  })

  test('the before-hook performs no stale-read check when the session directory cannot be resolved', async () => {
    let current: string | null = null
    const { deps, logger } = createDeps({ getSessionDirectory: async () => current })
    const beforeHook = createTeamToolBeforeHook(deps)

    await expect(
      beforeHook(input('edit', A, { path: 'src/a.ts' }, 'call_a'), { args: { path: 'src/a.ts' } }),
    ).resolves.toBeUndefined()
    expect(logger.debug).toHaveBeenCalledWith(expect.stringContaining('[team]'))

    current = directory
    await expect(
      beforeHook(input('edit', B, { path: 'src/a.ts' }, 'call_b'), { args: { path: 'src/a.ts' } }),
    ).resolves.toBeUndefined()
  })

  test('the notice provider does not push sibling edits into team-activity', async () => {
    const { deps } = createDeps()
    const beforeHook = createTeamToolBeforeHook(deps)
    const afterHook = createTeamToolAfterHook(deps)
    await beforeHook(input('edit', A, { path: 'src/a.ts' }), { args: { path: 'src/a.ts' } })
    await afterHook(afterInput('edit', A, { path: 'src/a.ts' }))

    expect(await createTeamNoticeProvider(deps)(B)).toBeNull()

    const board = readTeamBoard({ teamID: ROOT, isLive: () => true })
    expect(board).toContain('Recently edited files (active siblings):')
    expect(board).toContain('src/a.ts (Alice)')
  })

  test('the parent sees notes but not sibling edits', async () => {
    const { deps } = createDeps()
    const beforeHook = createTeamToolBeforeHook(deps)
    const afterHook = createTeamToolAfterHook(deps)
    await beforeHook(input('edit', A, { path: 'src/a.ts' }), { args: { path: 'src/a.ts' } })
    await afterHook(afterInput('edit', A, { path: 'src/a.ts' }))
    const provider = createTeamNoticeProvider(deps)

    expect(await provider(ROOT)).toBeNull()

    postNote(ROOT, A, 'note for the lead')
    const notice = await provider(ROOT)

    expect(notice).toContain('note for the lead')
    expect(notice).not.toContain('Alice: edited')
  })

  test('a child created after a note was posted does not see it, while a sibling created before it does', async () => {
    vi.useFakeTimers()
    vi.setSystemTime(new Date(1000))
    postNote(ROOT, ROOT, 'posted before the late child existed')
    vi.setSystemTime(new Date(2000))

    const { deps } = createDeps({ createdAt: { [A]: 1500, [B]: 500 } })
    const provider = createTeamNoticeProvider(deps)

    expect(await provider(B)).toContain('posted before the late child existed')
    expect(await provider(A)).toBeNull()
  })

  test('the notice provider delivers note updates without querying session status', async () => {
    const { deps, status } = createDeps({
      statusImpl: async () => {
        throw new Error('status boom')
      },
    })
    postNote(ROOT, ROOT, 'update for the team')

    const notice = await createTeamNoticeProvider(deps)(B)

    expect(notice).toContain('update for the team')
    expect(status).not.toHaveBeenCalled()
  })

  test('the stale-read notice replaces the duplicate edit line and clears after read', async () => {
    const { deps } = createDeps()
    const afterHook = createTeamToolAfterHook(deps)
    const beforeHook = createTeamToolBeforeHook(deps)
    const provider = createTeamNoticeProvider(deps)

    await afterHook(afterInput('read', B, { path: 'src/a.ts' }))
    await afterHook(afterInput('edit', A, { path: 'src/a.ts' }))

    const notice = await provider(B)

    expect(notice).toContain('<team-activity>')
    expect(notice).toContain('src/a.ts was edited by Alice since you read it')
    expect(notice).not.toContain('Alice: edited src/a.ts')
    expect(notice?.match(/src\/a\.ts/g)).toHaveLength(1)

    await afterHook(afterInput('read', B, { path: 'src/a.ts' }))
    await expect(
      beforeHook(input('edit', B, { path: 'src/a.ts' }, 'call_b'), { args: { path: 'src/a.ts' } }),
    ).resolves.toBeUndefined()
    expect(await provider(B)).toBeNull()
  })

  test('a solo root session read does not create a team', async () => {
    const { deps } = createDeps()
    const afterHook = createTeamToolAfterHook(deps)

    await afterHook(afterInput('read', ROOT, { path: 'src/a.ts' }))

    expect(hasTeam(ROOT)).toBe(false)
  })

  test('a nested subagent shares the root team and stale-read guard', async () => {
    const C = 'ses_c'
    const { deps } = createDeps({
      extraSessions: [sessionInfo(directory, C, { title: 'Carol', parentID: A })],
    })
    const beforeHook = createTeamToolBeforeHook(deps)
    const afterHook = createTeamToolAfterHook(deps)

    await afterHook(afterInput('read', A, { path: 'src/a.ts' }))
    await beforeHook(
      input('edit', C, { path: 'src/a.ts' }, 'call_c'),
      { args: { path: 'src/a.ts' } },
    )
    await afterHook(afterInput('edit', C, { path: 'src/a.ts' }, 'call_c'))

    await expect(
      beforeHook(input('edit', A, { path: 'src/a.ts' }, 'call_a'), { args: { path: 'src/a.ts' } }),
    ).rejects.toThrow(
      'Refusing to edit src/a.ts: edited by Carol since you last read it',
    )
  })

  test('a child session idle posts a completed entry with its edited files', async () => {
    const { deps } = createDeps()
    const beforeHook = createTeamToolBeforeHook(deps)
    const afterHook = createTeamToolAfterHook(deps)
    await beforeHook(input('edit', A, { path: 'src/a.ts' }, 'call_edit'), { args: { path: 'src/a.ts' } })
    await afterHook(afterInput('edit', A, { path: 'src/a.ts' }, 'call_edit'))

    await createTeamEventHook(deps)({
      event: { type: FORGE_EVENT_TYPES.sessionIdle, properties: { sessionID: A } },
    })

    const board = readTeamBoard({ teamID: ROOT, isLive: () => false, kind: 'completed' })
    expect(board).toContain('Edited src/a.ts')
    expect(board).toContain('(files: src/a.ts)')
  })

  test('a child session idle publishes a completed entry with headline, files, and details', async () => {
    const messages: Record<string, SessionMessage[]> = {
      [A]: [
        {
          info: { role: 'assistant', time: { created: 0 } },
          parts: [{ type: 'text', text: 'Implemented the change.\nExtra detail line.' }],
        },
      ],
    }
    const { deps } = createDeps({ messages })
    const beforeHook = createTeamToolBeforeHook(deps)
    const afterHook = createTeamToolAfterHook(deps)
    await beforeHook(input('edit', A, { path: 'src/a.ts' }), { args: { path: 'src/a.ts' } })
    await afterHook(afterInput('edit', A, { path: 'src/a.ts' }))

    const eventHook = createTeamEventHook(deps)
    await eventHook({ event: { type: FORGE_EVENT_TYPES.sessionIdle, properties: { sessionID: A } } })

    const board = readTeamBoard({ teamID: ROOT, isLive: () => false, kind: 'completed', includeDetails: true })
    expect(board).toContain('Implemented the change.')
    expect(board).toContain('(files: src/a.ts)')
    expect(board).not.toContain('(edited:')
    expect(board).toContain('Extra detail line.')

    messages[A] = [
      {
        info: { role: 'assistant', time: { created: 0 } },
        parts: [{ type: 'text', text: 'Second report.' }],
      },
    ]
    await eventHook({ event: { type: FORGE_EVENT_TYPES.sessionIdle, properties: { sessionID: A } } })

    const updated = readTeamBoard({ teamID: ROOT, isLive: () => false, kind: 'completed', includeDetails: true })
    expect(updated).toContain('Second report.')
    expect(updated).not.toContain('Implemented the change.')
  })

  test('a completed entry shows its file path once, not both edited and files', async () => {
    const messages: Record<string, SessionMessage[]> = {
      [A]: [
        {
          info: { role: 'assistant', time: { created: 0 } },
          parts: [{ type: 'text', text: 'Implemented the change.' }],
        },
      ],
    }
    const { deps } = createDeps({ messages })
    const beforeHook = createTeamToolBeforeHook(deps)
    const afterHook = createTeamToolAfterHook(deps)
    await beforeHook(input('edit', A, { path: 'src/a.ts' }), { args: { path: 'src/a.ts' } })
    await afterHook(afterInput('edit', A, { path: 'src/a.ts' }))

    await createTeamEventHook(deps)({
      event: { type: FORGE_EVENT_TYPES.sessionIdle, properties: { sessionID: A } },
    })

    const board = readTeamBoard({ teamID: ROOT, isLive: () => false, kind: 'completed' })

    expect(board).toContain('(files: src/a.ts)')
    expect(board).not.toContain('(edited:')
    expect(board.match(/src\/a\.ts/g)).toHaveLength(1)
  })

  test('a root session idle posts nothing', async () => {
    postNote(ROOT, ROOT, 'seed the team')
    const messages: Record<string, SessionMessage[]> = {
      [ROOT]: [{ info: { role: 'assistant', time: { created: 0 } }, parts: [{ type: 'text', text: 'done' }] }],
    }
    const { deps, messages: fetchMessages } = createDeps({ messages })

    const eventHook = createTeamEventHook(deps)
    await eventHook({ event: { type: FORGE_EVENT_TYPES.sessionIdle, properties: { sessionID: ROOT } } })

    expect(fetchMessages).not.toHaveBeenCalled()
    expect(readTeamBoard({ teamID: ROOT, isLive: () => false, kind: 'completed' })).toContain(
      'No matching team board entries',
    )
  })

  test('a child idle with no text and no edits posts nothing', async () => {
    postNote(ROOT, ROOT, 'seed the team')
    const { deps } = createDeps({ messages: { [A]: [] } })
    const eventHook = createTeamEventHook(deps)

    await eventHook({ event: { type: FORGE_EVENT_TYPES.sessionIdle, properties: { sessionID: A } } })

    expect(readTeamBoard({ teamID: ROOT, isLive: () => false, kind: 'completed' })).toContain(
      'No matching team board entries',
    )
  })

  test('a child idle with no team does not fetch messages or create a team', async () => {
    const { deps, messages } = createDeps()
    const eventHook = createTeamEventHook(deps)

    await eventHook({ event: { type: FORGE_EVENT_TYPES.sessionIdle, properties: { sessionID: A } } })

    expect(messages).not.toHaveBeenCalled()
    expect(hasTeam(ROOT)).toBe(false)
  })

  test('session.deleted forgets the session team state', async () => {
    const { deps } = createDeps()

    const eventHook = createTeamEventHook(deps)
    markTeamContextSeeded(A)
    await eventHook({ event: { type: FORGE_EVENT_TYPES.sessionDeleted, properties: { sessionID: A } } })

    expect(hasTeamContextSeeded(A)).toBe(false)
  })

  test('a child session gets one startup team-context entry and the cursor advances', async () => {
    const { deps, status } = createDeps({
      statusImpl: async () => {
        throw new Error('status boom')
      },
    })
    const beforeHook = createTeamToolBeforeHook(deps)
    const afterHook = createTeamToolAfterHook(deps)
    await beforeHook(input('edit', A, { path: 'src/a.ts' }), { args: { path: 'src/a.ts' } })
    await afterHook(afterInput('edit', A, { path: 'src/a.ts' }))
    postNote(ROOT, A, 'shared finding')
    expect(hasUnseenTeamEvents(ROOT, B)).toBe(true)

    const puts: Array<{ sessionID: string; key: string; value: string }> = []
    const entries = {
      list: async () => [] as Array<{ key: string; value: unknown }>,
      put: async (value: { sessionID: string; key: string; value: string }) => {
        puts.push(value)
      },
    }
    const sync = createTeamInstructionsSync(deps)

    await sync(B, entries)

    expect(puts).toHaveLength(1)
    expect(puts[0]!.key).toBe(TEAM_INSTRUCTION_KEY)
    expect(puts[0]!.value).toContain('<team-context>')
    expect(puts[0]!.value).not.toContain('Files edited by active siblings:')
    expect(puts[0]!.value).not.toContain('- Alice: edited src/a.ts')
    expect(puts[0]!.value).toContain('shared finding')
    expect(hasUnseenTeamEvents(ROOT, B)).toBe(false)
    expect(status).not.toHaveBeenCalled()

    await sync(B, entries)

    expect(puts).toHaveLength(1)
  })

  test('a root session writes no team-context entry and marks itself seeded', async () => {
    const { deps } = createDeps()
    const puts: Array<{ sessionID: string; key: string; value: string }> = []
    const entries = {
      list: async () => [] as Array<{ key: string; value: unknown }>,
      put: async (value: { sessionID: string; key: string; value: string }) => {
        puts.push(value)
      },
    }
    const sync = createTeamInstructionsSync(deps)

    await sync(ROOT, entries)

    expect(puts).toHaveLength(0)
    expect(hasTeamContextSeeded(ROOT)).toBe(true)
  })

  test('a pre-existing forge-team entry is not overwritten', async () => {
    const { deps } = createDeps()
    const puts: Array<{ sessionID: string; key: string; value: string }> = []
    const entries = {
      list: async () => [{ key: TEAM_INSTRUCTION_KEY, value: 'existing' }],
      put: async (value: { sessionID: string; key: string; value: string }) => {
        puts.push(value)
      },
    }
    const sync = createTeamInstructionsSync(deps)

    await sync(B, entries)

    expect(puts).toHaveLength(0)
    expect(hasTeamContextSeeded(B)).toBe(true)
  })

  test('a root session read before a child edit produces no stale-read notice for root', async () => {
    const { deps } = createDeps()
    const beforeHook = createTeamToolBeforeHook(deps)
    const afterHook = createTeamToolAfterHook(deps)
    postNote(ROOT, ROOT, 'seed the team')

    await beforeHook(
      input('read', ROOT, { path: 'src/a.ts' }, 'read_root'),
      { args: { path: 'src/a.ts' } },
    )
    await afterHook(afterInput('read', ROOT, { path: 'src/a.ts' }, 'read_root'))
    await beforeHook(
      input('edit', A, { path: 'src/a.ts' }, 'edit_a'),
      { args: { path: 'src/a.ts' } },
    )
    await afterHook(afterInput('edit', A, { path: 'src/a.ts' }, 'edit_a'))

    expect(await createTeamNoticeProvider(deps)(ROOT)).toBeNull()
    await expect(
      beforeHook(
        input('edit', ROOT, { path: 'src/a.ts' }, 'edit_root'),
        { args: { path: 'src/a.ts' } },
      ),
    ).resolves.toBeUndefined()
  })

  test('files outside the workspace are ignored while files inside are tracked', async () => {
    const outsideDir = mkdtempSync(join(tmpdir(), 'forge-team-outside-'))
    try {
      const { deps } = createDeps()
      const beforeHook = createTeamToolBeforeHook(deps)
      const afterHook = createTeamToolAfterHook(deps)
      const outsideFile = join(outsideDir, 'outside.ts')

      await afterHook(afterInput('read', B, { path: outsideFile }, 'read_b_out'))
      await afterHook(afterInput('read', B, { path: '../outside.ts' }, 'read_b_rel'))
      await beforeHook(
        input('edit', A, { path: outsideFile }, 'edit_a_out'),
        { args: { path: outsideFile } },
      )
      await afterHook(afterInput('edit', A, { path: outsideFile }, 'edit_a_out'))
      await beforeHook(
        input('edit', A, { path: '../outside.ts' }, 'edit_a_rel'),
        { args: { path: '../outside.ts' } },
      )
      await afterHook(afterInput('edit', A, { path: '../outside.ts' }, 'edit_a_rel'))

      await expect(
        beforeHook(
          input('edit', B, { path: outsideFile }, 'edit_b_out'),
          { args: { path: outsideFile } },
        ),
      ).resolves.toBeUndefined()
      await expect(
        beforeHook(
          input('edit', B, { path: '../outside.ts' }, 'edit_b_rel'),
          { args: { path: '../outside.ts' } },
        ),
      ).resolves.toBeUndefined()
      expect(readTeamBoard({ teamID: ROOT, isLive: () => true })).not.toContain('outside.ts')
      expect(await createTeamNoticeProvider(deps)(B)).toBeNull()

      await beforeHook(
        input('edit', A, { path: 'src/a.ts' }, 'edit_a_in'),
        { args: { path: 'src/a.ts' } },
      )
      await afterHook(afterInput('edit', A, { path: 'src/a.ts' }, 'edit_a_in'))
      expect(readTeamBoard({ teamID: ROOT, isLive: () => true })).toContain('src/a.ts')

      await createTeamEventHook(deps)({
        event: { type: FORGE_EVENT_TYPES.sessionIdle, properties: { sessionID: A } },
      })
      const board = readTeamBoard({ teamID: ROOT, isLive: () => false, kind: 'completed' })
      expect(board).toContain('src/a.ts')
      expect(board).not.toContain('outside.ts')
    } finally {
      rmSync(outsideDir, { recursive: true, force: true })
    }
  })

  test('extractCompletedHeadline picks substantive lines over boilerplate headings', () => {
    const files = ['src/a.ts']
    expect(
      extractCompletedHeadline(
        'Files changed:\n- src/a.ts\n\nBehavior implemented:\nUpdated the parser.',
        files,
      ),
    ).toBe('Updated the parser.')
    expect(
      extractCompletedHeadline(
        '**Files changed**\n- src/a.ts\n\n**Behavior implemented**\nFixed the hook.',
        files,
      ),
    ).toBe('Fixed the hook.')
    expect(
      extractCompletedHeadline('Implemented:\n\n- Added the workspace filter', files),
    ).toBe('Added the workspace filter')
    expect(
      extractCompletedHeadline('Done.\n\n- **Changed:** removed the spam line', files),
    ).toBe('Changed: removed the spam line')
    expect(
      extractCompletedHeadline('Follow-up complete.\n\nFix: corrected the headline', files),
    ).toBe('Fix: corrected the headline')
    expect(
      extractCompletedHeadline(
        'Files changed:\n- src/a.ts\n\nBehavior implemented:',
        files,
      ),
    ).toBe('Edited src/a.ts')
    expect(extractCompletedHeadline('Files changed:\n\nValidation:\n', [])).toBe('Completed')
  })

  test('the idle event hook posts the smart completed headline', async () => {
    const messages: Record<string, SessionMessage[]> = {
      [A]: [
        {
          info: { role: 'assistant', time: { created: 0 } },
          parts: [
            {
              type: 'text',
              text: 'Files changed:\n- src/a.ts\n\nBehavior implemented:\nAdded workspace filtering.',
            },
          ],
        },
      ],
    }
    const { deps } = createDeps({ messages })
    const beforeHook = createTeamToolBeforeHook(deps)
    const afterHook = createTeamToolAfterHook(deps)
    await beforeHook(input('edit', A, { path: 'src/a.ts' }), { args: { path: 'src/a.ts' } })
    await afterHook(afterInput('edit', A, { path: 'src/a.ts' }))

    await createTeamEventHook(deps)({
      event: { type: FORGE_EVENT_TYPES.sessionIdle, properties: { sessionID: A } },
    })

    const board = readTeamBoard({ teamID: ROOT, isLive: () => false, kind: 'completed' })
    expect(board).toContain('Added workspace filtering.')
    expect(board).not.toContain('Files changed:')
  })
})
