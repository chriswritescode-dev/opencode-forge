import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'fs'
import { tmpdir } from 'os'
import { dirname, join } from 'path'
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
  releaseSessionReservations,
  resetTeamBoard,
} from '../../src/services/team-board'
import { processShared } from '../../src/utils/process-shared'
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
    readSnapshot?: (filePath: string) => Promise<string | undefined>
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
    const deps = {
      client,
      logger,
      getSessionDirectory,
      ...(options.readSnapshot !== undefined ? { readSnapshot: options.readSnapshot } : {}),
    }
    return { deps, get, status, messages, logger }
  }

  function input(
    tool: string,
    sessionID: string,
    args: ToolArgs,
    callID = 'call_1',
    messageID?: string,
  ) {
    return messageID === undefined
      ? { tool, sessionID, callID }
      : { tool, sessionID, callID, messageID }
  }

  function afterInput(tool: string, sessionID: string, args: ToolArgs, callID = 'call_1') {
    return { tool, sessionID, callID, args }
  }

  function writeWorkspaceFile(rel: string, content: string | Buffer) {
    const full = join(directory, rel)
    mkdirSync(dirname(full), { recursive: true })
    writeFileSync(full, content)
  }

  function createReadSnapshotSpy() {
    return vi.fn(async (filePath: string) => {
      try {
        return readFileSync(filePath, 'utf8')
      } catch {
        return undefined
      }
    })
  }

  function boardStore() {
    return processShared('team-board.v8', () => {
      throw new Error('team board store missing')
    })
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

  test('a root edit concurrent with a child first read before any team exists never seeds post-edit baseline bytes', async () => {
    let snapshotCalls = 0
    let runRootEdit: (() => Promise<void>) | null = null
    const readSnapshot = vi.fn(async (filePath: string) => {
      snapshotCalls += 1
      if (snapshotCalls === 1 && runRootEdit !== null) {
        await runRootEdit()
      }
      try {
        return readFileSync(filePath, 'utf8')
      } catch {
        return undefined
      }
    })
    const { deps } = createDeps({ readSnapshot })
    const beforeHook = createTeamToolBeforeHook(deps)
    const afterHook = createTeamToolAfterHook(deps)
    writeWorkspaceFile('src/a.ts', 'one\ntwo\n')

    runRootEdit = async () => {
      await beforeHook(input('edit', ROOT, { path: 'src/a.ts' }, 'edit_root'), {
        args: { path: 'src/a.ts' },
      })
      writeWorkspaceFile('src/a.ts', 'one\nROOT\n')
      await afterHook(afterInput('edit', ROOT, { path: 'src/a.ts' }, 'edit_root'))
    }

    await beforeHook(input('read', B, { path: 'src/a.ts' }, 'read_b'), {
      args: { path: 'src/a.ts' },
    })
    await afterHook(afterInput('read', B, { path: 'src/a.ts' }, 'read_b'))

    const team = boardStore().teams.get(ROOT)!
    const key = [...(team.reads.get(B)?.keys() ?? [])][0]
    expect(key).toBeDefined()
    expect(team.baselineSnapshots.get(key!)).toBeUndefined()
    expect(team.fileHistory.get(key!)?.rev).toBe(1)
    expect(team.fileHistory.get(key!)?.snapshots.size).toBe(0)
    expect(readSnapshot).toHaveBeenCalledTimes(1)

    resetTeamBoard()
    writeWorkspaceFile('src/a.ts', 'one\nsolo\n')
    await beforeHook(input('edit', ROOT, { path: 'src/a.ts' }, 'edit_root_solo'), {
      args: { path: 'src/a.ts' },
    })
    writeWorkspaceFile('src/a.ts', 'one\nSOLO\n')
    await afterHook(afterInput('edit', ROOT, { path: 'src/a.ts' }, 'edit_root_solo'))

    expect(hasTeam(ROOT)).toBe(false)
    expect(readSnapshot).toHaveBeenCalledTimes(1)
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
      'Refusing to edit src/a.ts: edited by Alice since you last read it. Re-read the file (or the section you are editing) and retry — the file is not locked. It is briefly reserved for you for 15s.',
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
    releaseSessionReservations(ROOT, B)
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
    expect(puts[0]?.key).toBe(TEAM_INSTRUCTION_KEY)
    expect(puts[0]?.value).toContain('<team-context>')
    expect(puts[0]?.value).not.toContain('Files edited by active siblings:')
    expect(puts[0]?.value).not.toContain('- Alice: edited src/a.ts')
    expect(puts[0]?.value).toContain('shared finding')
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

  test('a stale write refusal includes the exact sibling diff and a retry succeeds without re-reading', async () => {
    const { deps } = createDeps()
    const beforeHook = createTeamToolBeforeHook(deps)
    const afterHook = createTeamToolAfterHook(deps)
    writeWorkspaceFile('src/a.ts', 'one\ntwo\nthree\n')

    await afterHook(afterInput('read', A, { path: 'src/a.ts' }, 'read_a'))
    await beforeHook(input('edit', B, { path: 'src/a.ts' }, 'edit_b'), { args: { path: 'src/a.ts' } })
    writeWorkspaceFile('src/a.ts', 'one\ntwo changed\nthree\n')
    await afterHook(afterInput('edit', B, { path: 'src/a.ts' }, 'edit_b'))

    let message = ''
    try {
      await beforeHook(
        input('edit', A, { path: 'src/a.ts' }, 'edit_a'),
        { args: { path: 'src/a.ts' } },
      )
    } catch (err) {
      message = err instanceof Error ? err.message : String(err)
    }
    const expectedDiff = [
      '--- a/src/a.ts',
      '+++ b/src/a.ts',
      '@@ -1,3 +1,3 @@',
      ' one',
      '-two',
      '+two changed',
      ' three',
    ].join('\n')
    expect(message).toContain('Refusing to edit src/a.ts: edited by Bob since you last read it.')
    expect(message).toContain(`\`\`\`diff\n${expectedDiff}\n\`\`\``)
    expect(message).toContain(
      'Adjust your edit from the diff above and retry directly — no full re-read needed.',
    )
    expect(message).toContain('It is briefly reserved for you for 15s.')

    await expect(
      beforeHook(
        input('edit', A, { path: 'src/a.ts' }, 'edit_a_retry'),
        { args: { path: 'src/a.ts' } },
      ),
    ).resolves.toBeUndefined()
    writeWorkspaceFile('src/a.ts', 'one\ntwo changed by A\nthree\n')
    await afterHook(afterInput('edit', A, { path: 'src/a.ts' }, 'edit_a_retry'))
  })

  test('a post-rejection reservation blocks a sibling retry until the holder session goes idle', async () => {
    const { deps } = createDeps()
    const beforeHook = createTeamToolBeforeHook(deps)
    const afterHook = createTeamToolAfterHook(deps)
    writeWorkspaceFile('src/a.ts', 'one\ntwo\n')

    await afterHook(afterInput('read', A, { path: 'src/a.ts' }, 'read_a'))
    await beforeHook(input('edit', B, { path: 'src/a.ts' }, 'edit_b'), { args: { path: 'src/a.ts' } })
    writeWorkspaceFile('src/a.ts', 'one\nTWO\n')
    await afterHook(afterInput('edit', B, { path: 'src/a.ts' }, 'edit_b'))

    await expect(
      beforeHook(input('edit', A, { path: 'src/a.ts' }, 'edit_a'), { args: { path: 'src/a.ts' } }),
    ).rejects.toThrow('Refusing to edit src/a.ts: edited by Bob')
    await expect(
      beforeHook(
        input('edit', B, { path: 'src/a.ts' }, 'edit_b_retry'),
        { args: { path: 'src/a.ts' } },
      ),
    ).rejects.toThrow(
      /Refusing to edit src\/a\.ts: briefly reserved by Alice \(\d+s left\) while retrying after a conflict/,
    )

    await createTeamEventHook(deps)({
      event: { type: FORGE_EVENT_TYPES.sessionIdle, properties: { sessionID: A } },
    })

    await expect(
      beforeHook(
        input('edit', B, { path: 'src/a.ts' }, 'edit_b_retry2'),
        { args: { path: 'src/a.ts' } },
      ),
    ).resolves.toBeUndefined()
  })

  test('a binary file degrades without a diff while still getting a reservation', async () => {
    const { deps } = createDeps()
    const beforeHook = createTeamToolBeforeHook(deps)
    const afterHook = createTeamToolAfterHook(deps)
    writeWorkspaceFile('src/a.ts', Buffer.from([0x61, 0x00, 0x62]))

    await afterHook(afterInput('read', A, { path: 'src/a.ts' }, 'read_a'))
    await beforeHook(input('edit', B, { path: 'src/a.ts' }, 'edit_b'), { args: { path: 'src/a.ts' } })
    writeWorkspaceFile('src/a.ts', Buffer.from([0x61, 0x00, 0x63]))
    await afterHook(afterInput('edit', B, { path: 'src/a.ts' }, 'edit_b'))

    let message = ''
    try {
      await beforeHook(
        input('edit', A, { path: 'src/a.ts' }, 'edit_a'),
        { args: { path: 'src/a.ts' } },
      )
    } catch (err) {
      message = err instanceof Error ? err.message : String(err)
    }
    expect(message).toContain('Refusing to edit src/a.ts: edited by Bob since you last read it.')
    expect(message).not.toContain('```diff')
    expect(message).toContain('It is briefly reserved for you for 15s.')
  })

  test('uncontended edits perform zero snapshot reads after the initial read', async () => {
    const readSnapshot = createReadSnapshotSpy()
    const { deps } = createDeps({ readSnapshot })
    const beforeHook = createTeamToolBeforeHook(deps)
    const afterHook = createTeamToolAfterHook(deps)
    writeWorkspaceFile('src/a.ts', 'a0\n')
    writeWorkspaceFile('src/b.ts', 'b0\n')

    await beforeHook(input('read', A, { path: 'src/a.ts' }, 'read_a'), {
      args: { path: 'src/a.ts' },
    })
    await afterHook(afterInput('read', A, { path: 'src/a.ts' }, 'read_a'))
    expect(readSnapshot).toHaveBeenCalledTimes(1)

    for (let index = 0; index < 5; index += 1) {
      const callID = `edit_a_${index}`
      await beforeHook(input('edit', A, { path: 'src/a.ts' }, callID), {
        args: { path: 'src/a.ts' },
      })
      writeWorkspaceFile('src/a.ts', `a${index + 1}\n`)
      await afterHook(afterInput('edit', A, { path: 'src/a.ts' }, callID))
    }
    expect(readSnapshot).toHaveBeenCalledTimes(1)

    await beforeHook(input('read', B, { path: 'src/b.ts' }, 'read_b'), {
      args: { path: 'src/b.ts' },
    })
    await afterHook(afterInput('read', B, { path: 'src/b.ts' }, 'read_b'))
    expect(readSnapshot).toHaveBeenCalledTimes(2)

    for (let index = 0; index < 3; index += 1) {
      const callID = `edit_b_${index}`
      await beforeHook(input('edit', B, { path: 'src/b.ts' }, callID), {
        args: { path: 'src/b.ts' },
      })
      writeWorkspaceFile('src/b.ts', `b${index + 1}\n`)
      await afterHook(afterInput('edit', B, { path: 'src/b.ts' }, callID))
    }
    expect(readSnapshot).toHaveBeenCalledTimes(2)
  })

  test('stale conflicts read disk lazily once and cache the conflict snapshot for retries', async () => {
    const readSnapshot = createReadSnapshotSpy()
    const { deps } = createDeps({ readSnapshot })
    const beforeHook = createTeamToolBeforeHook(deps)
    const afterHook = createTeamToolAfterHook(deps)
    writeWorkspaceFile('shared.ts', 'one\ntwo\nthree\n')

    await beforeHook(input('read', A, { path: 'shared.ts' }, 'read_a'), {
      args: { path: 'shared.ts' },
    })
    await afterHook(afterInput('read', A, { path: 'shared.ts' }, 'read_a'))
    await beforeHook(input('read', B, { path: 'shared.ts' }, 'read_b'), {
      args: { path: 'shared.ts' },
    })
    await afterHook(afterInput('read', B, { path: 'shared.ts' }, 'read_b'))
    expect(readSnapshot).toHaveBeenCalledTimes(1)

    await beforeHook(input('edit', B, { path: 'shared.ts' }, 'edit_b'), {
      args: { path: 'shared.ts' },
    })
    writeWorkspaceFile('shared.ts', 'one\ntwo changed by B\nthree\n')
    await afterHook(afterInput('edit', B, { path: 'shared.ts' }, 'edit_b'))
    expect(readSnapshot).toHaveBeenCalledTimes(1)

    let firstMessage = ''
    try {
      await beforeHook(input('edit', A, { path: 'shared.ts' }, 'edit_a'), {
        args: { path: 'shared.ts' },
      })
    } catch (err) {
      firstMessage = err instanceof Error ? err.message : String(err)
    }
    const firstDiff = [
      '--- a/shared.ts',
      '+++ b/shared.ts',
      '@@ -1,3 +1,3 @@',
      ' one',
      '-two',
      '+two changed by B',
      ' three',
    ].join('\n')
    expect(firstMessage).toContain('Refusing to edit shared.ts: edited by Bob since you last read it.')
    expect(firstMessage).toContain(`\`\`\`diff\n${firstDiff}\n\`\`\``)
    expect(firstMessage).toContain(
      'Adjust your edit from the diff above and retry directly — no full re-read needed.',
    )
    expect(firstMessage).toContain('It is briefly reserved for you for 15s.')
    expect(readSnapshot).toHaveBeenCalledTimes(2)

    await expect(
      beforeHook(input('edit', A, { path: 'shared.ts' }, 'edit_a_retry'), {
        args: { path: 'shared.ts' },
      }),
    ).resolves.toBeUndefined()
    expect(readSnapshot).toHaveBeenCalledTimes(2)
    writeWorkspaceFile('shared.ts', 'one\ntwo changed by A\nthree\n')
    await afterHook(afterInput('edit', A, { path: 'shared.ts' }, 'edit_a_retry'))
    expect(readSnapshot).toHaveBeenCalledTimes(2)

    let secondMessage = ''
    try {
      await beforeHook(input('edit', B, { path: 'shared.ts' }, 'edit_b_stale'), {
        args: { path: 'shared.ts' },
      })
    } catch (err) {
      secondMessage = err instanceof Error ? err.message : String(err)
    }
    const secondDiff = [
      '--- a/shared.ts',
      '+++ b/shared.ts',
      '@@ -1,3 +1,3 @@',
      ' one',
      '-two changed by B',
      '+two changed by A',
      ' three',
    ].join('\n')
    expect(secondMessage).toContain(
      'Refusing to edit shared.ts: edited by Alice since you last read it.',
    )
    expect(secondMessage).toContain(`\`\`\`diff\n${secondDiff}\n\`\`\``)
    expect(readSnapshot).toHaveBeenCalledTimes(3)
  })

  test('an orchestrator edit captures the pre-edit snapshot for a child that just edited', async () => {
    const readSnapshot = createReadSnapshotSpy()
    const { deps } = createDeps({ readSnapshot })
    const beforeHook = createTeamToolBeforeHook(deps)
    const afterHook = createTeamToolAfterHook(deps)
    writeWorkspaceFile('x.ts', 'one\ntwo\n')

    await beforeHook(input('edit', A, { path: 'x.ts' }, 'edit_a'), { args: { path: 'x.ts' } })
    writeWorkspaceFile('x.ts', 'one\nby A\n')
    await afterHook(afterInput('edit', A, { path: 'x.ts' }, 'edit_a'))
    expect(readSnapshot).toHaveBeenCalledTimes(0)

    await beforeHook(input('edit', ROOT, { path: 'x.ts' }, 'edit_root'), {
      args: { path: 'x.ts' },
    })
    expect(readSnapshot).toHaveBeenCalledTimes(1)
    writeWorkspaceFile('x.ts', 'one\nby root\n')
    await afterHook(afterInput('edit', ROOT, { path: 'x.ts' }, 'edit_root'))
    expect(readSnapshot).toHaveBeenCalledTimes(1)

    let message = ''
    try {
      await beforeHook(input('edit', A, { path: 'x.ts' }, 'edit_a_stale'), {
        args: { path: 'x.ts' },
      })
    } catch (err) {
      message = err instanceof Error ? err.message : String(err)
    }
    const expectedDiff = [
      '--- a/x.ts',
      '+++ b/x.ts',
      '@@ -1,2 +1,2 @@',
      ' one',
      '-by A',
      '+by root',
    ].join('\n')
    expect(message).toContain('Refusing to edit x.ts: edited by orchestrator since you last read it.')
    expect(message).toContain(`\`\`\`diff\n${expectedDiff}\n\`\`\``)
    expect(readSnapshot).toHaveBeenCalledTimes(2)
  })

  test('a conflict against an already cached revision performs zero extra snapshot reads', async () => {
    const C = 'ses_c'
    const readSnapshot = createReadSnapshotSpy()
    const { deps } = createDeps({
      readSnapshot,
      extraSessions: [sessionInfo(directory, C, { title: 'Carol', parentID: ROOT })],
    })
    const beforeHook = createTeamToolBeforeHook(deps)
    const afterHook = createTeamToolAfterHook(deps)
    writeWorkspaceFile('shared.ts', 'one\ntwo\nthree\n')

    await beforeHook(input('read', A, { path: 'shared.ts' }, 'read_a'), {
      args: { path: 'shared.ts' },
    })
    await afterHook(afterInput('read', A, { path: 'shared.ts' }, 'read_a'))
    await beforeHook(input('read', B, { path: 'shared.ts' }, 'read_b'), {
      args: { path: 'shared.ts' },
    })
    await afterHook(afterInput('read', B, { path: 'shared.ts' }, 'read_b'))
    await beforeHook(input('read', C, { path: 'shared.ts' }, 'read_c'), {
      args: { path: 'shared.ts' },
    })
    await afterHook(afterInput('read', C, { path: 'shared.ts' }, 'read_c'))
    expect(readSnapshot).toHaveBeenCalledTimes(1)

    await beforeHook(input('edit', B, { path: 'shared.ts' }, 'edit_b'), {
      args: { path: 'shared.ts' },
    })
    writeWorkspaceFile('shared.ts', 'one\ntwo changed by B\nthree\n')
    await afterHook(afterInput('edit', B, { path: 'shared.ts' }, 'edit_b'))
    expect(readSnapshot).toHaveBeenCalledTimes(1)

    await expect(
      beforeHook(input('edit', A, { path: 'shared.ts' }, 'edit_a'), {
        args: { path: 'shared.ts' },
      }),
    ).rejects.toThrow('Refusing to edit shared.ts: edited by Bob')
    expect(readSnapshot).toHaveBeenCalledTimes(2)
    releaseSessionReservations(ROOT, A)

    let message = ''
    try {
      await beforeHook(input('edit', C, { path: 'shared.ts' }, 'edit_c'), {
        args: { path: 'shared.ts' },
      })
    } catch (err) {
      message = err instanceof Error ? err.message : String(err)
    }
    const expectedDiff = [
      '--- a/shared.ts',
      '+++ b/shared.ts',
      '@@ -1,3 +1,3 @@',
      ' one',
      '-two',
      '+two changed by B',
      ' three',
    ].join('\n')
    expect(message).toContain('Refusing to edit shared.ts: edited by Bob since you last read it.')
    expect(message).toContain(`\`\`\`diff\n${expectedDiff}\n\`\`\``)
    expect(readSnapshot).toHaveBeenCalledTimes(2)
  })

  test('a revision bump during a stale-diff snapshot read does not corrupt the new snapshot', async () => {
    let snapshotCalls = 0
    let runSiblingEdit: (() => Promise<void>) | null = null
    const readSnapshot = vi.fn(async (filePath: string) => {
      snapshotCalls += 1
      if (snapshotCalls === 2 && runSiblingEdit !== null) {
        await runSiblingEdit()
        return 'one\ntwo changed by B\nthree\n'
      }
      try {
        return readFileSync(filePath, 'utf8')
      } catch {
        return undefined
      }
    })
    const { deps } = createDeps({ readSnapshot })
    const beforeHook = createTeamToolBeforeHook(deps)
    const afterHook = createTeamToolAfterHook(deps)
    runSiblingEdit = async () => {
      await beforeHook(input('edit', B, { path: 'shared.ts' }, 'edit_b2'), {
        args: { path: 'shared.ts' },
      })
      writeWorkspaceFile('shared.ts', 'one\ntwo changed twice\nthree\n')
      await afterHook(afterInput('edit', B, { path: 'shared.ts' }, 'edit_b2'))
    }
    writeWorkspaceFile('shared.ts', 'one\ntwo\nthree\n')

    await beforeHook(input('read', A, { path: 'shared.ts' }, 'read_a'), {
      args: { path: 'shared.ts' },
    })
    await afterHook(afterInput('read', A, { path: 'shared.ts' }, 'read_a'))
    expect(readSnapshot).toHaveBeenCalledTimes(1)

    await beforeHook(input('edit', B, { path: 'shared.ts' }, 'edit_b'), {
      args: { path: 'shared.ts' },
    })
    writeWorkspaceFile('shared.ts', 'one\ntwo changed by B\nthree\n')
    await afterHook(afterInput('edit', B, { path: 'shared.ts' }, 'edit_b'))
    expect(readSnapshot).toHaveBeenCalledTimes(1)

    let message = ''
    try {
      await beforeHook(input('edit', A, { path: 'shared.ts' }, 'edit_a'), {
        args: { path: 'shared.ts' },
      })
    } catch (err) {
      message = err instanceof Error ? err.message : String(err)
    }
    expect(message).toContain('Refusing to edit shared.ts: edited by Bob since you last read it.')
    expect(message).not.toContain('```diff')
    expect(message).toContain('It is briefly reserved for you for 15s.')
    expect(readSnapshot).toHaveBeenCalledTimes(2)

    const team = boardStore().teams.get(ROOT)!
    const key = [...(team.reads.get(A)?.keys() ?? [])][0]
    expect(key).toBeDefined()
    const history = team.fileHistory.get(key!)!
    expect(history.rev).toBe(2)
    expect(history.snapshots.get(2)).toBeUndefined()
    expect(history.snapshots.get(1)).toBeUndefined()
    expect(team.reads.get(A)?.get(key!)?.readRev).toBe(0)
  })

  test('parallel edits from the same session all reject stale reads within one messageID', async () => {
    const { deps } = createDeps()
    const beforeHook = createTeamToolBeforeHook(deps)
    const afterHook = createTeamToolAfterHook(deps)
    writeWorkspaceFile('src/a.ts', 'one\ntwo\nthree\n')

    await beforeHook(input('read', A, { path: 'src/a.ts' }, 'read_a'), {
      args: { path: 'src/a.ts' },
    })
    await afterHook(afterInput('read', A, { path: 'src/a.ts' }, 'read_a'))
    await beforeHook(input('edit', B, { path: 'src/a.ts' }, 'edit_b'), {
      args: { path: 'src/a.ts' },
    })
    writeWorkspaceFile('src/a.ts', 'one\ntwo changed by B\nthree\n')
    await afterHook(afterInput('edit', B, { path: 'src/a.ts' }, 'edit_b'))

    const sameTurn = await Promise.allSettled([
      beforeHook(input('edit', A, { path: 'src/a.ts' }, 'edit_a_1', 'msg_same'), {
        args: { path: 'src/a.ts' },
      }),
      beforeHook(input('edit', A, { path: 'src/a.ts' }, 'edit_a_2', 'msg_same'), {
        args: { path: 'src/a.ts' },
      }),
    ])
    expect(sameTurn.map((result) => result.status)).toEqual(['rejected', 'rejected'])
    for (const result of sameTurn) {
      if (result.status === 'rejected') {
        expect(String(result.reason)).toContain(
          'Refusing to edit src/a.ts: edited by Bob since you last read it.',
        )
      }
    }

    await expect(
      beforeHook(input('edit', A, { path: 'src/a.ts' }, 'edit_a_retry', 'msg_next'), {
        args: { path: 'src/a.ts' },
      }),
    ).resolves.toBeUndefined()
    writeWorkspaceFile('src/a.ts', 'one\ntwo changed by A\nthree\n')
    await afterHook(afterInput('edit', A, { path: 'src/a.ts' }, 'edit_a_retry'))
  })

  test('parallel edits with no messageID both reject a stale read', async () => {
    const { deps } = createDeps()
    const beforeHook = createTeamToolBeforeHook(deps)
    const afterHook = createTeamToolAfterHook(deps)
    writeWorkspaceFile('src/a.ts', 'one\ntwo\nthree\n')

    await beforeHook(input('read', A, { path: 'src/a.ts' }, 'read_a'), {
      args: { path: 'src/a.ts' },
    })
    await afterHook(afterInput('read', A, { path: 'src/a.ts' }, 'read_a'))
    await beforeHook(input('edit', B, { path: 'src/a.ts' }, 'edit_b'), {
      args: { path: 'src/a.ts' },
    })
    writeWorkspaceFile('src/a.ts', 'one\ntwo changed by B\nthree\n')
    await afterHook(afterInput('edit', B, { path: 'src/a.ts' }, 'edit_b'))

    const results = await Promise.allSettled([
      beforeHook(input('edit', A, { path: 'src/a.ts' }, 'edit_a_1'), {
        args: { path: 'src/a.ts' },
      }),
      beforeHook(input('edit', A, { path: 'src/a.ts' }, 'edit_a_2'), {
        args: { path: 'src/a.ts' },
      }),
    ])
    expect(results.map((result) => result.status)).toEqual(['rejected', 'rejected'])
    for (const result of results) {
      if (result.status === 'rejected') {
        expect(String(result.reason)).toContain(
          'Refusing to edit src/a.ts: edited by Bob since you last read it.',
        )
      }
    }
  })

  test('a concurrent edit during a read does not store post-edit bytes under rev 0', async () => {
    let snapshotCalls = 0
    let runConcurrentEdit: (() => Promise<void>) | null = null
    const readSnapshot = vi.fn(async (filePath: string) => {
      snapshotCalls += 1
      if (snapshotCalls === 1 && runConcurrentEdit !== null) {
        await runConcurrentEdit()
      }
      try {
        return readFileSync(filePath, 'utf8')
      } catch {
        return undefined
      }
    })
    const { deps } = createDeps({ readSnapshot })
    const beforeHook = createTeamToolBeforeHook(deps)
    const afterHook = createTeamToolAfterHook(deps)
    writeWorkspaceFile('src/a.ts', 'one\ntwo\n')

    runConcurrentEdit = async () => {
      await beforeHook(input('edit', A, { path: 'src/a.ts' }, 'edit_a'), {
        args: { path: 'src/a.ts' },
      })
      writeWorkspaceFile('src/a.ts', 'one\nTWO\n')
      await afterHook(afterInput('edit', A, { path: 'src/a.ts' }, 'edit_a'))
    }

    await beforeHook(input('read', B, { path: 'src/a.ts' }, 'read_b'), {
      args: { path: 'src/a.ts' },
    })
    await afterHook(afterInput('read', B, { path: 'src/a.ts' }, 'read_b'))

    const team = boardStore().teams.get(ROOT)!
    const key = [...(team.reads.get(B)?.keys() ?? [])][0]
    expect(key).toBeDefined()
    const history = team.fileHistory.get(key!)!
    expect(history.rev).toBe(1)
    expect(history.snapshots.get(0)).toBeUndefined()
    expect(team.baselineSnapshots.get(key!)).toBeUndefined()
    expect(team.reads.get(B)?.get(key!)?.readRev).toBe(0)
  })
})
