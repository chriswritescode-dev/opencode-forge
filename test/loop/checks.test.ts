import { execSync } from 'child_process'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'
import { afterEach, describe, expect, test, vi } from 'vitest'
import {
  extractRequiredCheckCommands,
  normalizeCheck,
  resolveCheckCwd,
  runLoopCheck,
  toWorktreeCwd,
  validateCheckClaims,
  type CheckClaim,
  type LatestCheckFacts,
  type LoopCheckDeps,
  type LoopCheckInput,
} from '../../src/loop/checks'
import type { SandboxContext } from '../../src/sandbox/context'
import { createLoopChecksRepo } from '../../src/storage/repos/loop-checks-repo'
import { createMockLogger } from '../helpers/logger'
import { createTestDb, type TestDb } from '../helpers/test-db'

const tempDirs: string[] = []
let testDb: TestDb | null = null

afterEach(() => {
  testDb?.cleanup()
  testDb = null
  for (const dir of tempDirs.splice(0)) {
    if (existsSync(dir)) rmSync(dir, { recursive: true, force: true })
  }
})

function createRepo(): string {
  const dir = mkdtempSync(join(tmpdir(), 'forge-loop-check-'))
  tempDirs.push(dir)
  execSync('git init && git config user.email t@t && git config user.name t && git config core.excludesFile /dev/null', {
    cwd: dir,
    encoding: 'utf-8',
  })
  writeFileSync(join(dir, 'file.txt'), 'hello\n', 'utf-8')
  execSync('git add -A && git commit -m init', { cwd: dir, encoding: 'utf-8' })
  return dir
}

function setupRun(worktreeDir: string, overrides: { projectId?: string; loopName?: string } = {}) {
  testDb = createTestDb()
  const db = testDb.db
  const projectId = overrides.projectId ?? 'proj-1'
  const loopName = overrides.loopName ?? 'test-loop'
  db.prepare(
    `INSERT INTO loops (project_id, loop_name, status, current_session_id, worktree, worktree_dir, project_dir, max_iterations, iteration, audit_count, error_count, phase, started_at)
     VALUES (?, ?, 'running', 'ses_loop', 0, ?, ?, 5, 0, 0, 0, 'coding', ?)`,
  ).run(projectId, loopName, worktreeDir, worktreeDir, Date.now())
  const repo = createLoopChecksRepo(db)
  const logger = createMockLogger()
  const baseDeps = (deps: Partial<LoopCheckDeps> = {}): LoopCheckDeps => ({
    repo,
    projectId,
    logger,
    sandbox: null,
    sandboxRequired: false,
    denyRules: [],
    ...deps,
  })
  const input = (overridesInput: Partial<LoopCheckInput> = {}): LoopCheckInput => ({
    loopName,
    sessionId: 'ses_a',
    sectionIndex: null,
    worktreeDir,
    command: 'echo hello',
    cwd: '.',
    timeoutMs: 30000,
    ...overridesInput,
  })
  return { repo, logger, projectId, loopName, baseDeps, input }
}

describe('normalizeCheck', () => {
  test('trims and collapses simple whitespace', () => {
    expect(normalizeCheck({ command: '  pnpm   test  ', cwd: '.' })).toEqual({ command: 'pnpm test', cwd: '.' })
  })

  test('leaves quoted commands and newlines with only trimming', () => {
    expect(normalizeCheck({ command: '  echo "a   b"  ', cwd: '.' })).toEqual({ command: 'echo "a   b"', cwd: '.' })
    expect(normalizeCheck({ command: '  echo  a\n', cwd: '.' })).toEqual({ command: 'echo  a', cwd: '.' })
  })

  test('moves leading cd commands into cwd repeatedly', () => {
    expect(normalizeCheck({ command: 'cd packages/app && cd ../lib && pnpm test', cwd: '.' })).toEqual({
      command: 'pnpm test',
      cwd: 'packages/lib',
    })
    expect(normalizeCheck({ command: "cd 'my dir' && echo \"a   b\"", cwd: '.' })).toEqual({
      command: 'echo "a   b"',
      cwd: 'my dir',
    })
  })

  test('normalises cwd to a posix relative path', () => {
    expect(normalizeCheck({ command: 'pnpm test', cwd: './packages//app/' })).toEqual({
      command: 'pnpm test',
      cwd: 'packages/app',
    })
    expect(normalizeCheck({ command: 'pnpm test', cwd: '' }).cwd).toBe('.')
    expect(normalizeCheck({ command: 'pnpm test', cwd: '.' }).cwd).toBe('.')
  })
})

