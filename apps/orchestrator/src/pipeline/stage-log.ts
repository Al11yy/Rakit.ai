import { logger } from '../logger'

/**
 * Per-stage timing and logging for the pipeline.
 *
 * **What this measures, and what it does not.** It measures how long *this process* spent on a
 * stage: from the moment the caller began until it returned, failed or gave up. That is the
 * number the redesign is built around — the 57–58 s provider wall means a stage has to finish
 * well inside it — but it is **not** a measurement of provider latency. A stage that sat in a
 * queue, or that was served from the step cache, reports what the caller experienced, not what
 * the gateway took. The log says which of those happened (`outcome`) rather than leaving the
 * number to be over-read.
 *
 * A separate module rather than calls scattered through each stage, because the alternative is
 * four stages each inventing their own field names and their own definition of "duration".
 */

/**
 * How a stage ended.
 *
 *   - `ok`      — the artifact was produced and stored.
 *   - `cached`  — the artifact was already stored for this exact input; no provider call.
 *   - `failed`  — the provider or the contract refused; retryable.
 *   - `refused` — the model declined the request; not retryable as-is.
 *   - `timeout` — the caller's own deadline fired first.
 *   - `aborted` — the client hung up.
 *   - `locked`  — another caller held the step's lease; this one did no work.
 *   - `skipped` — the run was not runnable, so the stage never started.
 *
 * `cached` and `locked` are separate from `ok` on purpose: a stage that did no work must not be
 * averaged into a latency figure as if it had done some, which is the single easiest way to make
 * a slow pipeline look fast.
 */
export type StageOutcome =
  | 'ok'
  | 'cached'
  | 'failed'
  | 'refused'
  | 'timeout'
  | 'aborted'
  | 'locked'
  | 'skipped'

export interface StageTimer {
  /** Milliseconds since `startStage`, as a number rather than a formatted string. */
  elapsed: () => number
  /**
   * Emit the stage's one log line.
   *
   * Called exactly once per stage — `stage()` enforces that by tracking whether it has already
   * reported — because two lines for one stage would double every count in a log query and make
   * "how many calls did this run make" unanswerable.
   */
  finish: (outcome: StageOutcome, fields?: Record<string, unknown>) => void
}

/** The fields every stage line carries. Named so a log query can rely on them existing. */
export interface StageContext {
  stage: string
  part?: number
  runId?: string
  requestId?: string
  /**
   * Whether this stage is expected to have cost a provider call.
   *
   * Stated by the caller rather than inferred from `outcome`, because the two disagree in the
   * case that matters: a `failed` stage may have been billed or not, and only the caller knows
   * whether the request was actually issued.
   */
  billable?: boolean
}

/**
 * Start timing a stage.
 *
 * `now` is injectable so a test can assert on a duration without sleeping. That is not a
 * convenience: a duration test built on real timers is either slow or flaky, and the assertion
 * it makes — "the reported number is the elapsed number" — is exactly the kind a fixed clock
 * proves and a real one only hopes for.
 */
export function startStage(
  context: StageContext,
  now: () => number = () => Date.now(),
): StageTimer {
  const startedAt = now()
  let reported = false

  const elapsed = () => Math.max(0, now() - startedAt)

  return {
    elapsed,
    finish: (outcome, fields = {}) => {
      if (reported) return
      reported = true

      const durationMs = elapsed()
      const line = {
        stage: context.stage,
        ...(context.part === undefined ? {} : { part: context.part }),
        ...(context.runId === undefined ? {} : { runId: context.runId }),
        ...(context.requestId === undefined ? {} : { requestId: context.requestId }),
        outcome,
        durationMs,
        ...(context.billable === undefined ? {} : { billable: context.billable }),
        ...fields,
      }

      /**
       * `warn` for the outcomes a reader would act on, `info` otherwise.
       *
       * A timeout or a failure is the thing an operator is looking for when a pipeline feels
       * slow; burying it at `info` among successful stages is how it goes unnoticed.
       */
      if (outcome === 'failed' || outcome === 'refused' || outcome === 'timeout' || outcome === 'aborted') {
        logger.warn('pipeline.stage', line)
      } else {
        logger.info('pipeline.stage', line)
      }
    },
  }
}

/**
 * Time a stage and log its outcome, whatever happens.
 *
 * The `finally` is the point: a stage that throws must still produce its line, or the slowest
 * stages — the ones that failed — would be the ones missing from the timing data. The error is
 * re-thrown untouched so the caller's own error mapping is unaffected by the fact that this
 * module observed it.
 *
 * `classify` maps a thrown error onto an outcome; the default treats everything as `failed`,
 * and a caller that can distinguish a timeout from a refusal passes its own.
 */
export async function stage<T>(
  context: StageContext,
  work: () => Promise<T>,
  options: {
    now?: () => number
    classify?: (error: unknown) => StageOutcome
  } = {},
): Promise<T> {
  const timer = startStage(context, options.now)

  try {
    const value = await work()
    timer.finish('ok', { durationMs: timer.elapsed() })
    return value
  } catch (error) {
    const outcome = options.classify?.(error) ?? 'failed'
    timer.finish(outcome, {
      durationMs: timer.elapsed(),
      /**
       * The error's *name* only. A message can carry a provider body or a stack fragment, and
       * `conventions.md` forbids either reaching a log; the name is enough to group failures.
       *
       * This relies on the error setting `name` itself, which the `LlmError` hierarchy does
       * (`LlmTimeoutError`, `LlmMalformedError`, …). A plain `class Foo extends Error {}` reports
       * `"Error"`, which is still safe — safe, merely less useful — so the field degrades in the
       * direction that cannot leak.
       */
      errorName: error instanceof Error ? error.name : typeof error,
    })
    throw error
  }
}