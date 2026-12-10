import type { LlmConfig } from '../config'
import { logger } from '../logger'
import {
  LlmAuthError,
  LlmError,
  LlmMalformedError,
  LlmProviderError,
  LlmRateLimitError,
  LlmTimeoutError,
} from './errors'
import type { LlmClient, LlmCompletion, LlmRequest } from './client'

interface ChatCompletionResponse {
  choices?: { message?: { content?: string }; finish_reason?: string }[]
  usage?: { prompt_tokens?: number; completion_tokens?: number }
}

/** 5xx: transient, so a short pause is enough. M-4 pins this at 500 ms. */
const RETRY_BACKOFF_MS = 500

/**
 * 429 without a `Retry-After` header.
 *
 * Deliberately four times the 5xx backoff. A 5xx is a hiccup and a quick retry is reasonable;
 * a 429 means the provider is actively throttling us, so retrying sooner than it asked is how
 * a soft limit becomes a lockout. M-4 pins this at 2 000 ms.
 */
const DEFAULT_RETRY_AFTER_MS = 2_000

type AttemptResult =
  | { ok: true; value: LlmCompletion }
  | { ok: false; error: LlmError; retryable: boolean; retryAfterMs?: number }

/**
 * OpenAI-compatible adapter for API LLM-Kita.
 *
 * Retry policy is deliberately asymmetric. Retrying pays off when the failure is transient
 * (429, 5xx) and is actively harmful when it is not: a 401 retried is a wasted timeout on
 * every single request and, against a provider that counts failures, a path to a locked
 * account. So auth failures propagate immediately.
 *
 * Only one retry. A provider that is down is not revived by a third attempt, and the user
 * is already waiting behind a timeout measured in tens of seconds.
 */
export class OpenAiCompatibleClient implements LlmClient {
  constructor(private readonly config: LlmConfig) {}

  async complete(request: LlmRequest): Promise<LlmCompletion> {
    /**
     * Timing and logging live in `complete` rather than in `attempt`, because the numbers an
     * operator needs — total wall clock and how many attempts it took — only exist at this
     * level. The adapter was silent before this; logging is opt-in via `request.operation`, so
     * `/generate` and `/revise` emit nothing new and their behaviour is untouched.
     */
    const started = Date.now()
    let attempts = 0

    /**
     * One emit helper, so the success and failure lines cannot drift apart in shape. The field
     * set is fixed and contains no prompt text and no answer text — only counts and outcomes.
     * `request.system` and `request.messages` are never referenced here.
     */
    const emit = (
      level: 'info' | 'warn' | 'error',
      event: string,
      fields: Record<string, unknown>,
    ): void => {
      if (request.operation === undefined) return
      logger[level](event, {
        requestId: request.requestId ?? null,
        operation: request.operation,
        model: this.config.model,
        maxTokens: request.maxTokens,
        attempts,
        durationMs: Date.now() - started,
        ...fields,
      })
    }

    let first: AttemptResult
    try {
      attempts = 1
      first = await this.attempt(request)
    } catch (error) {
      // Only reachable for a caller abort or an already-classified LlmError rethrown from
      // `attempt`. Both are logged as failures so a request never vanishes without a line.
      emit('error', 'llm.failed', this.failureFields(error))
      throw error
    }

    if (first.ok) {
      emit('info', 'llm.call', {
        inputTokens: first.value.usage.inputTokens,
        outputTokens: first.value.usage.outputTokens,
        finishReason: first.value.finishReason ?? null,
        providerStatus: 200,
      })
      return first.value
    }

    if (!first.retryable) {
      emit(this.levelFor(first.error), 'llm.failed', this.failureFields(first.error))
      throw first.error
    }

    /**
     * A caller that pays for its own calls opts out of the free one.
     *
     * The pipeline reserves one call before sending, so a second request issued here would be
     * billed and never counted. Reporting the failure instead leaves the decision — and the
     * charge — with the caller, which is the only party that can tell the user what a retry
     * costs. See `LlmRequest.noAutoRetry`.
     */
    if (request.noAutoRetry === true) {
      emit(this.levelFor(first.error), 'llm.failed', this.failureFields(first.error))
      throw first.error
    }

    /**
     * The fallback depends on why we are retrying. A 429 without `Retry-After` waits the
     * longer rate-limit pause; anything else retryable is a 5xx and gets the short backoff.
     * Using one constant for both would either retry a throttle far too fast or make every
     * transient error cost two seconds.
     */
    const backoff = first.retryAfterMs ?? this.defaultBackoffFor(first.error)

    await this.sleep(backoff, request.signal)

    attempts = 2
    const second = await this.attempt(request)
    if (second.ok) {
      emit('info', 'llm.call', {
        inputTokens: second.value.usage.inputTokens,
        outputTokens: second.value.usage.outputTokens,
        finishReason: second.value.finishReason ?? null,
        providerStatus: 200,
      })
      return second.value
    }

    emit(this.levelFor(second.error), 'llm.failed', this.failureFields(second.error))
    throw second.error
  }