describe('resolveCheckCwd', () => {
  test('resolves relative and absolute paths inside the worktree, rejects escapes', () => {
    const root = join(tmpdir(), 'forge-resolve-check-root')
    expect(resolveCheckCwd(root, '.')).toBe(root)
    expect(resolveCheckCwd(root, 'packages/app')).toBe(join(root, 'packages/app'))
    expect(resolveCheckCwd(root, join(root, 'packages/app'))).toBe(join(root, 'packages/app'))
    expect(resolveCheckCwd(root, '../outside')).toBeNull()
    expect(resolveCheckCwd(root, join(root, '..', 'outside'))).toBeNull()
  })
})

describe('toWorktreeCwd', () => {
  test('converts an absolute cwd inside the worktree to a relative path and the root to dot', () => {
    const root = join(tmpdir(), 'forge-to-worktree-cwd-root')
    expect(toWorktreeCwd(root, join(root, 'packages', 'app'))).toBe('packages/app')
    expect(toWorktreeCwd(root, root)).toBe('.')
    expect(toWorktreeCwd(root, '.')).toBe('.')
  })
})

describe('extractRequiredCheckCommands', () => {
  test('collects command-like entries from fenced blocks and inline code, skipping prose and duplicates', () => {
    const plan = [
      '# Plan',
      '<!-- forge-section id="one" -->',
      '## Phase 1',
      '### Files',
      '- `src/a.ts`',
      '### Verification',
      '```bash',
      '$ pnpm test',
      'pnpm run build',
      '# comment',
      '',
      'VAR=1 pnpm lint',
      '```',
      'Also run `pnpm typecheck`, `return value`, `const x = 1`, and `pnpm`.',
      '<!-- forge-section id="two" -->',
      '## Phase 2',
      '### Verification',
      '- `pnpm test`',
      '- `cd packages/app && pnpm build`',
    ].join('\n')

    expect(extractRequiredCheckCommands(plan)).toEqual([
      'pnpm test',
      'pnpm run build',
      'VAR=1 pnpm lint',
      'pnpm typecheck',
      'cd packages/app && pnpm build',
    ])
  })

  test('collects a search that must find nothing with its negation', () => {
    const plan = '### Verification\n- `! rg -n "oldSymbol" src`\n- `! important`\n'

    expect(extractRequiredCheckCommands(plan)).toEqual(['! rg -n "oldSymbol" src'])
  })

  test('keeps the directory of a check and joins continued lines', () => {
    const plan = [
      '### Verification',
      '```sh',
      'cd packages/a && pnpm test',
      'cd packages/b && pnpm test',
      'cd "my app" && pnpm test',
      'pnpm test \\',
      '  --project node \\',
      '  test/a.test.ts',
      '```',
    ].join('\n')

    expect(extractRequiredCheckCommands(plan)).toEqual([
      'cd packages/a && pnpm test',
      'cd packages/b && pnpm test',
      "cd 'my app' && pnpm test",
      'pnpm test --project node test/a.test.ts',
    ])
  })

  test('keeps the command after a comment and a command with a stray trailing backslash', () => {
    const plan = [
      '### Verification',
      '```sh',
      '# runs everything \\',
      'pnpm test',
      'pnpm lint \\',
      '',
      'pnpm test:e2e --all \\',
      '```',
      '```sh',
      'pnpm build --all',
      '```',
    ].join('\n')

    expect(extractRequiredCheckCommands(plan)).toEqual(['pnpm test', 'pnpm lint', 'pnpm test:e2e --all', 'pnpm build --all'])
  })

  test('ignores inline results that start with a number, a flag, or an exit code', () => {
    const plan = '### Verification\n- `pnpm lint` reports `0 errors`, `--fix is unused`, and `exit 0`\n'

    expect(extractRequiredCheckCommands(plan)).toEqual(['pnpm lint'])
  })

  test('scans the whole plan when there are no section markers', () => {
    const plan = ['# Plan', '### Verification', '- `pnpm test`'].join('\n')
    expect(extractRequiredCheckCommands(plan)).toEqual(['pnpm test'])
  })

  test('ignores inline spans that are not commands, such as a test summary', () => {
    const plan = ['# Plan', '### Verification', '- `pnpm test` — expect `Tests 12 passed`'].join('\n')
    expect(extractRequiredCheckCommands(plan)).toEqual(['pnpm test'])
  })
})

