import { describe, test, expect } from 'vitest'
import { buildAgents } from '../src/agents'

const agents = buildAgents()

describe('per-agent tools.exclude (regression guard)', () => {
  test('code agent excludes review and plan tools but can launch loops', () => {
    const excluded = agents.code.tools?.exclude ?? []
    for (const tool of ['review-write', 'review-delete', 'plan-write', 'plan-edit']) {
      expect(excluded).toContain(tool)
    }
    expect(excluded).not.toContain('execute-plan')
    // Post-action sessions need skill and task tools to load skills and spawn subagents.
    expect(excluded).not.toContain('skill')
    expect(excluded).not.toContain('task')
  })

  test('auditor agent excludes plan/loop tools but NOT review tools', () => {
    const excluded = agents.auditor.tools?.exclude ?? []
    for (const tool of ['execute-plan', 'loop-cancel', 'loop-status', 'plan-write', 'plan-edit']) {
      expect(excluded).toContain(tool)
    }
    // Auditor MUST be allowed to use review-write and review-delete.
    expect(excluded).not.toContain('review-write')
    expect(excluded).not.toContain('review-delete')
  })

  test('no agent excludes tools OpenCode 2.x no longer has', () => {
    for (const agent of Object.values(agents)) {
      for (const tool of ['plan', 'plan_enter', 'plan_exit', 'multiedit', 'apply_patch']) {
        expect(agent.tools?.exclude ?? []).not.toContain(tool)
      }
    }
  })

  test('no agent retains plan-execute in tools.exclude (regression: tool removed)', () => {
    for (const role of ['code', 'auditor'] as const) {
      expect(agents[role].tools?.exclude ?? []).not.toContain('plan-execute')
    }
  })

  test('architect retains plan-authoring tools', () => {
    const excluded = agents.architect.tools?.exclude ?? []
    expect(excluded).not.toContain('plan-write')
    expect(excluded).not.toContain('plan-edit')
  })

  test('auditor-loop shares plan-authoring exclusions with auditor', () => {
    const loopExcluded = agents['auditor-loop'].tools?.exclude ?? []
    for (const tool of ['plan-write', 'plan-edit']) {
      expect(loopExcluded).toContain(tool)
    }
  })

  test('lead-loop excludes editing tools and keeps delegation and loop tools', () => {
    const excluded = agents['lead-loop'].tools?.exclude ?? []
    for (const tool of ['edit', 'write', 'patch', 'review-write', 'review-delete', 'loop-complete']) {
      expect(excluded).toContain(tool)
    }
    for (const tool of ['task', 'loop-handoff', 'loop-check']) {
      expect(excluded).not.toContain(tool)
    }
  })

  test('loop phase tools follow the phase-role map', () => {
    const allowed = (role: keyof typeof agents, tool: string) =>
      !(agents[role].tools?.exclude ?? []).includes(tool)

    expect(allowed('code', 'loop-handoff')).toBe(true)
    expect(allowed('code', 'loop-complete')).toBe(true)

    expect(allowed('lead-loop', 'loop-handoff')).toBe(true)
    expect(allowed('lead-loop', 'loop-complete')).toBe(false)

    expect(allowed('auditor-loop', 'loop-handoff')).toBe(true)
    expect(allowed('auditor-loop', 'loop-complete')).toBe(false)

    for (const role of ['auditor', 'architect'] as const) {
      expect(allowed(role, 'loop-handoff')).toBe(false)
      expect(allowed(role, 'loop-complete')).toBe(false)
    }
  })

  test('loop-check is allowed for code-loop, lead-loop, auditor-loop, and minion only', () => {
    const allowed = (role: keyof typeof agents, tool: string) =>
      !(agents[role].tools?.exclude ?? []).includes(tool)

    expect(allowed('code-loop', 'loop-check')).toBe(true)
    expect(allowed('lead-loop', 'loop-check')).toBe(true)
    expect(allowed('auditor-loop', 'loop-check')).toBe(true)
    expect(allowed('minion', 'loop-check')).toBe(true)
    expect(allowed('code', 'loop-check')).toBe(false)
    expect(allowed('architect', 'loop-check')).toBe(false)
    expect(allowed('auditor', 'loop-check')).toBe(false)
  })
})
