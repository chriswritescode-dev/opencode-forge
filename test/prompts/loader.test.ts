import { describe, test, expect, beforeAll, afterAll } from 'vitest'
import { mkdirSync, writeFileSync, rmSync } from 'fs'
import { join } from 'path'
import { loadPrompt } from '../../src/prompts/loader'
import { buildAgents } from '../../src/agents'

describe('loadPrompt', () => {
  test('loads architect prompt from bundled markdown', () => {
    const prompt = loadPrompt(['agents', 'architect.md'])
    expect(prompt).toContain('You are a planning agent')
    expect(prompt).toContain('plan-write')
    expect(prompt).toContain('plan-edit')
  })

  test('loads code prompt from bundled markdown', () => {
    const prompt = loadPrompt(['agents', 'code.md'])
    expect(prompt).toContain('# Forge code agent')
    expect(prompt).toContain('Minimal implementation discipline')
  })

  test('uses user-provided prompts dir when file exists', () => {
    const tmpDir = join(import.meta.dirname, '..', '..', '.forge', 'tmp', 'test-prompts')
    mkdirSync(join(tmpDir, 'agents'), { recursive: true })
    writeFileSync(join(tmpDir, 'agents', 'architect.md'), 'CUSTOM ARCHITECT', 'utf-8')

    const prompt = loadPrompt(['agents', 'architect.md'], tmpDir)
    expect(prompt).toBe('CUSTOM ARCHITECT')

    rmSync(tmpDir, { recursive: true, force: true })
  })

  test('falls back to bundled when user dir does not contain the file', () => {
    const tmpDir = join(import.meta.dirname, '..', '..', '.forge', 'tmp', 'test-prompts-empty')
    mkdirSync(tmpDir, { recursive: true })

    const prompt = loadPrompt(['agents', 'code.md'], tmpDir)
    expect(prompt).toContain('# Forge code agent')
    expect(prompt).toContain('Minimal implementation discipline')

    rmSync(tmpDir, { recursive: true, force: true })
  })

  test('auditor-loop-addendum describes the loop-handoff protocol without hand-written markers', () => {
    const prompt = loadPrompt(['agents', 'auditor-loop-addendum.md'])
    expect(prompt).toContain('loop-handoff')
    expect(prompt).toContain('Findings and `loop-handoff` are your only deliverables; nothing reads your reply.')
    expect(prompt).toContain('After `loop-handoff` succeeds, end your turn with one line stating the verdict.')
    expect(prompt).not.toContain('<!-- section')
  })

  test('auditor-loop-addendum requires remediation guidance for findings', () => {
    const prompt = loadPrompt(['agents', 'auditor-loop-addendum.md'])
    expect(prompt).toContain('## Findings')
    expect(prompt).toContain('Each finding goes to a lead that has not seen your analysis, so its `description` must hold:')
    expect(prompt).toContain('**Problem**: what goes wrong and the root cause, with exact files and symbols.')
    expect(prompt).toContain('**Solution**: the smallest root-cause fix: what to change, which existing helpers to reuse, and which callers and tests are affected.')
    expect(prompt).toContain('**Acceptance criterion**: one observable condition that proves it is fixed.')
    expect(prompt).toContain('**Verification**: the narrowest command or check that proves it.')
    expect(prompt).toContain('Report one finding per root cause and name every place it shows up.')
  })

  test('auditor-loop-addendum reviews the whole branch against every section and the plan objective', () => {
    const prompt = loadPrompt(['agents', 'auditor-loop-addendum.md'])
    expect(prompt).toContain('Judge the branch as a whole.')
    expect(prompt).toContain('Check every acceptance criterion of every section, then the objective and decisions of the whole plan.')
    expect(prompt).toContain('Look at what only shows across sections: mismatched contracts, duplicated helpers, parallel implementations, missed callers, code left unused, and follow-ups nobody finished.')
    expect(prompt).toContain('Report one as a bug only when it causes a defect or breaks an acceptance criterion; otherwise it is a warning.')
  })

  test('auditor-loop-addendum says findings are the only channel and warnings go to post-action', () => {
    const prompt = loadPrompt(['agents', 'auditor-loop-addendum.md'])
    expect(prompt).toContain('Your findings are the only thing the next lead receives.')
    expect(prompt).toContain('Any `severity: "bug"` finding sends the branch back for one fix round, followed by a new review.')
    expect(prompt).toContain('Warnings never block; they are passed on to the post-action step.')
    expect(prompt).toContain('6. Store each finding with `review-write`, then call `loop-handoff`.')
  })

  test('auditor prompt checks scope fidelity in both directions', () => {
    const prompt = loadPrompt(['agents', 'auditor.md'])
    expect(prompt).toContain('Check scope fidelity in both directions')
    expect(prompt).toContain('neither omitting requirements nor adding unrequested features')
    expect(prompt).toContain('out-of-scope edits')
    expect(prompt).toContain('contradictions with documented decisions or unrequested behavioral additions as **bug** severity')
  })

  test('auditor-loop-addendum forbids findings that need unavailable external systems', () => {
    const loop = loadPrompt(['agents', 'auditor-loop-addendum.md'])
    expect(loop).toContain('The loop had no credentials, cloud accounts, staging or production systems, or hardware.')
    expect(loop).toContain('Never write a finding that needs one of them.')
    expect(loop).toContain('Ask for the strongest local equivalent instead.')
  })

  test('buildAgents with custom promptsDir uses the custom prompt', () => {
    const tmpDir = join(import.meta.dirname, '..', '..', '.forge', 'tmp', 'test-build-agents')
    mkdirSync(join(tmpDir, 'agents'), { recursive: true })
    writeFileSync(join(tmpDir, 'agents', 'architect.md'), 'CUSTOM', 'utf-8')

    const agents = buildAgents(tmpDir)
    expect(agents.architect.systemPrompt).toBe('CUSTOM')

    rmSync(tmpDir, { recursive: true, force: true })
  })

  test('loadPrompt memoizes per resolved path', () => {
    const tmpDir = join(import.meta.dirname, '..', '..', '.forge', 'tmp', 'memo-' + Date.now())
    mkdirSync(join(tmpDir, 'agents'), { recursive: true })
    writeFileSync(join(tmpDir, 'agents', 'architect.md'), 'V1', 'utf-8')

    const result1 = loadPrompt(['agents', 'architect.md'], tmpDir)
    expect(result1).toBe('V1')

    writeFileSync(join(tmpDir, 'agents', 'architect.md'), 'V2', 'utf-8')

    const result2 = loadPrompt(['agents', 'architect.md'], tmpDir)
    expect(result2).toBe('V1')

    rmSync(tmpDir, { recursive: true, force: true })
  })
})
