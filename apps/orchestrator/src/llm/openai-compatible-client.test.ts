import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { OpenAiCompatibleClient } from './openai-compatible-client'
import {
  LlmAuthError,
  LlmMalformedError,
  LlmProviderError,
  LlmRateLimitError,
  LlmTimeoutError,
} from './errors'
import type { LlmConfig } from '../config'
import type { LlmRequest } from './client'

/**
 * The configured key is a sentinel so Property 7 is checkable: after any failure, no thrown
 * message may contain it. A realistic-looking key would pass the same assertion without
 * proving anything, because the test would be searching for a string that never appears
 * anywhere by coincidence.
 */
const SENTINEL_KEY = 'sk-SENTINEL-do-not-log-0123456789'

const CONFIG: LlmConfig = {
  apiKey: SENTINEL_KEY,
  baseUrl: 'https://llm.test/v1',
  model: 'test-model',
  timeoutMs: 200,
  // Unused by the adapter, which is bounded by the caller's signal; present because `LlmConfig`
  // now names it and a fixture that omitted it would fail to typecheck rather than at runtime.
  timeoutMsFinalize: 200,
  maxTokensGenerate: 8_000,
  maxTokensRevise: 12_000,
}

const okBody = (content = '{"name":"x"}', finish = 'stop') => ({
  choices: [{ message: { content }, finish_reason: finish }],
  usage: { prompt_tokens: 11, completion_tokens: 22 },
})

function jsonResponse(body: unknown, init: ResponseInit = {}): Response {
  return new Response(JSON.stringify(body), {
    status: init.status ?? 200,
    headers: { 'Content-Type': 'application/json', ...(init.headers ?? {}) },
  })
}

const request = (): LlmRequest => ({
  system: 'sys',
  messages: [{ role: 'user', content: 'halo' }],
  maxTokens: 100,
  signal: new AbortController().signal,
})

let fetchMock: ReturnType<typeof vi.fn>

beforeEach(() => {
  fetchMock = vi.fn()
  vi.stubGlobal('fetch', fetchMock)
})

afterEach(() => {
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
})

const client = (overrides: Partial<LlmConfig> = {}) =>
  new OpenAiCompatibleClient({ ...CONFIG, ...overrides })

