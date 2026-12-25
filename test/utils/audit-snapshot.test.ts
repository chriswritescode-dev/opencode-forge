import { describe, it, expect, afterEach, vi } from 'vitest'
import { execSync } from 'child_process'
import { randomBytes } from 'crypto'
import { isAbsolute, join } from 'path'
import { tmpdir } from 'os'
import { appendFileSync, chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, symlinkSync, writeFileSync } from 'fs'
import { captureAuditSnapshot, compareAuditSnapshots, computeWorktreeState, deleteAuditSnapshot, listSnapshotChangedRanges } from '../../src/utils/audit-snapshot'
import { SANDBOX_CACHE_DIR } from '../../src/sandbox/msb'
import type { Logger } from '../../src/types'

const runCommandState = vi.hoisted(() => ({
  intercept: null as null | ((command: string, args: string[]) => { exitCode: number; stdout: string; stderr: string } | undefined),
}))

vi.mock('../../src/sandbox/process', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../src/sandbox/process')>()
  return {
    ...actual,
    runCommand: (command: string, args: string[], opts: Parameters<typeof actual.runCommand>[2]) => {
      const scripted = runCommandState.intercept?.(command, args)
      if (scripted) return Promise.resolve(scripted)
      return actual.runCommand(command, args, opts)
    },
  }
})

const logger = { log: vi.fn(), error: vi.fn(), debug: vi.fn() } as unknown as Logger

const tempDirs: string[] = []

function initRepo(prefix: string, withCommit = true): string {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  tempDirs.push(dir)
  execSync('git init && git config user.email t@t && git config user.name t && git config core.excludesFile /dev/null', { cwd: dir, encoding: 'utf-8' })
  if (withCommit) {
    writeFileSync(join(dir, 'base.txt'), 'base\n', 'utf-8')
    writeFileSync(join(dir, 'gone.txt'), 'gone\n', 'utf-8')
    writeFileSync(join(dir, 'with space.txt'), 'spaced\n', 'utf-8')
    writeFileSync(join(dir, '.gitignore'), 'ignored.log\n', 'utf-8')
    execSync('git add -A && git commit -m init', { cwd: dir, encoding: 'utf-8' })
  }
  return dir
}

function gitOut(dir: string, args: string): string {
  return execSync(`git ${args}`, { cwd: dir, encoding: 'utf-8' })
}

function treePaths(dir: string, commit: string): string[] {
  return gitOut(dir, `ls-tree -r --name-only ${commit}`).split('\n').filter((line) => line.length > 0)
}

function hexSha(): string {
  return randomBytes(20).toString('hex')
}

function auditRef(): string {
  return `refs/forge/audits/${hexSha()}`
}

function headSha(dir: string): string {
  return gitOut(dir, 'rev-parse HEAD').trim()
}

function indexBytes(dir: string): Buffer {
  const raw = gitOut(dir, 'rev-parse --git-path index').trim()
  const path = isAbsolute(raw) ? raw : join(dir, raw)
  return existsSync(path) ? readFileSync(path) : Buffer.alloc(0)
}

function refExists(dir: string, ref: string): boolean {
  try {
    execSync(`git show-ref --verify --quiet ${ref}`, { cwd: dir, stdio: 'ignore' })
    return true
  } catch {
    return false
  }
}

function scanTempDirs(): string[] {
  return readdirSync(tmpdir()).filter((name) => name.startsWith('forge-audit-snapshot-'))
}

afterEach(() => {
  runCommandState.intercept = null
  for (const dir of tempDirs.splice(0)) {
    if (existsSync(dir)) rmSync(dir, { recursive: true, force: true })
  }
})

