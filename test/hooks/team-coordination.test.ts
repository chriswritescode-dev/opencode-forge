import { mkdtempSync, rmSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest'
import type { Session, SessionStatus } from '../../src/client/port'
import { resolveToolPath } from '../../src/hooks/sandbox-tools'
import { createTeamNoticeProvider, createTeamToolBeforeHook } from '../../src/hooks/team-coordination'
import type { ToolArgs } from '../../src/hooks/tool-hook-types'
import { foreignClaimOwners, postNote, releaseFailedClaims, resetTeamBoard } from '../../src/services/team-board'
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
    const get = vi.fn(async (params: { sessionID: string }) => {
      const session = sessions.get(params.sessionID)
      if (!session) throw new Error('not found')
      return session
    })
    const status = vi.fn(options.statusImpl ?? (async () => options.statuses ?? {}))
    const { client } = createFakeForgeClient({ session: { get, status } })
    const logger = createMockLogger()
    const getSessionDirectory = options.getSessionDirectory ?? (async () => directory)
    return { deps: { client, logger, getSessionDirectory }, get, status, logger }
  }

  function input(tool: string, sessionID: string, args: ToolArgs) {
    return { tool, sessionID, callID: 'call_1' }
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
})