describe('OpenAiCompatibleClient', () => {
  it('returns content and usage on 200', async () => {
    fetchMock.mockResolvedValueOnce(jsonResponse(okBody('{"a":1}', 'stop')))

    const result = await client().complete(request())

    expect(result.content).toBe('{"a":1}')
    expect(result.finishReason).toBe('stop')
    expect(result.usage).toEqual({ inputTokens: 11, outputTokens: 22 })
    expect(fetchMock).toHaveBeenCalledTimes(1)
  })

  it('sends the system message first and appends the path once, without a double slash', async () => {
    fetchMock.mockResolvedValueOnce(jsonResponse(okBody()))

    await client().complete(request())

    const [url, init] = fetchMock.mock.calls[0] as [string, RequestInit]
    expect(url).toBe('https://llm.test/v1/chat/completions')
    const body = JSON.parse(init.body as string)
    expect(body.messages[0]).toEqual({ role: 'system', content: 'sys' })
    expect(body.model).toBe('test-model')
  })

  it('retries once on 429 and succeeds', async () => {
    fetchMock
      .mockResolvedValueOnce(jsonResponse({}, { status: 429, headers: { 'retry-after': '0' } }))
      .mockResolvedValueOnce(jsonResponse(okBody('{"ok":true}')))

    const result = await client().complete(request())

    expect(result.content).toBe('{"ok":true}')
    expect(fetchMock).toHaveBeenCalledTimes(2)
  })

  it('throws LlmRateLimitError when the 429 retry also fails', async () => {
    fetchMock.mockResolvedValue(jsonResponse({}, { status: 429, headers: { 'retry-after': '0' } }))

    await expect(client().complete(request())).rejects.toBeInstanceOf(LlmRateLimitError)
    expect(fetchMock).toHaveBeenCalledTimes(2)
  })

  it('retries once on 5xx', async () => {
    fetchMock
      .mockResolvedValueOnce(jsonResponse({}, { status: 503 }))
      .mockResolvedValueOnce(jsonResponse(okBody()))

    await expect(client().complete(request())).resolves.toBeDefined()
    expect(fetchMock).toHaveBeenCalledTimes(2)
  })

  it('throws LlmProviderError with the provider status when 5xx persists', async () => {
    fetchMock.mockResolvedValue(jsonResponse({}, { status: 502 }))

    const error = await client()
      .complete(request())
      .catch((e: unknown) => e)

    expect(error).toBeInstanceOf(LlmProviderError)
    expect((error as LlmProviderError).providerStatus).toBe(502)
    expect(fetchMock).toHaveBeenCalledTimes(2)
  })

  /**
   * Regression: a gateway 504 was retried like any other 5xx.
   *
   * This cost the full failure twice over. The recorded incidents were 115 218 ms and 114 190 ms
   * — two ~57 s gateway timeouts per request, `providerStatus: 504` each time. The retry
   * re-sends the same oversized finalisation and waits out the same gateway budget, so it cannot
   * succeed; it only doubles the wait for an answer already known to be unobtainable.
   *
   * The call count is the assertion that matters. A retried 504 is not a slower failure, it is a
   * second paid request.
   */
  it('does NOT retry a gateway 504 and makes exactly one call (regression)', async () => {
    fetchMock.mockResolvedValue(jsonResponse({}, { status: 504 }))

    const error = await client()
      .complete(request())
      .catch((e: unknown) => e)

    expect(error).toBeInstanceOf(LlmProviderError)
    expect((error as LlmProviderError).providerStatus).toBe(504)
    expect(fetchMock).toHaveBeenCalledTimes(1)
  })

  /** 500, 502 and 503 must keep the retry the previous rule gave them. */
  it.each([500, 502, 503])('still retries a %i exactly once', async (status) => {
    fetchMock
      .mockResolvedValueOnce(jsonResponse({}, { status }))
      .mockResolvedValueOnce(jsonResponse(okBody()))

    await expect(client().complete(request())).resolves.toBeDefined()
    expect(fetchMock).toHaveBeenCalledTimes(2)
  })

  /**
   * A gateway can report a failure inside a `200`, and that shape used to be misreported.
   *
   * LLM-Kita does this whenever no provider is bound to the model: about a minute in, it sends
   * `{"error":{"message":"No provider is configured for this model right now.",
   * "type":"server_error"}}` with status 200. The old reader only knew "there is no
   * `choices[0].message.content`", so it raised `LLM_MALFORMED` — blaming our parsing for a
   * provider condition — and, because the status was a success, the retry policy never ran.
   *
   * Measured against the live gateway: 4 of 8 finalisation-equivalent requests came back this
   * way. Reporting it as retryable is what lets the second attempt (which the adapter already
   * makes) cover a momentary routing gap.
   */
  it('treats a 200 error envelope as a retryable provider failure, not a malformed body', async () => {
    fetchMock
      .mockResolvedValueOnce(
        jsonResponse({
          error: {
            message: 'No provider is configured for this model right now.',
            type: 'server_error',
          },
        }),
      )
      .mockResolvedValueOnce(jsonResponse(okBody('{"ok":true}')))

    const result = await client().complete(request())

    expect(result.content).toBe('{"ok":true}')
    // One retry: the error envelope is transient, unlike a body that really was unparseable.
    expect(fetchMock).toHaveBeenCalledTimes(2)
  })

  it('reports a persistent 200 error envelope as LLM_UNAVAILABLE', async () => {
    /**
     * A fresh `Response` per attempt, not `mockResolvedValue`: a body can only be read once, so
     * a shared instance would make the second attempt fail on "body already read" and hide the
     * cause under a transport error.
     */
    fetchMock.mockImplementation(async () =>
      jsonResponse({
        error: { message: 'No provider is configured for this model right now.', type: 'server_error' },
      }),
    )

    const error = await client()
      .complete(request())
      .catch((e: unknown) => e)

    expect(error).toBeInstanceOf(LlmProviderError)
    // Not LLM_MALFORMED: nothing about the response was malformed.
    expect((error as LlmProviderError).code).toBe('LLM_UNAVAILABLE')
    // The gateway's own wording is kept for the log, since it names the real cause.
    expect((error as LlmProviderError).cause).toContain('No provider is configured')
    expect(fetchMock).toHaveBeenCalledTimes(2)
  })

  /** A body with neither content nor an error envelope is still malformed, and not retried. */
  it('still reports a 200 with no content and no error as LLM_MALFORMED, without retrying', async () => {
    fetchMock.mockResolvedValue(jsonResponse({ choices: [] }))

    const error = await client()
      .complete(request())
      .catch((e: unknown) => e)

    expect((error as LlmMalformedError).code).toBe('LLM_MALFORMED')
    expect(fetchMock).toHaveBeenCalledTimes(1)
  })

  /**
   * Property 9. The assertion on call count is the whole point — a retried 401 is an
   * operational hazard, not just a slower failure.
   */
  it('does NOT retry on 401 and makes exactly one call', async () => {
    fetchMock.mockResolvedValue(jsonResponse({}, { status: 401 }))

    await expect(client().complete(request())).rejects.toBeInstanceOf(LlmAuthError)
    expect(fetchMock).toHaveBeenCalledTimes(1)
  })

  it('does NOT retry on 403', async () => {
    fetchMock.mockResolvedValue(jsonResponse({}, { status: 403 }))

    await expect(client().complete(request())).rejects.toBeInstanceOf(LlmAuthError)
    expect(fetchMock).toHaveBeenCalledTimes(1)
  })

  it('throws LlmTimeoutError when the provider never answers in time', async () => {
    fetchMock.mockImplementation(
      (_url: string, init: RequestInit) =>
        new Promise((_resolve, reject) => {
          init.signal?.addEventListener('abort', () => {
            const abort = new Error('aborted')
            abort.name = 'AbortError'
            reject(abort)
          })
        }),
    )

    await expect(client().complete(request())).rejects.toBeInstanceOf(LlmTimeoutError)
  })

  describe('per-request timeout (b): remaining budget, not an absolute deadline', () => {
    const hangingFetch = () =>
      fetchMock.mockImplementation(
        (_url: string, init: RequestInit) =>
          new Promise((_resolve, reject) => {
            init.signal?.addEventListener('abort', () => {
              const abort = new Error('aborted')
              abort.name = 'AbortError'
              reject(abort)
            })
          }),
      )

    /**
     * The configured timeout is 200 ms. A request asking for 40 ms must give up at ~40 ms, not
     * at 200 ms — otherwise the field would be accepted and silently ignored, which is worse than
     * not having it.
     */
    it('honours a per-request timeout shorter than the configured default', async () => {
      hangingFetch()

      const started = Date.now()
      const error = await client({ timeoutMs: 200 })
        .complete({ ...request(), timeoutMs: 40 })
        .catch((e: unknown) => e)
      const elapsed = Date.now() - started

      expect(error).toBeInstanceOf(LlmTimeoutError)
      expect((error as LlmTimeoutError).timeoutMs).toBe(40)
      expect(elapsed).toBeLessThan(200)
    })

    /**
     * The reported number must be the one actually waited. An error naming 200 ms for an attempt
     * bounded at 40 ms misdirects exactly the investigation it exists to help.
     */
    it('reports the per-request timeout, not the configured one', async () => {
      hangingFetch()

      const error = await client({ timeoutMs: 200 })
        .complete({ ...request(), timeoutMs: 30 })
        .catch((e: unknown) => e)

      expect((error as LlmTimeoutError).timeoutMs).toBe(30)
      expect((error as LlmTimeoutError).layer).toBe('client')
    })

    it('falls back to the configured timeout when the request names none', async () => {
      hangingFetch()

      const error = await client({ timeoutMs: 60 })
        .complete(request())
        .catch((e: unknown) => e)

      expect((error as LlmTimeoutError).timeoutMs).toBe(60)
    })

    /**
     * A caller that has run out of budget passes 0 or negative. `setTimeout(0)` fires on the next
     * tick without ever attempting the call, so the bound is clamped to 1 ms — the attempt still
     * happens and still fails as a timeout, rather than aborting before it starts.
     */
    it('still attempts the call when the remaining budget is zero or negative', async () => {
      hangingFetch()

      const error = await client({ timeoutMs: 200 })
        .complete({ ...request(), timeoutMs: 0 })
        .catch((e: unknown) => e)

      expect(error).toBeInstanceOf(LlmTimeoutError)
      expect(fetchMock).toHaveBeenCalledTimes(1)
    })

    /** A duration is consumed from now, so it must not shrink the second attempt to instant. */
    it('reuses the same budget on the retry rather than treating it as a deadline', async () => {
      fetchMock
        .mockResolvedValueOnce(jsonResponse({}, { status: 503 }))
        .mockResolvedValueOnce(jsonResponse(okBody()))

      await expect(
        client({ timeoutMs: 200 }).complete({ ...request(), timeoutMs: 100 }),
      ).resolves.toBeDefined()
      expect(fetchMock).toHaveBeenCalledTimes(2)
    })
  })

  it('throws LlmMalformedError when the body is an HTML error page', async () => {
    fetchMock.mockResolvedValueOnce(
      new Response('<html>502 Bad Gateway</html>', {
        status: 200,
        headers: { 'Content-Type': 'text/html' },
      }),
    )

    await expect(client().complete(request())).rejects.toBeInstanceOf(LlmMalformedError)
  })

  it('throws LlmMalformedError when choices carry no content', async () => {
    fetchMock.mockResolvedValueOnce(jsonResponse({ choices: [{ message: {} }] }))

    await expect(client().complete(request())).rejects.toBeInstanceOf(LlmMalformedError)
  })

  /**
   * Found by smoke test rather than by this suite: with only a fake client, no transport
   * error ever reached `attempt()`, and a DNS failure came back as a generic 500. An
   * unreachable provider is an upstream fault, not a bug in this process.
   */
  it('maps a transport failure to LlmProviderError without retrying', async () => {
    fetchMock.mockRejectedValue(new TypeError('fetch failed'))

    const error = await client()
      .complete(request())
      .catch((e: unknown) => e)

    expect(error).toBeInstanceOf(LlmProviderError)
    expect((error as LlmProviderError).httpStatus).toBe(502)
    expect((error as LlmProviderError).providerStatus).toBe(0)
    // Transport failures do not improve on the second attempt.
    expect(fetchMock).toHaveBeenCalledTimes(1)
  })

  it('keeps the transport cause out of the client-facing message', async () => {
    fetchMock.mockRejectedValue(new TypeError('getaddrinfo ENOTFOUND internal.host.local'))

    const error = (await client()
      .complete(request())
      .catch((e: unknown) => e)) as LlmProviderError

    expect(error.message).not.toContain('internal.host.local')
    expect(error.message).not.toContain('ENOTFOUND')
    // But it is retained for the log.
    expect(error.cause).toContain('ENOTFOUND')
  })

  it('rethrows the caller abort rather than reporting it as a provider failure', async () => {
    const controller = new AbortController()
    fetchMock.mockImplementation(
      (_url: string, init: RequestInit) =>
        new Promise((_resolve, reject) => {
          init.signal?.addEventListener('abort', () => {
            const abort = new Error('aborted')
            abort.name = 'AbortError'
            reject(abort)
          })
        }),
    )

    const pending = client().complete({ ...request(), signal: controller.signal })
    controller.abort()

    await expect(pending).rejects.not.toBeInstanceOf(LlmProviderError)
  })

  /** Property 7. Every failure path, checked against the sentinel. */
  it('never puts the API key in a thrown message', async () => {
    const scenarios: (() => Response)[] = [
      () => jsonResponse({}, { status: 401 }),
      () => jsonResponse({}, { status: 403 }),
      () => jsonResponse({}, { status: 429, headers: { 'retry-after': '0' } }),
      () => jsonResponse({}, { status: 500 }),
      () => new Response('<html>oops</html>', { status: 200 }),
      () => jsonResponse({ choices: [{ message: {} }] }),
    ]

    for (const makeResponse of scenarios) {
      fetchMock.mockReset()
      fetchMock.mockImplementation(() => Promise.resolve(makeResponse()))

      const error = await client()
        .complete(request())
        .catch((e: unknown) => e)

      expect(error).toBeInstanceOf(Error)
      expect((error as Error).message).not.toContain(SENTINEL_KEY)
    }
  })
})

