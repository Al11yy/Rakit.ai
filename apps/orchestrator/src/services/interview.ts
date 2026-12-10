import {
  INTERVIEW_LIMITS,
  checkInterviewInput,
  isInterviewFinal,
  isInterviewQuestions,
  isInterviewRefusal,
  llmInterviewEnvelopeSchema,
  toIssues,
  usedBudget,
  type InterviewBrief,
  type InterviewTurn,
  type LlmInterviewEnvelope,
} from '@rakit/schema'
import type { LlmClient, LlmOperation } from '../llm/client'
import { extractJsonObject } from '../llm/extract-json'
import {
  buildInterviewSystemPrompt,
  buildInterviewUserMessage,
} from '../prompt/interview-prompt'
import { LlmTruncatedError, ModelOutputError, badRequest, unprocessableEntity } from '../errors'
import { TRUNCATION_MESSAGE } from '../llm/truncation'
import { logger } from '../logger'
import { promptHash } from '../ids'
import type { GenerationUsage } from './generation'

/**
 * `budget` rides on every successful outcome, including a refusal.
 *
 * A refusal still cost a provider call — the model was invoked and answered — so reporting the
 * budget only on success would let the client believe it had one more call than it does. The
 * editor uses this to disable the revision control *before* the user spends a call that would be
 * refused (Q-2).
 */
export interface InterviewBudgetReport {
  spent: number
  remaining: number
  maxProviderCalls: number
  /**
   * Of `spent`, how many were calls that produced no usable turn.
   *
   * Reported rather than merely subtracted so the editor can explain a budget that moved without
   * a new round appearing — otherwise a failed finalisation looks like a lost call, and the user
   * has no way to tell a charged timeout from a bug in the counter.
   */
  failedCalls: number
}

export type InterviewOutcome =
  | {
      mode: 'questions'
      questions: string[]
      understood?: string
      usage: GenerationUsage
      budget: InterviewBudgetReport
    }
  | {
      mode: 'final'
      prd: InterviewBrief['prd']
      /**
       * The diagram, when the model produced one the grammar accepted.
       *
       * Absent means the PRD survived and its diagram did not — see `salvagePrdWithoutMermaid`.
       * The client renders the PRD either way; the absence is what tells it to say the diagram
       * was dropped instead of drawing an empty box.
       */
      mermaid?: string
      usage: GenerationUsage
      budget: InterviewBudgetReport
    }
  | {
      refusal: { reason: string }
      usage: GenerationUsage
      budget: InterviewBudgetReport
    }

export interface InterviewRequest {
  idea: string
  turns: readonly InterviewTurn[]
  finalize: boolean
  /** Revision turns already completed by this transcript. Feeds `usedBudget`. */
  revisions: number
  /**
   * Provider calls this transcript already paid for that produced no usable turn.
   *
   * Optional, defaulting to 0, so a request shaped before this field existed still validates.
   * What it prevents is in the log: two finalisations on consecutive requests, both answered
   * `providerStatus: 504`, both billed, with `spent` unmoved at 4 — the budget guard could not
   * refuse a call it never saw.
   */
  failedCalls?: number
  /** Present only on a revision turn; already projected to a bounded string. */
  brief?: string
  instruction?: string
}

/**
 * Parse the model's text into a validated envelope, or throw a 422.
 *
 * Shares `parseEnvelope`'s discipline: truncation is attached to *both* failure paths, because
 * `finish_reason: "length"` and "the model ignored the schema" produce the same parse failure and
 * only the former is fixed by raising `max_tokens`. Truncation usually breaks the JSON itself,
 * which is exactly the path that would otherwise swallow the hint.
 *
 * Logs carry the idea hash and the shape of the failure — never the transcript, never the diagram.
 * A PRD describes someone's business; a log is a place data goes to be forgotten about.
 */
