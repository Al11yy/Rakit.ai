import type { LlmClient, LlmCompletion, LlmMessage, LlmRequest } from '../llm/client'
import { LlmTimeoutError } from '../llm/errors'

/**
 * A provider that answers by *pipeline stage*, for the staged interview pipeline.
 *
 * **Why a second fake.** `ScriptedLlmClient` in `fixtures.ts` answers by call order. That was
 * sufficient while an interview was one call whose branch you could enumerate — questions,
 * final, refusal. A staged pipeline adds depth to the same enumeration: a test about the degraded
 * path has to say "core succeeds, supplement times out, diagram succeeds" without counting which
 * of those is the third call. Ordering couples the test to the runner's sequencing, so a
 * reordering that is behaviourally correct would break tests about budgeting.
 *
 * So each script is keyed by the `STAGE: <name>` marker the runner puts at the top of every prompt.
 * The key is a *prompt* marker rather than a request field because `LlmRequest` has no field for a
 * stage and the real adapter does not need one — a fake that required one would be testing a
 * contract the production path does not have.
 *
 * **What this proves and what it does not.** It proves the runner's bookkeeping: which stage ran,
 * how many times, in what order, with which deadline. It proves nothing about the provider or the
 * prompts. A test that passes here still has to be run against LLM-Kita before anyone claims the
 * interview works — none of these prompts has yet produced an artifact from a real model, and no
 * amount of fake agreement changes that.
 */

/** A scripted answer for one stage. Throwing is the failure path and is not wrapped. */
export type Script = (
  request: LlmRequest,
) => LlmCompletion | Promise<LlmCompletion>

export interface FakePipelineProviderOptions {
  /**
   * How a request maps to a stage key.
   *
   * Defaults to `stageOf`. Exposed because a prompt with no marker is a legitimate case — a test
   * for a caller that assembles its own call should not have to embed the runner's marker format.
   */
  stageOf?: (request: LlmRequest) => string
}

const STAGE_PREFIX = 'STAGE: '

/**
 * The stage a request belongs to, read off its marker line.
 *
 * **The system prompt is searched first and alone.** A user message may legitimately quote a
 * stage name — the core prompt itself names the stages around it — and a fake that scanned both
 * would let the user turn redirect a call the system prompt had already addressed. The system
 * prompt is the only place the pipeline writes the marker, so it is the only place that is
 * authoritative.
 *
 * Returns `undefined` when nothing matches, rather than a made-up key: the caller turns that into
 * the `(unscripted)` report, which is a diagnostic rather than a stage named `'unmarked'` that a
 * test could accidentally script.
 */
export function stageOf(request: LlmRequest): string | undefined {
  const at = request.system.indexOf(STAGE_PREFIX)
  if (at === -1) return undefined
  const rest = request.system.slice(at + STAGE_PREFIX.length)
  return rest.split('\n')[0]?.trim() || undefined
}

/**
 * The marker in the first user message, as a fallback.
 *
 * A caller that puts the marker on the user turn is assembling the call differently, not wrongly;
 * `stageOf`'s doc explains why the system prompt takes precedence when both carry one.
 */
function stageFromMessages(messages: readonly LlmMessage[]): string | undefined {
  for (const message of messages) {
    const at = message.content.indexOf(STAGE_PREFIX)
    if (at === -1) continue
    const rest = message.content.slice(at + STAGE_PREFIX.length)
    const name = rest.split('\n')[0]?.trim()
    if (name !== undefined && name !== '') return name
  }
  return undefined
}

/** A successful completion with plausible token counts. */
export function completion(
  content: string,
  overrides: {
    finishReason?: string
    inputTokens?: number
    outputTokens?: number
  } = {},
): LlmCompletion {
  return {
    content,
    usage: {
      inputTokens: overrides.inputTokens ?? 900,
      outputTokens: overrides.outputTokens ?? 400,
    },
    finishReason: overrides.finishReason ?? 'stop',
  }
}

/** A script that always throws the given error, as-is. */
export const failing =
  (error: Error): Script =>
  () => {
    throw error
  }

