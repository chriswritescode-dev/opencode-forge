import { dirname } from 'path'
import type { SandboxRuntime } from './msb'
import type { CommandResult } from './process'

const TEXT_FILE_CHUNK_LENGTH = 64 * 1024

export async function writeSandboxTextFile(
  exec: (command: string, timeoutMs: number) => Promise<CommandResult>,
  relPath: string,
  text: string,
  opts: { append?: boolean; timeoutMs: number },
): Promise<{ ok: true } | { ok: false; reason: string }> {
  try {
    const encoded = Buffer.from(text, 'utf8').toString('base64')
    const path = quoteShellArg(relPath)
    const deadline = Date.now() + opts.timeoutMs
    for (let offset = 0; offset === 0 || offset < encoded.length; offset += TEXT_FILE_CHUNK_LENGTH) {
      const remainingMs = deadline - Date.now()
      if (remainingMs <= 0) {
        return { ok: false, reason: `exceeded ${opts.timeoutMs} ms` }
      }
      const chunk = quoteShellArg(encoded.slice(offset, offset + TEXT_FILE_CHUNK_LENGTH))
      const redirect = offset === 0 && !opts.append ? '>' : '>>'
      const command =
        offset === 0
          ? `mkdir -p ${quoteShellArg(dirname(relPath))} && printf %s ${chunk} | base64 -d ${redirect} ${path}`
          : `printf %s ${chunk} | base64 -d >> ${path}`
      const result = await exec(command, remainingMs)
      if (result.exitCode !== 0) {
        return { ok: false, reason: result.stderr.trim() || result.stdout.trim() || `exit code ${result.exitCode}` }
      }
    }
    return { ok: true }
  } catch (err) {
    return { ok: false, reason: err instanceof Error ? err.message : String(err) }
  }
}

interface SandboxExecutionDeps {
  runtime: SandboxRuntime
  containerName: string
  hostDir: string
}

export function quoteShellArg(value: string): string {
  return `'${value.replace(/'/g, "'\\''")}'`
}

export async function executeSandboxGlob(
  sandbox: SandboxExecutionDeps,
  pattern: string,
  searchPath?: string,
): Promise<string> {
  const { runtime, containerName, hostDir } = sandbox
  const path = searchPath || hostDir

  const cmd = `rg --files --glob ${quoteShellArg(pattern)} ${quoteShellArg(path)} 2>/dev/null | head -100`

  try {
    const result = await runtime.exec(containerName, cmd, { timeout: 30000, cwd: hostDir })

    if (!result.stdout.trim()) return 'No files found'

    const lines = result.stdout.trim().split('\n').filter(Boolean)

    let output = lines.join('\n')
    if (lines.length >= 100) {
      output += '\n\n(Results are truncated: showing first 100 results. Consider using a more specific path or pattern.)'
    }
    return output
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err)
    return `Glob failed: ${message}`
  }
}

interface GrepMatch {
  line: number
  text: string
}

export async function executeSandboxGrep(
  sandbox: SandboxExecutionDeps,
  pattern: string,
  options?: { path?: string; include?: string },
): Promise<string> {
  const { runtime, containerName, hostDir } = sandbox
  const searchPath = options?.path || hostDir

  let cmd = `rg -nH --hidden --no-messages --field-match-separator='|' --regexp ${quoteShellArg(pattern)}`
  if (options?.include) {
    cmd += ` --glob ${quoteShellArg(options.include)}`
  }
  cmd += ` ${quoteShellArg(searchPath)} 2>/dev/null | head -100`

  try {
    const result = await runtime.exec(containerName, cmd, { timeout: 30000, cwd: hostDir })

    if (!result.stdout.trim()) return 'No files found'

    const lines = result.stdout.trim().split('\n').filter(Boolean)
    const grouped = new Map<string, GrepMatch[]>()

    for (const line of lines) {
      const parts = line.split('|')
      if (parts.length < 3) continue
      const filePath = parts[0]
      const lineNum = parseInt(parts[1], 10)
      const text = parts.slice(2).join('|')
      const truncatedText = text.length > 2000 ? text.slice(0, 1997) + '...' : text
      if (!grouped.has(filePath)) grouped.set(filePath, [])
      grouped.get(filePath)!.push({ line: lineNum, text: truncatedText })
    }

    const outputParts: string[] = []
    outputParts.push(`Found ${lines.length} matches`)

    for (const [filePath, matches] of grouped) {
      outputParts.push(`${filePath}:`)
      for (const m of matches) {
        outputParts.push(`  Line ${m.line}: ${m.text}`)
      }
      outputParts.push('')
    }

    if (lines.length >= 100) {
      outputParts.push('(Results truncated: showing 100 of possibly more matches. Consider using a more specific path or pattern.)')
    }

    return outputParts.join('\n')
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err)
    return `Grep failed: ${message}`
  }
}