export function parseInterviewEnvelope(
  content: string,
  finishReason: string | undefined,
  hash: string,
  requestId?: string,
): LlmInterviewEnvelope {
  /**
   * Same split as `parseEnvelope`: the note stays in the issue list for the human reading
   * `details`, but the *type* carries the verdict so a caller can branch on it. Also note the
   * truncation branch at the `mermaid` salvage below, which deliberately still refuses to keep a
   * truncated envelope — a `prd` that parsed out of a cut-off body is a prefix, not a document.
   */
  const truncated = finishReason === 'length'
  const truncationNote = { path: '(root)', message: TRUNCATION_MESSAGE }
  const outputError = (issues: { path: string; message: string }[]) =>
    truncated ? new LlmTruncatedError(issues, finishReason) : new ModelOutputError(issues)

  const extracted = extractJsonObject(content)

  if (!extracted.ok) {
    logger.warn('interview.output.not-json', {
      requestId: requestId ?? null,
      ideaHash: hash,
      reason: extracted.reason,
      finishReason,
      contentLength: content.length,
    })
    throw outputError([
      ...(truncated ? [truncationNote] : []),
      {
        path: '(root)',
        message:
          extracted.reason === 'unbalanced'
            ? 'Objek JSON tidak lengkap di dalam balasan model.'
            : 'Model tidak mengembalikan objek JSON.',
      },
    ])
  }

  const result = llmInterviewEnvelopeSchema.safeParse(extracted.value)
  if (!result.success) {
    const issues = toIssues(result.error, extracted.value)
    if (truncated) issues.unshift(truncationNote)

    /**
     * A rejected diagram must not destroy a PRD that arrived with it.
     *
     * Both are produced by the same paid call, and only one is the deliverable. When the model
     * answered with eight valid sections and an off-grammar `mermaid`, validating the envelope as
     * a single unit threw away the requirements document and told the user their PRD could not be
     * produced — while the invoice for it had already been run. The log shows exactly that shape:
     * `interview.output.invalid` with `issuePaths: ["mermaid"]` on a request whose answer held a
     * complete PRD.
     *
     * So the one recoverable case is handled here rather than being flattened into the general
     * failure: every issue is about `mermaid`, the payload is additionally shaped like a final
     * answer *without* its diagram, and re-parsing it that way succeeds. The PRD is then kept and
     * the diagram is dropped — the client renders the PRD and says plainly that the diagram was
     * discarded, which is a truthful, actionable state rather than a lost document.
     *
     * Deliberately narrow. Anything else — a bad `prd`, a cross-branch hedge, a truncation —
     * fails as a whole exactly as before, because those payloads have no salvageable half and
     * accepting part of a model's answer is how a partial document gets stored as a whole one.
     */
    if (!truncated) {
      const salvaged = salvagePrdWithoutMermaid(extracted.value, issues, hash, requestId)
      if (salvaged !== undefined) return salvaged
    }

    logger.warn('interview.output.invalid', {
      requestId: requestId ?? null,
      ideaHash: hash,
      finishReason,
      // Paths and Zod codes only — enough to tell a missing `prd.summary` from a cross-branch
      // hedge, and nothing from the model's answer beyond where it went wrong.
      issuePaths: issues.map((i) => i.path),
      issueCodes: issues.map((i) => i.code ?? 'unknown'),
    })
    throw outputError(issues)
  }

  return result.data
}

/**
 * Re-parse a final answer whose only defect is its diagram.
 *
 * Returns `undefined` — meaning "not this case, fail normally" — unless all three hold:
 *
 *   1. every issue is on the `mermaid` path, so nothing else about the answer is in doubt;
 *   2. the payload really is a final answer (it carries a `prd`), so the salvage is not a
 *      lenient re-reading of a questions branch or a hedge;
 *   3. the payload parses once `mermaid` is removed, which re-validates the PRD and the branch
 *      guard rather than trusting this function's own check.
 *
 * The dropped-diagram event gets its own log line, because it is the case an operator needs to
 * count: a brief with no diagram is usable, but a rate of them is a prompt or grammar problem.
 */
function salvagePrdWithoutMermaid(
  raw: unknown,
  issues: readonly { path: string; message: string }[],
  hash: string,
  requestId?: string,
): LlmInterviewEnvelope | undefined {
  const onlyMermaid =
    issues.length > 0 && issues.every((issue) => issue.path === 'mermaid')
  if (!onlyMermaid) return undefined

  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) return undefined
  if (!('prd' in raw)) return undefined

  // A shallow copy that simply omits the diagram: the PRD, `mode` and `understood` are all
  // re-validated by the same schema, so this cannot admit anything the full parse would refuse.
  const { mermaid: _dropped, ...withoutDiagram } = raw as Record<string, unknown>
  const retried = llmInterviewEnvelopeSchema.safeParse(withoutDiagram)
  if (!retried.success || !isInterviewFinal(retried.data)) return undefined

  logger.warn('interview.output.diagram-dropped', {
    requestId: requestId ?? null,
    ideaHash: hash,
    // The grammar's own words, which name the line and the rule. Capped by `validateMermaid`.
    reason: issues[0]?.message,
    // A count, never the text: proves the PRD was substantive without logging the user's business.
    summaryChars: retried.data.prd.summary.length,
  })

  return retried.data
}

/**
 * What the client is told about its remaining budget, computed once and attached to every
 * outcome.
 *
 * `spent` counts THIS turn, so a first call reports 1 of 6 rather than 0 — the number the user
 * sees should be the calls already made, including the one that just returned.
 *
 * Derived rather than persisted, the same choice as everywhere else in this feature: the
 * transcript is the state, and a stored counter would be a second source of truth that can drift
 * from it.
 */
