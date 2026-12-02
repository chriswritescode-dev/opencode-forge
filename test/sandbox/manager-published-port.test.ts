import { describe, expect, test } from 'vitest'
import { createServer } from 'node:net'
import { createSandboxManager } from '../../src/sandbox/manager'
import { isHostPortFree, orderPublishedPortCandidates, type PublishedPortRange } from '../../src/sandbox/published-port'
import { createMockSandboxRuntime } from '../helpers/sandbox-mocks'
import { createMockLogger } from '../helpers/logger'

async function findFreeRange(size: number): Promise<PublishedPortRange> {
  for (let attempt = 0; attempt < 100; attempt += 1) {
    const start = 20000 + Math.floor(Math.random() * 20000)
    const end = start + size - 1
    const free = await Promise.all(
      Array.from({ length: size }, (_, index) => isHostPortFree(start + index)),
    )
    if (free.every(Boolean)) return { start, end }
  }
  throw new Error(`could not find a free range of ${size} ports`)
}

type CreateOpts = { publishedPorts?: number[] }

describe('published port pairs', () => {
  test('splits the range into aligned pairs and leaves a trailing odd port unused', () => {
    const pairs = orderPublishedPortCandidates('forge-test', { start: 28100, end: 28105 })
    expect(pairs).toHaveLength(3)
    expect([...pairs].map((pair) => [...pair].sort((a, b) => a - b)).sort((a, b) => a[0] - b[0]))
      .toEqual([[28100, 28101], [28102, 28103], [28104, 28105]])

    const withOdd = orderPublishedPortCandidates('forge-test', { start: 28100, end: 28106 })
    expect(withOdd).toHaveLength(3)
    expect(withOdd.flat()).not.toContain(28106)
  })

  test('orders pairs from a stable offset derived from the key', () => {
    const range = { start: 28100, end: 28105 }
    expect(orderPublishedPortCandidates('forge-test', range)).toEqual(orderPublishedPortCandidates('forge-test', range))
    expect(new Set(orderPublishedPortCandidates('forge-test', range).flat()).size).toBe(6)
  })
})

