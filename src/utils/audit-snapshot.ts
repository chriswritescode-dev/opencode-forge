import { copyFileSync, existsSync, mkdirSync, mkdtempSync, rmSync } from 'fs'
import { isAbsolute, join, resolve } from 'path'
import { tmpdir } from 'os'
import type { Logger } from '../types'
import { CODE_GRAPH_LINK_NAME } from '../constants/loop'
import { isForgeCodeGraphLink } from '../loop/code-graph'
import type { CodeGraphLineRange } from '../loop/code-graph-runner'
import { runCommand } from '../sandbox/process'
import { querySandboxExecutablePaths, type SandboxExecutableContext } from '../sandbox/executable-modes'
import { WORKTREE_OPENCODE_CONFIG_FILENAME } from '../workspace/worktree-opencode-config'

export interface AuditSnapshotResult {
  commit: string
  ref: string
}

const AUDIT_REF_PREFIX = 'refs/forge/audits/'
const AUDIT_REF_SEGMENT_PATTERN = /^(?:[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}|[0-9a-f]{40}|[0-9a-f]{64})$/
const COMMIT_SHA_PATTERN = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/
const ZERO_OID = '0'.repeat(40)
const GIT_SECURITY_ARGS = ['-c', 'core.hooksPath=/dev/null', '-c', 'commit.gpgsign=false', '-c', 'tag.gpgsign=false', '-c', 'core.fsmonitor=false']
const SNAPSHOT_COMMIT_MESSAGE = 'Forge checkpoint'
const SNAPSHOT_IDENTITY = {
  GIT_AUTHOR_NAME: 'Forge',
  GIT_AUTHOR_EMAIL: 'forge@localhost',
  GIT_COMMITTER_NAME: 'Forge',
  GIT_COMMITTER_EMAIL: 'forge@localhost',
}
const SNAPSHOT_TIMEOUT_MS = 120000
const TEMP_DIR_PREFIX = 'forge-audit-snapshot-'
const DIFF_LINE_LIMIT = 200
const DIFF_HEADER_PREFIX = 'diff --git '
const OLD_FILE_PREFIX = '--- '
const NEW_FILE_PREFIX = '+++ b/'
const HUNK_HEADER_PATTERN = /^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@/
const SECRET_BASENAMES = new Set(['id_rsa', 'id_dsa', 'id_ecdsa', 'id_ed25519'])
const SECRET_EXTENSIONS = new Set(['.pem', '.key', '.p12', '.pfx', '.jks', '.keystore'])

function isSecretLikePath(path: string): boolean {
  const base = path.split('/').pop() ?? ''
  if (base === '.env' || base.startsWith('.env.')) return true
  if (SECRET_BASENAMES.has(base)) return true
  if (/^id_(rsa|dsa|ecdsa|ed25519)/.test(base)) return true
  const dotIndex = base.lastIndexOf('.')
  if (dotIndex < 0) return false
  return SECRET_EXTENSIONS.has(base.slice(dotIndex).toLowerCase())
}

function isForgeTransientPath(path: string): boolean {
  return path === '.forge' || path.startsWith('.forge/')
}

function isCodeGraphPath(path: string): boolean {
  return path === CODE_GRAPH_LINK_NAME || path.startsWith(`${CODE_GRAPH_LINK_NAME}/`)
}

function validateAuditRef(ref: string): string {
  if (!ref.startsWith(AUDIT_REF_PREFIX)) {
    throw new Error(`invalid audit ref "${ref}": must start with ${AUDIT_REF_PREFIX}`)
  }
  const segment = ref.slice(AUDIT_REF_PREFIX.length)
  if (!AUDIT_REF_SEGMENT_PATTERN.test(segment)) {
    throw new Error(`invalid audit ref "${ref}": segment must be a UUID or hex commit hash`)
  }
  return ref
}

function validateCommitSha(sha: string, label: string): string {
  if (!COMMIT_SHA_PATTERN.test(sha)) {
    throw new Error(`invalid ${label} "${sha.slice(0, 80)}": expected a hex commit SHA`)
  }
  return sha
}

function gitEnv(overrides: Record<string, string>) {
  return {
    PATH: process.env.PATH ?? '/usr/bin:/bin',
    HOME: process.env.HOME ?? '',
    LC_ALL: 'C',
    GIT_OPTIONAL_LOCKS: '0',
    ...overrides,
  }
}

