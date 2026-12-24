import { describe, it, expect } from 'vitest'
import { classifyProviderLimit, extractErrorSignal, shouldMoveToNextProviderModel } from '../../src/loop/provider-limit'

describe('classifyProviderLimit', () => {
  describe('matches — provider usage limit', () => {
    it('matches "You have hit your usage limit..."', () => {
      const result = classifyProviderLimit({ message: 'You have hit your usage limit...' })
      expect(result).not.toBeNull()
      expect(result).toContain('You have hit your usage limit...')
    })

    it('matches "5-hour usage limit reached"', () => {
      const result = classifyProviderLimit({ message: '5-hour usage limit reached' })
      expect(result).not.toBeNull()
      expect(result).toContain('5-hour usage limit reached')
    })

    it('matches "monthly quota exceeded"', () => {
      const result = classifyProviderLimit({ message: 'monthly quota exceeded' })
      expect(result).not.toBeNull()
      expect(result).toContain('monthly quota exceeded')
    })

    it('matches case-insensitively', () => {
      const result = classifyProviderLimit({ message: 'USAGE LIMIT' })
      expect(result).not.toBeNull()
      expect(result).toContain('USAGE LIMIT')
    })

    it('matches the V2 Claude extra-usage refusal wording', () => {
      const result = classifyProviderLimit({ message: 'Third-party apps now draw from your extra usage, not your plan limits.' })
      expect(result).not.toBeNull()
      expect(result).toContain('extra usage')
    })

    it('matches insufficient credit, quota or balance wording', () => {
      expect(classifyProviderLimit({ message: 'insufficient credit' })).not.toBeNull()
      expect(classifyProviderLimit({ message: 'insufficient quota' })).not.toBeNull()
      expect(classifyProviderLimit({ message: 'insufficient balance' })).not.toBeNull()
    })

    it('matches provider.auth and provider quota error names', () => {
      expect(classifyProviderLimit({ name: 'provider.auth', statusCode: 401 })).not.toBeNull()
      expect(classifyProviderLimit({ name: 'provider.quota-exceeded' })).not.toBeNull()
    })
  })

  describe('matches — 403 status', () => {
    it('matches statusCode 403 with message', () => {
      const result = classifyProviderLimit({ statusCode: 403, message: 'forbidden' })
      expect(result).not.toBeNull()
      expect(result).toContain('forbidden')
    })

    it('matches statusCode 403 without message', () => {
      const result = classifyProviderLimit({ statusCode: 403 })
      expect(result).not.toBeNull()
      expect(result).toContain('403')
    })
  })

  describe('matches — ProviderAuthError', () => {
    it('matches ProviderAuthError with message', () => {
      const result = classifyProviderLimit({ name: 'ProviderAuthError', message: 'invalid api key' })
      expect(result).not.toBeNull()
      expect(result).toContain('invalid api key')
    })

    it('matches ProviderAuthError without message', () => {
      const result = classifyProviderLimit({ name: 'ProviderAuthError' })
      expect(result).not.toBeNull()
      expect(result).toContain('unknown')
    })
  })

  describe('non-matches', () => {
    it('returns null for overloaded_error', () => {
      expect(classifyProviderLimit({ message: 'overloaded_error' })).toBeNull()
    })

    it('returns null for 429 rate limit', () => {
      expect(classifyProviderLimit({ statusCode: 429, message: 'rate limited, retrying' })).toBeNull()
    })

    it('returns null for APIError with 500', () => {
      expect(classifyProviderLimit({ name: 'APIError', message: 'internal server error', statusCode: 500 })).toBeNull()
    })

    it('returns null for empty object', () => {
      expect(classifyProviderLimit({})).toBeNull()
    })

    it('does not treat a plain rate-limit message as an immediate usage limit', () => {
      expect(classifyProviderLimit({ name: 'provider.rate-limit', statusCode: 429, message: "would exceed your account's rate limit" })).toBeNull()
    })
  })
})

