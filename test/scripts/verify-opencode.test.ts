import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, test } from 'vitest'
import {
  analyzeEventLog,
  checkAgentsOutput,
  checkServerLog,
  parseOpencodeVersion,
  parseVerifyArgs,
  readOpencodeConfig,
  resolveCliPackage,
} from '../../scripts/verify-opencode'

const ALL_AGENTS = ['architect', 'auditor', 'auditor-loop', 'code', 'code-loop', 'minion'] as const

function eventLine(instance: string, type: string, sid: string): string {
  return JSON.stringify({ instance, type, sid })
}

describe('parseVerifyArgs', () => {
  test('defaults to latest with no arguments', () => {
    expect(parseVerifyArgs([])).toEqual({
      version: 'latest',
      bin: undefined,
      skipBuild: false,
      skipTypes: false,
      skipTui: false,
      keepTemp: false,
      help: false,
    })
  })

  test('reads a positional version', () => {
    expect(parseVerifyArgs(['2.4.4']).version).toBe('2.4.4')
  })

  test('reads a positional version after flags', () => {
    expect(parseVerifyArgs(['--skip-build', '2.4.4']).version).toBe('2.4.4')
  })

  test('reads --bin with a space-separated value and skips it as positional', () => {
    const args = parseVerifyArgs(['--bin', '/opt/opencode'])
    expect(args.bin).toBe('/opt/opencode')
    expect(args.version).toBeUndefined()
  })

  test('reads --bin with an equals-separated value', () => {
    const args = parseVerifyArgs(['--bin=/opt/opencode'])
    expect(args.bin).toBe('/opt/opencode')
    expect(args.version).toBeUndefined()
  })

  test('reads a positional version alongside --bin', () => {
    const args = parseVerifyArgs(['--bin', '/opt/opencode', '2.4.4'])
    expect(args.bin).toBe('/opt/opencode')
    expect(args.version).toBe('2.4.4')
  })

  test('reads every skip and keep flag', () => {
    expect(parseVerifyArgs(['--skip-build', '--skip-types', '--skip-tui', '--keep-temp'])).toMatchObject({
      skipBuild: true,
      skipTypes: true,
      skipTui: true,
      keepTemp: true,
    })
  })

  test('reads help flags', () => {
    expect(parseVerifyArgs(['--help']).help).toBe(true)
    expect(parseVerifyArgs(['-h']).help).toBe(true)
  })
})

describe('resolveCliPackage', () => {
  test('maps every supported platform and architecture', () => {
    expect(resolveCliPackage('darwin', 'arm64')).toBe('@opencode/cli-darwin-arm64')
    expect(resolveCliPackage('darwin', 'x64')).toBe('@opencode/cli-darwin-x64')
    expect(resolveCliPackage('linux', 'arm64')).toBe('@opencode/cli-linux-arm64')
    expect(resolveCliPackage('linux', 'x64')).toBe('@opencode/cli-linux-x64')
  })

  test('throws for an unsupported platform and architecture', () => {
    expect(() => resolveCliPackage('win32', 'x64')).toThrow(/Unsupported platform\/arch/)
  })
})

describe('parseOpencodeVersion', () => {
  test('parses a full version line', () => {
    expect(parseOpencodeVersion('opencode v2.4.4\n')).toBe('2.4.4')
  })

  test('parses a prerelease version', () => {
    expect(parseOpencodeVersion('2.4.4-rc.1')).toBe('2.4.4-rc.1')
  })

  test('throws when no version is present', () => {
    expect(() => parseOpencodeVersion('not a version')).toThrow()
  })
})

describe('checkAgentsOutput', () => {
  test('accepts output containing every expected agent', () => {
    expect(checkAgentsOutput(ALL_AGENTS.join(' '), ALL_AGENTS)).toEqual({ ok: true, missing: [] })
  })

  test('reports missing agents', () => {
    expect(checkAgentsOutput('architect auditor code', ALL_AGENTS)).toEqual({
      ok: false,
      missing: ['auditor-loop', 'code-loop', 'minion'],
    })
  })
})

describe('checkServerLog', () => {
  test('accepts a clean log that records the plugin load', () => {
    const result = checkServerLog('msg="loading plugin" id=/plugin/opencode-forge.js role=server')
    expect(result).toEqual({ ok: true, hasPluginLoad: true, errorLines: [], warnLines: [] })
  })

  test('fails when the plugin load is missing', () => {
    const result = checkServerLog('msg="starting server"')
    expect(result.ok).toBe(false)
    expect(result.hasPluginLoad).toBe(false)
  })

  test('collects error lines', () => {
    const result = checkServerLog('msg="loading plugin" id=/plugin/opencode-forge.js\nlevel=ERROR msg=boom')
    expect(result.ok).toBe(false)
    expect(result.errorLines).toHaveLength(1)
  })

  test('collects warn lines', () => {
    const result = checkServerLog('msg="loading plugin" id=/plugin/opencode-forge.js\nlevel=WARN msg=slow')
    expect(result.ok).toBe(false)
    expect(result.warnLines).toHaveLength(1)
  })
})