async function runGitCommand(
  cwd: string,
  args: string[],
  env: Record<string, string>,
  logger: Logger,
  label: string,
  input?: string,
): Promise<string> {
  const result = await runCommand('git', [...GIT_SECURITY_ARGS, ...args], {
    cwd,
    env,
    timeout: SNAPSHOT_TIMEOUT_MS,
    logger,
    logLabel: `audit-snapshot:${label}`,
    stdin: input,
  })
  if (result.exitCode !== 0) {
    const subcommand = args.find((arg, index) => !arg.startsWith('-') && args[index - 1] !== '-c') ?? args[0]
    throw new Error(`git ${subcommand} failed (exit ${result.exitCode}): ${result.stderr.trim().slice(0, 500)}`)
  }
  return result.stdout
}

async function runGitProbe(cwd: string, args: string[], logger: Logger, label: string): Promise<{ exitCode: number; stdout: string; stderr: string }> {
  const result = await runCommand('git', [...GIT_SECURITY_ARGS, ...args], {
    cwd,
    env: gitEnv({}),
    timeout: SNAPSHOT_TIMEOUT_MS,
    logger,
    logLabel: `audit-snapshot:${label}`,
  })
  return { exitCode: result.exitCode, stdout: result.stdout, stderr: result.stderr }
}

async function resolveWorktreeRoot(cwd: string, logger: Logger): Promise<string> {
  const toplevel = (await runGitCommand(cwd, ['rev-parse', '--show-toplevel'], gitEnv({}), logger, 'toplevel')).trim()
  if (toplevel.length === 0) {
    throw new Error(`audit snapshot failed: "${cwd}" is not inside a git worktree`)
  }
  return toplevel
}

async function resolveGitDir(toplevel: string, logger: Logger): Promise<string> {
  const gitDir = (await runGitCommand(toplevel, ['rev-parse', '--git-dir'], gitEnv({}), logger, 'git-dir')).trim()
  return isAbsolute(gitDir) ? gitDir : join(toplevel, gitDir)
}

async function listTrackedFiles(toplevel: string, logger: Logger): Promise<string[]> {
  const out = await runGitCommand(toplevel, ['ls-files', '-z'], gitEnv({}), logger, 'ls-files')
  return out.split('\0').filter((path) => path.length > 0)
}

async function listUntrackedNonIgnoredFiles(toplevel: string, logger: Logger): Promise<string[]> {
  const out = await runGitCommand(toplevel, ['ls-files', '--others', '--exclude-standard', '-z'], gitEnv({}), logger, 'ls-files-others')
  return out.split('\0').filter((path) => path.length > 0)
}

async function assertNoUntrackedSecrets(toplevel: string, logger: Logger): Promise<void> {
  const untracked = await listUntrackedNonIgnoredFiles(toplevel, logger)
  const secrets = untracked.filter((path) => !isForgeTransientPath(path) && isSecretLikePath(path))
  if (secrets.length > 0) {
    const preview = secrets.slice(0, 5).join(', ')
    const suffix = secrets.length > 5 ? `, and ${secrets.length - 5} more` : ''
    throw new Error(`audit snapshot aborted: untracked secret-like files present (${preview}${suffix}); exclude them through repository ignore rules or remove them from the worktree`)
  }
}

async function resolveHeadSha(toplevel: string, logger: Logger): Promise<string | null> {
  const result = await runGitProbe(toplevel, ['rev-parse', '--verify', '--quiet', 'HEAD'], logger, 'head')
  if (result.exitCode === 0) return validateCommitSha(result.stdout.trim(), 'HEAD SHA')
  if (result.exitCode === 1) return null
  throw new Error(`git rev-parse HEAD failed (exit ${result.exitCode}): ${result.stderr.trim().slice(0, 500)}`)
}

async function assertIndexSupported(toplevel: string, logger: Logger): Promise<void> {
  const sparse = await runGitProbe(toplevel, ['config', '--get', 'core.sparseCheckout'], logger, 'config-get')
  if (sparse.exitCode === 0) {
    const value = sparse.stdout.trim().toLowerCase()
    if (value.length > 0 && value !== 'false' && value !== 'no' && value !== 'off' && value !== '0') {
      throw new Error('audit snapshot aborted: sparse checkout is enabled; exact snapshots do not support sparse checkouts')
    }
  }
  const verbose = await runGitCommand(toplevel, ['ls-files', '-v'], gitEnv({}), logger, 'ls-files-flags')
  for (const line of verbose.split('\n')) {
    if (line.length === 0) continue
    const tag = line[0]
    if (tag === 'S' || tag === 's' || tag !== tag.toUpperCase()) {
      throw new Error(`audit snapshot aborted: index contains unsupported entry flags (${tag} for ${line.slice(2)}); exact snapshots require a plain index`)
    }
  }
}

