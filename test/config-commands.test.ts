import { describe, test, expect } from 'vitest'
import { createConfigHandler } from '../src/config'
import { buildAgents } from '../src/agents'
import { mkdirSync, rmSync, writeFileSync, existsSync } from 'fs'
import { join } from 'path'

describe('createConfigHandler commands', () => {
  test('registers bundled command templates via loadPrompt', async () => {
    const configHandler = createConfigHandler(buildAgents())
    const config: Record<string, unknown> = {}

    await configHandler(config)

    const commands = config.command as Record<string, Record<string, unknown>>

    const executePlan = commands['execute-plan']
    expect(executePlan).toBeDefined()
    expect(executePlan.template).toContain('Execute the Plan')
    expect(executePlan.agent).toBe('code')
    expect(executePlan.subtask).toBe(false)

    const loopCancel = commands['loop-cancel']
    expect(loopCancel).toBeDefined()
    expect(loopCancel.template).toContain('Identify the Loop')
    expect(loopCancel.agent).toBe('code')

    expect(Object.keys(commands).sort()).toEqual(['execute-plan', 'loop-cancel'])
    expect(commands.review).toBeUndefined()
    expect(commands['review-plan']).toBeUndefined()
    expect(commands['loop-status']).toBeUndefined()
  })

  test('user command template overrides via promptsDir', async () => {
    const tmpDir = '/tmp/forge-commands-test-' + Date.now()
    const commandsDir = join(tmpDir, 'commands')
    mkdirSync(commandsDir, { recursive: true })
    writeFileSync(join(commandsDir, 'execute-plan.md'), 'CUSTOM EXECUTE PLAN')

    try {
      const configHandler = createConfigHandler(buildAgents(tmpDir), undefined, tmpDir)
      const config: Record<string, unknown> = {}

      await configHandler(config)

      const commands = config.command as Record<string, Record<string, unknown>>
      expect(commands['execute-plan'].template).toBe('CUSTOM EXECUTE PLAN')
      expect(commands['loop-cancel'].template).toContain('Identify the Loop')
    } finally {
      if (existsSync(tmpDir)) {
        rmSync(tmpDir, { recursive: true, force: true })
      }
    }
  })
})