describe('shouldMoveToNextProviderModel', () => {
  it('moves immediately for classifyProviderLimit matches, provider.auth and 401/402/403', () => {
    expect(shouldMoveToNextProviderModel({ name: 'provider.auth', statusCode: 400 }, { willRetry: true, attempt: 1 })).toBe(true)
    expect(shouldMoveToNextProviderModel({ statusCode: 401 }, { willRetry: true, attempt: 1 })).toBe(true)
    expect(shouldMoveToNextProviderModel({ statusCode: 402 }, { willRetry: true, attempt: 1 })).toBe(true)
    expect(shouldMoveToNextProviderModel({ statusCode: 403 }, { willRetry: true, attempt: 1 })).toBe(true)
    expect(shouldMoveToNextProviderModel({ message: 'Third-party apps now draw from your extra usage, not your plan limits.' }, { willRetry: true, attempt: 1 })).toBe(true)
  })

  it('never moves for a context overflow', () => {
    expect(shouldMoveToNextProviderModel({ name: 'context.overflow', statusCode: 429 }, { willRetry: false, attempt: 5 })).toBe(false)
    expect(shouldMoveToNextProviderModel({ message: 'context length exceeded' }, { willRetry: false, attempt: 5 })).toBe(false)
    expect(shouldMoveToNextProviderModel({ message: 'maximum context reached' }, { willRetry: false, attempt: 5 })).toBe(false)
    expect(shouldMoveToNextProviderModel({ message: 'prompt is too long' }, { willRetry: false, attempt: 5 })).toBe(false)
  })

  it('moves provider.* errors and 429/5xx only when willRetry is false or attempt reached 3', () => {
    expect(shouldMoveToNextProviderModel({ name: 'provider.rate-limit', statusCode: 429, message: "would exceed your account's rate limit" }, { willRetry: true, attempt: 2 })).toBe(false)
    expect(shouldMoveToNextProviderModel({ name: 'provider.rate-limit', statusCode: 429 }, { willRetry: true, attempt: 3 })).toBe(true)
    expect(shouldMoveToNextProviderModel({ name: 'provider.transport' }, { willRetry: false, attempt: 1 })).toBe(true)
    expect(shouldMoveToNextProviderModel({ name: 'provider.internal', statusCode: 502 }, { willRetry: false, attempt: 1 })).toBe(true)
    expect(shouldMoveToNextProviderModel({ name: 'provider.error', message: 'model does not exist' }, { willRetry: false, attempt: 1 })).toBe(true)
    expect(shouldMoveToNextProviderModel({ name: 'provider.unknown' }, { willRetry: true, attempt: 2 })).toBe(false)
    expect(shouldMoveToNextProviderModel({ name: 'provider.internal', statusCode: 200 }, { willRetry: true, attempt: 3 })).toBe(true)
  })

  it('applies the provider.* attempt rule to invalid request, content filter and invalid output errors', () => {
    expect(shouldMoveToNextProviderModel({ name: 'provider.invalid-request', statusCode: 400, message: 'bad tool schema' }, { willRetry: true, attempt: 2 })).toBe(false)
    expect(shouldMoveToNextProviderModel({ name: 'provider.invalid-request', statusCode: 400, message: 'bad tool schema' }, { willRetry: false, attempt: 1 })).toBe(true)
    expect(shouldMoveToNextProviderModel({ name: 'provider.content-filter' }, { willRetry: true, attempt: 3 })).toBe(true)
    expect(shouldMoveToNextProviderModel({ name: 'provider.invalid-output' }, { willRetry: false, attempt: 1 })).toBe(true)
  })

  it('returns false for unrelated errors and moves 429/5xx per the retry rule', () => {
    expect(shouldMoveToNextProviderModel({ name: 'APIError', statusCode: 400, message: 'bad request' }, { willRetry: false, attempt: 5 })).toBe(false)
    expect(shouldMoveToNextProviderModel({ message: 'something went wrong' }, { willRetry: false, attempt: 5 })).toBe(false)
    expect(shouldMoveToNextProviderModel({ name: 'APIError', statusCode: 500 }, { willRetry: true, attempt: 2 })).toBe(false)
    expect(shouldMoveToNextProviderModel({ name: 'APIError', statusCode: 500 }, { willRetry: false, attempt: 1 })).toBe(true)
    expect(shouldMoveToNextProviderModel({ statusCode: 429 }, { willRetry: true, attempt: 3 })).toBe(true)
  })
})

describe('extractErrorSignal', () => {
  it('returns message for plain string error', () => {
    const signal = extractErrorSignal('something went wrong')
    expect(signal.message).toBe('something went wrong')
  })

  it('returns message for Error instance', () => {
    const signal = extractErrorSignal(new Error('quota exceeded'))
    expect(signal.message).toBe('quota exceeded')
  })

  it('extracts from ForgeClientError-like with cause containing provider auth error', () => {
    const forgeError = Object.assign(new Error('auth failed'), {
      name: 'ForgeClientError',
      cause: {
        name: 'ProviderAuthError',
        message: 'Invalid API key',
        data: { message: 'Invalid API key', statusCode: 403 },
      },
    })
    const signal = extractErrorSignal(forgeError)
    expect(signal.name).toBe('ProviderAuthError')
    expect(signal.message).toBe('Invalid API key')
    expect(signal.statusCode).toBe(403)
  })

  it('extracts from ForgeClientError-like with cause containing 403', () => {
    const forgeError = Object.assign(new Error('forbidden'), {
      name: 'ForgeClientError',
      cause: {
        data: { message: 'Forbidden', statusCode: 403 },
      },
    })
    const signal = extractErrorSignal(forgeError)
    expect(signal.statusCode).toBe(403)
    expect(signal.message).toBe('Forbidden')
  })

  it('prefers provider data message over a generic wrapper message', () => {
    const error = Object.assign(new Error('usage limit'), {
      name: 'SomeError',
      data: { message: 'usage limit reached', statusCode: 429 },
    })
    const signal = extractErrorSignal(error)
    expect(signal.name).toBe('SomeError')
    expect(signal.message).toBe('usage limit reached')
    expect(signal.statusCode).toBe(429)
  })

  it('exposes usage limits hidden by a generic SDK wrapper message', () => {
    const error = Object.assign(new Error('Request failed'), {
      name: 'APIError',
      data: { message: 'You have reached your usage limit', statusCode: 429 },
    })
    expect(classifyProviderLimit(extractErrorSignal(error))).toContain('usage limit')
  })

  it('preserves a top-level usage limit when provider data is generic', () => {
    const error = Object.assign(new Error('You have reached your usage limit'), {
      name: 'APIError',
      data: { message: 'Request failed', statusCode: 429 },
    })
    expect(classifyProviderLimit(extractErrorSignal(error))).toContain('usage limit')
  })

  it('handles null/undefined gracefully', () => {
    expect(extractErrorSignal(null).message).toBeUndefined()
    expect(extractErrorSignal(undefined).message).toBeUndefined()
  })

  it('extracts from cause with data but no statusCode', () => {
    const forgeError = Object.assign(new Error('provider error'), {
      name: 'ForgeClientError',
      cause: {
        data: { message: 'quota exceeded' },
      },
    })
    const signal = extractErrorSignal(forgeError)
    expect(signal.message).toBe('quota exceeded')
    expect(signal.statusCode).toBeUndefined()
  })
})