describe('captureAuditSnapshot', () => {
  it('captures staged, unstaged, deleted, new, ignored, and spaced-name files correctly', async () => {
    const repo = initRepo('audit-snapshot-capture-')
    writeFileSync(join(repo, 'base.txt'), 'modified\n', 'utf-8')
    rmSync(join(repo, 'gone.txt'))
    writeFileSync(join(repo, 'staged-new.txt'), 'staged\n', 'utf-8')
    execSync('git add staged-new.txt', { cwd: repo, encoding: 'utf-8' })
    writeFileSync(join(repo, 'untracked.txt'), 'untracked\n', 'utf-8')
    writeFileSync(join(repo, 'ignored.log'), 'ignored\n', 'utf-8')
    const ref = auditRef()

    const snapshot = await captureAuditSnapshot(repo, ref, logger)

    expect(snapshot.ref).toBe(ref)
    expect(snapshot.commit).toMatch(/^[0-9a-f]{40}$/)
    const paths = treePaths(repo, snapshot.commit)
    expect(paths).toContain('with space.txt')
    expect(paths).toContain('staged-new.txt')
    expect(paths).toContain('untracked.txt')
    expect(paths).toContain('base.txt')
    expect(paths).not.toContain('gone.txt')
    expect(paths).not.toContain('ignored.log')
    expect(gitOut(repo, `show ${snapshot.commit}:base.txt`)).toBe('modified\n')
    expect(gitOut(repo, `show ${snapshot.commit}:staged-new.txt`)).toBe('staged\n')
    expect(gitOut(repo, `rev-parse ${ref}`).trim()).toBe(snapshot.commit)
  })

  it('preserves 100755 when a committed executable file has host mode 0o644', async () => {
    const repo = initRepo('audit-snapshot-mode-')
    const script = join(repo, 'run.sh')
    writeFileSync(script, '#!/bin/sh\necho hi\n', 'utf-8')
    chmodSync(script, 0o755)
    execSync('git add run.sh && git commit -q -m script', { cwd: repo, encoding: 'utf-8' })
    chmodSync(script, 0o644)

    const snapshot = await captureAuditSnapshot(repo, auditRef(), logger)

    expect(gitOut(repo, `ls-tree ${snapshot.commit} run.sh`).split(' ')[0]).toBe('100755')
  })

  it('preserves 100755 for a new untracked executable file', async () => {
    const repo = initRepo('audit-snapshot-new-mode-')
    const script = join(repo, 'new.sh')
    writeFileSync(script, '#!/bin/sh\necho hi\n', 'utf-8')
    chmodSync(script, 0o755)

    const snapshot = await captureAuditSnapshot(repo, auditRef(), logger)

    expect(gitOut(repo, `ls-tree ${snapshot.commit} new.sh`).split(' ')[0]).toBe('100755')
  })

  it('uses sandbox executable modes when the host sees 0o644 for a new file', async () => {
    const repo = initRepo('audit-snapshot-sandbox-mode-')
    const script = join(repo, 'new.sh')
    writeFileSync(script, '#!/bin/sh\necho hi\n', 'utf-8')
    chmodSync(script, 0o644)

    const snapshot = await captureAuditSnapshot(repo, auditRef(), logger, {
      containerName: 'test-container',
      worktreeDir: repo,
      runtime: {
        exec: async (_container, _command, opts) => {
          expect(opts?.cwd).toBe(repo)
          return { exitCode: 0, stdout: './new.sh\0', stderr: '' }
        },
      },
    })

    expect(gitOut(repo, `ls-tree ${snapshot.commit} new.sh`).split(' ')[0]).toBe('100755')
  })

  it('applies sandbox executable modes to special untracked filenames via stdin', async () => {
    const repo = initRepo('audit-snapshot-sandbox-special-')
    const names = ['-dash.sh', 'with space.sh', '[slug].sh']
    for (const name of names) {
      const script = join(repo, name)
      writeFileSync(script, '#!/bin/sh\necho hi\n', 'utf-8')
      chmodSync(script, 0o644)
    }

    const snapshot = await captureAuditSnapshot(repo, auditRef(), logger, {
      containerName: 'test-container',
      worktreeDir: repo,
      runtime: {
        exec: async (_container, _command, opts) => {
          expect(opts?.cwd).toBe(repo)
          return { exitCode: 0, stdout: names.map((name) => `./${name}\0`).join(''), stderr: '' }
        },
      },
    })

    const entries = gitOut(repo, `ls-tree -r ${snapshot.commit}`).split('\n')
    for (const name of names) {
      const entry = entries.find((line) => line.endsWith(`\t${name}`))
      expect(entry?.startsWith('100755 ')).toBe(true)
    }
  })

  it('excludes .forge and untracked opencode.jsonc but keeps tracked opencode.jsonc', async () => {
    const repo = initRepo('audit-snapshot-transient-')
    mkdirSync(join(repo, '.forge'))
    writeFileSync(join(repo, '.forge', 'state.json'), '{}\n', 'utf-8')
    writeFileSync(join(repo, 'opencode.jsonc'), '{}\n', 'utf-8')

    const snapshot = await captureAuditSnapshot(repo, auditRef(), logger)

    const paths = treePaths(repo, snapshot.commit)
    expect(paths.some((path) => path.startsWith('.forge/'))).toBe(false)
    expect(paths).not.toContain('opencode.jsonc')

    execSync('git add opencode.jsonc && git commit -m add-config', { cwd: repo, encoding: 'utf-8' })
    const trackedSnapshot = await captureAuditSnapshot(repo, auditRef(), logger)
    expect(treePaths(repo, trackedSnapshot.commit)).toContain('opencode.jsonc')
  })

  it('captures a worktree whose info/exclude lists .forge and opencode.jsonc', async () => {
    const repo = initRepo('audit-snapshot-info-exclude-')
    const excludePath = gitOut(repo, 'rev-parse --git-path info/exclude').trim()
    appendFileSync(isAbsolute(excludePath) ? excludePath : join(repo, excludePath), '.forge/\nopencode.jsonc\n', 'utf-8')
    mkdirSync(join(repo, '.forge'))
    writeFileSync(join(repo, '.forge', 'state.json'), '{}\n', 'utf-8')
    writeFileSync(join(repo, 'opencode.jsonc'), '{}\n', 'utf-8')

    const snapshot = await captureAuditSnapshot(repo, auditRef(), logger)

    const paths = treePaths(repo, snapshot.commit)
    expect(paths).toContain('base.txt')
    expect(paths.some((path) => path.startsWith('.forge/'))).toBe(false)
    expect(paths).not.toContain('opencode.jsonc')
  })

  it("excludes Forge's dangling .codegraph cache link when it is not git-ignored", async () => {
    const repo = initRepo('audit-snapshot-codegraph-')
    symlinkSync(join(SANDBOX_CACHE_DIR, 'codegraph'), join(repo, '.codegraph'))
    writeFileSync(join(repo, 'changed.txt'), 'changed\n', 'utf-8')

    const snapshot = await captureAuditSnapshot(repo, auditRef(), logger)

    const paths = treePaths(repo, snapshot.commit)
    expect(paths).toContain('changed.txt')
    expect(paths).not.toContain('.codegraph')
  })

  it('keeps a .codegraph directory the repository tracks, including its changes', async () => {
    const repo = initRepo('audit-snapshot-codegraph-tracked-')
    mkdirSync(join(repo, '.codegraph'))
    writeFileSync(join(repo, '.codegraph', 'config.json'), '{}\n', 'utf-8')
    execSync('git add -A && git commit -m "track codegraph"', { cwd: repo, encoding: 'utf-8' })
    writeFileSync(join(repo, '.codegraph', 'config.json'), '{"changed":true}\n', 'utf-8')

    const snapshot = await captureAuditSnapshot(repo, auditRef(), logger)

    expect(treePaths(repo, snapshot.commit)).toContain('.codegraph/config.json')
    expect(gitOut(repo, `show ${snapshot.commit}:.codegraph/config.json`)).toBe('{"changed":true}\n')
  })

  it('keeps a new, untracked .codegraph directory the repository adds', async () => {
    const repo = initRepo('audit-snapshot-codegraph-new-')
    mkdirSync(join(repo, '.codegraph'))
    writeFileSync(join(repo, '.codegraph', 'config.json'), '{}\n', 'utf-8')

    const snapshot = await captureAuditSnapshot(repo, auditRef(), logger)

    expect(treePaths(repo, snapshot.commit)).toContain('.codegraph/config.json')
  })

  it('captures a worktree whose info/exclude lists a dangling .codegraph symlink', async () => {
    const repo = initRepo('audit-snapshot-codegraph-exclude-')
    const excludePath = gitOut(repo, 'rev-parse --git-path info/exclude').trim()
    appendFileSync(isAbsolute(excludePath) ? excludePath : join(repo, excludePath), '.codegraph\n', 'utf-8')
    symlinkSync('/nonexistent', join(repo, '.codegraph'))
    writeFileSync(join(repo, 'changed.txt'), 'changed\n', 'utf-8')

    const snapshot = await captureAuditSnapshot(repo, auditRef(), logger)

    const paths = treePaths(repo, snapshot.commit)
    expect(paths).toContain('changed.txt')
    expect(paths).not.toContain('.codegraph')
  })

  it('excludes an opencode.jsonc that escapes the initial untracked listing', async () => {
    const repo = initRepo('audit-snapshot-late-config-')
    writeFileSync(join(repo, 'opencode.jsonc'), '{}\n', 'utf-8')
    runCommandState.intercept = (_command, args) => {
      if (args.includes('ls-files') && args.includes('--others') && !args.includes('--')) {
        return { exitCode: 0, stdout: '', stderr: '' }
      }
      return undefined
    }

    const snapshot = await captureAuditSnapshot(repo, auditRef(), logger)

    expect(treePaths(repo, snapshot.commit)).not.toContain('opencode.jsonc')
  })

  it('throws on untracked non-ignored secret-like files without creating the ref or temp dirs', async () => {
    const repo = initRepo('audit-snapshot-secret-')
    writeFileSync(join(repo, '.env.local'), 'SECRET=1\n', 'utf-8')
    const ref = auditRef()

    await expect(captureAuditSnapshot(repo, ref, logger)).rejects.toThrow(/secret-like/)
    expect(refExists(repo, ref)).toBe(false)
    expect(scanTempDirs()).toHaveLength(0)
  })

  it('throws on untracked non-ignored key files', async () => {
    const repo = initRepo('audit-snapshot-key-')
    writeFileSync(join(repo, 'server.pem'), '-----BEGIN\n', 'utf-8')
    await expect(captureAuditSnapshot(repo, auditRef(), logger)).rejects.toThrow(/secret-like/)
  })

  it('does not fail on secret-like files inside .forge and still excludes them', async () => {
    const repo = initRepo('audit-snapshot-forge-secret-')
    mkdirSync(join(repo, '.forge'))
    writeFileSync(join(repo, '.forge', 'cache.pem'), `-----BEGIN ${hexSha()}\n`, 'utf-8')
    const pemBlob = gitOut(repo, 'hash-object .forge/cache.pem').trim()

    const snapshot = await captureAuditSnapshot(repo, auditRef(), logger)

    expect(treePaths(repo, snapshot.commit).some((path) => path.startsWith('.forge/'))).toBe(false)
    expect(() => gitOut(repo, `cat-file -e ${pemBlob}`)).toThrow()
  })

  it('captures a worktree with a nested git repository inside an unignored .forge', async () => {
    const repo = initRepo('audit-snapshot-forge-nested-')
    const nested = join(repo, '.forge', 'nested')
    mkdirSync(nested, { recursive: true })
    execSync('git init && git config user.email t@t && git config user.name t && git commit --allow-empty -m inner-init', { cwd: nested, encoding: 'utf-8' })

    const snapshot = await captureAuditSnapshot(repo, auditRef(), logger)

    expect(treePaths(repo, snapshot.commit).some((path) => path.startsWith('.forge/'))).toBe(false)
  })

  it('detects a secret that escapes the untracked listing via post-stage verification', async () => {
    const repo = initRepo('audit-snapshot-raced-secret-')
    writeFileSync(join(repo, '.env'), 'SECRET=1\n', 'utf-8')
    const ref = auditRef()
    runCommandState.intercept = (_command, args) => {
      if (args.includes('ls-files') && args.includes('--others') && !args.includes('--')) {
        return { exitCode: 0, stdout: '', stderr: '' }
      }
      return undefined
    }

    await expect(captureAuditSnapshot(repo, ref, logger)).rejects.toThrow(/secret-like/)
    expect(refExists(repo, ref)).toBe(false)
  })

  it('allows ignored secret-like files and leaves them out of the snapshot', async () => {
    const repo = initRepo('audit-snapshot-ignored-secret-')
    writeFileSync(join(repo, '.gitignore'), 'ignored.log\n.env\n*.pem\nid_rsa\n', 'utf-8')
    execSync('git add .gitignore && git commit -m ignore-secrets', { cwd: repo, encoding: 'utf-8' })
    writeFileSync(join(repo, '.env'), 'SECRET=1\n', 'utf-8')
    writeFileSync(join(repo, 'id_rsa'), 'private\n', 'utf-8')

    const snapshot = await captureAuditSnapshot(repo, auditRef(), logger)

    const paths = treePaths(repo, snapshot.commit)
    expect(paths).not.toContain('.env')
    expect(paths).not.toContain('id_rsa')
  })

  it('includes tracked key files', async () => {
    const repo = initRepo('audit-snapshot-tracked-key-')
    writeFileSync(join(repo, 'server.key'), 'tracked-key\n', 'utf-8')
    execSync('git add server.key && git commit -m add-key', { cwd: repo, encoding: 'utf-8' })

    const snapshot = await captureAuditSnapshot(repo, auditRef(), logger)

    expect(treePaths(repo, snapshot.commit)).toContain('server.key')
  })

  it('leaves the user index, HEAD, and worktree files untouched', async () => {
    const repo = initRepo('audit-snapshot-clean-')
    writeFileSync(join(repo, 'staged-new.txt'), 'staged\n', 'utf-8')
    execSync('git add staged-new.txt', { cwd: repo, encoding: 'utf-8' })
    const beforeIndex = indexBytes(repo)
    const beforeHead = headSha(repo)
    const beforeBase = readFileSync(join(repo, 'base.txt'))

    await captureAuditSnapshot(repo, auditRef(), logger)

    expect(indexBytes(repo)).toEqual(beforeIndex)
    expect(headSha(repo)).toBe(beforeHead)
    expect(readFileSync(join(repo, 'base.txt'))).toEqual(beforeBase)
  })

  it('handles an unborn HEAD', async () => {
    const repo = initRepo('audit-snapshot-unborn-', false)
    writeFileSync(join(repo, 'first.txt'), 'first\n', 'utf-8')

    const snapshot = await captureAuditSnapshot(repo, auditRef(), logger)

    expect(snapshot.commit).toMatch(/^[0-9a-f]{40}$/)
    const commitObject = gitOut(repo, `cat-file -p ${snapshot.commit}`)
    expect(commitObject).not.toMatch(/^parent /m)
    expect(treePaths(repo, snapshot.commit)).toContain('first.txt')
  })

  it('supports a linked worktree without touching the main worktree index', async () => {
    const repo = initRepo('audit-snapshot-wt-')
    const worktree = join(repo, '..', `audit-wt-${hexSha().slice(0, 8)}`)
    tempDirs.push(worktree)
    execSync(`git worktree add "${worktree}" -b audit-wt-branch`, { cwd: repo, encoding: 'utf-8' })
    writeFileSync(join(worktree, 'wt-file.txt'), 'wt\n', 'utf-8')
    execSync('git add wt-file.txt', { cwd: worktree, encoding: 'utf-8' })
    const beforeIndex = indexBytes(repo)
    const beforeHead = headSha(repo)

    const snapshot = await captureAuditSnapshot(worktree, auditRef(), logger)

    const paths = treePaths(worktree, snapshot.commit)
    expect(paths).toContain('wt-file.txt')
    expect(paths).toContain('base.txt')
    expect(indexBytes(repo)).toEqual(beforeIndex)
    expect(headSha(repo)).toBe(beforeHead)
  })

  it('falls back when sparse checkout is enabled', async () => {
    const repo = initRepo('audit-snapshot-sparse-')
    execSync('git sparse-checkout init --cone', { cwd: repo, encoding: 'utf-8' })
    await expect(captureAuditSnapshot(repo, auditRef(), logger)).rejects.toThrow(/sparse checkout/)
  })

  it('falls back on skip-worktree and assume-unchanged entries', async () => {
    const repo = initRepo('audit-snapshot-flags-')
    execSync('git update-index --skip-worktree base.txt', { cwd: repo, encoding: 'utf-8' })
    await expect(captureAuditSnapshot(repo, auditRef(), logger)).rejects.toThrow(/unsupported entry flags/)
    execSync('git update-index --no-skip-worktree base.txt && git update-index --assume-unchanged base.txt', { cwd: repo, encoding: 'utf-8' })
    await expect(captureAuditSnapshot(repo, auditRef(), logger)).rejects.toThrow(/unsupported entry flags/)
  })

  it('captures clean submodules and falls back on dirty ones', async () => {
    const repo = initRepo('audit-snapshot-sub-')
    const inner = initRepo('audit-snapshot-sub-inner-')
    writeFileSync(join(inner, 'sub-file.txt'), 'sub\n', 'utf-8')
    execSync('git add sub-file.txt && git commit -m sub-commit', { cwd: inner, encoding: 'utf-8' })
    execSync(`git -c protocol.file.allow=always submodule add "${inner}" sub`, { cwd: repo, encoding: 'utf-8' })
    execSync('git commit -m add-submodule', { cwd: repo, encoding: 'utf-8' })

    const snapshot = await captureAuditSnapshot(repo, auditRef(), logger)
    const paths = treePaths(repo, snapshot.commit)
    expect(paths).toContain('sub')
    expect(paths).toContain('.gitmodules')

    writeFileSync(join(repo, 'sub', 'dirty.txt'), 'd\n', 'utf-8')
    await expect(captureAuditSnapshot(repo, auditRef(), logger)).rejects.toThrow(/submodule/)
  })

  it('falls back on an untracked nested git repository, dirty or clean', async () => {
    const repo = initRepo('audit-snapshot-nested-')
    const nested = join(repo, 'nested')
    mkdirSync(nested)
    execSync('git init && git config user.email t@t && git config user.name t && git commit --allow-empty -m inner-init', { cwd: nested, encoding: 'utf-8' })
    writeFileSync(join(nested, 'dirty.txt'), 'd\n', 'utf-8')
    const ref = auditRef()
    const beforeIndex = indexBytes(repo)
    const beforeHead = headSha(repo)

    await expect(captureAuditSnapshot(repo, ref, logger)).rejects.toThrow(/nested git/)
    expect(refExists(repo, ref)).toBe(false)

    rmSync(join(nested, 'dirty.txt'))
    await expect(captureAuditSnapshot(repo, auditRef(), logger)).rejects.toThrow(/nested git/)
    expect(refExists(repo, ref)).toBe(false)
    expect(indexBytes(repo)).toEqual(beforeIndex)
    expect(headSha(repo)).toBe(beforeHead)
  })

  it('rejects capturing over an existing audit ref', async () => {
    const repo = initRepo('audit-snapshot-collision-')
    const ref = auditRef()
    await captureAuditSnapshot(repo, ref, logger)
    await expect(captureAuditSnapshot(repo, ref, logger)).rejects.toThrow(/already exists/)
  })

  it('fails when the tree changes between the two capture passes', async () => {
    const repo = initRepo('audit-snapshot-unstable-')
    let writeTreeCalls = 0
    runCommandState.intercept = (_command, args) => {
      if (args.includes('write-tree')) {
        writeTreeCalls++
        if (writeTreeCalls === 2) {
          return { exitCode: 0, stdout: `${'f'.repeat(40)}\n`, stderr: '' }
        }
      }
      return undefined
    }
    const ref = auditRef()

    await expect(captureAuditSnapshot(repo, ref, logger)).rejects.toThrow(/unstable/)
    expect(refExists(repo, ref)).toBe(false)
    expect(scanTempDirs()).toHaveLength(0)
  })

  it('fails when HEAD moves during capture', async () => {
    const repo = initRepo('audit-snapshot-headmove-')
    let headProbes = 0
    runCommandState.intercept = (_command, args) => {
      if (args.includes('rev-parse') && args.includes('--verify') && args.includes('HEAD')) {
        headProbes++
        if (headProbes === 2) {
          return { exitCode: 0, stdout: `${'a'.repeat(40)}\n`, stderr: '' }
        }
      }
      return undefined
    }

    await expect(captureAuditSnapshot(repo, auditRef(), logger)).rejects.toThrow(/HEAD/)
  })

  it('cleans up temp files when capture fails mid-way', async () => {
    if (typeof process.getuid === 'function' && process.getuid() === 0) {
      return
    }
    const repo = initRepo('audit-snapshot-fail-')
    writeFileSync(join(repo, 'locked.txt'), 'x\n', 'utf-8')
    chmodSync(join(repo, 'locked.txt'), 0o000)
    try {
      await expect(captureAuditSnapshot(repo, auditRef(), logger)).rejects.toThrow()
    } finally {
      chmodSync(join(repo, 'locked.txt'), 0o644)
    }
    expect(scanTempDirs()).toHaveLength(0)
  })

  it('rejects invalid audit refs', async () => {
    const repo = initRepo('audit-snapshot-badref-')
    await expect(captureAuditSnapshot(repo, 'refs/heads/main', logger)).rejects.toThrow(/invalid audit ref/)
    await expect(captureAuditSnapshot(repo, 'refs/forge/other/x', logger)).rejects.toThrow(/invalid audit ref/)
    await expect(captureAuditSnapshot(repo, 'refs/forge/audits/', logger)).rejects.toThrow(/invalid audit ref/)
    await expect(captureAuditSnapshot(repo, 'refs/forge/audits/not-a-uuid', logger)).rejects.toThrow(/invalid audit ref/)
    await expect(captureAuditSnapshot(repo, `refs/forge/audits/${hexSha().toUpperCase()}`, logger)).rejects.toThrow(/invalid audit ref/)
    await expect(captureAuditSnapshot(repo, 'refs/forge/audits/../../refs/heads/main', logger)).rejects.toThrow(/invalid audit ref/)
    await expect(captureAuditSnapshot(repo, `refs/forge/audits/${'g'.repeat(40)}`, logger)).rejects.toThrow(/invalid audit ref/)
    await expect(captureAuditSnapshot(repo, '', logger)).rejects.toThrow(/invalid audit ref/)
  })

  it('throws a descriptive error outside a git repository', async () => {
    const nonRepo = mkdtempSync(join(tmpdir(), 'audit-snapshot-nonrepo-'))
    tempDirs.push(nonRepo)
    await expect(captureAuditSnapshot(nonRepo, auditRef(), logger)).rejects.toThrow(/not a git repository/i)
  })
})

