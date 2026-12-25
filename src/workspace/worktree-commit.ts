import { join } from 'path'
import { existsSync, rmSync } from 'fs'
import type { Logger } from '../types'
import type { GitService } from '../utils/git-service'
import { WORKTREE_OPENCODE_CONFIG_FILENAME } from './worktree-opencode-config'
import { CODE_GRAPH_LINK_NAME } from '../constants/loop'
import { isForgeCodeGraphLink } from '../loop/code-graph'
import { querySandboxExecutablePaths, type SandboxExecutableContext } from '../sandbox/executable-modes'
import { errorMessage } from '../utils/error-message'

export type WorktreeCommitOutcome = 'committed' | 'no-changes' | 'failed'

function removeForgeWrittenOpencodeConfig(git: GitService, logger: Logger, directory: string): void {
  const configPath = join(directory, WORKTREE_OPENCODE_CONFIG_FILENAME)
  if (!existsSync(configPath)) return
  if (git.isPathTracked(directory, WORKTREE_OPENCODE_CONFIG_FILENAME)) return
  try {
    rmSync(configPath, { force: true })
    logger.log(`worktree-commit: removed forge-written ${WORKTREE_OPENCODE_CONFIG_FILENAME} before commit in ${directory}`)
  } catch (err) {
    logger.log(`worktree-commit: could not remove ${WORKTREE_OPENCODE_CONFIG_FILENAME}: ${errorMessage(err)}`)
  }
}

async function listSandboxExecutablePaths(
  git: GitService,
  logger: Logger,
  directory: string,
  sandbox: SandboxExecutableContext,
): Promise<string[]> {
  const untracked = git.listUntracked(directory)
  if (!untracked.ok) {
    logger.log(`worktree-commit: could not list untracked files in ${directory}: ${untracked.stderr.trim() || 'unknown error'}; falling back to host mode`)
    return []
  }
  const paths = untracked.stdout.split('\0').filter((path) => path.length > 0)
  return [...await querySandboxExecutablePaths(sandbox, paths, logger)]
}

export async function commitWorktreeChanges(
  git: GitService,
  logger: Logger,
  directory: string,
  message: string,
  sandbox?: SandboxExecutableContext | null,
): Promise<WorktreeCommitOutcome> {
  removeForgeWrittenOpencodeConfig(git, logger, directory)

  const executablePaths = sandbox ? await listSandboxExecutablePaths(git, logger, directory, sandbox) : []

  const addResult = git.addAll(directory)
  if (!addResult.ok) {
    logger.log(`worktree-commit: git add failed in ${directory}: ${addResult.stderr.trim() || 'unknown error'}`)
    return 'failed'
  }

  if (executablePaths.length > 0) {
    const chmodResult = git.markIndexExecutable(directory, executablePaths)
    if (!chmodResult.ok) {
      logger.log(`worktree-commit: git update-index --chmod=+x failed in ${directory}: ${chmodResult.stderr.trim() || 'unknown error'}`)
      return 'failed'
    }
  }

  if (isForgeCodeGraphLink(directory)) {
    const unstaged = git.removeFromIndex(directory, CODE_GRAPH_LINK_NAME)
    if (!unstaged.ok) {
      logger.log(`worktree-commit: could not keep ${CODE_GRAPH_LINK_NAME} out of the commit in ${directory}: ${unstaged.stderr.trim() || 'unknown error'}`)
      return 'failed'
    }
  }

  const statusResult = git.statusPorcelain(directory)
  if (!statusResult.ok) {
    logger.log(`worktree-commit: git status failed in ${directory}: ${statusResult.stderr.trim() || 'unknown error'}`)
    return 'failed'
  }
  const staged = statusResult.stdout.split('\n').filter((line) => line.trim() && !line.startsWith('??'))
  if (staged.length === 0) {
    return 'no-changes'
  }

  const commitResult = git.commit(directory, message)
  if (!commitResult.ok) {
    logger.log(`worktree-commit: commit failed in ${directory}: ${commitResult.stderr.trim() || 'unknown error'}`)
    return 'failed'
  }
  return 'committed'
}