/**
 * The adapter's own timeout error, as a value.
 *
 * The real class rather than a look-alike on purpose: the runner classifies by class name, so a
 * plain `Error('timeout')` would be recorded as `failed`/`STAGE_FAILED` and every `LLM_TIMEOUT`
 * assertion built on this script would be testing a path the provider never produces.
 *
 * **Returns** the error rather than throwing it. `Script` in this module means "answers a
 * request", so an error is not a `Script`; the returning form is what a test uses to compare the
 * instance directly, and `timeouts` below is the throwing form the pipeline tests script with.
 * Both are legitimate and one shape cannot serve both — which is why this module exports two
 * names rather than one overloaded one.
 */
export const timeouts = (_request?: LlmRequest): LlmTimeoutError => new LlmTimeoutError(45_000)

/**
 * The same timeout as a `Script` that throws it — the form a pipeline test scripts a stage with.
 *
 * `failing(timeouts())` would work too and is one more thing to get wrong at each call site; a
 * named script keeps the throwing intent visible in the test's own vocabulary.
 */
export const timeoutScript: Script = failing(timeouts())

/** A script that resolves successfully after a delay, for duration and concurrency tests. */
export const slow =
  (ms: number, then: () => LlmCompletion): Script =>
  async () => {
    await new Promise((resolve) => setTimeout(resolve, ms))
    return then()
  }

export class FakePipelineProvider implements LlmClient {
  /** Every request the runner issued, in order. */
  readonly calls: LlmRequest[] = []

  private readonly scripts: Record<string, Script>
  private readonly resolveStage: (request: LlmRequest) => string | undefined

  constructor(
    scripts: Partial<Record<string, Script>>,
    options: FakePipelineProviderOptions = {},
  ) {
    this.scripts = scripts as Record<string, Script>
    this.resolveStage = options.stageOf ?? stageOf
  }

  async complete(request: LlmRequest): Promise<LlmCompletion> {
    this.calls.push(request)

    /**
     * The stage is resolved the way the real pipeline addresses it: the system prompt's marker,
     * then the user turns, then the explicit override when the caller supplied one. An override
     * wins outright — that is what it is for.
     */
    const stage =
      this.resolveStage(request) ?? stageFromMessages(request.messages)

    const script = stage === undefined ? undefined : this.scripts[stage]
    if (script === undefined) {
      /**
       * Fails loudly rather than answering generically: a stage that fires when the test did not
       * expect it is the interesting case, and a default success would hide it behind a passing
       * assertion. `(unscripted)` is the label for "no marker at all", which is a different
       * mistake from "a stage nobody scripted" and has to be distinguishable in the message.
       */
      const named = stage ?? '(unscripted)'
      const known = Object.keys(this.scripts).join(', ') || '(none)'
      throw new Error(
        `fake-pipeline-provider: no script for stage "${named}". Known stages: ${known}`,
      )
    }

    return script(request)
  }

  /** How many calls this stage received. */
  callsFor(stage: string): number {
    return this.stageOrder().filter((name) => name === stage).length
  }

  /** Total provider calls, which is the number the budget must not exceed. */
  totalCalls(): number {
    return this.calls.length
  }

  /**
   * Stage names in the order they were called — the pipeline order made observable.
   *
   * Unmarked calls appear as `'(unscripted)'` rather than being dropped, so a test asserting on
   * the order cannot silently lose a call it did not expect.
   */
  stageOrder(): string[] {
    return this.calls.map(
      (call) => this.resolveStage(call) ?? stageFromMessages(call.messages) ?? '(unscripted)',
    )
  }

  /**
   * Every user message sent for a stage, for asserting what the model was actually told.
   *
   * Returns the messages themselves rather than a joined string: a test that needs one call's
   * prompt reads `[0]`, and a test that counts them reads `.length`. Joining would make the two
   * indistinguishable.
   */
  messagesFor(stage: string): LlmMessage[] {
    return this.calls
      .filter((call) => (this.resolveStage(call) ?? stageFromMessages(call.messages)) === stage)
      .flatMap((call) => call.messages)
  }
}