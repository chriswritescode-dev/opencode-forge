import { appendFile, mkdir } from 'fs/promises'
import { dirname, isAbsolute, join, posix, relative, resolve, sep } from 'path'
import type { AutoApproveDenyRule, Logger } from '../types'
import type { LoopCheckRow, LoopChecksRepo } from '../storage/repos/loop-checks-repo'
import type { SandboxContext } from '../sandbox/context'
import { COMMAND_TIMEOUT_EXIT_CODE, runCommand, type CommandResult } from '../sandbox/process'
import { quoteShellArg, writeSandboxTextFile } from '../sandbox/exec-fs'
import { computeWorktreeState } from '../utils/audit-snapshot'
import { decomposePlanSections, isSectionMarkerLine } from '../services/deterministic-decomposer'
import { computeFenceMask } from '../utils/markdown-fences'
import { findLastMatchingDenyRule } from '../utils/auto-approve-policy'
import { errorMessage } from '../utils/error-message'

export const DEFAULT_LOOP_CHECK_TIMEOUT_MS = 600000
export const MAX_LOOP_CHECK_TIMEOUT_MS = 1800000

const MAX_STORED_OUTPUT = 60000
const KEEP_OUTPUT_HEAD = 10000
const KEEP_OUTPUT_TAIL = 50000
const RETURN_TAIL_MAX_CHARS = 6000
const REPORT_WRITE_TIMEOUT_MS = 30000
const SHELL_DENY_ACTIONS = ['shell', 'bash'] as const

export interface NormalizedCheck {
  command: string
  cwd: string
}

function normalizeRelativePath(raw: string): string {
  const trimmed = raw.trim().replaceAll('\\', '/')
  if (!trimmed) return '.'
  let normalized = posix.normalize(trimmed)
  if (normalized !== '/' && normalized.endsWith('/')) normalized = normalized.replace(/\/+$/, '')
  return normalized || '.'
}

export function normalizeCheck(input: { command: string; cwd?: string }): NormalizedCheck {
  let command = input.command.trim()
  const simple = !/['"\n]/.test(input.command)
  if (simple) command = command.replace(/\s+/g, ' ')
  let cwd = normalizeRelativePath(input.cwd ?? '.')
  const cdPattern = /^cd\s+(?:'([^']+)'|"([^"]+)"|([^\s;&|]+))\s*&&\s*/
  while (true) {
    const match = cdPattern.exec(command)
    if (!match) break
    const dir = match[1] ?? match[2] ?? match[3]
    if (!dir) break
    command = command.slice(match[0].length).trim()
    if (simple) command = command.replace(/\s+/g, ' ')
    cwd = normalizeRelativePath(dir.startsWith('/') || isAbsolute(dir) ? dir : posix.join(cwd, dir))
  }
  return { command, cwd }
}

export function toWorktreeCwd(worktreeDir: string, cwd: string): string {
  const absolute = resolveCheckCwd(worktreeDir, cwd)
  return absolute ? normalizeRelativePath(relative(resolve(worktreeDir), absolute)) : cwd
}

export function resolveCheckCwd(worktreeDir: string, cwd: string): string | null {
  const root = resolve(worktreeDir)
  const normalized = normalizeRelativePath(cwd)
  const target = isAbsolute(normalized) ? resolve(normalized) : resolve(root, normalized)
  const rel = relative(root, target)
  if (rel === '') return root
  if (isAbsolute(rel)) return null
  if (rel === '..' || rel.startsWith(`..${sep}`)) return null
  return target
}

interface ScannedPlanLine {
  text: string
  inFence: boolean
  isFenceBoundary: boolean
}

function scanPlanLines(text: string): ScannedPlanLine[] {
  const lines = text.split('\n')
  const fenceMask = computeFenceMask(lines)
  return lines.map((line, index) => ({
    text: line.trim(),
    inFence: fenceMask[index],
    isFenceBoundary: fenceMask[index] !== (fenceMask[index - 1] ?? false),
  }))
}

interface VerificationLine {
  text: string
  inFence: boolean
}