/**
 * M-4 pins two different fallback delays, and the existing tests could not see either one:
 * they all send `retry-after: 0`, so a 429 and a 5xx were indistinguishable. These assert
 * the wait itself, which is the part that matters — retrying a throttle sooner than the
 * provider asked is how a soft rate limit becomes a lockout.
 */
describe('M-4: retry backoff defaults', () => {
  it('waits 2 000 ms before retrying a 429 that sent no Retry-After', async () => {
    fetchMock
      .mockResolvedValueOnce(jsonResponse({}, { status: 429 }))
      .mockResolvedValueOnce(jsonResponse(okBody()))

    vi.useFakeTimers()
    const promise = client().complete(request())
    await vi.advanceTimersByTimeAsync(1_999)

    // Still waiting at 1 999 ms: the retry has not fired yet.
    expect(fetchMock).toHaveBeenCalledTimes(1)

    await vi.advanceTimersByTimeAsync(1)
    await promise

    expect(fetchMock).toHaveBeenCalledTimes(2)
    vi.useRealTimers()
  })

  it('waits only 500 ms before retrying a 5xx', async () => {
    fetchMock
      .mockResolvedValueOnce(jsonResponse({}, { status: 503 }))
      .mockResolvedValueOnce(jsonResponse(okBody()))

    vi.useFakeTimers()
    const promise = client().complete(request())
    await vi.advanceTimersByTimeAsync(500)
    await promise

    // 500 ms is enough for a transient error, and proves the two paths differ.
    expect(fetchMock).toHaveBeenCalledTimes(2)
    vi.useRealTimers()
  })

  it('prefers the Retry-After header over the default', async () => {
    fetchMock
      .mockResolvedValueOnce(jsonResponse({}, { status: 429, headers: { 'retry-after': '5' } }))
      .mockResolvedValueOnce(jsonResponse(okBody()))

    vi.useFakeTimers()
    const promise = client().complete(request())
    await vi.advanceTimersByTimeAsync(2_000)

    // The header said 5 s, so the 2 s default must not have fired the retry.
    expect(fetchMock).toHaveBeenCalledTimes(1)

    await vi.advanceTimersByTimeAsync(3_000)
    await promise

    expect(fetchMock).toHaveBeenCalledTimes(2)
    vi.useRealTimers()
  })
})