describe('analyzeEventLog', () => {
  const host = '/tmp/forge-probe-proj'
  const worktree = '/tmp/forge-probe-wt'

  test('accepts a single-location stream with execution brackets', () => {
    const lines = [
      eventLine(host, 'session.execution.started', 's1'),
      eventLine(host, 'session.execution.succeeded', 's1'),
      eventLine(host, 'message.part.updated', 's1'),
    ]
    const summary = analyzeEventLog(lines, host, worktree)
    expect(summary).toMatchObject({
      total: 3,
      statusCount: 0,
      idleCount: 0,
      executionStarted: 1,
      executionSucceeded: 1,
      hostSawWorktreeEvents: false,
      ok: true,
    })
  })

  test('detects cross-location delivery for a worktree session recorded by the host', () => {
    const lines = [
      eventLine(host, 'session.execution.started', 'host-session'),
      eventLine(host, 'session.execution.succeeded', 'host-session'),
      eventLine(worktree, 'session.execution.started', 'wt-session'),
      eventLine(worktree, 'session.execution.succeeded', 'wt-session'),
      eventLine(host, 'session.execution.started', 'wt-session'),
      eventLine(host, 'session.execution.succeeded', 'wt-session'),
    ]
    const summary = analyzeEventLog(lines, host, worktree)
    expect(summary.hostSawWorktreeEvents).toBe(true)
    expect(summary.executionStarted).toBe(3)
    expect(summary.executionSucceeded).toBe(3)
    expect(summary.ok).toBe(true)
  })

  test('fails when session.status or session.idle appears', () => {
    const lines = [
      eventLine(host, 'session.execution.started', 's1'),
      eventLine(host, 'session.execution.succeeded', 's1'),
      eventLine(host, 'session.status', 's1'),
      eventLine(host, 'session.idle', 's1'),
    ]
    const summary = analyzeEventLog(lines, host, worktree)
    expect(summary.statusCount).toBe(1)
    expect(summary.idleCount).toBe(1)
    expect(summary.ok).toBe(false)
  })

  test('fails when the execution brackets are missing', () => {
    const lines = [eventLine(host, 'message.part.updated', 's1')]
    const summary = analyzeEventLog(lines, host, worktree)
    expect(summary.executionStarted).toBe(0)
    expect(summary.executionSucceeded).toBe(0)
    expect(summary.ok).toBe(false)
  })

  test('ignores blank and malformed lines', () => {
    const summary = analyzeEventLog(['', '{not json}', eventLine(host, 'session.execution.started', 's1')], host, worktree)
    expect(summary.total).toBe(1)
  })

  test('requires the configured minimum number of execution brackets', () => {
    const single = [
      eventLine(host, 'session.execution.started', 's1'),
      eventLine(host, 'session.execution.succeeded', 's1'),
    ]
    expect(analyzeEventLog(single, host, worktree, 2).ok).toBe(false)
    const double = [
      ...single,
      eventLine(worktree, 'session.execution.started', 's2'),
      eventLine(worktree, 'session.execution.succeeded', 's2'),
    ]
    const summary = analyzeEventLog(double, host, worktree, 2)
    expect(summary.executionStarted).toBe(2)
    expect(summary.executionSucceeded).toBe(2)
    expect(summary.ok).toBe(true)
  })
})

describe('readOpencodeConfig', () => {
  function withConfigFile(content: string | undefined, run: (path: string) => void): void {
    const dir = mkdtempSync(join(tmpdir(), 'forge-verify-config-'))
    try {
      const path = join(dir, 'opencode.json')
      if (content !== undefined) writeFileSync(path, content)
      run(path)
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  }

  test('returns an empty object when the file is missing', () => {
    withConfigFile(undefined, path => {
      expect(readOpencodeConfig(path)).toEqual({})
    })
  })

  test('preserves existing fields in valid JSON', () => {
    withConfigFile(JSON.stringify({ plugin: ['./forge.js'], model: 'stub/m' }), path => {
      expect(readOpencodeConfig(path)).toEqual({ plugin: ['./forge.js'], model: 'stub/m' })
    })
  })

  test('throws on invalid JSON', () => {
    withConfigFile('{ "model": ', path => {
      expect(() => readOpencodeConfig(path)).toThrow(/Failed to parse/)
    })
  })

  test('throws on JSONC with comments', () => {
    withConfigFile('{\n  // comment\n  "model": "a/b"\n}\n', path => {
      expect(() => readOpencodeConfig(path)).toThrow(/Failed to parse/)
    })
  })

  test('throws on non-object JSON', () => {
    withConfigFile('"text"', path => {
      expect(() => readOpencodeConfig(path)).toThrow(/Invalid opencode config/)
    })
    withConfigFile(JSON.stringify(['a']), path => {
      expect(() => readOpencodeConfig(path)).toThrow(/Invalid opencode config/)
    })
  })
})

describe('verify-opencode host service isolation', () => {
  const source = readFileSync(join(process.cwd(), 'scripts/verify-opencode.ts'), 'utf-8')

  test('never invokes opencode service or --service', () => {
    expect(source).not.toMatch(/\[\s*['"]service['"]/)
    expect(source).not.toContain('--service')
  })

  test('every opencode run, debug, and session invocation passes --standalone or --server', () => {
    const calls = [...source.matchAll(/\[\s*['"](?:run|debug|session)['"][^\]]*\]/g)]
    expect(calls.length).toBeGreaterThan(0)
    for (const match of calls) {
      expect(match[0]).toMatch(/['"]--(?:standalone|server)['"]/)
    }
  })

  test('isolated serve binds explicitly to 127.0.0.1 and an ephemeral --port', () => {
    const calls = [...source.matchAll(/\[\s*['"]serve['"][^\]]*\]/g)]
    expect(calls.length).toBeGreaterThan(0)
    for (const match of calls) {
      expect(match[0]).toContain("'--hostname', '127.0.0.1'")
      expect(match[0]).toContain("'--port'")
    }
  })
})
