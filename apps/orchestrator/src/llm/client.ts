/**
 * The seam that isolates the provider.
 *
 * `what.md` records that LLM-Kita's endpoint shape is *assumed* OpenAI-compatible. This
 * interface is what makes that assumption cheap to be wrong about: a second adapter
 * satisfies the same type, and nothing upstream — prompt building, extraction, validation,
 * error mapping, routes — changes.
 *
 * One method on purpose. A `stream()` or `embed()` added speculatively would have to be
 * implemented by every fake in the test suite, to serve no current caller.
 */
export interface LlmMessage {
  role: 'system' | 'user'
  content: string
}

/**
 * The operations the adapter will emit provider logs for.
 *
 * Deliberately a closed union with one member rather than `string`. The adapter is silent
 * unless an operation is named, and naming one is opt-in per call site — so adding a member
 * here is the deliberate act of turning provider logging on for a new path, not a value that
 * can be typo'd into existence. `/generate` and `/revise` pass nothing and therefore emit no
 * new log lines, which is what keeps this change from altering their behaviour.
 */
export type LlmOperation = 'interview'

export interface LlmRequest {
  system: string
  messages: LlmMessage[]
  maxTokens: number
  /**
   * Caller-owned, so the signal spans the whole request rather than one attempt. A signal
   * created inside the adapter would be replaced on retry, silently extending the deadline
   * to `attempts x timeoutMs` — and the caller would have no way to cancel the whole thing.
   */
  signal: AbortSignal
  /**
   * Per-attempt timeout for this call, in **milliseconds of remaining budget**.
   *
   * Deliberately a duration and not a deadline timestamp. The adapter starts its timer when the
   * attempt begins — after any retry backoff — so a timestamp would already be in the past by
   * the second attempt and would abort it instantly. A duration means "you have this long from
   * now", which is what a timer can actually consume.
   *
   * Absent means "use the adapter's configured `timeoutMs`", so every existing caller keeps the
   * behaviour it was written against.
   *
   * The caller passes the *remaining* route budget rather than the full one, so the adapter's
   * timer can never outlive the route deadline it sits inside. Both bounds then fire at roughly
   * the same instant rather than the outer one silently winning minutes later.
   */
  timeoutMs?: number
  /**
   * Correlation id shared with the route's `request` line, so a provider failure can be joined
   * to the request that caused it. Never sent to the provider.
   */
  requestId?: string
  /** Set to have the adapter log this call. Absent means silent. See `LlmOperation`. */
  operation?: LlmOperation
  /**
   * Suppress the adapter's automatic retry for this call. **Default is `false`, i.e. retrying**,
   * which preserves every existing caller's behaviour.
   *
   * The pipeline passes `true`, and the reason is accounting rather than politeness: the runner
   * charges exactly one reservation **before** issuing a request, because that is the only way a
   * charge and a request cannot disagree. An adapter that then sends a second request on its own
   * makes the provider's bill and `budget_used` diverge — one reservation, two paid calls — and no
   * client-side arithmetic can repair a number the server never saw.
   *
   * A pipeline retry is therefore an explicit user action: the step is left `failed`, its row
   * carries `attempts`, and the next advance re-claims it (see `MAX_STAGE_ATTEMPTS`). The user is
   * told what it costs before it happens, which a silent second request inside `complete()` never
   * did.
   */
  noAutoRetry?: boolean
}

export interface LlmUsage {
  inputTokens: number
  outputTokens: number
}

export interface LlmCompletion {
  content: string
  usage: LlmUsage
  /** Provider's stop reason, e.g. "stop" | "length". Undefined if the provider omits it. */
  finishReason: string | undefined
}

export interface LlmClient {
  complete(request: LlmRequest): Promise<LlmCompletion>
}
