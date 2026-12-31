import { execSync } from 'child_process'
import { existsSync, mkdtempSync, rmSync, writeFileSync } from 'fs'
import { join } from 'path'
import { tmpdir } from 'os'
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest'
import { z } from 'zod'
import { createLoopCheckTool } from '../../src/tools/loop-check'
import { createTeamReadTool } from '../../src/tools/team-note'
import { LOOP_HANDOFF_TOOL_NAME } from '../../src/constants/loop'
import {
  cancelLoopChecks,
  getLoopCheckQueueStatus,
  getPendingLoopCheckBackgroundWork,
  hasPendingLoopChecksForSession,
  listPendingLoopCheckLabels,
  resetLoopCheckQueue,
} from '../../src/loop/check-queue'
import { registerForgeToolsV2 } from '../../src/host/v2-tools'
import { resetTeamBoard } from '../../src/services/team-board'
import { createLoopChecksRepo } from '../../src/storage/repos/loop-checks-repo'
import type { LoopState } from '../../src/loop/state'
import type { ShellRunInput, ShellRunResult, ShellRunner } from '../../src/tools/tool'
import type { ToolContext } from '../../src/tools/types'
import { buildToolContext } from '../helpers/tool-context'
import { createFakeV2Context } from '../helpers/fake-v2-context'
import { buildLoopRuntime, makeLoopState } from '../helpers/loop-fixtures'
import { createMockLogger } from '../helpers/logger'
import { createTestDb } from '../helpers/test-db'

const PROJECT_ID = 'loop-check-project'
const LOOP_NAME = 'check-loop'
const LOOP_SESSION = 'lead-session'

function createWorktree(): string {
  const dir = mkdtempSync(join(tmpdir(), 'forge-loop-check-tool-'))
  execSync('git init && git config user.email t@t && git config user.name t && git config core.excludesFile /dev/null', {
    cwd: dir,
    encoding: 'utf-8',
  })
  writeFileSync(join(dir, 'file.txt'), 'hello\n', 'utf-8')
  execSync('git add -A && git commit -m init', { cwd: dir, encoding: 'utf-8' })
  return dir
}

function deferredShell() {
  let resolve!: (result: ShellRunResult) => void
  const promise = new Promise<ShellRunResult>((res) => {
    resolve = res
  })
  return { promise, resolve }
}

