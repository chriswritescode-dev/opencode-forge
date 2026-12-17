import { describe, it, expect, vi } from 'vitest'
import { resolveSandboxExecutableContext, querySandboxExecutablePaths, type SandboxExecutableContext, type SandboxExecutableManager } from '../../src/sandbox/executable-modes'
import type { SandboxRuntime } from '../../src/sandbox/msb'
import { createMockLogger } from '../helpers/logger'

type ExecResult = Awaited<ReturnType<SandboxRuntime['exec']>>

function createRuntime(result: ExecResult | Error) {
  const exec = vi.fn<SandboxRuntime['exec']>(async () => {
    if (result instanceof Error) throw result
    return result
  })
  return { runtime: { exec }, exec }
}

function createContext(result: ExecResult | Error, worktreeDir = '/worktree'): { sandbox: SandboxExecutableContext; exec: ReturnType<typeof createRuntime>['exec'] } {
  const { runtime, exec } = createRuntime(result)
  return {
    sandbox: { runtime, containerName: 'forge-test', worktreeDir },
    exec,
  }
}

describe('resolveSandboxExecutableContext', () => {
  it('returns null without a manager', () => {
    expect(resolveSandboxExecutableContext(null, { loopName: 'loop', sandbox: true, worktreeDir: '/worktree' })).toBeNull()
    expect(resolveSandboxExecutableContext(undefined, { loopName: 'loop', sandbox: true, worktreeDir: '/worktree' })).toBeNull()
  })

  it('returns null when the loop is not sandboxed or has no worktree', () => {
    const runtime = createRuntime({ exitCode: 0, stdout: '', stderr: '' }).runtime
    const manager: SandboxExecutableManager = {
      runtime,
      getActive: vi.fn(() => ({ containerName: 'forge-test' })),
    }
    expect(resolveSandboxExecutableContext(manager, { loopName: 'loop', sandbox: false, worktreeDir: '/worktree' })).toBeNull()
    expect(resolveSandboxExecutableContext(manager, { loopName: 'loop', sandbox: true })).toBeNull()
    expect(manager.getActive).not.toHaveBeenCalled()
  })

  it('returns null when no sandbox is active', () => {
    const runtime = createRuntime({ exitCode: 0, stdout: '', stderr: '' }).runtime
    const manager: SandboxExecutableManager = {
      runtime,
      getActive: vi.fn(() => null),
    }
    expect(resolveSandboxExecutableContext(manager, { loopName: 'loop', sandbox: true, worktreeDir: '/worktree' })).toBeNull()
  })

  it('resolves the active container and worktree', () => {
    const { runtime } = createRuntime({ exitCode: 0, stdout: '', stderr: '' })
    const manager: SandboxExecutableManager = {
      runtime,
      getActive: vi.fn(() => ({ containerName: 'forge-test' })),
    }
    expect(resolveSandboxExecutableContext(manager, { loopName: 'loop', sandbox: true, worktreeDir: '/worktree' })).toEqual({
      runtime,
      containerName: 'forge-test',
      worktreeDir: '/worktree',
    })
    expect(manager.getActive).toHaveBeenCalledWith('loop')
  })
})

describe('querySandboxExecutablePaths', () => {
  const logger = createMockLogger()

  it('returns an empty set without a sandbox or paths', async () => {
    expect([...await querySandboxExecutablePaths(null, ['a.sh'], logger)]).toEqual([])
    expect([...await querySandboxExecutablePaths(undefined, ['a.sh'], logger)]).toEqual([])

    const { sandbox, exec } = createContext({ exitCode: 0, stdout: './a.sh\0', stderr: '' })
    expect([...await querySandboxExecutablePaths(sandbox, [], logger)]).toEqual([])
    expect(exec).not.toHaveBeenCalled()
  })

  it('queries executable bits inside the container with a POSIX sh loop and parses NUL output', async () => {
    const { sandbox, exec } = createContext({ exitCode: 0, stdout: './bin/run.sh\0./with space.sh\0./not-listed.sh\0', stderr: '' })

    const result = await querySandboxExecutablePaths(sandbox, ['bin/run.sh', 'with space.sh', 'plain.txt'], logger)

    expect([...result].sort()).toEqual(['bin/run.sh', 'with space.sh'])
    expect(exec).toHaveBeenCalledTimes(1)
    const [containerName, command, opts] = exec.mock.calls[0]
    expect(containerName).toBe('forge-test')
    expect(opts).toEqual({ cwd: '/worktree', timeout: 30000 })
    expect(command).not.toContain('find -maxdepth')
    expect(command).toContain('| base64 --decode |')
    expect(command).toContain(`xargs -0 -r sh -c 'for p in "$@"; do [ ! -L "$p" ] && [ -f "$p" ] && [ -x "$p" ] && printf "%s\\0" "$p"; done' _`)
    const encoded = Buffer.from('./bin/run.sh\0./with space.sh\0./plain.txt\0', 'utf8').toString('base64')
    expect(command).toContain(`printf '%s' '${encoded}' |`)
  })

  it('falls back to an empty set on non-zero exit', async () => {
    const { sandbox } = createContext({ exitCode: 2, stdout: './a.sh\0', stderr: 'boom' })

    const result = await querySandboxExecutablePaths(sandbox, ['a.sh'], logger)

    expect([...result]).toEqual([])
    expect(logger.log).toHaveBeenCalledWith(expect.stringContaining('exit 2'))
  })

  it('falls back to an empty set when exec throws', async () => {
    const { sandbox } = createContext(new Error('container gone'))

    const result = await querySandboxExecutablePaths(sandbox, ['a.sh'], logger)

    expect([...result]).toEqual([])
    expect(logger.log).toHaveBeenCalledWith(expect.stringContaining('container gone'))
  })
})
