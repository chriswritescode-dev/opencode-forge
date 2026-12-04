import { mkdtempSync, rmSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest'
import type { Session, SessionMessage, SessionStatus } from '../../src/client/port'
import { FORGE_EVENT_TYPES } from '../../src/host/v2-events'
import { resolveToolPath } from '../../src/hooks/sandbox-tools'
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
  foreignClaimOwners,
  hasTeam,
  hasTeamContextSeeded,
  hasUnseenTeamEvents,
  markTeamContextSeeded,
  postNote,
  readTeamBoard,
  releaseFailedClaims,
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

  function input(tool: string, sessionID: string, args: ToolArgs) {
    return { tool, sessionID, callID: 'call_1' }
  }

  function afterInput(tool: string, sessionID: string, args: ToolArgs) {
    return { tool, sessionID, callID: 'call_1', args }
  }

  function key(path: string): string {
    return resolveToolPath(path, directory)
  }

  test('a root session edit claims nothing and never throws', async () => {
    const { deps } = createDeps()
    const hook = createTeamToolBeforeHook(deps)

    await expect(
      hook(input('edit', ROOT, { path: 'src/a.ts' }), { args: { path: 'src/a.ts' } }),
    ).resolves.toBeUndefined()

    expect(foreignClaimOwners(ROOT, A, [key('src/a.ts')])).toEqual([])
  })

  test('a non-edit tool is ignored', async () => {
    const { deps, get } = createDeps()
    const hook = createTeamToolBeforeHook(deps)

    await expect(
      hook(input('read', A, { path: 'src/a.ts' }), { args: { path: 'src/a.ts' } }),
    ).resolves.toBeUndefined()

    expect(get).not.toHaveBeenCalled()
  })

  test('child B is refused when a live sibling already claimed the file', async () => {
    const { deps } = createDeps({ statuses: { [A]: { type: 'busy' } } })
    const hook = createTeamToolBeforeHook(deps)

    await hook(input('edit', A, { path: 'src/a.ts' }), { args: { path: 'src/a.ts' } })

    const refusal = hook(input('edit', B, { path: 'src/a.ts' }), { args: { path: 'src/a.ts' } })
    await expect(refusal).rejects.toThrow(/Alice is editing it/)
    await expect(refusal).rejects.toThrow(/src\/a\.ts/)
    await expect(refusal).rejects.toThrow(/a later <team-activity> block will say when it is free/)
  })

  test('the same conflict is detected for a relative and an absolute path', async () => {
    const { deps } = createDeps({ statuses: { [A]: { type: 'busy' } } })
    const hook = createTeamToolBeforeHook(deps)

    await hook(input('edit', A, { path: 'src/a.ts' }), { args: { path: 'src/a.ts' } })

    const absolute = join(directory, 'src/a.ts')
    await expect(
      hook(input('edit', B, { path: absolute }), { args: { path: absolute } }),
    ).rejects.toThrow(/Alice is editing it/)
  })

  test('child B succeeds when the sibling is idle or has no status entry', async () => {
    for (const statuses of [{ [A]: { type: 'idle' as const } }, {}] as SessionStatus[]) {
      resetTeamBoard()
      const { deps } = createDeps({ statuses })
      const hook = createTeamToolBeforeHook(deps)

      await hook(input('edit', A, { path: 'src/a.ts' }), { args: { path: 'src/a.ts' } })
      await expect(
        hook(input('edit', B, { path: 'src/a.ts' }), { args: { path: 'src/a.ts' } }),
      ).resolves.toBeUndefined()

      expect(foreignClaimOwners(ROOT, A, [key('src/a.ts')])).toEqual([B])
    }
  })

  test('session status is not fetched when there is no foreign claim', async () => {
    const { deps, status } = createDeps()
    const hook = createTeamToolBeforeHook(deps)

    await hook(input('edit', A, { path: 'src/a.ts' }), { args: { path: 'src/a.ts' } })

    expect(status).not.toHaveBeenCalled()
  })

  test('a failing status lookup refuses the edit with the normal conflict message', async () => {
    const { deps, logger } = createDeps({
      statusImpl: async () => {
        throw new Error('status boom')
      },
    })
    const hook = createTeamToolBeforeHook(deps)

    await hook(input('edit', A, { path: 'src/a.ts' }), { args: { path: 'src/a.ts' } })

    await expect(
      hook(input('edit', B, { path: 'src/a.ts' }), { args: { path: 'src/a.ts' } }),
    ).rejects.toThrow(/Refusing to edit src\/a\.ts: Alice is editing it/)
    expect(logger.error).toHaveBeenCalledWith(expect.stringContaining('[team] status lookup failed'))
  })

  test('a relative path resolves against the freshly returned session directory', async () => {
    const moved = mkdtempSync(join(tmpdir(), 'forge-team-moved-'))
    try {
      let current = directory
      const { deps } = createDeps({ getSessionDirectory: async () => current })
      const hook = createTeamToolBeforeHook(deps)

      await hook(input('edit', A, { path: 'src/a.ts' }), { args: { path: 'src/a.ts' } })
      expect(foreignClaimOwners(ROOT, B, [key('src/a.ts')])).toEqual([A])

      current = moved
      await hook(input('edit', B, { path: 'src/b.ts' }), { args: { path: 'src/b.ts' } })

      expect(foreignClaimOwners(ROOT, A, [resolveToolPath('src/b.ts', moved)])).toEqual([B])
      expect(foreignClaimOwners(ROOT, A, [key('src/b.ts')])).toEqual([])
    } finally {
      rmSync(moved, { recursive: true, force: true })
    }
  })

  test('the hook claims nothing when the session directory cannot be resolved', async () => {
    const { deps, logger } = createDeps({ getSessionDirectory: async () => null })
    const hook = createTeamToolBeforeHook(deps)

    await expect(
      hook(input('edit', A, { path: 'src/a.ts' }), { args: { path: 'src/a.ts' } }),
    ).resolves.toBeUndefined()

    expect(foreignClaimOwners(ROOT, B, [key('src/a.ts')])).toEqual([])
    expect(logger.debug).toHaveBeenCalledWith(expect.stringContaining('[team]'))
  })

  test('a patch whose second file is claimed by a live sibling throws and claims neither', async () => {
    const { deps } = createDeps({ statuses: { [A]: { type: 'busy' } } })
    const hook = createTeamToolBeforeHook(deps)

    await hook(input('edit', A, { path: 'src/a.ts' }), { args: { path: 'src/a.ts' } })

    const patchText = [
      '*** Begin Patch',
      '*** Update File: src/b.ts',
      '@@',
      '*** Update File: src/a.ts',
      '*** End Patch',
    ].join('\n')

    await expect(
      hook(input('patch', B, { patchText }), { args: { patchText } }),
    ).rejects.toThrow(/Refusing to patch src\/a\.ts: Alice is editing it/)

    expect(foreignClaimOwners(ROOT, B, [key('src/b.ts')])).toEqual([])
    expect(foreignClaimOwners(ROOT, A, [key('src/b.ts')])).toEqual([])
  })

  test('the hook records the claim under the tool call id so a failed call can release it', async () => {
    const { deps } = createDeps()
    const hook = createTeamToolBeforeHook(deps)

    await hook(input('edit', A, { path: 'src/a.ts' }), { args: { path: 'src/a.ts' } })
    expect(foreignClaimOwners(ROOT, B, [key('src/a.ts')])).toEqual([A])

    releaseFailedClaims('call_1')

    expect(foreignClaimOwners(ROOT, B, [key('src/a.ts')])).toEqual([])
    expect(await createTeamNoticeProvider(deps)(B)).toBeNull()
  })

  test('the notice provider reports a sibling edit once', async () => {
    const { deps } = createDeps({ statuses: { [A]: { type: 'busy' } } })
    const beforeHook = createTeamToolBeforeHook(deps)
    await beforeHook(input('edit', A, { path: 'src/a.ts' }), { args: { path: 'src/a.ts' } })

    const provider = createTeamNoticeProvider(deps)
    const notice = await provider(B)

    expect(notice).toContain('<team-activity>')
    expect(notice).toContain('Alice: editing src/a.ts')
    expect(await provider(B)).toBeNull()
  })

  test('the parent sees notes but not sibling edits', async () => {
    const { deps } = createDeps({ statuses: { [A]: { type: 'busy' } } })
    const beforeHook = createTeamToolBeforeHook(deps)
    await beforeHook(input('edit', A, { path: 'src/a.ts' }), { args: { path: 'src/a.ts' } })
    const provider = createTeamNoticeProvider(deps)

    expect(await provider(ROOT)).toBeNull()

    postNote(ROOT, A, 'note for the lead')
    const notice = await provider(ROOT)

    expect(notice).toContain('note for the lead')
    expect(notice).not.toContain('editing')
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

  test('the notice provider returns null instead of throwing when status fails', async () => {
    const { deps, logger } = createDeps({ statusImpl: async () => { throw new Error('status boom') } })
    const beforeHook = createTeamToolBeforeHook(deps)
    await beforeHook(input('edit', A, { path: 'src/a.ts' }), { args: { path: 'src/a.ts' } })

    const provider = createTeamNoticeProvider(deps)

    await expect(provider(B)).resolves.toBeNull()
    expect(logger.debug).toHaveBeenCalled()
  })

  test('a refused sibling is told when the owner finishes and the owner is told it is waited on', async () => {
    const busy = createDeps({ statuses: { [A]: { type: 'busy' }, [B]: { type: 'busy' } } })
    const busyHook = createTeamToolBeforeHook(busy.deps)
    await busyHook(input('edit', A, { path: 'src/a.ts' }), { args: { path: 'src/a.ts' } })
    await expect(
      busyHook(input('edit', B, { path: 'src/a.ts' }), { args: { path: 'src/a.ts' } }),
    ).rejects.toThrow(/Alice is editing it/)

    const busyNotice = createTeamNoticeProvider(busy.deps)
    expect(await busyNotice(A)).toContain('Bob: waiting for src/a.ts, which you are editing')
    expect(await busyNotice(B)).not.toContain('is free now')

    const idle = createDeps({ statuses: { [A]: { type: 'idle' }, [B]: { type: 'busy' } } })
    const idleNotice = createTeamNoticeProvider(idle.deps)
    const freed = await idleNotice(B)
    expect(freed).toContain('src/a.ts is free now')
    expect(await idleNotice(B)).toBeNull()
  })

  test('after the free notice the waiter edit succeeds', async () => {
    const busy = createDeps({ statuses: { [A]: { type: 'busy' }, [B]: { type: 'busy' } } })
    const busyHook = createTeamToolBeforeHook(busy.deps)
    await busyHook(input('edit', A, { path: 'src/a.ts' }), { args: { path: 'src/a.ts' } })
    await expect(
      busyHook(input('edit', B, { path: 'src/a.ts' }), { args: { path: 'src/a.ts' } }),
    ).rejects.toThrow(/Alice is editing it/)

    const idle = createDeps({ statuses: { [A]: { type: 'idle' } } })
    expect(await createTeamNoticeProvider(idle.deps)(B)).toContain('src/a.ts is free now')

    const idleHook = createTeamToolBeforeHook(idle.deps)
    await expect(
      idleHook(input('edit', B, { path: 'src/a.ts' }), { args: { path: 'src/a.ts' } }),
    ).resolves.toBeUndefined()
    expect(foreignClaimOwners(ROOT, A, [key('src/a.ts')])).toEqual([B])
  })

  test('a nested subagent shares the root team claims of its parent', async () => {
    const C = 'ses_c'
    const { deps } = createDeps({
      statuses: { [A]: { type: 'busy' } },
      extraSessions: [sessionInfo(directory, C, { title: 'Carol', parentID: A })],
    })
    const hook = createTeamToolBeforeHook(deps)

    await hook(input('edit', A, { path: 'src/a.ts' }), { args: { path: 'src/a.ts' } })

    await expect(
      hook(input('edit', C, { path: 'src/a.ts' }), { args: { path: 'src/a.ts' } }),
    ).rejects.toThrow(/Alice is editing it/)
    expect(foreignClaimOwners(ROOT, C, [key('src/a.ts')])).toEqual([A])
  })

  test('a sibling edit after a read produces a stale-read notice even when the editor is idle', async () => {
    const { deps } = createDeps({ statuses: { [A]: { type: 'idle' } } })
    const afterHook = createTeamToolAfterHook(deps)
    const provider = createTeamNoticeProvider(deps)

    await afterHook(afterInput('read', B, { path: 'src/a.ts' }))
    await afterHook(afterInput('edit', A, { path: 'src/a.ts' }))

    const notice = await provider(B)
    expect(notice).toContain('src/a.ts was edited by Alice since you read it')

    await afterHook(afterInput('read', B, { path: 'src/a.ts' }))
    expect(await provider(B)).toBeNull()
  })

  test('a solo root session read does not create a team', async () => {
    const { deps } = createDeps()
    const afterHook = createTeamToolAfterHook(deps)

    await afterHook(afterInput('read', ROOT, { path: 'src/a.ts' }))

    expect(hasTeam(ROOT)).toBe(false)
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
    await beforeHook(input('edit', A, { path: 'src/a.ts' }), { args: { path: 'src/a.ts' } })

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
    await beforeHook(input('edit', A, { path: 'src/a.ts' }), { args: { path: 'src/a.ts' } })

    await createTeamEventHook(deps)({
      event: { type: FORGE_EVENT_TYPES.sessionIdle, properties: { sessionID: A } },
    })

    const board = readTeamBoard({ teamID: ROOT, isLive: () => false, kind: 'completed' })

    expect(board).toContain('(files: src/a.ts)')
    expect(board).not.toContain('(edited:')
    expect(board.match(/src\/a\.ts/g)).toHaveLength(1)
  })

  test('a root session idle is ignored', async () => {
    const messages: Record<string, SessionMessage[]> = {
      [ROOT]: [{ info: { role: 'assistant', time: { created: 0 } }, parts: [{ type: 'text', text: 'done' }] }],
    }
    const { deps } = createDeps({ messages })
    const eventHook = createTeamEventHook(deps)

    await eventHook({ event: { type: FORGE_EVENT_TYPES.sessionIdle, properties: { sessionID: ROOT } } })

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
    const { deps } = createDeps({ statuses: { [A]: { type: 'busy' } } })
    const beforeHook = createTeamToolBeforeHook(deps)
    await beforeHook(input('edit', A, { path: 'src/a.ts' }), { args: { path: 'src/a.ts' } })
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
    expect(puts[0]!.value).toContain('editing src/a.ts')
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