/**
 * Provider observability.
 *
 * The lines these tests assert on are the only record of what the provider actually did. Before
 * them, a finalisation timeout produced no provider-side evidence at all: the route logged
 * `request.failed` with a code of `LLM_TIMEOUT`, and nothing said whether the provider was slow,
 * unreachable, or answered with a status — nor how long the call really took.
 *
 * Two properties matter beyond the field list. Logging is opt-in, so `/generate` and `/revise`
 * must stay silent; and no line may ever carry prompt text, answer text, or the API key, since a
 * log is a place data goes to be forgotten about.
 */
describe('provider logging', () => {
  const logged = () => ({
    log: vi.spyOn(console, 'log').mockImplementation(() => {}),
    warn: vi.spyOn(console, 'warn').mockImplementation(() => {}),
    error: vi.spyOn(console, 'error').mockImplementation(() => {}),
  })

  /** Every line emitted through any level, parsed. */
  const lines = (spies: ReturnType<typeof logged>): Record<string, unknown>[] =>
    [spies.log, spies.warn, spies.error].flatMap((spy) =>
      spy.mock.calls.map((call) => JSON.parse(String(call[0])) as Record<string, unknown>),
    )

  const traced = (): LlmRequest => ({ ...request(), requestId: 'abc12345', operation: 'interview' })

  it('logs one line per successful call, with tokens, stop reason and duration', async () => {
    const spies = logged()
    fetchMock.mockResolvedValueOnce(jsonResponse(okBody('{"a":1}', 'stop')))

    await client().complete(traced())

    expect(lines(spies)).toEqual([
      expect.objectContaining({
        level: 'info',
        event: 'llm.call',
        requestId: 'abc12345',
        operation: 'interview',
        model: 'test-model',
        maxTokens: 100,
        attempts: 1,
        inputTokens: 11,
        outputTokens: 22,
        finishReason: 'stop',
        providerStatus: 200,
      }),
    ])
    expect(typeof lines(spies)[0]?.durationMs).toBe('number')
  })

  it('records a truncation as finishReason "length" rather than as a failure', async () => {
    const spies = logged()
    fetchMock.mockResolvedValueOnce(jsonResponse(okBody('{"a":', 'length')))

    // A truncated body still parses as a completion; the caller turns it into a 422 later. The
    // log has to say *why*, because that is what distinguishes "raise max_tokens" from
    // "rephrase the prompt".
    await client().complete(traced())

    expect(lines(spies)[0]).toMatchObject({ event: 'llm.call', finishReason: 'length' })
  })

  it('attributes a client-layer timeout and reports no provider status', async () => {
    const spies = logged()
    /**
     * Rejects on abort, mirroring a real fetch. A mock that merely never settles would make this
     * test pass on a hang rather than on the adapter's timer, and would blame the wrong layer.
     */
    fetchMock.mockImplementation(
      (_url: string, init: RequestInit) =>
        new Promise((_resolve, reject) => {
          init.signal?.addEventListener('abort', () => {
            const abort = new Error('aborted')
            abort.name = 'AbortError'
            reject(abort)
          })
        }),
    )

    await expect(client().complete(traced())).rejects.toBeInstanceOf(LlmTimeoutError)

    expect(lines(spies)).toEqual([
      expect.objectContaining({
        level: 'warn',
        event: 'llm.failed',
        requestId: 'abc12345',
        code: 'LLM_TIMEOUT',
        layer: 'client',
        timeoutMs: 200,
        // No response ever arrived, which is the evidence that separates "slow" from "rejected".
        providerStatus: null,
      }),
    ])
  })

  it('records the provider status and cause for a non-retryable failure', async () => {
    const spies = logged()
    fetchMock.mockResolvedValueOnce(jsonResponse({ error: 'nope' }, { status: 400 }))

    await expect(client().complete(traced())).rejects.toBeInstanceOf(LlmProviderError)

    expect(lines(spies)[0]).toMatchObject({
      level: 'error',
      event: 'llm.failed',
      code: 'LLM_UNAVAILABLE',
      providerStatus: 400,
    })
  })

  it('counts both attempts when a retry succeeds', async () => {
    const spies = logged()
    fetchMock
      .mockResolvedValueOnce(jsonResponse({}, { status: 500 }))
      .mockResolvedValueOnce(jsonResponse(okBody()))

    vi.useFakeTimers()
    const promise = client().complete(traced())
    await vi.advanceTimersByTimeAsync(2_000)
    await promise
    vi.useRealTimers()

    // `attempts: 2` with a single success line is how an operator tells a provider that is
    // degrading from one that is down.
    expect(lines(spies)).toEqual([
      expect.objectContaining({ event: 'llm.call', attempts: 2, providerStatus: 200 }),
    ])
  })

  it('stays silent when no operation is named', async () => {
    const spies = logged()
    fetchMock.mockResolvedValueOnce(jsonResponse(okBody()))

    // `/generate` and `/revise` pass no operation, so they must emit nothing new.
    await client().complete(request())

    expect(lines(spies)).toEqual([])
  })

  it('stays silent for a failure too, when no operation is named', async () => {
    const spies = logged()
    fetchMock.mockResolvedValueOnce(jsonResponse({}, { status: 400 }))

    await expect(client().complete(request())).rejects.toBeInstanceOf(LlmProviderError)

    expect(lines(spies)).toEqual([])
  })

  it('never logs the API key, the prompt, or any message content', async () => {
    const spies = logged()
    fetchMock.mockResolvedValueOnce(jsonResponse({}, { status: 400 }))

    await expect(client().complete(traced())).rejects.toBeInstanceOf(LlmProviderError)

    const raw = [spies.log, spies.warn, spies.error]
      .flatMap((spy) => spy.mock.calls.map((call) => String(call[0])))
      .join('\n')

    // The system prompt, the user message and the credential must not appear in any form.
    expect(raw).not.toContain(SENTINEL_KEY)
    expect(raw).not.toContain('sys')
    expect(raw).not.toContain('halo')
  })
})