describe('SandboxManager published ports', () => {
  test('assigns the first pair at the stable per-container offset and records it', async () => {
    const runtime = createMockSandboxRuntime()
    const logger = createMockLogger()
    const range = await findFreeRange(4)
    const manager = createSandboxManager(
      runtime,
      { image: 'img', resolvePublishedPortRange: () => range },
      logger,
    )

    await manager.start('test', '/path')

    const expected = orderPublishedPortCandidates('forge-test', range)[0]
    const createCalls = runtime.getCreateSandboxCalls()
    expect(createCalls).toHaveLength(1)
    expect((createCalls[0][2] as CreateOpts).publishedPorts).toEqual(expected)
    expect(manager.getActive('test')?.settings).toMatchObject({ publishedPorts: expected })
  })

  test('skips a pair when either of its ports is claimed by another host-session sandbox', async () => {
    const runtime = createMockSandboxRuntime()
    const logger = createMockLogger()
    const range = await findFreeRange(6)
    const candidates = orderPublishedPortCandidates('forge-test', range)
    runtime.setSandboxes(['forge-test', 'forge-host-session-other'])
    runtime.setSandboxSettings('forge-host-session-other', {
      cpus: 4,
      memoryMib: 8192,
      allowLan: false,
      publishedPorts: [candidates[0][1]],
    })
    const manager = createSandboxManager(
      runtime,
      { image: 'img', resolvePublishedPortRange: () => range },
      logger,
    )

    await manager.start('test', '/path')

    const createCalls = runtime.getCreateSandboxCalls()
    expect((createCalls[0][2] as CreateOpts).publishedPorts).toEqual(candidates[1])
  })

  test('ignores ports recorded on sandboxes outside the host-session key prefix', async () => {
    const runtime = createMockSandboxRuntime()
    const range = await findFreeRange(2)
    const candidates = orderPublishedPortCandidates('forge-test', range)
    runtime.setSandboxes(['forge-test', 'forge-some-loop'])
    runtime.setSandboxSettings('forge-some-loop', {
      cpus: 4,
      memoryMib: 8192,
      allowLan: false,
      publishedPorts: [candidates[0][0], candidates[0][1]],
    })
    const manager = createSandboxManager(
      runtime,
      { image: 'img', resolvePublishedPortRange: () => range },
      createMockLogger(),
    )

    await manager.start('test', '/path')

    const createCalls = runtime.getCreateSandboxCalls()
    expect((createCalls[0][2] as CreateOpts).publishedPorts).toEqual(candidates[0])
  })

  test('skips a pair when either of its ports is already bound on the host', async () => {
    const runtime = createMockSandboxRuntime()
    const logger = createMockLogger()
    const range = await findFreeRange(4)
    const candidates = orderPublishedPortCandidates('forge-test', range)
    const server = createServer()
    await new Promise<void>((resolve, reject) => {
      server.once('error', reject)
      server.listen(candidates[0][1], '127.0.0.1', resolve)
    })
    try {
      const manager = createSandboxManager(
        runtime,
        { image: 'img', resolvePublishedPortRange: () => range },
        logger,
      )

      await manager.start('test', '/path')

      const createCalls = runtime.getCreateSandboxCalls()
      expect((createCalls[0][2] as CreateOpts).publishedPorts).toEqual(candidates[1])
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()))
    }
  })

  test('treats a port bound only on IPv6 loopback as busy', async () => {
    const { start: port } = await findFreeRange(1)
    const server = createServer()
    const bound = await new Promise<boolean>((resolve) => {
      server.once('error', () => resolve(false))
      server.listen(port, '::1', () => resolve(true))
    })
    if (!bound) return
    try {
      expect(await isHostPortFree(port)).toBe(false)
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()))
    }
  })

  test('removes the failed sandbox after MsbPortInUseError and tries the next pair', async () => {
    const runtime = createMockSandboxRuntime()
    const logger = createMockLogger()
    const range = await findFreeRange(6)
    const candidates = orderPublishedPortCandidates('forge-test', range)
    runtime.setPublishedPortFailures(1)
    const manager = createSandboxManager(
      runtime,
      { image: 'img', resolvePublishedPortRange: () => range },
      logger,
    )

    await manager.start('test', '/path')

    const createCalls = runtime.getCreateSandboxCalls()
    expect(createCalls).toHaveLength(2)
    expect((createCalls[0][2] as CreateOpts).publishedPorts).toEqual(candidates[0])
    expect((createCalls[1][2] as CreateOpts).publishedPorts).toEqual(candidates[1])
    expect(runtime.getRemoveSandboxCalls()).toEqual(['forge-test'])
    expect(manager.getActive('test')?.settings).toMatchObject({ publishedPorts: candidates[1] })
  })

  test('creates without ports when every pair is taken', async () => {
    const runtime = createMockSandboxRuntime()
    const logger = createMockLogger()
    const range = await findFreeRange(2)
    runtime.setPublishedPortFailures(1)
    const manager = createSandboxManager(
      runtime,
      { image: 'img', resolvePublishedPortRange: () => range },
      logger,
    )

    await manager.start('test', '/path')

    const createCalls = runtime.getCreateSandboxCalls()
    expect(createCalls).toHaveLength(2)
    expect((createCalls[0][2] as CreateOpts).publishedPorts).toEqual([range.start, range.start + 1])
    expect(createCalls[1][2]).not.toHaveProperty('publishedPorts')
    expect(runtime.getRemoveSandboxCalls()).toEqual(['forge-test'])
    expect(manager.getActive('test')?.settings).not.toHaveProperty('publishedPorts')
  })

  test('creates without ports when no resolver is configured', async () => {
    const runtime = createMockSandboxRuntime()
    const manager = createSandboxManager(runtime, { image: 'img' }, createMockLogger())

    await manager.start('test', '/path')

    expect(runtime.getCreateSandboxCalls()[0][2]).not.toHaveProperty('publishedPorts')
    expect(manager.getActive('test')?.settings).not.toHaveProperty('publishedPorts')
  })

  test('creates without ports when the resolver returns undefined for the key', async () => {
    const runtime = createMockSandboxRuntime()
    const manager = createSandboxManager(
      runtime,
      { image: 'img', resolvePublishedPortRange: () => undefined },
      createMockLogger(),
    )

    await manager.start('loop', '/path')

    expect(runtime.getCreateSandboxCalls()[0][2]).not.toHaveProperty('publishedPorts')
    expect(manager.getActive('loop')?.settings).not.toHaveProperty('publishedPorts')
  })

  test('never picks ports when adopting an existing sandbox', async () => {
    const runtime = createMockSandboxRuntime()
    const range = await findFreeRange(2)
    const resolvePublishedPortRange = () => range
    const manager = createSandboxManager(
      runtime,
      { image: 'img', resolvePublishedPortRange },
      createMockLogger(),
    )
    runtime.setSandboxState('forge-test', 'running')
    runtime.setSandboxSettings('forge-test', {
      cpus: 2,
      memoryMib: 2048,
      allowLan: false,
      publishedPorts: [47123, 47124],
    })

    await manager.start('test', '/path')

    expect(runtime.getCreateSandboxCalls()).toHaveLength(0)
    expect(manager.getActive('test')?.settings).toEqual({
      cpus: 2,
      memoryMib: 2048,
      allowLan: false,
      publishedPorts: [47123, 47124],
    })
  })

  test('keeps the published ports when resizing an existing sandbox', async () => {
    const runtime = createMockSandboxRuntime()
    const manager = createSandboxManager(
      runtime,
      { image: 'img', resources: { cpus: '4', memory: '8g' }, resolveOverrides: () => ({ resources: { cpus: '6' } }) },
      createMockLogger(),
    )
    runtime.setSandboxState('forge-test', 'running')
    runtime.setSandboxSettings('forge-test', {
      cpus: 4,
      memoryMib: 8192,
      allowLan: false,
      publishedPorts: [47123, 47124],
    })

    await expect(manager.applyOverrides('test', '/path')).resolves.toBe('resized')

    expect(manager.getActive('test')?.settings).toEqual({
      cpus: 6,
      memoryMib: 8192,
      allowLan: false,
      publishedPorts: [47123, 47124],
    })
  })
})