describe('validateCheckClaims', () => {
  const currentState = 'a'.repeat(40)
  const passClaim = (overrides: Partial<CheckClaim> = {}): CheckClaim => ({
    command: 'pnpm test',
    cwd: '.',
    outcome: 'pass',
    ...overrides,
  })

  function validate(
    verification: CheckClaim[],
    findLatest: (command: string, cwd: string) => LatestCheckFacts | null,
    overrides: {
      deviations?: unknown[]
      requiredCommands?: string[]
      currentState?: string | null
    } = {},
  ): string[] {
    return validateCheckClaims({
      verification,
      deviations: overrides.deviations ?? [],
      requiredCommands: overrides.requiredCommands ?? [],
      currentState: overrides.currentState === undefined ? currentState : overrides.currentState,
      findLatest,
    })
  }

  test('reports a missing loop-check record', () => {
    const problems = validate([passClaim()], () => null)
    expect(problems).toEqual(['`pnpm test` (.): no loop-check run recorded'])
  })

  test('reports a failing last run', () => {
    const problems = validate([passClaim()], () => ({ exitCode: 2, stateBefore: currentState, stateAfter: currentState }))
    expect(problems).toEqual(['`pnpm test` (.): last run failed with exit 2'])
  })

  test('reports missing code confirmation when states or current state are null', () => {
    expect(validate([passClaim()], () => ({ exitCode: 0, stateBefore: null, stateAfter: currentState })))
      .toEqual(['`pnpm test` (.): could not confirm which code it ran on; run it again'])
    expect(validate([passClaim()], () => ({ exitCode: 0, stateBefore: currentState, stateAfter: null })))
      .toEqual(['`pnpm test` (.): could not confirm which code it ran on; run it again'])
    expect(validate([passClaim()], () => ({ exitCode: 0, stateBefore: currentState, stateAfter: currentState }), { currentState: null }))
      .toEqual(['`pnpm test` (.): could not confirm which code it ran on; run it again'])
  })

  test('reports code changing during the run', () => {
    const after = 'b'.repeat(40)
    const problems = validate([passClaim()], () => ({ exitCode: 0, stateBefore: currentState, stateAfter: after }), { currentState: after })
    expect(problems).toEqual(['`pnpm test` (.): code changed while it was running; run it again'])
  })

  test('reports code changing after the run passed', () => {
    const stale = 'b'.repeat(40)
    const problems = validate([passClaim()], () => ({ exitCode: 0, stateBefore: stale, stateAfter: stale }))
    expect(problems).toEqual(['`pnpm test` (.): code changed after it passed; run it again'])
  })

  test('requires a deviation for fail and not-run entries', () => {
    const failProblems = validate([{ command: 'pnpm test', cwd: '.', outcome: 'fail' }], () => null)
    expect(failProblems).toHaveLength(1)
    expect(failProblems[0]).toContain('a deviation with the reason is required')

    const notRunProblems = validate([{ command: 'pnpm test', cwd: '.', outcome: 'not-run' }], () => null)
    expect(notRunProblems).toHaveLength(1)
    expect(notRunProblems[0]).toContain('a deviation with the reason is required')

    expect(validate([{ command: 'pnpm test', cwd: '.', outcome: 'not-run' }], () => null, { deviations: [{ reason: 'skip' }] })).toEqual([])
  })

  test('reports required commands missing from verification, allowing exact and &&-split matches', () => {
    const findLatest = () => ({ exitCode: 0, stateBefore: currentState, stateAfter: currentState })
    const missing = validate([passClaim()], findLatest, { requiredCommands: ['pnpm lint'] })
    expect(missing).toEqual([
      "`pnpm lint`: named in the plan's Verification but missing from `verification`; run it with loop-check, or list it as not-run and explain why in deviations",
    ])

    expect(validate([passClaim()], findLatest, { requiredCommands: ['pnpm test'] })).toEqual([])
    expect(validate([passClaim({ cwd: 'packages/app' })], findLatest, { requiredCommands: ['pnpm test'] })).toEqual([])
    expect(
      validate(
        [
          passClaim({ command: 'pnpm build' }),
          passClaim({ command: 'pnpm test' }),
        ],
        findLatest,
        { requiredCommands: ['pnpm build && pnpm test'] },
      ),
    ).toEqual([])
  })

  test('accepts a negated run for a plan search, but never the plain search for a negated check', () => {
    const findLatest = () => ({ exitCode: 0, stateBefore: currentState, stateAfter: currentState })
    const plain = 'rg -n "oldSymbol" src'
    const negated = `! ${plain}`

    expect(validate([passClaim({ command: negated })], findLatest, { requiredCommands: [plain] })).toEqual([])
    expect(validate([passClaim({ command: negated })], findLatest, { requiredCommands: [negated] })).toEqual([])
    const wrongWay = validate([passClaim({ command: plain })], findLatest, { requiredCommands: [negated] })
    expect(wrongWay).toHaveLength(1)
    expect(wrongWay[0]).toContain('missing from `verification`')
  })

  test('looks up the recorded run of the exact claimed command', () => {
    const findLatest = vi.fn(() => null)
    expect(validate([passClaim({ command: '! rg -n "oldSymbol" src' })], findLatest))
      .toEqual(['`! rg -n "oldSymbol" src` (.): no loop-check run recorded'])
    expect(findLatest).toHaveBeenCalledWith('! rg -n "oldSymbol" src', '.')
  })

  test('requires a check the plan runs in a directory to be verified in that directory', () => {
    const findLatest = () => ({ exitCode: 0, stateBefore: currentState, stateAfter: currentState })
    const requiredCommands = ['cd packages/a && pnpm test', 'cd packages/b && pnpm lint && pnpm test']

    const problems = validate([
      passClaim({ cwd: 'packages/a' }),
      passClaim({ command: 'pnpm lint', cwd: 'packages/b' }),
    ], findLatest, { requiredCommands })
    expect(problems).toHaveLength(1)
    expect(problems[0]).toContain('`cd packages/b && pnpm lint && pnpm test`')

    expect(validate([
      passClaim({ command: 'cd packages/a && pnpm test' }),
      passClaim({ command: 'pnpm lint', cwd: 'packages/b' }),
      passClaim({ cwd: 'packages/b' }),
    ], findLatest, { requiredCommands })).toEqual([])
  })
})