describe('compareAuditSnapshots', () => {
  it('returns a stat and name-status summary between two snapshots', async () => {
    const repo = initRepo('audit-snapshot-compare-')
    const previous = await captureAuditSnapshot(repo, auditRef(), logger)
    writeFileSync(join(repo, 'base.txt'), 'changed\n', 'utf-8')
    writeFileSync(join(repo, 'added.txt'), 'added\n', 'utf-8')
    const current = await captureAuditSnapshot(repo, auditRef(), logger)

    const summary = await compareAuditSnapshots(repo, previous.commit, current.commit, logger)

    expect(summary).toContain('|')
    expect(summary).toContain('base.txt')
    expect(summary).toContain('added.txt')
    expect(summary).toContain('M\tbase.txt')
    expect(summary).toContain('A\tadded.txt')
  })

  it('returns an empty summary for identical snapshots', async () => {
    const repo = initRepo('audit-snapshot-compare-same-')
    const previous = await captureAuditSnapshot(repo, auditRef(), logger)
    const current = await captureAuditSnapshot(repo, auditRef(), logger)

    const summary = await compareAuditSnapshots(repo, previous.commit, current.commit, logger)

    expect(summary).toBe('')
  })

  it('rejects invalid commit SHAs', async () => {
    const repo = initRepo('audit-snapshot-compare-bad-')
    await expect(compareAuditSnapshots(repo, 'not-a-sha', hexSha(), logger)).rejects.toThrow(/invalid/)
    await expect(compareAuditSnapshots(repo, hexSha(), 'nothex', logger)).rejects.toThrow(/invalid/)
  })

  it('rejects commits missing from the repository', async () => {
    const repo = initRepo('audit-snapshot-compare-missing-')
    const current = await captureAuditSnapshot(repo, auditRef(), logger)
    await expect(compareAuditSnapshots(repo, '0'.repeat(40), current.commit, logger)).rejects.toThrow(/not found/)
    await expect(compareAuditSnapshots(repo, current.commit, '0'.repeat(40), logger)).rejects.toThrow(/not found/)
  })

  it('does not run an external diff helper', async () => {
    const repo = initRepo('audit-snapshot-compare-extdiff-')
    execSync(`git config diff.external "echo EXTERNAL_DIFF_RAN"`, { cwd: repo, encoding: 'utf-8' })
    const previous = await captureAuditSnapshot(repo, auditRef(), logger)
    writeFileSync(join(repo, 'base.txt'), 'changed\n', 'utf-8')
    const current = await captureAuditSnapshot(repo, auditRef(), logger)

    const summary = await compareAuditSnapshots(repo, previous.commit, current.commit, logger)

    expect(summary).toContain('base.txt')
    expect(summary).not.toContain('EXTERNAL_DIFF_RAN')
  })
})

