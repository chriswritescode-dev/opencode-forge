import { describe, test, expect, beforeEach, afterEach } from 'vitest'
import { collectSessionTreeUsage, createUsageCapture } from '../../src/loop/runtime-usage'
import { createLoopSessionUsageRepo } from '../../src/storage/repos/loop-session-usage-repo'
import { createTestDb, type TestDb } from '../helpers/test-db'
import { createFakeForgeClient } from '../helpers/fake-client'
import { createMockLogger } from '../helpers/logger'

function assistantMessages(cost: number) {
  return [{
    info: {
      role: 'assistant',
      cost,
      tokens: { input: 10, output: 5, reasoning: 0, cache: { read: 0, write: 0 } },
    },
    parts: [],
  }]
}

function session(id: string, parentID?: string) {
  return {
    id,
    slug: id,
    projectID: 'proj',
    directory: '/tmp/wt',
    title: id,
    version: '1',
    time: { created: 1, updated: 1 },
    ...(parentID ? { parentID } : {}),
  }
}

describe('collectSessionTreeUsage', () => {
  test('collects root first then descendants, with lead children attributed to code', async () => {
    const childrenBySession: Record<string, ReturnType<typeof session>[]> = {
      root: [session('child', 'root')],
      child: [session('grandchild', 'child')],
    }
    const costs: Record<string, number> = { root: 1, child: 2, grandchild: 3 }
    const { client } = createFakeForgeClient({
      session: {
        children: async (params: unknown) => childrenBySession[(params as { sessionID: string }).sessionID] ?? [],
        messages: async (params: unknown) => assistantMessages(costs[(params as { sessionID: string }).sessionID]),
      },
    })

    const entries = await collectSessionTreeUsage(client, {
      sessionId: 'root',
      directory: '/tmp/wt',
      role: 'lead',
      fallbackModel: 'lead/model',
      childFallbackModel: 'minion/model',
    })

    expect(entries.map((entry) => entry.sessionId)).toEqual(['root', 'child', 'grandchild'])
    expect(entries.map((entry) => entry.role)).toEqual(['lead', 'code', 'code'])
    expect(entries.map((entry) => entry.summary.perModel[0].model)).toEqual(['lead/model', 'minion/model', 'minion/model'])
    expect(entries.map((entry) => entry.summary.totalCost)).toEqual([1, 2, 3])
  })

  test('children of a non-lead root keep the root role and fallback model', async () => {
    const { client } = createFakeForgeClient({
      session: {
        children: async () => [session('child', 'root')],
        messages: async () => assistantMessages(1),
      },
    })

    const entries = await collectSessionTreeUsage(client, {
      sessionId: 'root',
      directory: '/tmp/wt',
      role: 'auditor',
      fallbackModel: 'review/model',
      childFallbackModel: 'minion/model',
    })

    expect(entries.map((entry) => entry.role)).toEqual(['auditor', 'auditor'])
    expect(entries.map((entry) => entry.summary.perModel[0].model)).toEqual(['review/model', 'review/model'])
  })

  test('guards against parent cycles', async () => {
    const childrenBySession: Record<string, ReturnType<typeof session>[]> = {
      root: [session('child', 'root')],
      child: [session('root', 'child')],
    }
    const { client } = createFakeForgeClient({
      session: {
        children: async (params: unknown) => childrenBySession[(params as { sessionID: string }).sessionID] ?? [],
        messages: async () => assistantMessages(1),
      },
    })

    const entries = await collectSessionTreeUsage(client, {
      sessionId: 'root',
      directory: '/tmp/wt',
      role: 'lead',
    })

    expect(entries.map((entry) => entry.sessionId)).toEqual(['root', 'child'])
  })

  test('logs child list and child read failures without losing other sessions', async () => {
    const logger = createMockLogger()
    const { client } = createFakeForgeClient({
      session: {
        children: async (params: unknown) => {
          const sessionID = (params as { sessionID: string }).sessionID
          if (sessionID === 'root') return [session('bad', 'root'), session('good', 'root')]
          if (sessionID === 'good') throw new Error('list failed')
          return []
        },
        messages: async (params: unknown) => {
          const sessionID = (params as { sessionID: string }).sessionID
          if (sessionID === 'bad') throw new Error('read failed')
          return assistantMessages(2)
        },
      },
    })

    const entries = await collectSessionTreeUsage(client, {
      sessionId: 'root',
      directory: '/tmp/wt',
      role: 'lead',
      logger,
    })

    expect(entries.map((entry) => entry.sessionId)).toEqual(['root', 'good'])
    expect(logger.error).toHaveBeenCalledTimes(2)
  })
})

