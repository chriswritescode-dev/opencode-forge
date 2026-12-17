import { execSync } from 'child_process'
import { chmodSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'
import { afterEach, describe, expect, it } from 'vitest'
import { createGitService } from '../../src/utils/git-service'
import { commitWorktreeChanges } from '../../src/workspace/worktree-commit'
import { createFakeGitService } from '../helpers/fake-git'

const logger = { log: () => {}, error: () => {}, debug: () => {} }
const tempDirs: string[] = []

function initRepo(): string {
  const dir = mkdtempSync(join(tmpdir(), 'worktree-commit-'))
  tempDirs.push(dir)
  execSync('git init -q && git config user.email t@t && git config user.name t && git config core.excludesFile /dev/null && git commit -q --allow-empty -m init', { cwd: dir })
  return dir
}

function git(dir: string, args: string): string {
  return execSync(`git ${args}`, { cwd: dir, encoding: 'utf-8' })
}

afterEach(() => {
  for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

describe('commitWorktreeChanges', () => {
  it("never commits Forge's .codegraph cache link and leaves it untracked in place", async () => {
    const dir = initRepo()
    symlinkSync('/opt/forge/cache/codegraph', join(dir, '.codegraph'))
    writeFileSync(join(dir, 'work.txt'), 'work\n')

    expect(await commitWorktreeChanges(createGitService(), logger, dir, 'section 1: work')).toBe('committed')

    expect(git(dir, 'show --name-only --format= HEAD').trim().split('\n')).toEqual(['work.txt'])
    expect(git(dir, 'status --porcelain')).toBe('?? .codegraph\n')
    expect(await commitWorktreeChanges(createGitService(), logger, dir, 'section 2: nothing')).toBe('no-changes')
  })

  it('commits a .codegraph directory the repository provides itself', async () => {
    const dir = initRepo()
    mkdirSync(join(dir, '.codegraph'))
    writeFileSync(join(dir, '.codegraph', 'config.json'), '{}\n')

    expect(await commitWorktreeChanges(createGitService(), logger, dir, 'repo codegraph config')).toBe('committed')

    expect(git(dir, 'show --name-only --format= HEAD').trim()).toBe('.codegraph/config.json')
  })

  it('preserves committed 100755 mode when the host sees 0o644 and content is unchanged', async () => {
    const dir = initRepo()
    const script = join(dir, 'run.sh')
    writeFileSync(script, '#!/bin/sh\necho hi\n')
    chmodSync(script, 0o755)
    git(dir, 'add run.sh && git commit -q -m script')
    chmodSync(script, 0o644)

    expect(await commitWorktreeChanges(createGitService(), logger, dir, 'section 1')).toBe('no-changes')
    expect(git(dir, 'ls-tree HEAD -- run.sh').split(' ')[0]).toBe('100755')
  })

  it('preserves committed 100755 mode when the host sees 0o644 and content changes', async () => {
    const dir = initRepo()
    const script = join(dir, 'run.sh')
    writeFileSync(script, '#!/bin/sh\necho hi\n')
    chmodSync(script, 0o755)
    git(dir, 'add run.sh && git commit -q -m script')
    chmodSync(script, 0o644)
    writeFileSync(script, '#!/bin/sh\necho changed\n')

    expect(await commitWorktreeChanges(createGitService(), logger, dir, 'section 1')).toBe('committed')
    expect(git(dir, 'show HEAD:run.sh')).toBe('#!/bin/sh\necho changed\n')
    expect(git(dir, 'ls-tree HEAD -- run.sh').split(' ')[0]).toBe('100755')
  })

  it('commits a staged mode change to 100755 when the host sees 0o644', async () => {
    const dir = initRepo()
    const script = join(dir, 'run.sh')
    writeFileSync(script, '#!/bin/sh\necho hi\n')
    git(dir, 'add run.sh && git commit -q -m script')
    git(dir, 'update-index --chmod=+x run.sh')

    expect(await commitWorktreeChanges(createGitService(), logger, dir, 'section 1')).toBe('committed')
    expect(git(dir, 'ls-tree HEAD~1 -- run.sh').split(' ')[0]).toBe('100644')
    expect(git(dir, 'ls-tree HEAD -- run.sh').split(' ')[0]).toBe('100755')
  })

  it('commits newly created untracked executable files with 100755 including bracketed paths', async () => {
    const dir = initRepo()
    const script = join(dir, '[slug].sh')
    writeFileSync(script, '#!/bin/sh\necho hi\n')
    chmodSync(script, 0o755)

    expect(await commitWorktreeChanges(createGitService(), logger, dir, 'section 1')).toBe('committed')
    const entry = git(dir, 'ls-tree -r HEAD')
    expect(entry).toContain('100755 blob')
    expect(entry).toContain('[slug].sh')
  })

  it('uses sandbox executable modes when the host sees 0o644 for a new file', async () => {
    const dir = initRepo()
    const script = join(dir, 'new.sh')
    writeFileSync(script, '#!/bin/sh\necho hi\n')
    chmodSync(script, 0o644)

    const outcome = await commitWorktreeChanges(createGitService(), logger, dir, 'section 1', {
      containerName: 'test-container',
      worktreeDir: dir,
      runtime: {
        exec: async (_container, _command, opts) => {
          expect(opts?.cwd).toBe(dir)
          return { exitCode: 0, stdout: './new.sh\0', stderr: '' }
        },
      },
    })

    expect(outcome).toBe('committed')
    expect(git(dir, 'ls-tree HEAD -- new.sh').split(' ')[0]).toBe('100755')
  })

  it('uses sandbox executable modes for special untracked filenames', async () => {
    const dir = initRepo()
    const names = ['-dash.sh', 'with space.sh', '[slug].sh']
    for (const name of names) {
      const script = join(dir, name)
      writeFileSync(script, '#!/bin/sh\necho hi\n')
      chmodSync(script, 0o644)
    }

    const outcome = await commitWorktreeChanges(createGitService(), logger, dir, 'section 1', {
      containerName: 'test-container',
      worktreeDir: dir,
      runtime: {
        exec: async (_container, _command, opts) => {
          expect(opts?.cwd).toBe(dir)
          return { exitCode: 0, stdout: names.map((name) => `./${name}\0`).join(''), stderr: '' }
        },
      },
    })

    expect(outcome).toBe('committed')
    const entries = git(dir, 'ls-tree -r HEAD').split('\n')
    for (const name of names) {
      const entry = entries.find((line) => line.endsWith(`\t${name}`))
      expect(entry?.startsWith('100755 ')).toBe(true)
    }
  })

  it('does not commit when the cache link cannot be unstaged', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'worktree-commit-fake-'))
    tempDirs.push(dir)
    symlinkSync('/opt/forge/cache/codegraph', join(dir, '.codegraph'))
    const fakeGit = createFakeGitService({
      removeFromIndex: () => ({ ok: false, status: 128, stdout: '', stderr: 'index.lock exists' }),
    })

    expect(await commitWorktreeChanges(fakeGit, logger, dir, 'section 1')).toBe('failed')
    expect(fakeGit.commit).not.toHaveBeenCalled()
  })
})