async function listIndexGitlinks(cwd: string, env: Record<string, string>, logger: Logger, label: string): Promise<string[]> {
  const raw = await runGitCommand(cwd, ['ls-files', '--stage', '-z'], env, logger, label)
  return raw
    .split('\0')
    .filter((line) => line.startsWith('160000 '))
    .map((line) => line.slice(line.indexOf('\t') + 1))
}

async function assertSubmodulesClean(toplevel: string, submodulePaths: string[], logger: Logger): Promise<void> {
  if (submodulePaths.length === 0) return
  const status = await runGitCommand(
    toplevel,
    ['status', '--porcelain=v2', '--ignore-submodules=none', '--', ...submodulePaths],
    gitEnv({}),
    logger,
    'status',
  )
  if (status.trim().length > 0) {
    throw new Error('audit snapshot aborted: submodule working state is dirty, changed, or uninitialized; exact snapshots do not support unclean submodules')
  }
}

async function assertAuditRefAvailable(toplevel: string, refName: string, logger: Logger): Promise<void> {
  const probe = await runGitProbe(toplevel, ['show-ref', '--verify', '--quiet', refName], logger, 'show-ref')
  if (probe.exitCode === 0) {
    throw new Error(`audit snapshot ref already exists: ${refName}`)
  }
}

async function isPathIgnored(toplevel: string, path: string, logger: Logger): Promise<boolean> {
  const probe = await runGitProbe(toplevel, ['check-ignore', '-q', '--', path], logger, 'check-ignore')
  if (probe.exitCode === 0) return true
  if (probe.exitCode === 1) return false
  throw new Error(`git check-ignore failed (exit ${probe.exitCode}): ${probe.stderr.trim().slice(0, 500)}`)
}

async function removeIndexEntries(toplevel: string, paths: string[], env: Record<string, string>, logger: Logger): Promise<void> {
  if (paths.length === 0) return
  await runGitCommand(toplevel, ['update-index', '--force-remove', '--', ...paths], env, logger, 'update-index')
}

async function buildSnapshotPathspecs(
  toplevel: string,
  tracked: Set<string>,
  logger: Logger,
): Promise<{ pathspecs: string[]; excludeCodeGraph: boolean }> {
  const excludedPaths = ['.forge']
  const excludeCodeGraph = isForgeCodeGraphLink(toplevel)
  if (excludeCodeGraph) excludedPaths.push(CODE_GRAPH_LINK_NAME)
  if (!tracked.has(WORKTREE_OPENCODE_CONFIG_FILENAME)) excludedPaths.push(WORKTREE_OPENCODE_CONFIG_FILENAME)
  const pathspecs = ['.']
  for (const path of excludedPaths) {
    if (!(await isPathIgnored(toplevel, path, logger))) pathspecs.push(`:(exclude)${path}`)
  }
  return { pathspecs, excludeCodeGraph }
}