describe('runLoopCheck unsandboxed', () => {
  test('records a passing check and writes the report', async () => {
    const worktreeDir = createRepo()
    const { repo, projectId, loopName, baseDeps, input } = setupRun(worktreeDir)

    const result = await runLoopCheck(baseDeps(), input({ command: 'echo hello' }))

    expect(result.ok).toBe(true)
    if (!result.ok) return
    expect(result.check.exitCode).toBe(0)
    expect(result.check.command).toBe('echo hello')
    expect(result.check.cwd).toBe('.')
    expect(result.check.stateBefore).toBe(result.check.stateAfter)
    expect(result.check.stateBefore).toMatch(/^[0-9a-f]{40}$/)
    expect(result.text.split('\n')[0]).toMatch(/^PASS \(exit 0\) in \d+\.\ds — `echo hello` \(cwd \.\)$/)
    expect(result.text).toContain('Report: .forge/checks/ses_a.md (check #1)')
    expect(result.text).toContain('hello')
    expect(repo.latest(projectId, loopName, 'echo hello', '.')?.id).toBe(result.check.id)
    const report = readFileSync(join(worktreeDir, '.forge/checks/ses_a.md'), 'utf-8')
    expect(report).toContain('## Check #1 — PASS (exit 0)')
    expect(report).toContain('- Command: `echo hello`')
    expect(report).toContain('- Cwd: `.`')
    expect(report).toContain('hello')
  })

  test('records a relative cwd when given the absolute worktree path', async () => {
    const worktreeDir = createRepo()
    const subdir = join(worktreeDir, 'packages', 'app')
    mkdirSync(subdir, { recursive: true })
    const { repo, projectId, loopName, baseDeps, input } = setupRun(worktreeDir)

    const result = await runLoopCheck(baseDeps(), input({ command: 'echo hello', cwd: subdir }))

    expect(result.ok).toBe(true)
    if (!result.ok) return
    expect(result.check.cwd).toBe('packages/app')
    expect(repo.latest(projectId, loopName, 'echo hello', 'packages/app')?.id).toBe(result.check.id)
  })

  test('records a failing command as failed', async () => {
    const worktreeDir = createRepo()
    const { repo, projectId, loopName, baseDeps, input } = setupRun(worktreeDir)

    const result = await runLoopCheck(baseDeps(), input({ command: 'echo bad && exit 3' }))

    expect(result.ok).toBe(true)
    if (!result.ok) return
    expect(result.check.exitCode).toBe(3)
    expect(result.text.split('\n')[0]).toMatch(/^FAIL \(exit 3\) in /)
    expect(repo.latest(projectId, loopName, 'echo bad && exit 3', '.')?.exitCode).toBe(3)
    expect(readFileSync(join(worktreeDir, '.forge/checks/ses_a.md'), 'utf-8')).toContain('## Check #1 — FAIL (exit 3)')
  })

  test('records a piped failure because pipefail is enabled', async () => {
    const worktreeDir = createRepo()
    const { repo, projectId, loopName, baseDeps, input } = setupRun(worktreeDir)

    const result = await runLoopCheck(baseDeps(), input({ command: 'false | tail -1' }))

    expect(result.ok).toBe(true)
    if (!result.ok) return
    expect(result.check.exitCode).not.toBe(0)
    expect(repo.latest(projectId, loopName, 'false | tail -1', '.')?.exitCode).toBe(result.check.exitCode)
  })

  test('records a negated search as a pass', async () => {
    const worktreeDir = createRepo()
    const { baseDeps, input } = setupRun(worktreeDir)

    const result = await runLoopCheck(baseDeps(), input({ command: '! grep -q nothing-here file.txt' }))

    expect(result.ok).toBe(true)
    if (!result.ok) return
    expect(result.check.exitCode).toBe(0)
    expect(result.text.split('\n')[0]).toMatch(/^PASS \(exit 0\) in /)
  })

  test('returns a pass recorded by another session on the same code without running the command again', async () => {
    const worktreeDir = createRepo()
    const { repo, projectId, loopName, baseDeps, input } = setupRun(worktreeDir)
    const counter = join(createRepo(), 'runs')
    const command = `echo run >> '${counter}'`

    const first = await runLoopCheck(baseDeps(), input({ sessionId: 'ses_minion', command }))
    const reused = await runLoopCheck(baseDeps(), input({ sessionId: 'ses_lead', command }))

    if (!first.ok || !reused.ok) throw new Error('expected both checks to succeed')
    expect(reused.check.id).toBe(first.check.id)
    expect(reused.text).toContain('Report: .forge/checks/ses_minion.md (check #1)')
    expect(repo.list(projectId, loopName)).toHaveLength(1)
    expect(readFileSync(counter, 'utf-8')).toBe('run\n')

    writeFileSync(join(worktreeDir, 'file.txt'), 'changed\n')
    const afterChange = await runLoopCheck(baseDeps(), input({ sessionId: 'ses_lead', command }))

    expect(afterChange.ok && afterChange.check.id).toBe(2)
    expect(readFileSync(counter, 'utf-8')).toBe('run\nrun\n')
  })

  test('runs a failed command again on the same code', async () => {
    const worktreeDir = createRepo()
    const { repo, projectId, loopName, baseDeps, input } = setupRun(worktreeDir)

    await runLoopCheck(baseDeps(), input({ command: 'exit 3' }))
    await runLoopCheck(baseDeps(), input({ command: 'exit 3' }))

    expect(repo.list(projectId, loopName)).toHaveLength(2)
  })

  test('writes separate report files per session', async () => {
    const worktreeDir = createRepo()
    const { baseDeps, input } = setupRun(worktreeDir)

    const first = await runLoopCheck(baseDeps(), input({ sessionId: 'ses_a', command: 'echo one' }))
    const second = await runLoopCheck(baseDeps(), input({ sessionId: 'ses_b/child:1', command: 'echo two' }))

    expect(first.ok).toBe(true)
    expect(second.ok).toBe(true)
    const reportA = readFileSync(join(worktreeDir, '.forge/checks/ses_a.md'), 'utf-8')
    const reportB = readFileSync(join(worktreeDir, '.forge/checks/ses_b-child-1.md'), 'utf-8')
    expect(reportA).toContain('echo one')
    expect(reportA).not.toContain('echo two')
    expect(reportB).toContain('echo two')
    expect(reportB).not.toContain('echo one')
  })

  test('refuses a command matching a deny rule', async () => {
    const worktreeDir = createRepo()
    const { repo, projectId, loopName, baseDeps, input } = setupRun(worktreeDir)

    const result = await runLoopCheck(
      baseDeps({ denyRules: [{ action: 'shell', resource: 'rm -rf *' }] }),
      input({ command: 'touch should-not-exist && rm -rf build' }),
    )

    expect(result.ok).toBe(false)
    if (result.ok) return
    expect(result.error).toContain('deny rule')
    expect(existsSync(join(worktreeDir, 'should-not-exist'))).toBe(false)
    expect(repo.list(projectId, loopName)).toEqual([])
    expect(existsSync(join(worktreeDir, '.forge/checks/ses_a.md'))).toBe(false)
  })

  test.each([
    '! rm -rf build',
    'rm  -rf "build"',
    'rm \\\n-rf build',
    'rm -r\\\nf build',
    '# note \\\nA="x;y" rm -rf build',
    'true & rm -rf build',
    'FORCE=1 rm -rf build',
    '(rm -rf build)',
    'echo $(rm -rf build)',
    'if true; then rm -rf build; fi',
    'for d in a b; do rm -rf $d; done',
    'env -i rm -rf build',
    'sudo -u root FORCE=1 rm -rf build',
    'timeout 5 rm -rf build',
    'OPTS="--a --b" rm -rf build',
    `true; A="x;y" B='p q' C=a\\ b rm -rf build`,
    'OUT="$(rm -rf build)" true',
    'SHA="$(git log -1 --format="%h %s")" rm -rf build',
    'OPTS="--a \\\n--b" rm -rf build',
  ])('refuses the denied command in %s', async (command) => {
    const worktreeDir = createRepo()
    const { repo, projectId, loopName, baseDeps, input } = setupRun(worktreeDir)

    const result = await runLoopCheck(baseDeps({ denyRules: [{ action: 'shell', resource: 'rm -rf *' }] }), input({ command }))

    expect(result.ok).toBe(false)
    expect(repo.list(projectId, loopName)).toEqual([])
  })

  test('runs a negated search for the name of a denied command', async () => {
    const worktreeDir = createRepo()
    const { baseDeps, input } = setupRun(worktreeDir)

    const result = await runLoopCheck(
      baseDeps({ denyRules: [{ action: 'shell', resource: 'sudo *' }] }),
      input({ command: '! grep sudo file.txt' }),
    )

    expect(result.ok && result.check.exitCode).toBe(0)
  })

  test('refuses to run on the host when the sandbox is required but unavailable', async () => {
    const worktreeDir = createRepo()
    const { repo, projectId, loopName, baseDeps, input } = setupRun(worktreeDir)

    const result = await runLoopCheck(baseDeps({ sandboxRequired: true, sandbox: null }), input({ command: 'touch ran.txt' }))

    expect(result.ok).toBe(false)
    if (result.ok) return
    expect(result.error).toContain('sandbox')
    expect(existsSync(join(worktreeDir, 'ran.txt'))).toBe(false)
    expect(repo.list(projectId, loopName)).toEqual([])
  })
})