describe('listSnapshotChangedRanges', () => {
  it('returns added and modified paths but not deleted ones between two snapshots', async () => {
    const repo = initRepo('audit-snapshot-changed-')
    const previous = await captureAuditSnapshot(repo, auditRef(), logger)
    writeFileSync(join(repo, 'base.txt'), 'changed\n', 'utf-8')
    writeFileSync(join(repo, 'added.txt'), 'added\n', 'utf-8')
    rmSync(join(repo, 'gone.txt'))
    const current = await captureAuditSnapshot(repo, auditRef(), logger)

    const ranges = await listSnapshotChangedRanges(repo, previous.commit, current.commit, logger)

    expect(Object.keys(ranges).sort()).toEqual(['added.txt', 'base.txt'])
    expect(ranges['base.txt']).toEqual([{ start: 1, end: 1 }])
    expect(ranges['added.txt']).toEqual([{ start: 1, end: 1 }])
  })

  it('does not mistake hunk lines that look like file headers for a new file', async () => {
    const repo = initRepo('audit-snapshot-changed-lookalike-')
    writeFileSync(join(repo, 'base.txt'), 'keep\n-- old\nkeep\n', 'utf-8')
    const previous = await captureAuditSnapshot(repo, auditRef(), logger)
    writeFileSync(join(repo, 'base.txt'), 'keep\n++ b/fake.txt\nkeep\nadded\n', 'utf-8')
    const current = await captureAuditSnapshot(repo, auditRef(), logger)

    const ranges = await listSnapshotChangedRanges(repo, previous.commit, current.commit, logger)

    expect(Object.keys(ranges)).toEqual(['base.txt'])
    expect(ranges['base.txt']).toEqual([
      { start: 2, end: 2 },
      { start: 4, end: 4 },
    ])
  })

  it('parses the diff the same way whatever prefix and color config the repository sets', async () => {
    const repo = initRepo('audit-snapshot-changed-config-')
    const previous = await captureAuditSnapshot(repo, auditRef(), logger)
    execSync('git config diff.noprefix true && git config diff.mnemonicPrefix true && git config color.ui always', { cwd: repo })
    writeFileSync(join(repo, 'base.txt'), 'changed\n', 'utf-8')
    const current = await captureAuditSnapshot(repo, auditRef(), logger)

    const ranges = await listSnapshotChangedRanges(repo, previous.commit, current.commit, logger)

    expect(ranges).toEqual({ 'base.txt': [{ start: 1, end: 1 }] })
  })

  it('names the git subcommand, not a -c value, when the diff fails', async () => {
    const repo = initRepo('audit-snapshot-changed-fail-')
    const current = await captureAuditSnapshot(repo, auditRef(), logger)

    await expect(listSnapshotChangedRanges(repo, current.commit, 'f'.repeat(40), logger)).rejects.toThrow(/^git diff failed/)
  })

  it('reports the new-side range of every modified hunk', async () => {
    const repo = initRepo('audit-snapshot-changed-hunks-')
    const lines = Array.from({ length: 20 }, (_, index) => `line ${index + 1}`)
    writeFileSync(join(repo, 'base.txt'), `${lines.join('\n')}\n`, 'utf-8')
    const previous = await captureAuditSnapshot(repo, auditRef(), logger)
    lines[1] = 'changed 2'
    lines[5] = 'changed 6'
    lines[6] = 'new 7'
    writeFileSync(join(repo, 'base.txt'), `${lines.join('\n')}\n`, 'utf-8')
    const current = await captureAuditSnapshot(repo, auditRef(), logger)

    const ranges = await listSnapshotChangedRanges(repo, previous.commit, current.commit, logger)

    expect(ranges['base.txt']).toEqual([
      { start: 2, end: 2 },
      { start: 6, end: 7 },
    ])
  })

  it('maps a pure deletion to the line the removed content collapsed onto', async () => {
    const repo = initRepo('audit-snapshot-changed-deletion-')
    const previous = await captureAuditSnapshot(repo, auditRef(), logger)
    writeFileSync(join(repo, 'base.txt'), '', 'utf-8')
    const current = await captureAuditSnapshot(repo, auditRef(), logger)

    const ranges = await listSnapshotChangedRanges(repo, previous.commit, current.commit, logger)

    expect(ranges['base.txt']).toEqual([{ start: 1, end: 1 }])
  })

  it('keeps a binary file as a changed path with no line ranges', async () => {
    const repo = initRepo('audit-snapshot-changed-binary-')
    writeFileSync(join(repo, 'image.bin'), Buffer.from([0, 1, 2]))
    const previous = await captureAuditSnapshot(repo, auditRef(), logger)
    writeFileSync(join(repo, 'image.bin'), Buffer.from([0, 1, 3]))
    const current = await captureAuditSnapshot(repo, auditRef(), logger)

    const ranges = await listSnapshotChangedRanges(repo, previous.commit, current.commit, logger)

    expect(ranges['image.bin']).toEqual([])
  })

  it('keeps a path containing a space as it is', async () => {
    const repo = initRepo('audit-snapshot-changed-space-')
    const previous = await captureAuditSnapshot(repo, auditRef(), logger)
    writeFileSync(join(repo, 'with space.txt'), 'changed\n', 'utf-8')
    const current = await captureAuditSnapshot(repo, auditRef(), logger)

    const ranges = await listSnapshotChangedRanges(repo, previous.commit, current.commit, logger)

    expect(Object.keys(ranges)).toEqual(['with space.txt'])
    expect(ranges['with space.txt']).toEqual([{ start: 1, end: 1 }])
  })

  it('resolves a parent-relative from ref', async () => {
    const repo = initRepo('audit-snapshot-changed-parent-')
    const previous = await captureAuditSnapshot(repo, auditRef(), logger)
    writeFileSync(join(repo, 'base.txt'), 'changed\n', 'utf-8')
    const current = await captureAuditSnapshot(repo, auditRef(), logger)

    const ranges = await listSnapshotChangedRanges(repo, `${current.commit}^`, current.commit, logger)

    expect(ranges).toEqual({ 'base.txt': [{ start: 1, end: 1 }] })
    expect(previous.commit).not.toBe(current.commit)
  })

  it('rejects invalid commit SHAs', async () => {
    const repo = initRepo('audit-snapshot-changed-bad-')
    const current = await captureAuditSnapshot(repo, auditRef(), logger)
    await expect(listSnapshotChangedRanges(repo, 'not-a-sha', current.commit, logger)).rejects.toThrow(/invalid/)
    await expect(listSnapshotChangedRanges(repo, `${'z'.repeat(40)}^`, current.commit, logger)).rejects.toThrow(/invalid/)
    await expect(listSnapshotChangedRanges(repo, current.commit, 'nothex', logger)).rejects.toThrow(/invalid/)
  })
})