  /**
   * The provider-facing half of a failure line.
   *
   * `providerStatus` is the discriminator that matters most in the field: `null` means no
   * response ever arrived (timeout or transport failure), a number means the provider answered
   * with it. `layer` is present only for timeouts, and says which of the two timers fired.
   */
  private failureFields(error: unknown): Record<string, unknown> {
    if (error instanceof LlmError) {
      return {
        code: error.code,
        providerStatus: error.providerStatus ?? null,
        ...(error instanceof LlmTimeoutError
          ? { layer: error.layer, timeoutMs: error.timeoutMs }
          : {}),
        ...(error instanceof LlmProviderError && error.cause !== undefined
          ? { cause: error.cause }
          : {}),
      }
    }

    // A caller abort: the user closed the tab or the route deadline fired first.
    return { code: 'ABORTED', providerStatus: null }
  }

  /** A timeout is expected under load, so it warns; a provider failure is an incident. */
  private levelFor(error: LlmError): 'warn' | 'error' {
    return error instanceof LlmTimeoutError ? 'warn' : 'error'
  }

  /**
   * Whether a provider status earns one more attempt.
   *
   * `504` is the exception, and it is the one this rule was missing. A gateway 504 is the
   * provider saying *this request already exceeded its budget*. It is not a hiccup that a
   * 500 ms pause repairs: the second attempt re-sends the same oversized finalisation, waits
   * out the same gateway budget, and returns the same 504 — while the user, who is watching a
   * spinner, waits twice as long for an answer that is already known to be unobtainable.
   *
   * Measured in practice rather than assumed: two consecutive finalisations failed at 115 218 ms
   * and 114 190 ms with `providerStatus: 504`, each ≈ two ~57 s gateway timeouts. The retry
   * bought nothing and cost a second full wait.
   *
   * `500`, `502` and `503` stay retryable — those genuinely are transient, and the existing
   * behaviour is preserved unchanged. `429` stays retryable under its own longer backoff.
   */
  private isRetryable(status: number): boolean {
    if (status === 504) return false
    return status === 429 || status >= 500
  }

  /** Which pause applies when the provider did not tell us how long to wait. */
  private defaultBackoffFor(error: LlmError): number {
    return error instanceof LlmRateLimitError ? DEFAULT_RETRY_AFTER_MS : RETRY_BACKOFF_MS
  }