describe('captureLoopSessionUsage', () => {
  let testDb: TestDb

  beforeEach(() => {
    testDb = createTestDb()
    testDb.db.prepare(`
      INSERT INTO loops (project_id, loop_name, status, current_session_id, worktree, worktree_dir, project_dir, max_iterations, iteration, audit_count, error_count, phase, started_at)
      VALUES ('proj', 'loop', 'running', 'root', 0, '/tmp/wt', '/tmp/proj', 5, 0, 0, 0, 'coding', 1)
    `).run()
  })

  afterEach(() => {
    testDb.cleanup()
  })

  test('persists the whole session tree in one upsert', async () => {
    const repo = createLoopSessionUsageRepo(testDb.db)
    const { client } = createFakeForgeClient({
      session: {
        children: async (params: unknown) => {
          const sessionID = (params as { sessionID: string }).sessionID
          return sessionID === 'root' ? [session('child', 'root')] : []
        },
        messages: async (params: unknown) => assistantMessages((params as { sessionID: string }).sessionID === 'root' ? 0.01 : 0.02),
      },
    })
    const capture = createUsageCapture({
      client,
      logger: createMockLogger(),
      getConfig: () => ({ executionModel: 'configured/model' }),
      getLoopExecutionModel: () => 'minion/model',
      projectId: 'proj',
      loopSessionUsageRepo: repo,
    })

    await capture.captureLoopSessionUsage({
      loopName: 'loop',
      sessionId: 'root',
      directory: '/tmp/wt',
      role: 'lead',
      fallbackModel: 'lead/model',
    })

    const rows = repo.listSessionUsage('proj', 'loop')
    expect(rows).toHaveLength(2)
    expect(rows.find((row) => row.sessionId === 'root')).toMatchObject({ role: 'lead', model: 'lead/model', cost: 0.01 })
    expect(rows.find((row) => row.sessionId === 'child')).toMatchObject({ role: 'code', model: 'minion/model', cost: 0.02 })
  })

  test('re-capturing a tree replaces stale rows for every session in the tree', async () => {
    const repo = createLoopSessionUsageRepo(testDb.db)
    let suffix = 'old'
    const buildClient = () => createFakeForgeClient({
      session: {
        children: async (params: unknown) => {
          const sessionID = (params as { sessionID: string }).sessionID
          return sessionID === 'root' ? [session('child', 'root')] : []
        },
        messages: async (params: unknown) => [{
          info: {
            role: 'assistant',
            cost: 0.01,
            model: `${(params as { sessionID: string }).sessionID}-${suffix}`,
            tokens: { input: 10, output: 5, reasoning: 0, cache: { read: 0, write: 0 } },
          },
          parts: [],
        }],
      },
    })

    const firstCapture = createUsageCapture({
      client: buildClient().client,
      logger: createMockLogger(),
      getConfig: () => ({}),
      getLoopExecutionModel: () => undefined,
      projectId: 'proj',
      loopSessionUsageRepo: repo,
    })
    await firstCapture.captureLoopSessionUsage({
      loopName: 'loop',
      sessionId: 'root',
      directory: '/tmp/wt',
      role: 'lead',
    })

    suffix = 'new'
    const secondCapture = createUsageCapture({
      client: buildClient().client,
      logger: createMockLogger(),
      getConfig: () => ({}),
      getLoopExecutionModel: () => undefined,
      projectId: 'proj',
      loopSessionUsageRepo: repo,
    })
    await secondCapture.captureLoopSessionUsage({
      loopName: 'loop',
      sessionId: 'root',
      directory: '/tmp/wt',
      role: 'lead',
    })

    const rows = repo.listSessionUsage('proj', 'loop')
    expect(rows).toHaveLength(2)
    expect(rows.find((row) => row.sessionId === 'root')?.model).toBe('root-new')
    expect(rows.find((row) => row.sessionId === 'child')?.model).toBe('child-new')
  })
})