async function buildSnapshotTree(
  toplevel: string,
  tempDir: string,
  passName: string,
  realIndexPath: string,
  originalTracked: Set<string>,
  originalGitlinks: Set<string>,
  logger: Logger,
  sandbox?: SandboxExecutableContext | null,
): Promise<string> {
  const altIndex = join(tempDir, `index-${passName}`)
  if (existsSync(realIndexPath)) {
    copyFileSync(realIndexPath, altIndex)
  } else {
    await runGitCommand(toplevel, ['read-tree', '--empty'], gitEnv({ GIT_INDEX_FILE: altIndex }), logger, 'read-tree')
  }
  const indexEnv = gitEnv({ GIT_INDEX_FILE: altIndex })
  await assertNoUntrackedSecrets(toplevel, logger)
  const { pathspecs, excludeCodeGraph } = await buildSnapshotPathspecs(toplevel, originalTracked, logger)
  const untrackedOut = await runGitCommand(
    toplevel,
    ['ls-files', '--others', '--exclude-standard', '-z', '--', ...pathspecs],
    indexEnv,
    logger,
    'ls-files-untracked',
  )
  const untracked = untrackedOut.split('\0').filter((path) => path.length > 0)
  const sandboxExecutable = await querySandboxExecutablePaths(sandbox, untracked, logger)
  if (originalTracked.size > 0) {
    await runGitCommand(toplevel, ['-c', 'core.fileMode=false', 'add', '-u', '--', ...pathspecs], indexEnv, logger, 'add')
  }
  if (untracked.length > 0) {
    await runGitCommand(
      toplevel,
      ['--literal-pathspecs', 'add', '--pathspec-from-file=-', '--pathspec-file-nul'],
      indexEnv,
      logger,
      'add-untracked',
      `${untracked.join('\0')}\0`,
    )
  }
  const entries = (await runGitCommand(toplevel, ['ls-files', '-z'], indexEnv, logger, 'ls-files'))
    .split('\0')
    .filter((entry) => entry.length > 0)
  const entrySet = new Set(entries)
  const executableEntries = [...sandboxExecutable].filter((path) => entrySet.has(path))
  if (executableEntries.length > 0) {
    await runGitCommand(
      toplevel,
      ['update-index', '--chmod=+x', '-z', '--stdin'],
      indexEnv,
      logger,
      'chmod-executable',
      `${executableEntries.join('\0')}\0`,
    )
  }
  const racedSecrets = entries.filter(
    (entry) => isSecretLikePath(entry) && !isForgeTransientPath(entry) && !originalTracked.has(entry),
  )
  if (racedSecrets.length > 0) {
    const preview = racedSecrets.slice(0, 5).join(', ')
    throw new Error(`audit snapshot aborted: secret-like files appeared during capture (${preview}); exclude them through repository ignore rules or remove them from the worktree`)
  }
  const stagedGitlinks = await listIndexGitlinks(toplevel, indexEnv, logger, 'ls-files-stage')
  const newGitlinks = stagedGitlinks.filter((path) => !originalGitlinks.has(path))
  if (newGitlinks.length > 0) {
    const preview = newGitlinks.slice(0, 5).join(', ')
    throw new Error(`audit snapshot aborted: untracked nested git repositories discovered (${preview}); commit them as submodules or exclude them through repository ignore rules`)
  }
  await assertSubmodulesClean(toplevel, stagedGitlinks, logger)
  const removals = entries.filter(
    (entry) =>
      isForgeTransientPath(entry) ||
      (excludeCodeGraph && isCodeGraphPath(entry)) ||
      (entry === WORKTREE_OPENCODE_CONFIG_FILENAME && !originalTracked.has(entry)),
  )
  await removeIndexEntries(toplevel, removals, indexEnv, logger)
  const tree = (await runGitCommand(toplevel, ['write-tree'], indexEnv, logger, 'write-tree')).trim()
  return validateCommitSha(tree, 'tree SHA')
}

async function createSnapshotCommit(toplevel: string, tree: string, parent: string | null, logger: Logger): Promise<string> {
  const args = parent
    ? ['commit-tree', tree, '-p', parent, '-m', SNAPSHOT_COMMIT_MESSAGE]
    : ['commit-tree', tree, '-m', SNAPSHOT_COMMIT_MESSAGE]
  const commit = (await runGitCommand(toplevel, args, gitEnv(SNAPSHOT_IDENTITY), logger, 'commit-tree')).trim()
  return validateCommitSha(commit, 'snapshot commit SHA')
}

