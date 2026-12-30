import { readFile } from 'fs/promises'
import { constants } from 'os'
import type { Plugin } from '@opencode/plugin'
import { z } from 'zod'
import { COMMAND_TIMEOUT_EXIT_CODE } from '../sandbox/process'
import { errorMessage } from '../utils/error-message'
import type { ShellRunInput, ShellRunResult } from '../tools/tool'
import { V1_TO_V2_TOOL_NAMES } from '../client/v2-adapter'

type HostTool = Awaited<ReturnType<Plugin.Context['tool']['list']>>[number]
export type HostToolContext = Parameters<HostTool['execute']>[1]

const shellOutputSchema = z.looseObject({
  exitCode: z.number().nullable(),
  signal: z.string().optional(),
  output: z.string(),
  shellID: z.string().optional(),
  fullOutputPath: z.string().optional(),
})

const SHELL_TIMEOUT_MESSAGE = /was stopped at its [\d.]+-second timeout/

function signalExitCode(signal: string | undefined): number {
  const match = Object.entries(constants.signals).find(([name]) => name === signal)
  return match ? 128 + match[1] : 1
}

export async function runHostShell(
  ctx: Pick<Plugin.Context, 'tool'>,
  context: HostToolContext,
  input: ShellRunInput,
): Promise<ShellRunResult> {
  const shell = (await ctx.tool.list()).find((tool) => tool.id === V1_TO_V2_TOOL_NAMES.bash)
  if (!shell) throw new Error('The OpenCode shell tool is not available, so the command cannot run.')
  const progress: HostToolContext['progress'] = input.background
    ? async () => {}
    : async (update) => {
        try {
          await context.progress(update)
        } catch {
        }
      }
  let result: Awaited<ReturnType<HostTool['execute']>>
  try {
    result = await shell.execute(
      { command: `set -o pipefail || exit 2\n${input.command}`, workdir: input.cwd, timeout: input.timeoutMs },
      { ...context, signal: input.signal ?? context.signal, progress, codemode: true },
    )
  } catch (err) {
    const message = errorMessage(err)
    if (!SHELL_TIMEOUT_MESSAGE.test(message)) throw err
    return { exitCode: COMMAND_TIMEOUT_EXIT_CODE, output: message }
  }
  const output = shellOutputSchema.parse(result.output)
  if (output.shellID) return { exitCode: COMMAND_TIMEOUT_EXIT_CODE, output: output.output }
  return {
    exitCode: output.exitCode ?? signalExitCode(output.signal),
    output: output.fullOutputPath ? await readFile(output.fullOutputPath, 'utf8') : output.output,
  }
}