describe('loop-check tool', () => {
  let testDb: ReturnType<typeof createTestDb>
  let worktreeDir: string
  let checksRepo: ReturnType<typeof createLoopChecksRepo>
  let ctx: ToolContext
  let parentMap: Record<string, string | null>
  let runShell: ReturnType<typeof vi.fn<ShellRunner>>
  let promptAsync: ReturnType<typeof vi.fn>

  beforeEach(() => {
    resetLoopCheckQueue()
    resetTeamBoard()
    testDb = createTestDb()
    worktreeDir = createWorktree()
    parentMap = {}
    promptAsync = vi.fn(async () => {})
    runShell = vi.fn<ShellRunner>(async () => ({ exitCode: 0, output: 'hello\n' }))
    checksRepo = createLoopChecksRepo(testDb.db)
    const base = buildToolContext({
      db: testDb.db,
      projectId: PROJECT_ID,
      logger: createMockLogger() as never,
      loopChecksRepo: checksRepo,
      sandboxManager: null,
    })
    const client = {
      ...base.client,
      session: {
        ...base.client.session,
        get: async ({ sessionID }: { sessionID: string }) => ({
          id: sessionID,
          slug: sessionID,
          projectID: PROJECT_ID,
          directory: worktreeDir,
          title: sessionID,
          version: '2.0.0',
          time: { created: 0, updated: 0 },
        }),
        status: async () => ({}),
        promptAsync,
      },
    }
    ctx = {
      ...base,
      client: client as never,
      resolveActiveLoopForSession: async (sessionID) => {
        const state = base.loop.service.resolveActiveLoopForSession(sessionID)
        if (state) {
          return {
            loopName: state.loopName,
            active: state.active,
            sandbox: state.sandbox,
            worktree: state.worktree,
            worktreeDir: state.worktreeDir,
          }
        }
        const parent = parentMap[sessionID]
        if (parent) {
          const parentState = base.loop.service.resolveActiveLoopForSession(parent)
          if (parentState) {
            return {
              loopName: parentState.loopName,
              active: parentState.active,
              sandbox: parentState.sandbox,
              worktree: parentState.worktree,
              worktreeDir: parentState.worktreeDir,
            }
          }
        }
        return null
      },
    }
  })

  afterEach(() => {
    cancelLoopChecks(PROJECT_ID, LOOP_NAME)
    resetLoopCheckQueue()
    resetTeamBoard()
    testDb.cleanup()
    if (existsSync(worktreeDir)) rmSync(worktreeDir, { recursive: true, force: true })
  })

  function startLoop(overrides: Partial<LoopState> = {}): LoopState {
    const state = makeLoopState({ loopName: LOOP_NAME, sessionId: LOOP_SESSION, worktreeDir, ...overrides })
    ctx.loop.service.setState(LOOP_NAME, state)
    return state
  }

  async function execute(
    sessionID: string,
    command = 'echo hello',
    opts: { cwd?: string; timeout?: number; signal?: AbortSignal; agent?: string } = {},
  ) {
    const definition = createLoopCheckTool(ctx)
    const parsed = z.object(definition.args).parse({
      command,
      ...(opts.cwd === undefined ? {} : { cwd: opts.cwd }),
      ...(opts.timeout === undefined ? {} : { timeout: opts.timeout }),
    })
    return definition.execute(parsed, {
      sessionID,
      messageID: 'message-1',
      agent: opts.agent ?? 'lead-loop',
      signal: opts.signal ?? new AbortController().signal,
      runShell,
    })
  }

  test('the loop current session runs the check and records the result', async () => {
    startLoop()

    const result = await execute(LOOP_SESSION)

    expect(runShell).toHaveBeenCalledTimes(1)
    expect(result).toContain('PASS (exit 0)')
    const rows = checksRepo.list(PROJECT_ID, LOOP_NAME)
    expect(rows).toHaveLength(1)
    expect(rows[0].sessionId).toBe(LOOP_SESSION)
    expect(rows[0].command).toBe('echo hello')
    expect(rows[0].exitCode).toBe(0)
  })

  test('refuses a subagent session of an active loop without running shell', async () => {
    startLoop()
    parentMap['child-session'] = LOOP_SESSION

    const result = await execute('child-session')

    expect(result).toBe("loop-check can only be used by the loop's current session, not subagents.")
    expect(runShell).not.toHaveBeenCalled()
    expect(checksRepo.list(PROJECT_ID, LOOP_NAME)).toHaveLength(0)
  })

  test('refuses outside any active loop without running shell', async () => {
    const result = await execute('stranger-session')

    expect(result).toBe('loop-check can only be used inside an active loop.')
    expect(runShell).not.toHaveBeenCalled()
    expect(checksRepo.list(PROJECT_ID, LOOP_NAME)).toHaveLength(0)
  })

  test('queues a concurrent check non-blockingly and drains it in the background', async () => {
    startLoop()
    const firstShell = deferredShell()
    runShell.mockImplementation((input: ShellRunInput) => {
      if (input.command === 'echo one') return firstShell.promise
      return Promise.resolve({ exitCode: 0, output: `ran ${input.command}\n` })
    })
    const runFirst = execute(LOOP_SESSION, 'echo one')
    await vi.waitFor(() => expect(runShell).toHaveBeenCalledTimes(1))

    const queuedReply = await execute(LOOP_SESSION, 'echo two')

    expect(queuedReply).toContain('loop-check is busy:')
    expect(queuedReply).toContain('lead-loop')
    expect(queuedReply).toContain('echo one')
    expect(queuedReply).toContain('cwd .')
    expect(queuedReply).toContain('s elapsed')
    expect(queuedReply).toContain('ticket #2')
    expect(queuedReply).toContain('position #1 in queue')
    expect(queuedReply).toContain('delivered to this session automatically')
    expect(runShell).toHaveBeenCalledTimes(1)
    const busyStatus = getLoopCheckQueueStatus(PROJECT_ID, LOOP_NAME)
    expect(busyStatus?.active?.command).toBe('echo one')
    expect(busyStatus?.queued).toHaveLength(1)
    expect(busyStatus?.queued[0]).toMatchObject({ ticketId: 2, command: 'echo two', position: 1 })

    firstShell.resolve({ exitCode: 0, output: 'one\n' })
    expect(await runFirst).toContain('PASS (exit 0)')
    await vi.waitFor(() => expect(runShell).toHaveBeenCalledTimes(2))
    await vi.waitFor(() => expect(promptAsync).toHaveBeenCalledTimes(1))
    const delivery = promptAsync.mock.calls[0]?.[0] as {
      sessionID: string
      directory: string
      parts: Array<{ text: string }>
    }
    expect(delivery.sessionID).toBe(LOOP_SESSION)
    expect(delivery.directory).toBe(worktreeDir)
    expect(delivery.parts[0].text).toContain('Background loop-check #2 finished')
    expect(delivery.parts[0].text).toContain('echo two')
    expect(delivery.parts[0].text).toContain('PASS (exit 0)')
    expect(checksRepo.list(PROJECT_ID, LOOP_NAME).map((row) => row.command).sort()).toEqual(['echo one', 'echo two'])
    expect(getLoopCheckQueueStatus(PROJECT_ID, LOOP_NAME)).toBeNull()
  })

  test('runs the queued check with a live background signal even when the caller signal aborts', async () => {
    startLoop()
    const firstShell = deferredShell()
    const secondShell = deferredShell()
    const signals: Array<AbortSignal | undefined> = []
    runShell.mockImplementation((input: ShellRunInput) => {
      signals.push(input.signal)
      if (input.command === 'echo first') return firstShell.promise
      return secondShell.promise
    })
    const runFirst = execute(LOOP_SESSION, 'echo first')
    await vi.waitFor(() => expect(runShell).toHaveBeenCalledTimes(1))
    const callerController = new AbortController()
    const queuedReply = await execute(LOOP_SESSION, 'echo second', { signal: callerController.signal })
    expect(queuedReply).toContain('ticket #2')
    callerController.abort()

    firstShell.resolve({ exitCode: 0, output: 'first\n' })
    await runFirst
    await vi.waitFor(() => expect(runShell).toHaveBeenCalledTimes(2))
    const backgroundSignal = signals[1]
    expect(backgroundSignal).toBeInstanceOf(AbortSignal)
    expect(backgroundSignal?.aborted).toBe(false)
    expect(backgroundSignal).not.toBe(callerController.signal)

    secondShell.resolve({ exitCode: 0, output: 'second\n' })
    await vi.waitFor(() => expect(promptAsync).toHaveBeenCalledTimes(1))
    const delivery = promptAsync.mock.calls[0]?.[0] as { parts: Array<{ text: string }> }
    expect(delivery.parts[0].text).toContain('Background loop-check #2 finished')
    expect(delivery.parts[0].text).toContain('PASS (exit 0)')
    expect(checksRepo.list(PROJECT_ID, LOOP_NAME).map((row) => row.command).sort()).toEqual(['echo first', 'echo second'])
  })

  test('returns a cached pass immediately while another check holds the active slot', async () => {
    startLoop()
    runShell.mockImplementation(async () => ({ exitCode: 0, output: 'ok\n' }))
    const initial = await execute(LOOP_SESSION, 'echo cached')
    expect(initial).toContain('PASS (exit 0)')
    const slowShell = deferredShell()
    runShell.mockImplementation((input: ShellRunInput) =>
      input.command === 'echo slow'
        ? slowShell.promise
        : Promise.resolve({ exitCode: 0, output: 'ok\n' }),
    )
    const runSlow = execute(LOOP_SESSION, 'echo slow')
    await vi.waitFor(() => expect(runShell).toHaveBeenCalledTimes(2))

    const cachedReply = await execute(LOOP_SESSION, 'echo cached')

    expect(cachedReply).toContain('PASS (exit 0)')
    expect(cachedReply).toContain('Already passed on this exact code')
    expect(runShell).toHaveBeenCalledTimes(2)
    expect(getLoopCheckQueueStatus(PROJECT_ID, LOOP_NAME)?.queued).toHaveLength(0)
    slowShell.resolve({ exitCode: 0, output: 'slow\n' })
    await runSlow
  })

  test('deduplicates an identical running or queued check without enqueueing another run', async () => {
    startLoop()
    const heldShell = deferredShell()
    runShell.mockImplementation((input: ShellRunInput) =>
      input.command === 'echo held'
        ? heldShell.promise
        : Promise.resolve({ exitCode: 0, output: 'ok\n' }),
    )
    const runHeld = execute(LOOP_SESSION, 'echo held')
    await vi.waitFor(() => expect(runShell).toHaveBeenCalledTimes(1))

    const activeDuplicate = await execute(LOOP_SESSION, 'echo held')
    expect(activeDuplicate).toContain('already running as ticket #1')
    expect(getLoopCheckQueueStatus(PROJECT_ID, LOOP_NAME)?.queued).toHaveLength(0)

    const queuedReply = await execute(LOOP_SESSION, 'echo queued')
    expect(queuedReply).toContain('ticket #2')
    expect(queuedReply).toContain('position #1 in queue')
    const queuedDuplicate = await execute(LOOP_SESSION, 'echo queued')
    expect(queuedDuplicate).toContain('already queued in the background at position #1 (ticket #2)')
    expect(getLoopCheckQueueStatus(PROJECT_ID, LOOP_NAME)?.queued).toHaveLength(1)

    heldShell.resolve({ exitCode: 0, output: 'held\n' })
    await runHeld
    await vi.waitFor(() => expect(runShell).toHaveBeenCalledTimes(2))
    await vi.waitFor(() => expect(promptAsync).toHaveBeenCalledTimes(1))
    expect(runShell.mock.calls.filter((call) => call[0].command === 'echo queued')).toHaveLength(1)
  })

  test('cancelLoopChecks cancels queued items and aborts an active background check', async () => {
    startLoop()
    const firstShell = deferredShell()
    const backgroundShell = deferredShell()
    let backgroundSignal: AbortSignal | undefined
    runShell.mockImplementation((input: ShellRunInput) => {
      if (input.command === 'echo first') return firstShell.promise
      if (input.command === 'echo background') {
        backgroundSignal = input.signal
        return backgroundShell.promise
      }
      return Promise.resolve({ exitCode: 0, output: 'unexpected\n' })
    })
    const runFirst = execute(LOOP_SESSION, 'echo first')
    await vi.waitFor(() => expect(runShell).toHaveBeenCalledTimes(1))
    await execute(LOOP_SESSION, 'echo background')
    await execute(LOOP_SESSION, 'echo never')
    firstShell.resolve({ exitCode: 0, output: 'first\n' })
    await runFirst
    await vi.waitFor(() => expect(runShell).toHaveBeenCalledTimes(2))
    expect(backgroundSignal?.aborted).toBe(false)

    cancelLoopChecks(PROJECT_ID, LOOP_NAME)

    expect(backgroundSignal?.aborted).toBe(true)
    expect(getLoopCheckQueueStatus(PROJECT_ID, LOOP_NAME)).toBeNull()
    backgroundShell.resolve({ exitCode: 0, output: 'background\n' })
    await new Promise((resolve) => setTimeout(resolve, 50))
    expect(runShell).toHaveBeenCalledTimes(2)
    expect(runShell.mock.calls.map((call) => call[0].command)).toEqual(['echo first', 'echo background'])
    expect(promptAsync).not.toHaveBeenCalled()
    expect(checksRepo.list(PROJECT_ID, LOOP_NAME).map((row) => row.command)).toEqual(['echo first'])
  })


  test('queues a new check behind a cancelled check that is still unwinding', async () => {
    startLoop()
    const cancelledShell = deferredShell()
    const nextShell = deferredShell()
    let concurrent = 0
    let maxConcurrent = 0
    runShell.mockImplementation(async (input: ShellRunInput) => {
      concurrent += 1
      maxConcurrent = Math.max(maxConcurrent, concurrent)
      try {
        if (input.command === 'echo cancelled') return await cancelledShell.promise
        if (input.command === 'echo next') return await nextShell.promise
        return { exitCode: 0, output: 'unexpected\n' }
      } finally {
        concurrent -= 1
      }
    })
    const runCancelled = execute(LOOP_SESSION, 'echo cancelled')
    await vi.waitFor(() => expect(runShell).toHaveBeenCalledTimes(1))

    cancelLoopChecks(PROJECT_ID, LOOP_NAME)

    const nextReply = await execute(LOOP_SESSION, 'echo next')
    expect(nextReply).toContain('waiting for a cancelled check to stop')
    expect(nextReply).toContain('ticket #2')
    expect(runShell).toHaveBeenCalledTimes(1)
    const status = getLoopCheckQueueStatus(PROJECT_ID, LOOP_NAME)
    expect(status?.active).toBeNull()
    expect(status?.queued.map((item) => item.command)).toEqual(['echo next'])

    cancelledShell.resolve({ exitCode: 0, output: 'cancelled\n' })
    await runCancelled
    await vi.waitFor(() => expect(runShell).toHaveBeenCalledTimes(2))
    expect(promptAsync).not.toHaveBeenCalled()

    nextShell.resolve({ exitCode: 0, output: 'next\n' })
    await vi.waitFor(() => expect(promptAsync).toHaveBeenCalledTimes(1))
    const delivery = promptAsync.mock.calls[0]?.[0] as { parts: Array<{ text: string }> }
    expect(delivery.parts[0].text).toContain('Background loop-check #2 finished')
    expect(delivery.parts[0].text).toContain('echo next')
    expect(delivery.parts[0].text).not.toContain('echo cancelled')
    await vi.waitFor(() => expect(getLoopCheckQueueStatus(PROJECT_ID, LOOP_NAME)).toBeNull())
    expect(maxConcurrent).toBe(1)
    expect(checksRepo.list(PROJECT_ID, LOOP_NAME).map((row) => row.command)).toEqual(['echo next'])
  })

  test('team-read shows active and queued loop-check status for the active loop', async () => {
    startLoop()
    const heldShell = deferredShell()
    runShell.mockImplementation((input: ShellRunInput) =>
      input.command === 'echo held'
        ? heldShell.promise
        : Promise.resolve({ exitCode: 0, output: 'ok\n' }),
    )
    const runHeld = execute(LOOP_SESSION, 'echo held')
    await vi.waitFor(() => expect(runShell).toHaveBeenCalledTimes(1))
    await execute(LOOP_SESSION, 'echo next')
    const readTool = createTeamReadTool(ctx)
    const parsed = z.object(readTool.args).parse({})

    const board = await readTool.execute(parsed, {
      sessionID: LOOP_SESSION,
      messageID: 'message-1',
      agent: 'lead-loop',
      signal: new AbortController().signal,
      runShell,
    })

    expect(board).toContain('Loop-check running: #1 `echo held`')
    expect(board).toContain('lead-loop')
    expect(board).toContain('Loop-check queued #1: #2 `echo next`')
    heldShell.resolve({ exitCode: 0, output: 'held\n' })
    await runHeld
    await vi.waitFor(() => expect(promptAsync).toHaveBeenCalledTimes(1))
  })

  test('runs queued background checks through registerForgeToolsV2 without invoking settled call progress', async () => {
    startLoop()
    const settled = new Set<string>()
    const progressCalls: string[] = []
    const firstShell = deferredShell()
    const fake = createFakeV2Context({
      location: { directory: ctx.directory },
      session: {
        get: async (input?: { sessionID?: string }) => ({
          id: input?.sessionID ?? LOOP_SESSION,
          projectID: PROJECT_ID,
          location: { directory: ctx.directory },
          time: { created: 0, updated: 0 },
        }),
      },
      tool: {
        list: async () => [
          { id: 'read' },
          {
            id: 'shell',
            execute: async (input: unknown, shellContext: Record<string, unknown>) => {
              const { command } = input as { command: string }
              await (shellContext.progress as (update: unknown) => Promise<void>)({ shellID: 'sh_check' })
              if (command.includes('echo one')) return { output: await firstShell.promise }
              return { output: { exitCode: 0, output: 'ok\n' } }
            },
          },
        ],
      },
    })
    const unregister = await registerForgeToolsV2(fake.ctx, Promise.resolve({ 'loop-check': createLoopCheckTool(ctx) }))
    try {
      const loopCheck = fake.tools.find((tool) => tool.name === 'loop-check')!
      const makeContext = (id: string) => ({
        sessionID: LOOP_SESSION,
        messageID: 'message-1',
        agent: 'lead-loop',
        id,
        signal: new AbortController().signal,
        progress: async () => {
          progressCalls.push(id)
          if (settled.has(id)) throw new Error(`Tool progress outside running call: ${id}`)
        },
      })
      const invoke = async (id: string, command: string) => {
        try {
          return await loopCheck.execute({ command }, makeContext(id))
        } finally {
          settled.add(id)
        }
      }
      const first = invoke('call_1', 'echo one')
      await vi.waitFor(() => expect(progressCalls).toContain('call_1'))
      const second = await invoke('call_2', 'echo two')
      const third = await invoke('call_3', 'echo three')
      expect((second as { content: string }).content).toContain('ticket #2')
      expect((third as { content: string }).content).toContain('ticket #3')
      expect(settled.has('call_2')).toBe(true)
      expect(settled.has('call_3')).toBe(true)

      firstShell.resolve({ exitCode: 0, output: 'one\n' })
      await first

      await vi.waitFor(() => expect(promptAsync).toHaveBeenCalledTimes(2))
      await vi.waitFor(() => expect(checksRepo.list(PROJECT_ID, LOOP_NAME)).toHaveLength(3))
      const rows = checksRepo.list(PROJECT_ID, LOOP_NAME)
      expect(rows.map((row) => row.command).sort()).toEqual(['echo one', 'echo three', 'echo two'])
      expect(rows.every((row) => row.exitCode === 0)).toBe(true)
      const deliveries = promptAsync.mock.calls.map((call) => (call[0] as { parts: Array<{ text: string }> }).parts[0].text)
      expect(deliveries).toHaveLength(2)
      for (const text of deliveries) {
        expect(text).toContain('PASS (exit 0)')
        expect(text).not.toContain('failed')
      }
      expect(progressCalls).toEqual(['call_1'])
    } finally {
      unregister()
    }
  })

  test('exposes pending background loop checks for watchdog visibility', async () => {
    startLoop()
    const firstShell = deferredShell()
    const secondShell = deferredShell()
    runShell.mockImplementation((input: ShellRunInput) => {
      if (input.command === 'echo one') return firstShell.promise
      if (input.command === 'echo two') return secondShell.promise
      return Promise.resolve({ exitCode: 0, output: 'ok\n' })
    })
    const runFirst = execute(LOOP_SESSION, 'echo one')
    await vi.waitFor(() => expect(runShell).toHaveBeenCalledTimes(1))

    await execute(LOOP_SESSION, 'echo two')
    const queued = getPendingLoopCheckBackgroundWork(LOOP_SESSION)
    expect(queued).not.toBeNull()
    expect(queued?.jobs).toEqual([{ kind: 'loop-check', label: 'queued #2 echo two (cwd .)' }])
    expect(getPendingLoopCheckBackgroundWork('other-session')).toBeNull()

    firstShell.resolve({ exitCode: 0, output: 'one\n' })
    await runFirst
    await vi.waitFor(() => expect(runShell).toHaveBeenCalledTimes(2))
    const active = getPendingLoopCheckBackgroundWork(LOOP_SESSION)
    expect(active).not.toBeNull()
    expect(active?.jobs).toEqual([{ kind: 'loop-check', label: '#2 echo two (cwd .)' }])
    expect(active?.jobs.every((job) => job.kind === 'loop-check')).toBe(true)
    expect(getPendingLoopCheckBackgroundWork('other-session')).toBeNull()

    secondShell.resolve({ exitCode: 0, output: 'two\n' })
    await vi.waitFor(() => expect(promptAsync).toHaveBeenCalledTimes(1))
    await vi.waitFor(() => expect(getPendingLoopCheckBackgroundWork(LOOP_SESSION)).toBeNull())
  })

  test('blocks handoff while a background check is pending', async () => {
    startLoop()
    const heldShell = deferredShell()
    runShell.mockImplementation((input: ShellRunInput) =>
      input.command === 'echo held'
        ? heldShell.promise
        : Promise.resolve({ exitCode: 0, output: 'ok\n' }),
    )
    const runHeld = execute(LOOP_SESSION, 'echo held')
    await vi.waitFor(() => expect(runShell).toHaveBeenCalledTimes(1))
    await execute(LOOP_SESSION, 'echo queued')

    expect(hasPendingLoopChecksForSession(LOOP_SESSION)).toBe(true)
    expect(hasPendingLoopChecksForSession('other-session')).toBe(false)
    expect(listPendingLoopCheckLabels(PROJECT_ID, LOOP_NAME)).toEqual(['`echo queued` (lead-loop, ticket #2)'])
    const runtime = buildLoopRuntime(testDb.db, { projectId: PROJECT_ID })
    const handoff = await runtime.loop.recordHandoff({
      sessionId: LOOP_SESSION,
      tool: LOOP_HANDOFF_TOOL_NAME,
      args: {},
    })
    expect(handoff.ok).toBe(false)
    if (!handoff.ok) {
      expect(handoff.error).toContain('Wait for these background loop-check runs to finish')
      expect(handoff.error).toContain('`echo queued`')
    }

    heldShell.resolve({ exitCode: 0, output: 'held\n' })
    await runHeld
    await vi.waitFor(() => expect(promptAsync).toHaveBeenCalledTimes(1))
    expect(hasPendingLoopChecksForSession(LOOP_SESSION)).toBe(false)
  })
})