export async function computeWorktreeState(cwd: string, logger: Logger): Promise<string> {
  const toplevel = await resolveWorktreeRoot(cwd, logger)
  const realIndexPath = join(await resolveGitDir(toplevel, logger), 'index')
  const rawObjectsDir = (await runGitCommand(toplevel, ['rev-parse', '--git-path', 'objects'], gitEnv({}), logger, 'objects-dir')).trim()
  const realObjectsDir = isAbsolute(rawObjectsDir) ? rawObjectsDir : resolve(toplevel, rawObjectsDir)
  const tracked = new Set(await listTrackedFiles(toplevel, logger))
  const tempDir = mkdtempSync(join(tmpdir(), 'forge-worktree-state-'))
  try {
    const tempIndex = join(tempDir, 'index')
    const tempObjects = join(tempDir, 'objects')
    mkdirSync(tempObjects, { recursive: true })
    if (existsSync(realIndexPath)) {
      copyFileSync(realIndexPath, tempIndex)
    } else {
      await runGitCommand(toplevel, ['read-tree', '--empty'], gitEnv({ GIT_INDEX_FILE: tempIndex }), logger, 'read-tree')
    }
    const indexEnv = gitEnv({
      GIT_INDEX_FILE: tempIndex,
      GIT_OBJECT_DIRECTORY: tempObjects,
      GIT_ALTERNATE_OBJECT_DIRECTORIES: realObjectsDir,
    })
    const { pathspecs, excludeCodeGraph } = await buildSnapshotPathspecs(toplevel, tracked, logger)
    await runGitCommand(toplevel, ['-c', 'core.fileMode=false', 'add', '-A', '--', ...pathspecs], indexEnv, logger, 'state-add')
    const entries = (await runGitCommand(toplevel, ['ls-files', '-z'], indexEnv, logger, 'ls-files'))
      .split('\0')
      .filter((entry) => entry.length > 0)
    const removals = entries.filter(
      (entry) =>
        isForgeTransientPath(entry) ||
        (excludeCodeGraph && isCodeGraphPath(entry)) ||
        (entry === WORKTREE_OPENCODE_CONFIG_FILENAME && !tracked.has(entry)),
    )
    await removeIndexEntries(toplevel, removals, indexEnv, logger)
    const tree = (await runGitCommand(toplevel, ['write-tree'], indexEnv, logger, 'write-tree')).trim()
    return validateCommitSha(tree, 'tree SHA')
  } finally {
    rmSync(tempDir, { recursive: true, force: true })
  }
}

export async function captureAuditSnapshot(
  cwd: string,
  ref: string,
  logger: Logger,
  sandbox?: SandboxExecutableContext | null,
): Promise<AuditSnapshotResult> {
  const refName = validateAuditRef(ref)
  const toplevel = await resolveWorktreeRoot(cwd, logger)
  const realIndexPath = join(await resolveGitDir(toplevel, logger), 'index')
  const headBefore = await resolveHeadSha(toplevel, logger)
  const originalTracked = new Set(await listTrackedFiles(toplevel, logger))
  const originalGitlinks = new Set(await listIndexGitlinks(toplevel, gitEnv({}), logger, 'ls-files-stage'))
  await assertIndexSupported(toplevel, logger)
  await assertSubmodulesClean(toplevel, [...originalGitlinks], logger)
  await assertNoUntrackedSecrets(toplevel, logger)
  await assertAuditRefAvailable(toplevel, refName, logger)
  const tempDir = mkdtempSync(join(tmpdir(), TEMP_DIR_PREFIX))
  try {
    const firstTree = await buildSnapshotTree(toplevel, tempDir, 'a', realIndexPath, originalTracked, originalGitlinks, logger, sandbox)
    const secondTree = await buildSnapshotTree(toplevel, tempDir, 'b', realIndexPath, originalTracked, originalGitlinks, logger, sandbox)
    if (firstTree !== secondTree) {
      throw new Error('audit snapshot unstable: worktree changed during capture')
    }
    const headAfter = await resolveHeadSha(toplevel, logger)
    if (headAfter !== headBefore) {
      throw new Error('audit snapshot unstable: HEAD moved during capture')
    }
    const commit = await createSnapshotCommit(toplevel, firstTree, headBefore, logger)
    await runGitCommand(toplevel, ['update-ref', refName, commit, ZERO_OID], gitEnv({}), logger, 'update-ref')
    return { commit, ref: refName }
  } finally {
    rmSync(tempDir, { recursive: true, force: true })
  }
}

export async function compareAuditSnapshots(cwd: string, previous: string, current: string, logger: Logger): Promise<string> {
  validateCommitSha(previous, 'previous snapshot SHA')
  validateCommitSha(current, 'current snapshot SHA')
  const toplevel = await resolveWorktreeRoot(cwd, logger)
  for (const sha of [previous, current]) {
    const probe = await runGitProbe(toplevel, ['cat-file', '-e', `${sha}^{commit}`], logger, 'cat-file')
    if (probe.exitCode !== 0) {
      throw new Error(`audit snapshot commit not found in repository: ${sha}`)
    }
  }
  const env = gitEnv({})
  const stat = (
    await runGitCommand(toplevel, ['diff', '--no-ext-diff', '--no-textconv', '--stat', previous, current], env, logger, 'diff-stat')
  ).split('\n').slice(0, DIFF_LINE_LIMIT).join('\n').trim()
  const nameStatusLines = (await runGitCommand(toplevel, ['diff', '--no-ext-diff', '--no-textconv', '--name-status', previous, current], env, logger, 'diff-name-status'))
    .split('\n')
    .filter((line) => line.trim().length > 0)
  const boundedNameStatusLines = nameStatusLines.slice(0, DIFF_LINE_LIMIT)
  const omitted = nameStatusLines.length - boundedNameStatusLines.length
  const nameStatus = omitted > 0 ? `${boundedNameStatusLines.join('\n')}\n... ${omitted} more changed paths` : boundedNameStatusLines.join('\n')
  return [stat, nameStatus].filter((part) => part.length > 0).join('\n')
}