describe('computeWorktreeState', () => {
  function objectListing(repoDir: string): string[] {
    const raw = gitOut(repoDir, 'rev-parse --git-path objects').trim()
    const objectsDir = isAbsolute(raw) ? raw : join(repoDir, raw)
    const entries: string[] = []
    const walk = (dir: string, prefix: string): void => {
      for (const entry of readdirSync(dir, { withFileTypes: true })) {
        const rel = prefix ? `${prefix}/${entry.name}` : entry.name
        if (entry.isDirectory()) walk(join(dir, entry.name), rel)
        else entries.push(rel)
      }
    }
    walk(objectsDir, '')
    return entries.sort()
  }

  it('returns the same hash for the same working content', async () => {
    const repo = initRepo('worktree-state-same-')

    const first = await computeWorktreeState(repo, logger)
    const second = await computeWorktreeState(repo, logger)

    expect(first).toMatch(/^[0-9a-f]{40}$/)
    expect(second).toBe(first)
  })

  it('changes on edit, untracked add, and delete', async () => {
    const repo = initRepo('worktree-state-change-')
    const initial = await computeWorktreeState(repo, logger)

    writeFileSync(join(repo, 'base.txt'), 'edited\n', 'utf-8')
    const edited = await computeWorktreeState(repo, logger)
    expect(edited).not.toBe(initial)

    writeFileSync(join(repo, 'new.txt'), 'new\n', 'utf-8')
    const added = await computeWorktreeState(repo, logger)
    expect(added).not.toBe(edited)

    rmSync(join(repo, 'gone.txt'))
    const deleted = await computeWorktreeState(repo, logger)
    expect(deleted).not.toBe(added)
  })

  it('ignores files under .forge', async () => {
    const repo = initRepo('worktree-state-forge-')
    const before = await computeWorktreeState(repo, logger)

    mkdirSync(join(repo, '.forge', 'checks'), { recursive: true })
    writeFileSync(join(repo, '.forge', 'checks', 'ses.md'), 'report\n', 'utf-8')
    const after = await computeWorktreeState(repo, logger)

    expect(after).toBe(before)
  })

  it('does not throw on an untracked secret-like file and leaves the real index and object store unchanged', async () => {
    const repo = initRepo('worktree-state-secret-')
    writeFileSync(join(repo, '.env'), 'SECRET=1\n', 'utf-8')
    writeFileSync(join(repo, 'staged.txt'), 'staged\n', 'utf-8')
    execSync('git add staged.txt', { cwd: repo, encoding: 'utf-8' })
    const beforeIndex = indexBytes(repo)
    const beforeObjects = objectListing(repo)
    const beforeHead = headSha(repo)

    const state = await computeWorktreeState(repo, logger)

    expect(state).toMatch(/^[0-9a-f]{40}$/)
    expect(indexBytes(repo)).toEqual(beforeIndex)
    expect(objectListing(repo)).toEqual(beforeObjects)
    expect(headSha(repo)).toBe(beforeHead)
  })

  it('works in a linked worktree without touching the main worktree index', async () => {
    const repo = initRepo('worktree-state-linked-')
    const worktree = join(repo, '..', `worktree-state-wt-${hexSha().slice(0, 8)}`)
    tempDirs.push(worktree)
    execSync(`git worktree add "${worktree}" -b worktree-state-branch`, { cwd: repo, encoding: 'utf-8' })
    writeFileSync(join(worktree, 'wt-file.txt'), 'wt\n', 'utf-8')
    const beforeMainIndex = indexBytes(repo)
    const beforeMainObjects = objectListing(repo)

    const first = await computeWorktreeState(worktree, logger)
    expect(first).toMatch(/^[0-9a-f]{40}$/)
    expect(indexBytes(repo)).toEqual(beforeMainIndex)
    expect(objectListing(repo)).toEqual(beforeMainObjects)

    writeFileSync(join(worktree, 'wt-file.txt'), 'changed\n', 'utf-8')
    const second = await computeWorktreeState(worktree, logger)
    expect(second).not.toBe(first)
  })
})

describe('deleteAuditSnapshot', () => {
  it('deletes an existing audit ref', async () => {
    const repo = initRepo('audit-snapshot-delete-')
    const ref = auditRef()
    await captureAuditSnapshot(repo, ref, logger)
    expect(refExists(repo, ref)).toBe(true)

    await deleteAuditSnapshot(repo, ref, logger)

    expect(refExists(repo, ref)).toBe(false)
  })

  it('throws when deleting a nonexistent ref', async () => {
    const repo = initRepo('audit-snapshot-delete-missing-')
    await expect(deleteAuditSnapshot(repo, auditRef(), logger)).rejects.toThrow(/not found/)
  })

  it('throws on invalid refs', async () => {
    const repo = initRepo('audit-snapshot-delete-bad-')
    await expect(deleteAuditSnapshot(repo, 'refs/heads/main', logger)).rejects.toThrow(/invalid audit ref/)
  })
})