function reportBudget(spent: number, failedCalls = 0): InterviewBudgetReport {
  return {
    spent,
    remaining: Math.max(0, INTERVIEW_LIMITS.maxProviderCalls - spent),
    maxProviderCalls: INTERVIEW_LIMITS.maxProviderCalls,
    failedCalls,
  }
}

/**
 * The budget a *failed* turn leaves behind, for the error the client receives.
 *
 * A failure that reached the provider is indistinguishable, from the transcript's point of view,
 * from a turn that never happened: nothing is recorded, so the next request prices the same
 * transcript and the guard permits the same call again. That is not a theoretical gap — it is in
 * the log as two finalisations on consecutive requests, both `providerStatus: 504`, both billed,
 * with `spent` reading 4 both times. An unbounded retry loop that charges the operator every
 * iteration was being described by the client as "4 of 6 calls used".
 *
 * So the failure carries the number the client must send back. This turn counts as one failed
 * call (it was made), on top of whatever the request already declared. `spent` includes it for the
 * same reason a successful outcome does: the count the user reads should be the calls actually
 * made.
 *
 * Deliberately not derived from `checkInterviewInput`: this runs on a path where the input was
 * already accepted, and recomputing the refusal logic here could disagree with the number the
 * service had just reported. It prices the transcript exactly as sent, plus this call.
 */
export function chargedFailureBudget(request: InterviewRequest): InterviewBudgetReport {
  const declared = Math.max(0, Math.trunc(request.failedCalls ?? 0))
  const spentBefore = usedBudget(
    request.turns,
    request.revisions,
    request.brief !== undefined,
    declared,
  ).spent
  return reportBudget(spentBefore + 1, declared + 1)
}

/**
 * What the caller knows about the request that the interview itself does not.
 *
 * Passed separately from `InterviewRequest` because it is not part of the wire contract — the
 * client never sends a request id, the route generates one. Optional so the pure unit tests can
 * keep calling `runInterviewTurn(client, request, signal)` unchanged.
 */
export interface InterviewTurnContext {
  /** The route's `x-request-id`, so provider logs join the `request` line. */
  requestId?: string
  /** Absent means the adapter stays silent. The route opts in; tests opt out. */
  operation?: LlmOperation
  /**
   * Milliseconds of route budget left when the turn begins, handed to the adapter as its
   * per-attempt timeout.
   *
   * The route's `abortAfter` already bounds the whole turn, so why pass this at all? Because the
   * two bounds are not interchangeable in *reporting*. The route deadline produces a
   * `LlmTimeoutError` with `layer: 'route'`, which says "we ran out of total budget" — true but
   * uninformative when the real problem is that one attempt was allowed to run for 60 s inside a
   * 60 s route. Giving the adapter the remaining budget makes it fail first, at its own layer,
   * naming the number it actually waited. The route deadline stays as the outer backstop for
   * clients that enforce no timer of their own.
   *
   * Absent keeps the adapter's configured default, so every existing caller is unaffected.
   */
  timeoutMs?: number
}

/**
 * One interview turn: validate, call the provider once, classify the answer.
 *
 * `checkInterviewInput` runs **before** `client.complete` in every path. That ordering is the cost
 * guarantee: a request that is going to be refused must not spend a provider call, and the only
 * way to be sure of that is for the refusal to be reachable without touching the client.
 *
 * A revision is identified by the presence of `brief` and is passed to `checkInterviewInput` as
 * `isRevision`. A revision does **not** set `finalize` — the two are separate flags, because a
 * revision of an existing PRD and a first finalisation are different requests that happen to share
 * a response branch.
 */