function parseDiffHeaderPath(line: string): string | null {
  const rest = line.slice(DIFF_HEADER_PREFIX.length)
  if (!rest.startsWith('a/')) return null
  for (let index = rest.indexOf(' b/'); index >= 0; index = rest.indexOf(' b/', index + 1)) {
    if (rest.slice(2, index) === rest.slice(index + 3)) return rest.slice(2, index)
  }
  const separator = rest.indexOf(' b/')
  return separator < 0 ? null : rest.slice(separator + 3)
}

function parseHunkRange(line: string): CodeGraphLineRange | null {
  const match = HUNK_HEADER_PATTERN.exec(line)
  if (!match) return null
  const start = Number(match[3])
  const count = match[4] === undefined ? 1 : Number(match[4])
  if (count === 0) {
    const single = Math.max(start, 1)
    return { start: single, end: single }
  }
  return { start, end: start + count - 1 }
}

export async function listSnapshotChangedRanges(cwd: string, from: string, to: string, logger: Logger): Promise<Record<string, CodeGraphLineRange[]>> {
  const fromBase = from.endsWith('^') ? from.slice(0, -1) : from
  validateCommitSha(fromBase, 'from snapshot SHA')
  validateCommitSha(to, 'to snapshot SHA')
  const toplevel = await resolveWorktreeRoot(cwd, logger)
  const resolvedFrom = (await runGitCommand(toplevel, ['rev-parse', '--verify', from], gitEnv({}), logger, 'rev-parse-from')).trim()
  validateCommitSha(resolvedFrom, 'resolved from snapshot SHA')
  const out = await runGitCommand(
    toplevel,
    ['-c', 'core.quotePath=false', 'diff', '--no-ext-diff', '--no-textconv', '--no-color', '--src-prefix=a/', '--dst-prefix=b/', '--diff-filter=d', '-U0', resolvedFrom, to],
    gitEnv({}),
    logger,
    'diff-unified',
  )
  const ranges = new Map<string, CodeGraphLineRange[]>()
  let current: CodeGraphLineRange[] | null = null
  let inFileHeader = false
  let previousLine = ''
  for (const line of out.split('\n')) {
    if (line.startsWith(DIFF_HEADER_PREFIX)) {
      const path = parseDiffHeaderPath(line)
      current = null
      inFileHeader = true
      if (path) {
        if (!ranges.has(path)) ranges.set(path, [])
        current = ranges.get(path)!
      }
    } else if (inFileHeader && line.startsWith(NEW_FILE_PREFIX) && previousLine.startsWith(OLD_FILE_PREFIX)) {
      const path = line.slice(NEW_FILE_PREFIX.length).replace(/\t$/, '')
      if (!ranges.has(path)) ranges.set(path, [])
      current = ranges.get(path)!
    } else if (current && line.startsWith('@@ ')) {
      inFileHeader = false
      const range = parseHunkRange(line)
      if (range) current.push(range)
    }
    previousLine = line
  }
  return Object.fromEntries(ranges)
}

export async function deleteAuditSnapshot(cwd: string, ref: string, logger: Logger): Promise<void> {
  const refName = validateAuditRef(ref)
  const toplevel = await resolveWorktreeRoot(cwd, logger)
  const probe = await runGitProbe(toplevel, ['show-ref', '--verify', '--quiet', refName], logger, 'show-ref')
  if (probe.exitCode !== 0) {
    throw new Error(`audit snapshot ref not found: ${refName}`)
  }
  await runGitCommand(toplevel, ['update-ref', '-d', refName], gitEnv({}), logger, 'update-ref-delete')
}
