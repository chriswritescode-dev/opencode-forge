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
  releaseFileWriteLocks,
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

async function tick(): Promise<void> {
  await new Promise((resolve) => setTimeout(resolve, 0))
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

  test('a root session edit with a team acquires the lock and never throws a stale-read refusal', async () => {
    const { deps } = createDeps()
    const beforeHook = createTeamToolBeforeHook(deps)
    const afterHook = createTeamToolAfterHook(deps)
    postNote(ROOT, A, 'seed the team')
    await afterHook(afterInput('read', ROOT, { path: 'src/a.ts' }))
    await afterHook(afterInput('edit', A, { path: 'src/a.ts' }))

    await expect(
      beforeHook(input('edit', ROOT, { path: 'src/a.ts' }, 'call_root'), { args: { path: 'src/a.ts' } }),
    ).resolves.toBeUndefined()

    let bSettled = false
    const bEdit = beforeHook(
      input('edit', B, { path: 'src/a.ts' }, 'call_b'),
      { args: { path: 'src/a.ts' } },
    ).then(
      () => {
        bSettled = true
        return null as Error | null
      },
      (err) => {
        bSettled = true
        return err as Error
      },
    )
    await tick()
    expect(bSettled).toBe(false)

    await afterHook(afterInput('edit', ROOT, { path: 'src/a.ts' }, 'call_root'))
    const bError = await bEdit

    expect(bSettled).toBe(true)
    expect(bError?.message).toContain('Refusing to edit src/a.ts')
  })

  test('a non-edit tool is ignored by the before-hook', async () => {
    const { deps, get } = createDeps()
    const hook = createTeamToolBeforeHook(deps)

    await expect(
      hook(input('read', A, { path: 'src/a.ts' }), { args: { path: 'src/a.ts' } }),
    ).resolves.toBeUndefined()

    expect(get).not.toHaveBeenCalled()
  })

  test('concurrent edits serialize per call and stale writes are refused until re-read', async () => {
    const { deps } = createDeps({ statuses: { [A]: { type: 'busy' } } })
    const beforeHook = createTeamToolBeforeHook(deps)
    const afterHook = createTeamToolAfterHook(deps)

    await beforeHook(
      input('edit', A, { path: 'src/a.ts' }, 'call_a'),
      { args: { path: 'src/a.ts' } },
    )

    let bSettled = false
    const bEdit = beforeHook(
      input('edit', B, { path: 'src/a.ts' }, 'call_b'),
      { args: { path: 'src/a.ts' } },
    ).then(
      () => {
        bSettled = true
        return null as Error | null
      },
      (err) => {
        bSettled = true
        return err as Error
      },
    )
    await tick()
    expect(bSettled).toBe(false)

    await afterHook(afterInput('edit', A, { path: 'src/a.ts' }, 'call_a'))
    const bError = await bEdit

    expect(bSettled).toBe(true)
    expect(bError?.message).toContain(
      'Refusing to edit src/a.ts: edited by Alice since you last read it',
    )
    expect(bError?.message).toContain('the file is not locked')

    await afterHook(afterInput('read', B, { path: 'src/a.ts' }, 'read_b'))
    await expect(
      beforeHook(input('edit', B, { path: 'src/a.ts' }, 'call_b'), { args: { path: 'src/a.ts' } }),
    ).resolves.toBeUndefined()
    await afterHook(afterInput('edit', B, { path: 'src/a.ts' }, 'call_b'))
  })

  test('relative and absolute paths resolve to the same file for locks and stale reads', async () => {
    const { deps } = createDeps()
    const beforeHook = createTeamToolBeforeHook(deps)
    const afterHook = createTeamToolAfterHook(deps)
    const absolute = join(directory, 'src/a.ts')

    await afterHook(afterInput('read', B, { path: 'src/a.ts' }))
    await beforeHook(
      input('edit', A, { path: absolute }, 'call_a'),
      { args: { path: absolute } },
    )

    let bSettled = false
    const waiting = beforeHook(
      input('edit', B, { path: 'src/a.ts' }, 'call_b'),
      { args: { path: 'src/a.ts' } },
    ).then(
      () => {
        bSettled = true
        return null as Error | null
      },
      (err) => {
        bSettled = true
        return err as Error
      },
    )
    await tick()
    expect(bSettled).toBe(false)

    await afterHook(afterInput('edit', A, { path: absolute }, 'call_a'))
    const error = await waiting

    expect(error?.message).toContain(
      'Refusing to edit src/a.ts: edited by Alice since you last read it',
    )
  })

  test('multi-file patches lock all targets in sorted order without deadlocking', async () => {
    const { deps } = createDeps()
    const beforeHook = createTeamToolBeforeHook(deps)
    const forwardPatch = [
      '*** Begin Patch',
      '*** Update File: src/b.ts',
      '@@',
      '*** Update File: src/a.ts',
      '*** End Patch',
    ].join('\n')
    const reversePatch = [
      '*** Begin Patch',
      '*** Update File: src/a.ts',
      '@@',
      '*** Update File: src/b.ts',
      '*** End Patch',
    ].join('\n')

    await beforeHook(
      input('patch', B, { patchText: forwardPatch }, 'patch_b'),
      { args: { patchText: forwardPatch } },
    )

    let aSettled = false
    const aPatch = beforeHook(
      input('patch', A, { patchText: reversePatch }, 'patch_a'),
      { args: { patchText: reversePatch } },
    ).then(
      () => {
        aSettled = true
        return null as Error | null
      },
      (err) => {
        aSettled = true
        return err as Error
      },
    )
    await tick()
    expect(aSettled).toBe(false)

    releaseFileWriteLocks('patch_b')
    const aError = await aPatch

    expect(aSettled).toBe(true)
    expect(aError).toBeNull()
    releaseFileWriteLocks('patch_a')
  })

  test('a multi-file patch with a stale file throws and releases all locks without modifying state', async () => {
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
    releaseFileWriteLocks('call_a_a')
  })

  test('a failed write call releases the in-flight lock for a waiting sibling', async () => {
    const { deps } = createDeps()
    const beforeHook = createTeamToolBeforeHook(deps)

    await beforeHook(
      input('edit', A, { path: 'src/a.ts' }, 'call_a'),
      { args: { path: 'src/a.ts' } },
    )

    let bSettled = false
    const bEdit = beforeHook(
      input('edit', B, { path: 'src/a.ts' }, 'call_b'),
      { args: { path: 'src/a.ts' } },
    ).then(
      () => {
        bSettled = true
        return null as Error | null
      },
      (err) => {
        bSettled = true
        return err as Error
      },
    )
    await tick()
    expect(bSettled).toBe(false)

    releaseFileWriteLocks('call_a')
    const bError = await bEdit

    expect(bSettled).toBe(true)
    expect(bError).toBeNull()
    releaseFileWriteLocks('call_b')
  })

  test('the before-hook acquires no lock when the session directory cannot be resolved', async () => {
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
    releaseFileWriteLocks('call_b')
  })

  test('the after-hook releases the write lock even when the session directory cannot be resolved', async () => {
    let current: string | null = directory
    const { deps } = createDeps({ getSessionDirectory: async () => current })
    const beforeHook = createTeamToolBeforeHook(deps)
    const afterHook = createTeamToolAfterHook(deps)

    await beforeHook(
      input('edit', A, { path: 'src/a.ts' }, 'call_a'),
      { args: { path: 'src/a.ts' } },
    )
    current = null
    await afterHook(afterInput('edit', A, { path: 'src/a.ts' }, 'call_a'))

    await expect(
      beforeHook(input('edit', B, { path: 'src/a.ts' }, 'call_b'), { args: { path: 'src/a.ts' } }),
    ).resolves.toBeUndefined()
    releaseFileWriteLocks('call_b')
  })

  test('the notice provider reports a sibling edit once', async () => {
    const { deps } = createDeps()
    const beforeHook = createTeamToolBeforeHook(deps)
    const afterHook = createTeamToolAfterHook(deps)
    await beforeHook(input('edit', A, { path: 'src/a.ts' }), { args: { path: 'src/a.ts' } })
    await afterHook(afterInput('edit', A, { path: 'src/a.ts' }))

    const provider = createTeamNoticeProvider(deps)
    const notice = await provider(B)

    expect(notice).toContain('<team-activity>')
    expect(notice).toContain('Alice: edited src/a.ts')
    expect(await provider(B)).toBeNull()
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

  test('the notice provider delivers updates without querying session status', async () => {
    const { deps, status } = createDeps({
      statusImpl: async () => {
        throw new Error('status boom')
      },
    })
    const beforeHook = createTeamToolBeforeHook(deps)
    const afterHook = createTeamToolAfterHook(deps)
    await beforeHook(input('edit', A, { path: 'src/a.ts' }), { args: { path: 'src/a.ts' } })
    await afterHook(afterInput('edit', A, { path: 'src/a.ts' }))

    const notice = await createTeamNoticeProvider(deps)(B)

    expect(notice).toContain('Alice: edited src/a.ts')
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
    releaseFileWriteLocks('call_b')
    expect(await provider(B)).toBeNull()
  })

  test('a solo root session read does not create a team', async () => {
    const { deps } = createDeps()
    const afterHook = createTeamToolAfterHook(deps)

    await afterHook(afterInput('read', ROOT, { path: 'src/a.ts' }))

    expect(hasTeam(ROOT)).toBe(false)
  })

  test('a nested subagent shares the root team lock and stale-read guard', async () => {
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

    let aSettled = false
    const waiting = beforeHook(
      input('edit', A, { path: 'src/a.ts' }, 'call_a'),
      { args: { path: 'src/a.ts' } },
    ).then(
      () => {
        aSettled = true
        return null as Error | null
      },
      (err) => {
        aSettled = true
        return err as Error
      },
    )
    await tick()
    expect(aSettled).toBe(false)

    await afterHook(afterInput('edit', C, { path: 'src/a.ts' }, 'call_c'))
    const error = await waiting

    expect(error?.message).toContain(
      'Refusing to edit src/a.ts: edited by Carol since you last read it',
    )
  })

  test('a child session idle releases leaked write locks and posts a completed entry with its edited files', async () => {
    const { deps } = createDeps()
    const beforeHook = createTeamToolBeforeHook(deps)
    const afterHook = createTeamToolAfterHook(deps)
    await beforeHook(input('edit', A, { path: 'src/a.ts' }, 'call_edit'), { args: { path: 'src/a.ts' } })
    await afterHook(afterInput('edit', A, { path: 'src/a.ts' }, 'call_edit'))
    await beforeHook(input('edit', A, { path: 'src/b.ts' }, 'call_leak'), { args: { path: 'src/b.ts' } })

    let bSettled = false
    const bEdit = beforeHook(
      input('edit', B, { path: 'src/b.ts' }, 'call_b'),
      { args: { path: 'src/b.ts' } },
    ).then(
      () => {
        bSettled = true
        return null as Error | null
      },
      (err) => {
        bSettled = true
        return err as Error
      },
    )
    await tick()
    expect(bSettled).toBe(false)

    await createTeamEventHook(deps)({
      event: { type: FORGE_EVENT_TYPES.sessionIdle, properties: { sessionID: A } },
    })
    const bError = await bEdit

    expect(bSettled).toBe(true)
    expect(bError).toBeNull()

    const board = readTeamBoard({ teamID: ROOT, isLive: () => false, kind: 'completed' })
    expect(board).toContain('Edited src/a.ts')
    expect(board).toContain('(files: src/a.ts)')

    releaseFileWriteLocks('call_b')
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

  test('a root session idle releases leaked locks and posts nothing', async () => {
    postNote(ROOT, ROOT, 'seed the team')
    const messages: Record<string, SessionMessage[]> = {
      [ROOT]: [{ info: { role: 'assistant', time: { created: 0 } }, parts: [{ type: 'text', text: 'done' }] }],
    }
    const { deps, messages: fetchMessages } = createDeps({ messages })
    const beforeHook = createTeamToolBeforeHook(deps)
    await beforeHook(
      input('edit', ROOT, { path: 'src/a.ts' }, 'call_root'),
      { args: { path: 'src/a.ts' } },
    )

    const eventHook = createTeamEventHook(deps)
    await eventHook({ event: { type: FORGE_EVENT_TYPES.sessionIdle, properties: { sessionID: ROOT } } })

    expect(fetchMessages).not.toHaveBeenCalled()
    expect(readTeamBoard({ teamID: ROOT, isLive: () => false, kind: 'completed' })).toContain(
      'No matching team board entries',
    )
    await expect(
      beforeHook(input('edit', B, { path: 'src/a.ts' }, 'call_b'), { args: { path: 'src/a.ts' } }),
    ).resolves.toBeUndefined()
    releaseFileWriteLocks('call_b')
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

  test('session.deleted forgets the session team state and releases its in-flight write locks', async () => {
    const { deps } = createDeps()
    const beforeHook = createTeamToolBeforeHook(deps)
    await beforeHook(
      input('edit', A, { path: 'src/a.ts' }, 'call_a'),
      { args: { path: 'src/a.ts' } },
    )

    const eventHook = createTeamEventHook(deps)
    markTeamContextSeeded(A)
    await eventHook({ event: { type: FORGE_EVENT_TYPES.sessionDeleted, properties: { sessionID: A } } })

    expect(hasTeamContextSeeded(A)).toBe(false)
    await expect(
      beforeHook(input('edit', B, { path: 'src/a.ts' }, 'call_b'), { args: { path: 'src/a.ts' } }),
    ).resolves.toBeUndefined()
    releaseFileWriteLocks('call_b')
  })

  test('a child session gets one startup team-context entry and the cursor advances', async () => {
    const { deps } = createDeps({ statuses: { [A]: { type: 'busy' } } })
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
    expect(puts[0]!.value).toContain('Files edited by active siblings:')
    expect(puts[0]!.value).toContain('- Alice: edited src/a.ts')
    expect(puts[0]!.value).toContain('shared finding')
    expect(hasUnseenTeamEvents(ROOT, B)).toBe(false)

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
})
