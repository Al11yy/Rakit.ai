import { afterEach, describe, expect, it, vi } from 'vitest'
import { logger, redact } from './logger'

const SENTINEL = 'zz-QWERTYUIOP-AS-DFG-HJKL'

afterEach(() => {
  vi.restoreAllMocks()
})

describe('redact', () => {
  it('scrubs keys that name a credential', () => {
    for (const key of ['apiKey', 'api_key', 'authorization', 'Authorization', 'token', 'secret', 'password']) {
      expect(redact(key, SENTINEL)).toBe('[redacted]')
    }
  })

  it('replaces prompt and content with a length, never the text', () => {
    // Computed rather than hand-counted: the assertion is that the length is right, not
    // that a literal happens to match it.
    const prompt = 'sistem kasir untuk klinik'
    expect(redact('prompt', prompt)).toBe(`[${prompt.length} chars]`)
    expect(redact('content', 'rahasia')).toBe('[7 chars]')
  })

  it('passes ordinary fields through', () => {
    expect(redact('count', 3)).toBe(3)
    expect(redact('ids', ['a', 'b'])).toEqual(['a', 'b'])
  })
})

/**
 * The rules must hold at every depth, not only on top-level fields.
 *
 * A one-level check was the original implementation and it was a latent leak: nothing currently
 * nests a secret, so the hole was invisible until the first caller passed an object — a `cause`
 * or a `details` — and a credential one level down went to the log verbatim.
 */
describe('redact, nested', () => {
  it('scrubs a credential one level down', () => {
    const out = redact('details', { authorization: `Bearer ${SENTINEL}`, note: 'safe' })
    expect(out).toEqual({ authorization: '[redacted]', note: 'safe' })
  })

  it('scrubs a credential at arbitrary depth, including inside arrays', () => {
    const out = redact('context', {
      outer: { middle: { apiKey: SENTINEL } },
      servers: [{ token: SENTINEL }, { host: 'db.internal' }],
    })

    expect(JSON.stringify(out)).not.toContain(SENTINEL)
    expect(out).toMatchObject({
      outer: { middle: { apiKey: '[redacted]' } },
      servers: [{ token: '[redacted]' }, { host: 'db.internal' }],
    })
  })

  it('applies the prompt rule to nested prompt and content keys', () => {
    const prompt = 'pasien klinik dengan alergi penisilin'
    const out = redact('payload', { messages: [{ role: 'user', content: prompt }] })

    expect(JSON.stringify(out)).not.toContain('penisilin')
    expect(out).toMatchObject({ messages: [{ role: 'user', content: `[${prompt.length} chars]` }] })
  })

  /**
   * Additive by construction. A non-plain object must come back untouched, or a `Date` field
   * would silently become `{}` and a working log line would lose information it used to carry.
   */
  it('leaves values that cannot hide a key exactly as they were', () => {
    const when = new Date('2026-01-02T03:04:05.000Z')
    const failure = new Error('boom')
    const out = redact('details', { when, failure, count: 2, missing: undefined }) as Record<
      string,
      unknown
    >

    expect(out.when).toBe(when)
    expect(out.failure).toBe(failure)
    expect(out.count).toBe(2)
    // `null`-prototype objects are still containers and must be walked, not copied blindly.
    const bare = Object.create(null) as Record<string, unknown>
    bare.apiKey = SENTINEL
    expect(redact('details', { bare })).toEqual({ bare: { apiKey: '[redacted]' } })
  })

  it('keeps the safe metric keys readable when nested', () => {
    const out = redact('usage', { maxTokens: 12_000, apiKey: SENTINEL })
    expect(out).toEqual({ maxTokens: 12_000, apiKey: '[redacted]' })
  })

  /**
   * A bound, not a nicety: without it a self-referential object would walk forever and a log
   * call would hang the request that made it.
   */
  it('terminates on a self-referential object and stays serialisable', () => {
    const cyclic: Record<string, unknown> = { note: 'safe' }
    cyclic.self = cyclic

    const out = redact('details', cyclic)

    expect(() => JSON.stringify(out)).not.toThrow()
    expect(JSON.stringify(out)).toContain('depth')
    expect(JSON.stringify(out)).toContain('safe')
  })
})

describe('logger', () => {
  /**
   * Q-3. Captures the emitted line rather than trusting the implementation: the assertion
   * is on the actual bytes that would reach a log file.
   */
  it('never emits the API key, even when passed as a field value', () => {
    const log = vi.spyOn(console, 'log').mockImplementation(() => {})

    logger.info('test.event', {
      apiKey: SENTINEL,
      authorization: `Bearer ${SENTINEL}`,
      note: 'safe',
    })

    const emitted = log.mock.calls.map((c) => String(c[0])).join('\n')
    expect(emitted).not.toContain(SENTINEL)
    expect(emitted).toContain('safe')
  })

  it('never emits prompt text', () => {
    const log = vi.spyOn(console, 'log').mockImplementation(() => {})

    logger.info('llm.call', { prompt: 'pasien klinik dengan alergi penisilin' })

    const emitted = log.mock.calls.map((c) => String(c[0])).join('\n')
    expect(emitted).not.toContain('penisilin')
    expect(emitted).toContain('chars')
  })

  /**
   * The assertion that matters: the bytes that would reach a log file, for a nested field.
   *
   * `redact`'s own tests pin the shape, but only this one proves the value is actually used by
   * `emit` rather than merely correct in isolation.
   */
  it('never emits a credential nested inside an object field', () => {
    const log = vi.spyOn(console, 'warn').mockImplementation(() => {})

    logger.warn('llm.failed', {
      code: 'LLM_UNAVAILABLE',
      cause: String(new Error('connect ECONNREFUSED')),
      context: {
        headers: { Authorization: `Bearer ${SENTINEL}` },
        retries: [{ apiKey: SENTINEL }],
      },
    })

    const emitted = log.mock.calls.map((c) => String(c[0])).join('\n')
    expect(emitted).not.toContain(SENTINEL)
    expect(emitted).toContain('[redacted]')
    // The diagnostic value survives: a status code and a cause are why the line exists.
    expect(emitted).toContain('LLM_UNAVAILABLE')
    expect(emitted).toContain('ECONNREFUSED')
  })

  it('emits parseable JSON with an event name and level', () => {
    const log = vi.spyOn(console, 'log').mockImplementation(() => {})

    logger.info('server.listening', { port: 5_181 })

    const parsed = JSON.parse(String(log.mock.calls[0]?.[0])) as Record<string, unknown>
    expect(parsed).toMatchObject({ level: 'info', event: 'server.listening', port: 5_181 })
    expect(typeof parsed.at).toBe('string')
  })

  it('routes warn and error to their own streams', () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    const error = vi.spyOn(console, 'error').mockImplementation(() => {})

    logger.warn('a')
    logger.error('b')

    expect(warn).toHaveBeenCalledTimes(1)
    expect(error).toHaveBeenCalledTimes(1)
  })
})