describe('runLoopCheck sandboxed', () => {
  test('runs the command and writes the report through the sandbox runtime only', async () => {
    const worktreeDir = createRepo()
    const { repo, projectId, loopName, baseDeps, input } = setupRun(worktreeDir)
    const calls: Array<{ container: string; command: string; opts: unknown }> = []
    const exec = vi.fn(async (container: string, command: string, opts?: unknown) => {
      calls.push({ container, command, opts })
      return { exitCode: 0, stdout: command.includes('sandbox-pass') ? 'sandbox ok\n' : '', stderr: '' }
    })
    const sandbox = {
      runtime: { exec },
      containerName: 'forge-test-container',
      hostDir: worktreeDir,
      mounts: [],
    } as unknown as SandboxContext

    const result = await runLoopCheck(
      baseDeps({ sandbox, sandboxRequired: true }),
      input({ sessionId: 'ses_sandbox', command: 'echo sandbox-pass' }),
    )

    expect(result.ok).toBe(true)
    if (!result.ok) return
    expect(result.check.exitCode).toBe(0)
    expect(exec).toHaveBeenCalledTimes(2)
    expect(calls[0].container).toBe('forge-test-container')
    expect(calls[0].command).toContain("exec bash -o pipefail -c 'echo sandbox-pass'")
    expect(calls[0].opts).toMatchObject({ cwd: worktreeDir, timeout: 30000 })
    expect(calls[1].command).toContain('.forge/checks/ses_sandbox.md')
    expect(calls[1].command).toContain('base64 -d >>')
    expect(existsSync(join(worktreeDir, '.forge/checks/ses_sandbox.md'))).toBe(false)
    expect(repo.latest(projectId, loopName, 'echo sandbox-pass', '.')?.reportPath).toBe('.forge/checks/ses_sandbox.md')
    expect(result.text).toContain('Report: .forge/checks/ses_sandbox.md (check #1)')
  })
})