function collectVerificationBodies(content: string): VerificationLine[][] {
  const results: VerificationLine[][] = []
  let current: VerificationLine[] | null = null
  for (const line of scanPlanLines(content)) {
    if (line.isFenceBoundary) {
      current?.push({ text: '', inFence: false })
      continue
    }
    const targetHeading = !line.inFence ? line.text.match(/^###\s+(.+?)\s*$/) : null
    if (targetHeading?.[1]) {
      if (targetHeading[1] === 'Verification') {
        current = []
        results.push(current)
      } else {
        current = null
      }
      continue
    }
    const anyHeading = !line.inFence ? line.text.match(/^(#{1,6})\s+/) : null
    if (anyHeading) {
      if (anyHeading[1].length <= 3) current = null
      continue
    }
    if (!line.inFence && isSectionMarkerLine(line.text)) {
      current = null
      continue
    }
    if (current && (line.text || line.inFence)) current.push({ text: line.text, inFence: line.inFence })
  }
  return results
}

function candidatesFromVerification(lines: VerificationLine[]): string[] {
  const candidates: string[] = []
  let continued = ''
  const flushContinued = () => {
    if (continued) candidates.push(continued.trim())
    continued = ''
  }
  for (const line of lines) {
    if (!line.inFence) flushContinued()
    if (line.inFence) {
      if (!continued && line.text.startsWith('#')) continue
      let text = `${continued}${line.text}`
      continued = ''
      if (text.endsWith('\\')) {
        continued = `${text.slice(0, -1).trimEnd()} `
        continue
      }
      if (!text) continue
      if (text.startsWith('$ ')) text = text.slice(2).trim()
      if (text) candidates.push(text)
    } else {
      for (const match of line.text.matchAll(/`([^`]+)`/g)) {
        const text = match[1].trim()
        if (text && (ENV_ASSIGNMENT.test(text) || !/^[A-Z]/.test(text))) candidates.push(text)
      }
    }
  }
  flushContinued()
  return candidates
}

const PROSE_WORDS = new Set(['return', 'const', 'let', 'import', 'export', 'await', 'throw', 'new', 'if', 'exit'])
const COMMAND_TOKEN = /^[A-Za-z_./][A-Za-z0-9_./-]*$/
const ENV_ASSIGNMENT = /^[A-Za-z_][A-Za-z0-9_]*=/

function looksLikeCheckCommand(candidate: string): boolean {
  const trimmed = stripSearchNegation(candidate.trim())
  if (!/\s/.test(trimmed)) return false
  const tokens = trimmed.split(/\s+/)
  let index = 0
  while (index < tokens.length && ENV_ASSIGNMENT.test(tokens[index])) index++
  const first = tokens[index]
  if (!first || !COMMAND_TOKEN.test(first)) return false
  if (PROSE_WORDS.has(first)) return false
  return true
}

function formatRequiredCheck({ command, cwd }: NormalizedCheck): string {
  if (cwd === '.') return command
  return `cd ${/\s/.test(cwd) ? quoteShellArg(cwd) : cwd} && ${command}`
}

export function extractRequiredCheckCommands(planText: string): string[] {
  const decomposed = decomposePlanSections(planText, { maxSections: Number.MAX_SAFE_INTEGER })
  const contents = decomposed.sections.length > 0 ? decomposed.sections.map((section) => section.content) : [planText]
  const seen = new Set<string>()
  const commands: string[] = []
  for (const content of contents) {
    for (const body of collectVerificationBodies(content)) {
      for (const candidate of candidatesFromVerification(body)) {
        if (!looksLikeCheckCommand(candidate)) continue
        const normalized = normalizeCheck({ command: candidate, cwd: '.' })
        if (!normalized.command) continue
        const command = formatRequiredCheck(normalized)
        if (seen.has(command)) continue
        seen.add(command)
        commands.push(command)
      }
    }
  }
  return commands
}

export type CheckClaimOutcome = 'pass' | 'fail' | 'not-run'

export interface CheckClaim {
  command: string
  cwd: string
  outcome: CheckClaimOutcome
}

export interface LatestCheckFacts {
  exitCode: number
  stateBefore: string | null
  stateAfter: string | null
}

export interface ValidateCheckClaimsInput {
  verification: readonly CheckClaim[]
  deviations: readonly unknown[]
  requiredCommands: readonly string[]
  currentState: string | null
  findLatest: (command: string, cwd: string) => LatestCheckFacts | null
}

function stripSearchNegation(command: string): string {
  return command.replace(/^!\s+/, '')
}

export function validateCheckClaims(input: ValidateCheckClaimsInput): string[] {
  const problems: string[] = []
  const entries = input.verification.map((entry) => ({
    outcome: entry.outcome,
    normalized: normalizeCheck({ command: entry.command, cwd: entry.cwd }),
  }))

  for (const entry of entries) {
    if (entry.outcome !== 'pass') continue
    const { command, cwd } = entry.normalized
    const latest = input.findLatest(command, cwd)
    if (!latest) {
      problems.push(`\`${command}\` (${cwd}): no loop-check run recorded`)
      continue
    }
    if (latest.exitCode !== 0) {
      problems.push(`\`${command}\` (${cwd}): last run failed with exit ${latest.exitCode}`)
      continue
    }
    if (latest.stateBefore === null || latest.stateAfter === null || input.currentState === null) {
      problems.push(`\`${command}\` (${cwd}): could not confirm which code it ran on; run it again`)
      continue
    }
    if (latest.stateBefore !== latest.stateAfter) {
      problems.push(`\`${command}\` (${cwd}): code changed while it was running; run it again`)
      continue
    }
    if (latest.stateAfter !== input.currentState) {
      problems.push(`\`${command}\` (${cwd}): code changed after it passed; run it again`)
    }
  }

  if (input.deviations.length === 0) {
    for (const entry of entries) {
      if (entry.outcome === 'pass') continue
      const { command, cwd } = entry.normalized
      problems.push(`\`${command}\` (${cwd}): ${entry.outcome} — a deviation with the reason is required in deviations`)
    }
  }

  const isListed = (required: NormalizedCheck): boolean => entries.some(({ normalized }) =>
    (required.cwd === '.' || normalized.cwd === required.cwd)
    && (normalized.command === required.command || normalized.command === `! ${required.command}`))
  for (const rawRequired of input.requiredCommands) {
    const required = normalizeCheck({ command: rawRequired, cwd: '.' })
    if (isListed(required)) continue
    const parts = required.command
      .split('&&')
      .map((part) => normalizeCheck({ command: part, cwd: required.cwd }))
      .filter((part) => part.command.length > 0)
    if (parts.length > 1 && parts.every(isListed)) continue
    problems.push(
      `\`${formatRequiredCheck(required)}\`: named in the plan's Verification but missing from \`verification\`; run it with loop-check, or list it as not-run and explain why in deviations`,
    )
  }

  return problems
}

export interface LoopCheckDeps {
  repo: LoopChecksRepo
  projectId: string
  logger: Logger
  sandbox: SandboxContext | null
  sandboxRequired: boolean
  denyRules: readonly AutoApproveDenyRule[]
}

export interface LoopCheckInput {
  loopName: string
  sessionId: string
  sectionIndex: number | null
  worktreeDir: string
  command: string
  cwd: string
  timeoutMs: number
  signal?: AbortSignal
}

export type LoopCheckRunResult =
  | { ok: true; text: string; check: LoopCheckRow; reportError?: string }
  | { ok: false; error: string }

const ASSIGNMENT_VALUES = /\b([A-Za-z_]\w*)=(?:"(?:\\[\s\S]|[^"\\])*"|'[^']*'|\\[\s\S]|[^\s"'\\;|&])*/g
const COMMAND_PREFIX = /^(?:(?:!|if|then|elif|else|while|until|do|[A-Za-z_]\w*=\S*)\s+)+/
const COMMAND_WRAPPERS = new Set(['time', 'timeout', 'nice', 'exec', 'command', 'env', 'nohup', 'sudo', 'xargs'])

function denyCandidates(segment: string): string[] {
  const command = segment.replace(COMMAND_PREFIX, '')
  const tokens = command.split(/\s+/)
  return COMMAND_WRAPPERS.has(tokens[0]) ? tokens.map((_, index) => tokens.slice(index).join(' ')) : [tokens.join(' ')]
}

function findDenyMatch(command: string, denyRules: readonly AutoApproveDenyRule[]) {
  if (denyRules.length === 0) return undefined
  const segments = [command, command.replace(/\\\n/g, '')]
    .flatMap((text) => [text, text.replace(ASSIGNMENT_VALUES, '$1=_')])
    .flatMap((text) => text.split(/[;|&\n(){}`]/))
    .map((segment) => segment.replace(/^["'\s]+/, '').trimEnd())
    .filter((segment) => segment.length > 0)
    .flatMap(denyCandidates)
  const resources = [command, ...segments]
  for (const action of SHELL_DENY_ACTIONS) {
    const match = findLastMatchingDenyRule(action, resources, denyRules)
    if (match) return match
  }
  return undefined
}

function loopCheckReportPath(sessionId: string): string {
  return `.forge/checks/${sessionId.replace(/[^A-Za-z0-9_-]/g, '-')}.md`
}

async function computeStateOrNull(worktreeDir: string, logger: Logger, phase: string): Promise<string | null> {
  try {
    return await computeWorktreeState(worktreeDir, logger)
  } catch (err) {
    logger.log(`[loop-check] could not compute worktree state ${phase} the check: ${errorMessage(err)}`)
    return null
  }
}

function capOutput(output: string): string {
  if (output.length <= MAX_STORED_OUTPUT) return output
  const omitted = output.length - KEEP_OUTPUT_HEAD - KEEP_OUTPUT_TAIL
  return `${output.slice(0, KEEP_OUTPUT_HEAD)}\n[... ${omitted} characters omitted ...]\n${output.slice(output.length - KEEP_OUTPUT_TAIL)}`
}

function fenceFor(output: string): string {
  let longest = 0
  for (const match of output.matchAll(/`+/g)) longest = Math.max(longest, match[0].length)
  return '`'.repeat(Math.max(3, longest + 1))
}

function formatSeconds(ms: number): string {
  return `${(ms / 1000).toFixed(1)}s`
}

function formatTimeoutSeconds(ms: number): string {
  return Number.isInteger(ms / 1000) ? `${ms / 1000}s` : `${(ms / 1000).toFixed(1)}s`
}

function buildReportBlock(check: LoopCheckRow, command: string, rawOutput: string): string {
  const status = check.exitCode === 0 ? 'PASS' : 'FAIL'
  const shortBefore = check.stateBefore ? check.stateBefore.slice(0, 12) : 'unknown'
  const shortAfter = check.stateAfter ? check.stateAfter.slice(0, 12) : 'unknown'
  const changed = check.stateBefore !== check.stateAfter
  const capped = capOutput(rawOutput)
  const fence = fenceFor(capped)
  const outputBody = capped.length === 0 || capped.endsWith('\n') ? capped : `${capped}\n`
  return [
    `## Check #${check.id} — ${status} (exit ${check.exitCode})`,
    '',
    `- Command: \`${command}\``,
    `- Cwd: \`${check.cwd}\``,
    `- Duration: ${formatSeconds(check.durationMs)}`,
    `- Time: ${new Date(check.createdAt).toISOString()}`,
    `- Code state: ${shortBefore} -> ${shortAfter}${changed ? ' (code changed during the run)' : ''}`,
    '',
    `${fence}`,
    `${outputBody}${fence}`,
    '',
    '',
  ].join('\n')
}

function buildReturnedText(args: {
  check: LoopCheckRow
  command: string
  cwd: string
  rawOutput: string
  timeoutMs: number
  reportPath: string
  reportError?: string
}): string {
  const { check, command, cwd, rawOutput, timeoutMs, reportPath, reportError } = args
  const timedOut = check.exitCode === COMMAND_TIMEOUT_EXIT_CODE
  const status = check.exitCode === 0
    ? `PASS (exit 0) in ${formatSeconds(check.durationMs)}`
    : timedOut
      ? `FAIL (timed out after ${formatTimeoutSeconds(timeoutMs)}) in ${formatSeconds(check.durationMs)}`
      : `FAIL (exit ${check.exitCode}) in ${formatSeconds(check.durationMs)}`
  const lines = [`${status} — \`${command}\` (cwd ${cwd})`]
  if (check.stateBefore !== check.stateAfter) {
    lines.push('Code changed during the run: this result cannot support a handoff and must be re-run.')
  }
  lines.push(`Report: ${reportPath} (check #${check.id})${reportError ? ` — report write failed: ${reportError}` : ''}`)
  const trimmedOutput = rawOutput.replace(/\r\n/g, '\n').replace(/\n+$/, '')
  if (trimmedOutput.length > 0) {
    const outputLines = trimmedOutput.split('\n')
    const keep = check.exitCode === 0 ? 5 : 60
    let tail = outputLines.slice(-keep).join('\n')
    if (tail.length > RETURN_TAIL_MAX_CHARS) tail = tail.slice(tail.length - RETURN_TAIL_MAX_CHARS)
    lines.push('', tail)
  }
  return lines.join('\n')
}

export async function runLoopCheck(deps: LoopCheckDeps, input: LoopCheckInput): Promise<LoopCheckRunResult> {
  if (input.signal?.aborted) return { ok: false, error: 'loop-check was aborted; nothing was recorded.' }
  const normalized = normalizeCheck({ command: input.command, cwd: input.cwd })
  if (!normalized.command) return { ok: false, error: 'loop-check requires a non-empty command.' }
  const sandbox = deps.sandbox
  if (deps.sandboxRequired && !sandbox) {
    return {
      ok: false,
      error: 'loop-check refused: this loop requires the sandbox, but the sandbox is unavailable; refusing to run on the host.',
    }
  }
  const absoluteCwd = resolveCheckCwd(input.worktreeDir, normalized.cwd)
  if (!absoluteCwd) {
    return { ok: false, error: `loop-check refused: cwd "${normalized.cwd}" escapes the loop worktree.` }
  }
  const cwd = toWorktreeCwd(input.worktreeDir, normalized.cwd)
  const denied = findDenyMatch(normalized.command, deps.denyRules)
  if (denied) {
    return {
      ok: false,
      error: `loop-check refused: \`${normalized.command}\` matches the deny rule \`${denied.rule.action}: ${denied.rule.resource}\`.`,
    }
  }

  const stateBefore = await computeStateOrNull(input.worktreeDir, deps.logger, 'before')
  const previous = stateBefore === null
    ? null
    : deps.repo.latest(deps.projectId, input.loopName, normalized.command, cwd)
  if (previous?.exitCode === 0 && previous.stateBefore === stateBefore && previous.stateAfter === stateBefore) {
    const text = [
      `PASS (exit 0) — \`${normalized.command}\` (cwd ${cwd})`,
      'Already passed on this exact code, so it was not run again and the recorded pass counts for the handoff. Use the shell if you need its side effects.',
      `Report: ${previous.reportPath ?? 'none'} (check #${previous.id})`,
    ].join('\n')
    return { ok: true, text, check: previous }
  }
  const script = `exec 2>&1\nexec bash -o pipefail -c ${quoteShellArg(normalized.command)}`
  const startedAt = Date.now()
  let commandResult: CommandResult
  try {
    if (sandbox) {
      commandResult = await sandbox.runtime.exec(sandbox.containerName, script, {
        cwd: absoluteCwd,
        timeout: input.timeoutMs,
        abort: input.signal,
      })
    } else {
      commandResult = await runCommand('sh', ['-c', script], {
        cwd: absoluteCwd,
        timeout: input.timeoutMs,
        abort: input.signal,
        logger: deps.logger,
        logLabel: 'loop-check',
      })
    }
  } catch (err) {
    if (input.signal?.aborted) return { ok: false, error: 'loop-check was aborted; nothing was recorded.' }
    return { ok: false, error: `loop-check failed to run: ${errorMessage(err)}` }
  }
  const durationMs = Date.now() - startedAt
  if (input.signal?.aborted) return { ok: false, error: 'loop-check was aborted; nothing was recorded.' }
  const stateAfter = await computeStateOrNull(input.worktreeDir, deps.logger, 'after')
  if (input.signal?.aborted) return { ok: false, error: 'loop-check was aborted; nothing was recorded.' }
  const rawOutput = `${commandResult.stdout}${commandResult.stderr}`
  const reportPath = loopCheckReportPath(input.sessionId)
  const check = deps.repo.record({
    projectId: deps.projectId,
    loopName: input.loopName,
    sessionId: input.sessionId,
    sectionIndex: input.sectionIndex,
    command: normalized.command,
    cwd,
    exitCode: commandResult.exitCode,
    durationMs,
    stateBefore,
    stateAfter,
    reportPath,
  })
  const reportBlock = buildReportBlock(check, normalized.command, rawOutput)
  let reportError: string | undefined
  try {
    if (sandbox) {
      const writeResult = await writeSandboxTextFile(
        (command, timeoutMs) => sandbox.runtime.exec(sandbox.containerName, command, { cwd: input.worktreeDir, timeout: timeoutMs }),
        reportPath,
        reportBlock,
        { append: true, timeoutMs: REPORT_WRITE_TIMEOUT_MS },
      )
      if (!writeResult.ok) {
        reportError = writeResult.reason
        deps.logger.error(`[loop-check] cannot write report ${reportPath}: ${writeResult.reason}`)
      }
    } else {
      const hostReportPath = join(input.worktreeDir, reportPath)
      await mkdir(dirname(hostReportPath), { recursive: true })
      await appendFile(hostReportPath, reportBlock, 'utf8')
    }
  } catch (err) {
    reportError = errorMessage(err)
    deps.logger.error(`[loop-check] cannot write report ${reportPath}`, err)
  }
  const text = buildReturnedText({
    check,
    command: normalized.command,
    cwd,
    rawOutput,
    timeoutMs: input.timeoutMs,
    reportPath,
    reportError,
  })
  return reportError ? { ok: true, text, check, reportError } : { ok: true, text, check }
}
