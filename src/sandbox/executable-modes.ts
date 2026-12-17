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
const MAX_BATCH_RAW_BYTES = 16 * 1024

function batchExecutableQueryPaths(paths: string[]): string[][] {
  const batches: string[][] = []
  let current: string[] = []
  let currentBytes = 0
  for (const path of paths) {
    const entryBytes = Buffer.byteLength(`./${path}\0`, 'utf8')
    if (current.length > 0 && currentBytes + entryBytes > MAX_BATCH_RAW_BYTES) {
      batches.push(current)
      current = []
      currentBytes = 0
    }
    current.push(path)
    currentBytes += entryBytes
  }
  if (current.length > 0) batches.push(current)
  return batches
}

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
  const executable = new Set<string>()
  for (const batch of batchExecutableQueryPaths(paths)) {
    const encoded = Buffer.from(batch.map((path) => `./${path}`).join('\0') + '\0', 'utf8').toString('base64')
    const command = `printf '%s' ${quoteShellArg(encoded)} | base64 --decode | xargs -0 -r sh -c 'for p in "$@"; do [ ! -L "$p" ] && [ -f "$p" ] && [ -x "$p" ] && printf "%s\\0" "$p"; done' _`
    try {
      const result = await sandbox.runtime.exec(sandbox.containerName, command, {
        cwd: sandbox.worktreeDir,
        timeout: MODE_QUERY_TIMEOUT_MS,
      })
      if (result.exitCode !== 0) {
        logger.log(`sandbox executable modes: query failed in ${sandbox.containerName} (exit ${result.exitCode}); falling back to host mode`)
        break
      }
      for (const entry of result.stdout.split('\0')) {
        if (entry.startsWith('./')) executable.add(entry.slice(2))
      }
    } catch (err) {
      logger.log(`sandbox executable modes: query failed in ${sandbox.containerName}: ${errorMessage(err)}; falling back to host mode`)
      break
    }
  }
  return new Set(paths.filter((path) => executable.has(path)))
}