export async function runInterviewTurn(
  client: LlmClient,
  request: InterviewRequest,
  signal: AbortSignal,
  context: InterviewTurnContext = {},
): Promise<InterviewOutcome> {
  const checked = checkInterviewInput({
    idea: request.idea,
    turns: request.turns,
    finalize: request.finalize,
    revisions: request.revisions,
    isRevision: request.brief !== undefined,
    failedCalls: request.failedCalls ?? 0,
  })

  if (!checked.ok) {
    const problem = checked.problem

    /**
     * One mapping table, so the route never invents its own codes and a client can branch on a
     * stable token. Each message names what the user can do next, because these codes exist to be
     * *recoverable*: `INTERVIEW_INCOMPLETE` carries `details.actions`, and
     * `INTERVIEW_BUDGET_EXHAUSTED` deliberately reads differently from `INTERVIEW_TOO_LONG` —
     * "you used all 6 calls" and "you used all 5 question rounds" are different facts, and only
     * the second still has a way forward.
     */
    switch (problem.code) {
      case 'IDEA_TOO_SHORT':
        throw badRequest(
          'IDEA_TOO_SHORT',
          'Ide aplikasi terlalu pendek. Jelaskan minimal satu kalimat.',
          problem,
        )
      case 'IDEA_TOO_LONG':
        throw badRequest(
          'IDEA_TOO_LONG',
          `Ide aplikasi maksimal ${problem.limit} karakter.`,
          problem,
        )
      case 'ANSWER_TOO_LONG':
        throw badRequest(
          'ANSWER_TOO_LONG',
          `Jawaban ${problem.turn + 1} maksimal ${problem.limit} karakter.`,
          problem,
        )
      case 'INTERVIEW_TOO_LONG':
        throw badRequest(
          'INTERVIEW_TOO_LONG',
          `Wawancara maksimal ${problem.maxTurns} putaran.`,
          problem,
        )
      case 'INTERVIEW_INCOMPLETE':
        throw badRequest(
          'INTERVIEW_INCOMPLETE',
          'Putaran sudah penuh. Selesaikan untuk mendapatkan PRD.',
          problem,
        )
      case 'TRANSCRIPT_TOO_LARGE':
        throw badRequest(
          'TRANSCRIPT_TOO_LARGE',
          'Percakapan terlalu panjang. Ringkas jawaban Anda.',
          problem,
        )
      case 'INTERVIEW_BUDGET_EXHAUSTED':
        throw badRequest(
          'INTERVIEW_BUDGET_EXHAUSTED',
          `Wawancara ini sudah memakai ${problem.spent} dari ${problem.maxProviderCalls} panggilan. Mulai wawancara baru untuk melanjutkan.`,
          problem,
        )
    }
  }

  const started = Date.now()
  const ideaHash = await promptHash(checked.idea)

  const completion = await client.complete({
    system: buildInterviewSystemPrompt(),
    messages: [
      {
        role: 'user',
        content: buildInterviewUserMessage({
          idea: checked.idea,
          turns: request.turns,
          brief: request.brief,
          instruction: request.instruction,
          finalize: request.finalize,
        }),
      },
    ],
    maxTokens: 6_000,
    signal,
    ...(context.requestId === undefined ? {} : { requestId: context.requestId }),
    ...(context.operation === undefined ? {} : { operation: context.operation }),
    ...(context.timeoutMs === undefined ? {} : { timeoutMs: context.timeoutMs }),
  })

  const envelope = parseInterviewEnvelope(
    completion.content,
    completion.finishReason,
    ideaHash,
    context.requestId,
  )

  const usage: GenerationUsage = {
    inputTokens: completion.usage.inputTokens,
    outputTokens: completion.usage.outputTokens,
    durationMs: Date.now() - started,
  }

  /**
   * Spend AFTER this turn, computed before any branch returns.
   *
   * `checked.budget.spent` counted the turns already in the transcript; this call adds one. Doing
   * it here rather than inside each branch is what makes a refusal report its budget too — the
   * provider was invoked and answered in all three cases, so a refusal costs a call like any
   * other.
   */
  const budget = reportBudget(checked.budget.spent + 1, checked.budget.failedCalls)

  if (isInterviewRefusal(envelope)) {
    return { refusal: { reason: envelope.refusal.reason }, usage, budget }
  }

  /**
   * A finalise turn that comes back as questions is the model failing to converge, not a
   * legitimate state. Reporting it as success would leave the client looping: it asked to finish,
   * was told to continue, and has no budget left to continue with.
   *
   * 422, matching `INVALID_SCHEMA`: the request was valid and retrying the same turn may succeed.
   * 400 would tell the client to change a request that did nothing wrong.
   */
  if (request.finalize && !isInterviewFinal(envelope)) {
    logger.warn('interview.output.did-not-converge', {
      requestId: context.requestId ?? null,
      ideaHash,
    })
    throw unprocessableEntity(
      'INTERVIEW_DID_NOT_CONVERGE',
      'Model belum menyelesaikan PRD. Coba lagi, atau tambahkan detail pada ide Anda.',
      { actions: ['retry'] },
    )
  }

  if (isInterviewQuestions(envelope)) {
    return {
      mode: 'questions',
      questions: envelope.questions,
      understood: envelope.understood,
      usage,
      budget,
    }
  }

  if (isInterviewFinal(envelope)) {
    return {
      mode: 'final',
      prd: envelope.prd,
      // Undefined when the diagram was refused and dropped: the PRD is still the deliverable.
      ...(envelope.mermaid === undefined ? {} : { mermaid: envelope.mermaid }),
      usage,
      budget,
    }
  }

  // Unreachable by construction: the union has three branches and two are handled above. Thrown
  // rather than returned so a future fourth branch fails loudly here instead of silently
  // returning `undefined` to the route.
  throw new ModelOutputError([{ path: '(root)', message: 'Balasan model tidak dikenali.' }])
}
