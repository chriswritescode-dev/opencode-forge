import type { Logger } from '../types'
import type { SandboxRuntime } from './msb'
import { quoteShellArg } from './exec-fs'
import { errorMessage } from '../utils/error-message'

export interface SandboxExecutableContext {
  runtime: Pick<SandboxRuntime, 'exec'>
  containerName: string
  worktreeDir: string
}

export interface SandboxExecutableManager {
  runtime: Pick<SandboxRuntime, 'exec'>
  getActive(worktreeName: string): { containerName: string } | null
}

const MODE_QUERY_TIMEOUT_MS = 30000

export function resolveSandboxExecutableContext(
  manager: SandboxExecutableManager | null | undefined,
  state: { loopName: string; sandbox?: boolean; worktreeDir?: string },
): SandboxExecutableContext | null {
  if (!manager || !state.sandbox || !state.worktreeDir) return null
  const active = manager.getActive(state.loopName)
  if (!active) return null
  return {
    runtime: manager.runtime,
    containerName: active.containerName,
    worktreeDir: state.worktreeDir,
  }
}

export async function querySandboxExecutablePaths(
  sandbox: SandboxExecutableContext | null | undefined,
  paths: string[],
  logger: Logger,
): Promise<Set<string>> {
  if (!sandbox || paths.length === 0) return new Set()
  const encoded = Buffer.from(paths.map((path) => `./${path}`).join('\0') + '\0', 'utf8').toString('base64')
  const command = `printf '%s' ${quoteShellArg(encoded)} | base64 --decode | xargs -0 -r sh -c 'for p in "$@"; do [ ! -L "$p" ] && [ -f "$p" ] && [ -x "$p" ] && printf "%s\\0" "$p"; done' _`
  try {
    const result = await sandbox.runtime.exec(sandbox.containerName, command, {
      cwd: sandbox.worktreeDir,
      timeout: MODE_QUERY_TIMEOUT_MS,
    })
    if (result.exitCode !== 0) {
      logger.log(`sandbox executable modes: query failed in ${sandbox.containerName} (exit ${result.exitCode}); falling back to host mode`)
      return new Set()
    }
    const executable = new Set<string>()
    for (const entry of result.stdout.split('\0')) {
      if (entry.startsWith('./')) executable.add(entry.slice(2))
    }
    return new Set(paths.filter((path) => executable.has(path)))
  } catch (err) {
    logger.log(`sandbox executable modes: query failed in ${sandbox.containerName}: ${errorMessage(err)}; falling back to host mode`)
    return new Set()
  }
}
