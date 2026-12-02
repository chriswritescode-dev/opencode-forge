import { describe, expect, test } from 'vitest'
import {
  DEFAULT_PUBLISHED_PORT_RANGE,
  readLoopSandboxSettings,
  readSandboxOverrides,
  resolvePublishedPortRange,
  resolveSandboxResources,
  SANDBOX_RESOURCE_DEFAULTS,
} from '../../src/sandbox/loop-settings'
import { createMockLogger } from '../helpers/logger'

describe('readLoopSandboxSettings', () => {
  test('keeps valid fields and normalizes sizes', () => {
    expect(readLoopSandboxSettings({ enabled: false, resources: { cpus: ' 8 ', memory: '16GB', dockerDisk: '32g', cacheDisk: '1024m' } }))
      .toEqual({ enabled: false, resources: { cpus: '8', memory: '16gb', dockerDisk: '32g', cacheDisk: '1024m' } })
  })

  test('drops invalid fields and returns undefined when nothing valid remains', () => {
    expect(readLoopSandboxSettings({ enabled: 'no', resources: { cpus: '0', memory: 'lots', cacheDisk: 16 } })).toBeUndefined()
    expect(readLoopSandboxSettings({ resources: { cpus: '2.5', memory: '4g' } })).toEqual({ resources: { memory: '4g' } })
    expect(readLoopSandboxSettings(null)).toBeUndefined()
    expect(readLoopSandboxSettings([])).toBeUndefined()
    expect(readLoopSandboxSettings({})).toBeUndefined()
  })

  test('keeps valid secrets and a trimmed provider', () => {
    expect(readLoopSandboxSettings({
      secrets: [
        { env: ' TOKEN ', hosts: [' api.example.com '] },
        { env: 'OTHER', hosts: ['api.example.com'], violationAction: 'block' },
      ],
      secretProvider: '  test-provider  ',
    })).toEqual({
      secrets: [
        { env: 'TOKEN', hosts: ['api.example.com'] },
        { env: 'OTHER', hosts: ['api.example.com'], violationAction: 'block' },
      ],
      secretProvider: 'test-provider',
    })
  })

  test('drops invalid secret entries while keeping the valid ones', () => {
    expect(readLoopSandboxSettings({
      secrets: [
        { env: 'TOKEN', hosts: [] },
        { env: 'OK', hosts: ['api.example.com'] },
        { env: 'OTHER', hosts: ['api.example.com'], violationAction: 'nope' },
      ],
    })).toEqual({ secrets: [{ env: 'OK', hosts: ['api.example.com'] }] })
  })

  test('omits an empty secrets list and a blank provider', () => {
    expect(readLoopSandboxSettings({ secrets: [], secretProvider: '   ' })).toBeUndefined()
    expect(readLoopSandboxSettings({ secrets: [{ env: 'BAD', hosts: [] }], secretProvider: 'provider' }))
      .toEqual({ secretProvider: 'provider' })
  })
})

describe('readSandboxOverrides', () => {
  test('carries secrets and the provider without the enabled flag', () => {
    expect(readSandboxOverrides({
      enabled: true,
      secrets: [{ env: 'TOKEN', hosts: ['api.example.com'] }],
      secretProvider: 'test-provider',
    })).toEqual({
      secrets: [{ env: 'TOKEN', hosts: ['api.example.com'] }],
      secretProvider: 'test-provider',
    })
  })

  test('is undefined when only the enabled flag is set', () => {
    expect(readSandboxOverrides({ enabled: false })).toBeUndefined()
  })
})

describe('resolvePublishedPortRange', () => {
  test('defaults when no range is configured', () => {
    expect(resolvePublishedPortRange(undefined, createMockLogger())).toEqual(DEFAULT_PUBLISHED_PORT_RANGE)
  })

  test('keeps a valid range', () => {
    expect(resolvePublishedPortRange({ start: 30000, end: 30010 }, createMockLogger())).toEqual({ start: 30000, end: 30010 })
  })

  test('accepts the smallest range that can hold one pair', () => {
    expect(resolvePublishedPortRange({ start: 30000, end: 30001 }, createMockLogger())).toEqual({ start: 30000, end: 30001 })
  })

  test('disables publishing when set to false', () => {
    const logger = createMockLogger()
    expect(resolvePublishedPortRange(false, logger)).toBeUndefined()
    expect(logger.log).not.toHaveBeenCalled()
  })

  test('logs once and falls back to the default for invalid ranges', () => {
    const logger = createMockLogger()
    for (const config of [
      { start: 80, end: 90 },
      { start: 30000, end: 29999 },
      { start: 30000, end: 70000 },
      { start: 30000.5, end: 30010 },
      { start: 30000, end: 30000 },
      null,
    ]) {
      expect(resolvePublishedPortRange(config, logger)).toEqual(DEFAULT_PUBLISHED_PORT_RANGE)
    }
    expect(logger.log).toHaveBeenCalledTimes(6)
  })
})

describe('resolveSandboxResources', () => {
  test('layers override over config over defaults per field', () => {
    expect(resolveSandboxResources()).toEqual(SANDBOX_RESOURCE_DEFAULTS)
    expect(resolveSandboxResources({ memory: '12g', cpus: '6' }, { cpus: '10' }))
      .toEqual({ memory: '12g', cpus: '10', dockerDisk: '16g', cacheDisk: '16g' })
  })
})