  private async attempt(request: LlmRequest): Promise<AttemptResult> {
    /**
     * The bound this attempt is actually running under: the caller's remaining budget when it
     * supplied one, otherwise the adapter's configured default. Kept in one place so the timer
     * and the error that reports it cannot disagree — an `LlmTimeoutError` naming 60 000 ms for
     * an attempt that was given 4 000 ms would misdirect exactly the investigation it exists for.
     */
    const attemptTimeoutMs = request.timeoutMs ?? this.config.timeoutMs
    const timeout = this.childTimeout(request.signal, attemptTimeoutMs)

    try {
      const response = await fetch(`${this.config.baseUrl}/chat/completions`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${this.config.apiKey}`,
        },
        body: JSON.stringify({
          model: this.config.model,
          messages: [{ role: 'system', content: request.system }, ...request.messages],
          max_tokens: request.maxTokens,
          // Low temperature: this task is transcription of a schema, not creative writing,
          // and variety here is indistinguishable from misbehaviour.
          temperature: 0.2,
        }),
        signal: timeout.signal,
      })

      if (!response.ok) {
        return {
          ok: false,
          retryable: this.isRetryable(response.status),
          retryAfterMs: this.retryAfterMs(response),
          error: this.errorFor(response.status),
        }
      }

      /**
       * A gateway can report a failure inside a `200`, and this shape was being reported as
       * malformed output rather than as a provider failure.
       *
       * LLM-Kita does exactly that: when no provider is bound to the model it streams
       * `{"error":{"message":"No provider is configured for this model right now.",
       * "type":"server_error"}}` under a 200, roughly a minute after the request. `readBody`
       * could only see that there was no `choices[0].message.content`, so it raised
       * `LLM_MALFORMED` — telling the user that *our* parsing of the provider's answer failed,
       * when the provider had plainly said what was wrong. The retry policy is skipped for a
       * success status too, so a transient "no provider right now" was never retried even though
       * it is precisely the kind of momentary routing gap a second attempt usually clears.
       *
       * `errorFor` maps it to `LLM_UNAVAILABLE` — a 502 with the gateway's own wording — and
       * `retryable: true`, because "right now" is a statement about a moment, not a verdict on
       * the request. The body is drained in both branches so the connection can be reused.
       */
      const parsed = await this.readBodyOrError(response)
      if (!parsed.ok) return parsed.result

      return { ok: true, value: parsed.value }
    } catch (error) {
      /**
       * The caller's abort and our own timeout are different events that both surface as
       * AbortError. The former means the client hung up and nobody is listening, so it is
       * rethrown as-is; the latter is ours to report as a 504.
       */
      if (error instanceof Error && error.name === 'AbortError') {
        if (request.signal.aborted) throw error
        return { ok: false, retryable: false, error: new LlmTimeoutError(attemptTimeoutMs) }
      }

      /**
       * An already-classified LlmError came from `readBody` — a 200 whose body is HTML or has
       * no content. It is not a transport failure, and re-wrapping it here would turn a
       * precise LLM_MALFORMED into a vague LLM_UNAVAILABLE.
       */
      if (error instanceof LlmError) throw error

      /**
       * Anything else is a transport failure: DNS does not resolve, TLS is refused, the
       * network is down. Retrying is pointless — the second attempt fails identically — and
       * rethrowing would let it become a generic 500, reporting an unreachable provider as a
       * bug in this process. 502 says the right thing.
       */
      return {
        ok: false,
        retryable: false,
        error: new LlmProviderError(0, error instanceof Error ? error.message : undefined),
      }
    } finally {
      timeout.dispose()
    }
  }

  /**
   * Read a `200` body, separating a real completion from an error the gateway wrapped in `200`.
   *
   * Two failures used to be reported identically here, and they are not the same thing:
   *
   *   - an error envelope — the provider or gateway saying `{"error": {...}}` — is a provider
   *     failure and is worth retrying, so it comes back as a retryable `AttemptResult`;
   *   - a body with no message content and no error envelope is genuinely malformed, and no
   *     amount of retrying changes it.
   *
   * Both are still errors to the caller; the difference is whether a second attempt can help.
   */
  private async readBodyOrError(
    response: Response,
  ): Promise<{ ok: true; value: LlmCompletion } | { ok: false; result: AttemptResult }> {
    const text = await response.text()

    let parsed: ChatCompletionResponse & { error?: unknown }
    try {
      parsed = JSON.parse(text) as ChatCompletionResponse & { error?: unknown }
    } catch {
      /**
       * A proxy returning an HTML error page is the usual cause. Reporting the parser's
       * "unexpected token <" would send whoever reads it hunting in our code rather than at
       * the proxy.
       */
      throw new LlmMalformedError('body was not JSON')
    }

    const content = parsed.choices?.[0]?.message?.content

    /**
     * An error envelope under `200`. The gateway's own message is carried through — it names
     * what is actually wrong ("no provider is configured for this model right now") and the
     * alternative is a generic "malformed response" that sends the reader to the wrong place.
     */
    if (parsed.error !== undefined && parsed.error !== null) {
      const message =
        typeof parsed.error === 'object' && parsed.error !== null
          ? (parsed.error as { message?: unknown }).message
          : parsed.error

      return {
        ok: false,
        result: {
          ok: false,
          retryable: true,
          error: new LlmProviderError(
            response.status,
            typeof message === 'string' ? message : undefined,
          ),
        },
      }
    }

    if (typeof content !== 'string') {
      throw new LlmMalformedError('response contained no message content')
    }

    return {
      ok: true,
      value: {
        content,
        finishReason: parsed.choices?.[0]?.finish_reason,
        usage: {
          inputTokens: parsed.usage?.prompt_tokens ?? 0,
          outputTokens: parsed.usage?.completion_tokens ?? 0,
        },
      },
    }
  }

  private errorFor(status: number): LlmError {
    if (status === 401 || status === 403) return new LlmAuthError(status)
    if (status === 429) return new LlmRateLimitError()
    return new LlmProviderError(status)
  }

  private retryAfterMs(response: Response): number | undefined {
    const header = response.headers.get('retry-after')
    if (header === null) return undefined

    const seconds = Number.parseInt(header, 10)
    return Number.isFinite(seconds) && seconds >= 0 ? seconds * 1_000 : DEFAULT_RETRY_AFTER_MS
  }

  /**
   * A child signal per attempt, so `dispose()` cleans up timers without cancelling the
   * caller's signal. `AbortSignal.any` needs Node 20+, which is the floor `what.md` §10 sets.
   */
  private childTimeout(
    parent: AbortSignal,
    /**
     * Milliseconds of budget remaining when this attempt starts. A duration, consumed by a timer
     * from now — see `LlmRequest.timeoutMs` for why a deadline timestamp would be wrong here.
     *
     * Clamped to at least 1 ms rather than passed through: `setTimeout(0)` aborts synchronously
     * on the next tick and would report a timeout without ever attempting the call, which is a
     * confusing failure to see in a log for a budget that was merely exhausted.
     */
    budgetMs: number = this.config.timeoutMs,
  ): { signal: AbortSignal; dispose: () => void } {
    const controller = new AbortController()
    const timer = setTimeout(() => controller.abort(), Math.max(1, budgetMs))
    const onParentAbort = () => controller.abort()
    parent.addEventListener('abort', onParentAbort, { once: true })

    return {
      signal: AbortSignal.any([controller.signal, parent]),
      dispose: () => {
        clearTimeout(timer)
        parent.removeEventListener('abort', onParentAbort)
      },
    }
  }

  private sleep(ms: number, signal: AbortSignal): Promise<void> {
    return new Promise((resolve, reject) => {
      if (signal.aborted) {
        reject(new Error('aborted before retry'))
        return
      }
      const timer = setTimeout(resolve, ms)
      signal.addEventListener(
        'abort',
        () => {
          clearTimeout(timer)
          reject(new Error('aborted during retry backoff'))
        },
        { once: true },
      )
    })
  }
}
