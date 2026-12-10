import {
  INTERVIEW_LIMITS,
  interviewBriefSchema,
  projectSchema,
  type InterviewBrief,
  type InterviewTranscript,
  type ParsedProject,
} from '@rakit/schema'

/**
 * The client for the orchestrator.
 *
 * The server never returns a project the editor has not checked. It validates on the way in,
 * but that check is about *its* contract; this one is about what is allowed into the editor's
 * state, and it stays even though the two agree today. The orchestrator is a separate process
 * that can be redeployed, proxied, or replaced with a fake, and a payload that parses here is
 * the only kind the preview is built to render — a bad tree reaching state would crash the
 * preview rather than show an error, which is the failure the guard exists to prevent.
 *
 * Errors carry the server's `code` rather than only a message: the caller branches on it
 * (`REVISION_DROPPED_DATA` needs different copy from `INVALID_SCHEMA`), and flattening that to
 * a string would force the caller to match on prose.
 */

/** The response envelope from `conventions.md`, mirrored from the orchestrator. */
interface Envelope<T> {
  data: T | null
  error: { code: string; message: string; details?: unknown } | null
}

/**
 * A failure the server described. `code` is the contract's code, not an HTTP status — the
 * status is one number for many meanings, and the caller cares about which meaning.
 */
export class ApiError extends Error {
  constructor(
    readonly code: string,
    message: string,
    readonly status: number,
    readonly details?: unknown,
  ) {
    super(message)
    this.name = 'ApiError'
  }
}

/**
 * A failure with no server answer: the orchestrator is down, unreachable, or not running at
 * all. Kept apart from `ApiError` because the remedy differs — this one is worth retrying
 * once the server is up, while a rejected payload is not.
 */
export class NetworkError extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'NetworkError'
  }
}

/**
 * Where the orchestrator lives.
 *
 * There is exactly one variable, `VITE_ORCHESTRATOR_URL`. It previously had a sibling the
 * store read for import-time validation while this module read only this one, so a typo could
 * validate against one server and call another. One name, one server.
 *
 * Empty means same-origin, which is correct under Vite: the dev server proxies `/api` to the
 * orchestrator (see `vite.config.ts`), so the browser sees one origin and no CORS applies.
 * Point it at the Worker for a build without a proxy — the deployed editor on Pages, or a
 * Node dev server on a different port. The Worker's `CORS_ALLOWED_ORIGINS` must list the
 * editor's origin in that case, or the browser blocks the request before it is sent.
 */
const BASE = (import.meta.env.VITE_ORCHESTRATOR_URL ?? '').replace(/\/+$/, '')

/**
 * The shared token the orchestrator asks for, sent as `X-Rakit-Token`.
 *
 * **This is not a secret and must not be treated as one.** Vite inlines `VITE_*` variables into
 * the bundle at build time, so this value ships to every browser that loads the editor and can
 * be read from the Network tab or the sources panel. It raises the cost of casual abuse of the
 * deployed Worker — a crawler or a scanner will not have it — and does nothing at all against
 * someone who looks.
 *
 * It exists so the API is not wide open before real auth ships. When auth does ship, this
 * variable goes away rather than graduating into a credential.
 *
 * Empty means "send no header", which is what an orchestrator with no token configured
 * expects. A mismatch between this and the deployment shows up as a 401 the store reports.
 */
const TOKEN = import.meta.env.VITE_RAKIT_TOKEN ?? ''

/**
 * Methods that require a JSON body. A bodyless GET must not send `Content-Type`, or the
 * orchestrator's media-type check sees a declared type on a request with no body — and a
 * `Content-Type` of `application/json` with no body is its own kind of wrong. `DELETE` is the
 * other bodyless method: the orchestrator skips that check for it for exactly this reason.
 */
type Method = 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE'

/**
 * Turn a response into `T`, or throw the failure it describes.
 *
 * Shared by `request` and by `deleteProject`, which cannot use `request` because its success
 * path has no body at all: the orchestrator answers `204 No Content`, and `response.json()`
 * on an empty body throws. That is the whole reason this is a separate function rather than a
 * line inside `request` — a delete that parsed its own success as a failure would report every
 * successful delete as a network error.
 */
async function readEnvelope<T>(response: Response): Promise<T> {
  let envelope: Envelope<T>
  try {
    envelope = (await response.json()) as Envelope<T>
  } catch {
    // A proxy or crash can answer with HTML. Reported as such rather than as a JSON parse
    // error, which would name the symptom instead of the cause.
    throw new NetworkError(`Server membalas dengan format tak dikenal (HTTP ${response.status}).`)
  }

  if (envelope.error !== null) {
    throw new ApiError(
      envelope.error.code,
      envelope.error.message,
      response.status,
      envelope.error.details,
    )
  }

  if (envelope.data === null) {
    throw new NetworkError('Server membalas tanpa data.')
  }

  return envelope.data
}

/**
 * The failure for "no answer at all".
 *
 * A CORS rejection surfaces as a bare TypeError with no detail — the browser deliberately hides
 * whether the server refused or was never reached. Saying so is the difference between "the
 * server is down" and "the server is up but this origin is not on its allowlist", which are
 * fixed in different places. Shared so a delete and a save cannot describe the same outage
 * differently.
 */
function networkFailure(): NetworkError {
  return new NetworkError(
    BASE === ''
      ? 'Tidak dapat menghubungi server. Pastikan orchestrator berjalan.'
      : `Tidak dapat menghubungi ${BASE}. Pastikan server aktif dan origin ini diizinkan (CORS).`,
  )
}

/** Build the request once, so every method sends the same headers for the same reasons. */
function initFor(method: Method, body?: unknown, signal?: AbortSignal): RequestInit {
  const init: RequestInit = { method, signal }
  if (body !== undefined) {
    init.headers = { 'Content-Type': 'application/json' }
    init.body = JSON.stringify(body)
  }
  if (TOKEN !== '') {
    // Sent on every request including GET: the orchestrator protects reads too, since a
    // project list is no more public than the projects in it.
    init.headers = { ...(init.headers as Record<string, string> | undefined), 'X-Rakit-Token': TOKEN }
  }
  return init
}

async function request<T>(
  method: Method,
  path: string,
  body?: unknown,
  signal?: AbortSignal,
): Promise<T> {
  let response: Response
  try {
    response = await fetch(`${BASE}${path}`, initFor(method, body, signal))
  } catch (cause) {
    // A caller abort is not a network fault; rethrown so the caller can tell them apart.
    if (cause instanceof DOMException && cause.name === 'AbortError') throw cause
    throw networkFailure()
  }

  return readEnvelope<T>(response)
}

const post = <T>(path: string, body: unknown, signal?: AbortSignal) =>
  request<T>('POST', path, body, signal)

/**
 * Validate before returning. `safeParse` rather than `parse` so the failure carries every
 * issue at once — a tree with three problems should report three, not whichever Zod reached
 * first, because the user fixes them in one pass.
 */
function asProject(candidate: unknown): ParsedProject {
  const result = projectSchema.safeParse(candidate)
  if (!result.success) {
    throw new ApiError(
      'UNRENDERABLE_PAYLOAD',
      'Server mengembalikan proyek yang tidak dapat dirender.',
      200,
      result.error.issues.map((i) => ({ path: i.path.join('.'), message: i.message })),
    )
  }
  return result.data
}

export interface Usage {
  inputTokens: number
  outputTokens: number
  durationMs: number
}

export interface GenerationResult {
  project: ParsedProject
  usage: Usage
}

/**
 * Generate a project from a description.
 *
 * A refusal comes back as `data.project` being absent with `data.refusal` set, so it is
 * surfaced as an `ApiError` with the model's own reason: the caller's refund path is the same
 * for any failure, and inventing a second shape for it would mean two failure paths to test.
 *
 * `options` is the PRD → schema bridge (M-10). Omitting it posts exactly `{ prompt }`, byte for
 * byte what this function sent before the bridge existed — the plain-prompt path is not a
 * separate function and does not need to be.
 *
 * `brief` is sent so the provider is driven by the PRD rather than by the prompt; `projectId`
 * so the result lands on the row that holds that brief; `interview` so the transcript survives
 * a write that was only meant to add a schema.
 */
export interface GenerateOptions {
  projectId?: string
  brief?: InterviewBrief
  interview?: InterviewTranscript
}

export async function generateProject(
  prompt: string,
  signal?: AbortSignal,
  options: GenerateOptions = {},
): Promise<GenerationResult> {
  const data = await post<{ project?: unknown; refusal?: { reason: string }; usage: Usage }>(
    '/api/v1/generate',
    {
      prompt,
      ...(options.projectId === undefined ? {} : { projectId: options.projectId }),
      ...(options.brief === undefined ? {} : { brief: options.brief }),
      ...(options.interview === undefined ? {} : { interview: options.interview }),
    },
    signal,
  )

  if (data.project === undefined) {
    throw new ApiError(
      'LLM_REFUSED',
      data.refusal?.reason ?? 'Model menolak permintaan ini.',
      200,
    )
  }

  return { project: asProject(data.project), usage: data.usage }
}

/** Revise an existing project. `project` is the tree the user is currently holding. */
export async function reviseProject(
  project: ParsedProject,
  instruction: string,
  signal?: AbortSignal,
): Promise<GenerationResult> {
  const data = await post<{ project?: unknown; refusal?: { reason: string }; usage: Usage }>(
    '/api/v1/revise',
    { project, instruction },
    signal,
  )

  if (data.project === undefined) {
    throw new ApiError(
      'LLM_REFUSED',
      data.refusal?.reason ?? 'Model menolak permintaan ini.',
      200,
    )
  }

  return { project: asProject(data.project), usage: data.usage }
}

/* ---------------------------------------------------------------------------------------
 * Interview
 * ------------------------------------------------------------------------------------- */

/**
 * What the server reports about the transcript's remaining budget.
 *
 * Mirrored onto state on every response, including a refusal: the provider was called in that
 * case too, so a client that ignored the budget on a refusal would believe it had one more call
 * than it does and offer a button that is guaranteed to fail.
 */
export interface InterviewBudgetReport {
  spent: number
  remaining: number
  maxProviderCalls: number
  /**
   * Of the calls left, the ones the pipeline is holding for its own unfinished stages.
   *
   * `remaining` counts everything `cap - used`, which is honest but incomplete on its own: a
   * user with `remaining: 2, reserved: 2` can still afford no further question round, because
   * the runner refuses a call that would leave a finalisation unfundable. Carrying the reserve
   * separately is what lets the panel say that, instead of offering a button the server refuses.
   *
   * Absent from a server built before it existed, and from the interview route's own reports,
   * which price a transcript rather than a run. Every read treats a missing reserve as zero.
   */
  reserved?: number
  /**
   * Of `spent`, calls that produced no usable turn.
   *
   * Carried so the editor can explain a budget that moved without a round appearing, and so it
   * knows to send the number back: the server cannot derive it from the transcript, because a
   * failed call is precisely the case that leaves nothing behind. Absent on a response from a
   * server built before this field existed, so every read goes through `failedCallsOf`.
   */
  failedCalls?: number
}

export interface InterviewQuestionsResult {
  mode: 'questions'
  questions: string[]
  understood?: string
  /**
   * The project row this transcript belongs to, echoed by the server on every question round.
   *
   * The client does not mint project ids — the *server* does, because two tabs must not be able
   * to claim the same one. But the first call of a session cannot send an id it has not been
   * given, so the server mints one and reports it here. The store adopts it and sends it back on
   * every later round, which is what keeps the transcript, the pipeline run, the steps and the
   * budget on one row instead of minting a fresh project — and a fresh budget — per request.
   */
  projectId: string
  usage: Usage
  budget: InterviewBudgetReport
}

export interface InterviewFinalResult {
  mode: 'final'
  prd: InterviewBrief
  /**
   * Absent when the PRD survived and its diagram did not.
   *
   * The server drops a diagram the grammar refuses rather than throwing away the requirements
   * document it arrived with, so `undefined` here means "this brief has no diagram", not "the
   * brief is incomplete". The panel renders the PRD and says the diagram was dropped.
   */
  mermaid?: string
  /**
   * True when the diagram stage was skipped (its failure) but the PRD assembled anyway.
   *
   * Distinct from `mermaid === undefined` only in *why* the diagram is missing: a brief whose
   * diagram stage failed versus one that never had a diagram. The panel words those differently,
   * so the flag is carried rather than inferred.
   */
  diagramSkipped?: boolean
  usage: Usage
  budget: InterviewBudgetReport
}

/**
 * One finalisation stage's answer, from `POST /projects/:id/interview/stages`.
 *
 * This is a **third** mode, not a variant of `final`. A finalisation is four requests — `prd-core`,
 * `prd-supplement`, `diagram`, `assemble` — and only the last one produces a brief. Every earlier
 * one answers `mode: 'stage'` with the stage that just ran and no `prd` at all. The editor reads
 * this to name progress and to decide whether to ask for the next stage.
 *
 * `stage: null` is a legitimate value and a different case: it means the run had nothing left to
 * do, which happens when the model finished on an earlier attempt and the client is catching up.
 * The brief is present in that answer, so it is folded into `final` below rather than surfaced.
 */
export interface InterviewStageResult {
  mode: 'stage'
  stage: PipelineStageName | null
  /**
   * The three values the runner can report, but only two reach the client.
   *
   * `failed` is part of the *runner's* vocabulary and the route turns it into an HTTP error
   * (`stageFailure`): a 504 for a timeout, 422 for a malformed artifact, 499 for an abort. So a
   * parsed result never carries `failed` — this branch is kept because the parser must not invent
   * a success if a future server starts answering 200 with a failed stage, which is exactly the
   * shape this client was previously written against.
   *
   * The distinction matters to the loop: an HTTP error lands in `catch`, where it stops and
   * reports; a `failed` outcome lands after a successful parse, and is stopped by its own guard.
   * Both paths exist so neither shape can be read as progress toward the next stage.
   */
  outcome: 'ok' | 'cached' | 'failed'
  /** True when the PRD assembled without a supplement; the panel must say so. */
  degraded: boolean
  /** Present when the diagram stage was skipped or failed; the PRD is still complete. */
  diagramSkipped?: boolean
  projectId: string
  usage: Usage
  budget: InterviewBudgetReport
}

/** The `interview.*` stage names the staged endpoint can report. */
export type PipelineStageName =
  | 'interview.prd-core'
  | 'interview.prd-supplement'
  | 'interview.diagram'
  | 'interview.assemble'

export type InterviewResult =
  | InterviewQuestionsResult
  | InterviewFinalResult
  | InterviewStageResult

export interface InterviewRequestInput {
  idea: string
  /**
   * The project this transcript belongs to.
   *
   * Absent only on the first call of a session. The server mints a project for a request without
   * one and returns its id, and the store adopts that id so every later round — including the
   * staged finalisation, which addresses the project by path — uses the same row.
   */
  projectId?: string
  turns: readonly { question: string; answer: string }[]
  /**
   * Ask for questions, or advance the finalisation.
   *
   * `true` still exists and still means "I am done answering", but it no longer produces a PRD:
   * the route answers `mode: 'stage'` and the caller walks `/interview/stages` from there. Kept
   * rather than replaced by a stage name because the *request* is still a question-vs-finalise
   * decision; which stage to run is the pipeline's business, not the client's.
   */
  finalize: boolean
  /** Revision turns this transcript has already completed. The server adds it to `spent`. */
  revisions?: number
  /**
   * Paid calls this transcript already made that produced no turn.
   *
   * Sent on every turn, because only the client remembers them: a failed call leaves no trace in
   * `turns`, so a server pricing the transcript alone would let the same failing call be issued
   * indefinitely. Every charge the editor observed comes back here.
   */
  failedCalls?: number
  /** A revision turn only: the projection, never the brief object. */
  brief?: string
  instruction?: string
  signal?: AbortSignal
}

/**
 * The refusal carries a budget too.
 *
 * `generateProject` has no budget to report, so its refusal is a plain `ApiError`. An interview
 * refusal still spent a call, and the store must mirror that or `canSpendCall` will disagree with
 * the server. The budget therefore rides on `details`, which `ApiError` already threads through —
 * no second error class, and a caller that does not care about budget reads it exactly like any
 * other refusal.
 */
export interface InterviewRefusalDetails {
  budget?: InterviewBudgetReport
}

/**
 * Re-validate the PRD before it reaches state.
 *
 * The server already parsed it, but the preview is built to render exactly what
 * `interviewBriefSchema` describes — the same argument `asProject` makes. A brief that fails here
 * is reported as `UNRENDERABLE_PAYLOAD` rather than thrown as a Zod error, so the store's failure
 * path is one branch.
 */
function asBrief(candidate: unknown): InterviewBrief {
  /**
   * Validates `{ prd, mermaid? }` as a pair — the shape of `interviewBriefSchema` and of the
   * `InterviewBrief` this returns. Passing a bare PRD here always fails, silently turning a
   * valid final turn into UNRENDERABLE_PAYLOAD.
   *
   * `mermaid` is optional in the schema for the same reason it is optional on the server: a
   * diagram the grammar refused is dropped, and the PRD it came with is kept. A brief with no
   * diagram is therefore valid here, and `PrdPanel` renders the absence rather than failing.
   */
  const result = interviewBriefSchema.safeParse(candidate)
  if (!result.success) {
    throw new ApiError(
      'UNRENDERABLE_PAYLOAD',
      'Server mengembalikan PRD yang tidak dapat ditampilkan.',
      200,
      result.error.issues.map((i) => ({ path: i.path.join('.'), message: i.message })),
    )
  }
  return result.data
}

/**
 * One interview turn.
 *
 * Deliberately shaped like `generateProject`: a refusal becomes an `ApiError('LLM_REFUSED')` so
 * the store has one failure path, and the caller does not have to know which of two payload
 * shapes came back to decide whether the call succeeded.
 *
 * Two things are filtered rather than trusted, because this endpoint's payload is the most
 * model-shaped one in the API — a list of strings the model chose:
 *
 *   - non-string questions are dropped, because a renderer that maps over `questions` would
 *     otherwise put `undefined` on screen;
 *   - the list is sliced to `maxQuestionsPerRound`, so a model that ignores the cap cannot make
 *     the UI promise more rounds than the budget can pay for.
 *
 * An empty surviving list is `UNRENDERABLE_PAYLOAD`, not an empty question card: a turn that
 * returns nothing to ask has spent a call and advanced nothing, and showing a blank panel would
 * look like a stall rather than a failure.
 */
export async function interviewTurn(input: InterviewRequestInput): Promise<InterviewResult> {
  const { signal, ...body } = input
  const data = await post<unknown>('/api/v1/interview', body, signal)
  return parseInterviewPayload(data)
}

/**
 * Advance the finalisation by exactly **one** stage.
 *
 * The staged design exists because a single call asking for the whole PRD plus a Mermaid diagram
 * kept hitting the provider's ~57 s gateway wall. One call became four: `prd-core`,
 * `prd-supplement`, `diagram` and `assemble`. The client calls this in a loop until `mode` becomes
 * `'final'`; the loop lives in the store, because *when* to stop is a product decision and this
 * module only knows how to make one request.
 *
 * `retry` is the only way a stage that already failed is attempted again. Without it the server
 * answers `409 PIPELINE_STAGE_FAILED` with a priced `details`, so a retry is always a decision the
 * user made with the cost in front of them — never something the client does silently on a loop,
 * which is what would turn one failure into three paid ones.
 *
 * `cached: true` is the resumable case: a stage whose artifact is already stored costs nothing and
 * returns immediately. That is what lets a refresh mid-finalisation continue where it stopped.
 */
export async function advanceInterviewStage(
  projectId: string,
  options: { retry?: boolean; signal?: AbortSignal } = {},
): Promise<InterviewResult> {
  const { retry, signal } = options
  const data = await post<unknown>(
    `/api/v1/projects/${encodeURIComponent(projectId)}/interview/stages`,
    retry === true ? { retry: true } : {},
    signal,
  )
  return parseInterviewPayload(data)
}

/**
 * Turn any of the three interview answers into a result, or throw.
 *
 * Shared by the single-turn route and the staged one because they answer in the same envelope and
 * the client must read them the same way: a refusal is a refusal on either, a `prd` is validated
 * against the same schema, and a payload this build does not recognise must fail the same way
 * rather than being interpreted differently by two call sites.
 */
function parseInterviewPayload(payload: unknown): InterviewResult {
  const data = (payload ?? {}) as {
    mode?: string
    questions?: unknown
    understood?: unknown
    prd?: unknown
    mermaid?: unknown
    stage?: unknown
    outcome?: unknown
    degraded?: unknown
    diagramSkipped?: unknown
    projectId?: unknown
    refusal?: { reason: string }
    usage?: Usage
    budget?: InterviewBudgetReport
  }

  const budget = data.budget ?? freshUnknownBudget()

  if (data.refusal !== undefined) {
    throw new ApiError(
      'LLM_REFUSED',
      data.refusal.reason || 'Model menolak permintaan ini.',
      200,
      { budget } satisfies InterviewRefusalDetails,
    )
  }

  if (data.mode === 'final') return parseFinal(data, budget)
  if (data.mode === 'questions') return parseQuestions(data, budget)
  if (data.mode === 'stage') return parseStage(data, budget)

  // Neither a refusal nor a mode this client was built to read.
  throw new ApiError(
    'UNRENDERABLE_PAYLOAD',
    'Server membalas dengan mode yang tidak dikenal.',
    200,
    { budget } satisfies InterviewRefusalDetails,
  )
}

/** The fields any of the three interview answers may carry, before validation. */
interface InterviewPayload {
  prd?: unknown
  mermaid?: unknown
  questions?: unknown
  understood?: unknown
  stage?: unknown
  outcome?: unknown
  degraded?: unknown
  diagramSkipped?: unknown
  projectId?: unknown
  usage?: Usage
}

function parseFinal(data: InterviewPayload, budget: InterviewBudgetReport): InterviewFinalResult {
  /**
   * A missing diagram is no longer a failure.
   *
   * It used to be: any final turn without a usable `mermaid` was refused as
   * `UNRENDERABLE_PAYLOAD`, which threw away a PRD the user had already paid for because one
   * optional section of the answer was malformed. The server drops the diagram and keeps the
   * document, and this side matches — the parser validated `{ prd, mermaid? }` as a pair either
   * way.
   *
   * An empty string is folded to `undefined` rather than passed on: the panel branches on
   * presence, and a whitespace-only diagram would otherwise render an empty Mermaid box.
   */
  const mermaid =
    typeof data.mermaid === 'string' && data.mermaid.trim() !== '' ? data.mermaid : undefined

  return {
    mode: 'final',
    /**
     * `asBrief` validates the *pair*, because `interviewBriefSchema` is `{ prd, mermaid? }` and not
     * the bare PRD. Passing `data.prd` alone failed the schema on every final turn, which surfaced
     * as "Server mengembalikan PRD yang tidak dapat ditampilkan" for a valid answer.
     */
    prd: asBrief({ prd: data.prd, ...(mermaid === undefined ? {} : { mermaid }) }),
    ...(mermaid === undefined ? {} : { mermaid }),
    ...(data.diagramSkipped === true ? { diagramSkipped: true } : {}),
    usage: data.usage ?? ZERO_USAGE,
    budget,
  }
}

function parseQuestions(
  data: InterviewPayload,
  budget: InterviewBudgetReport,
): InterviewQuestionsResult {
  const questions = Array.isArray(data.questions)
    ? data.questions
        .filter((q): q is string => typeof q === 'string' && q.trim() !== '')
        .map((q) => q.trim())
        .slice(0, INTERVIEW_LIMITS.maxQuestionsPerRound)
    : []

  /**
   * An empty surviving list is a failure, not an empty card: the call was paid for and advanced
   * nothing, and a blank panel reads as a stall. `projectId` is the one field whose absence makes
   * the response unusable for a different reason — without it the store cannot bind the next round
   * to this session, so it would silently start a second one (and a second budget).
   */
  if (questions.length === 0 || typeof data.projectId !== 'string' || data.projectId === '') {
    throw new ApiError(
      'UNRENDERABLE_PAYLOAD',
      questions.length === 0
        ? 'Server tidak mengembalikan pertanyaan yang dapat ditampilkan.'
        : 'Server tidak menyertakan id proyek untuk wawancara ini.',
      200,
      { budget } satisfies InterviewRefusalDetails,
    )
  }

  return {
    mode: 'questions',
    questions,
    understood: typeof data.understood === 'string' ? data.understood : undefined,
    projectId: data.projectId,
    usage: data.usage ?? ZERO_USAGE,
    budget,
  }
}

/**
 * One staged answer.
 *
 * The server sets `mode: 'final'` the moment the brief exists, so a `stage` answer never carries a
 * `prd` — every stage but the last produces an artifact the *next* stage consumes, not a document
 * the user reads. `stage: null` therefore means "nothing left to run", and the store treats an
 * unexpected `prd` here as a `final` anyway rather than looping on a finished run: a client that
 * ignored one available brief would keep paying for stages that no longer exist.
 */
function parseStage(data: InterviewPayload, budget: InterviewBudgetReport): InterviewStageResult {
  if (data.prd !== undefined) {
    /**
     * A stage carrying a PRD means the two ends disagree about the protocol, and there is no safe
     * way to fold it: treating it as `final` would render a document assembled by a server this
     * build does not understand, and treating it as progress would ask for the next stage against
     * a run that has already finished. Refusing reports it as the protocol mismatch it is.
     */
    throw new ApiError(
      'UNRENDERABLE_PAYLOAD',
      'Server mengirim PRD pada tahap yang seharusnya belum menghasilkannya.',
      200,
      { budget } satisfies InterviewRefusalDetails,
    )
  }

  return {
    mode: 'stage',
    stage: isStageName(data.stage) ? data.stage : null,
    outcome:
      data.outcome === 'cached' ? 'cached' : data.outcome === 'failed' ? 'failed' : 'ok',
    degraded: data.degraded === true,
    ...(data.diagramSkipped === true ? { diagramSkipped: true } : {}),
    projectId: typeof data.projectId === 'string' ? data.projectId : '',
    usage: data.usage ?? ZERO_USAGE,
    budget,
  }
}

/** The four `interview.*` stages a finalisation can report. */
function isStageName(value: unknown): value is PipelineStageName {
  return (
    value === 'interview.prd-core' ||
    value === 'interview.prd-supplement' ||
    value === 'interview.diagram' ||
    value === 'interview.assemble'
  )
}

/* ---------------------------------------------------------------------------------------
 * Staged generation
 *
 * The same shape as a staged finalisation, for the same reason: a single call asking for a
 * whole application — name, slug, up to 15 screens of blocks and up to 64 tables — does not
 * fit inside the provider's ~57 s gateway wall, so one call became four stages.
 *
 * `plan` exists only on the plain-prompt path. A brief already carries the summary, actors,
 * flow and screens a plan would have produced, so the brief path starts at `tables`; asking a
 * model to re-plan what a human just approved would be paying to overwrite the PRD.
 * ------------------------------------------------------------------------------------- */

/** The four `generate.*` stages the staged endpoint can report. */
export type GenerationStageName =
  | 'generate.plan'
  | 'generate.tables'
  | 'generate.screens'
  | 'generate.assemble'

/** Which screen batch a `generate.screens` call is on. `total` is the manifest's batch count. */
export interface GenerationBatchProgress {
  index: number
  total: number
}

/**
 * The generation pool's budget, as the server reports it.
 *
 * Deliberately a **separate** report from `InterviewBudgetReport`, because they are separate
 * pools: a project whose interview spent 13 of 14 still has a full generation allowance. Naming
 * them the same fields (`spent`/`remaining`/`maxProviderCalls`) keeps the UI code uniform while
 * the two numbers can never be confused, since each arrives from its own endpoint.
 */
export interface GenerationBudgetReport {
  spent: number
  remaining: number
  maxProviderCalls: number
  /**
   * Headroom the runner keeps for stages not yet reached — the remaining batches and the free
   * assembly. Optional so an orchestrator built before the field existed still parses; a
   * missing reserve reads as zero, which never hides a call the user actually has.
   */
  reserved?: number
}

/**
 * One staged generation answer.
 *
 * `mode: 'final'` carries the assembled project; every earlier stage carries `mode: 'stage'`
 * and no project at all — a half-built application is not something the preview can render,
 * and sending one would invite the client to save it. `stage: null` means "nothing left to
 * run", which the route folds into `final` when it can, exactly as the interview route does.
 */
export interface GenerationStageResult {
  mode: 'stage' | 'final'
  stage: GenerationStageName | null
  /**
   * `failed` is the runner's vocabulary; the route generally converts a failed stage into an
   * HTTP error. It is kept here because the parser must not invent progress if a future
   * server starts answering 200 with a failed stage — the loop's guard relies on it.
   */
  outcome: 'ok' | 'cached' | 'failed'
  /** Present while `stage === 'generate.screens'`, so the banner can say "batch 2 dari 3". */
  batch: GenerationBatchProgress | null
  /**
   * Screen ids the run could not produce.
   *
   * A batch that failed permanently is **skipped**, not fatal: the application is assembled
   * from the screens that did succeed, and this list is what lets the panel say which ones
   * are missing instead of silently shipping a smaller app. Empty on a clean run.
   */
  missingScreens: string[]
  /** True when at least one screen batch was skipped or degraded. */
  degraded: boolean
  /** How many attempts the reported stage has now had; the retry cap is enforced by the server. */
  attempts: number
  /** Whether the server would accept another attempt for this stage right now. */
  retryable: boolean
  projectId: string
  /** The assembled application. Present only when `mode === 'final'`. */
  project?: ParsedProject
  usage: Usage
  budget: GenerationBudgetReport
}

/** What starts a staged generation: a description, or a brief already on a project. */
export interface GenerationStageStartInput {
  /** The description. Required on the plain-prompt path; optional when a brief drives it. */
  prompt: string
  /**
   * The project to fill. Absent on the first call of a prompt-driven generation, where the
   * server mints one — the same rule `interviewTurn` follows, so neither flow needs the client
   * to know a project id before it is created.
   */
  projectId?: string
  brief?: InterviewBrief
  interview?: InterviewTranscript
  signal?: AbortSignal
}

/**
 * Start a staged generation and run its **first** stage.
 *
 * Mirrors `interviewTurn`: the server owns project creation, so a prompt-driven generation does
 * not need the editor to invent a row before the first call. The reply is a `stage` result
 * carrying the `projectId` every later call addresses.
 */
export async function startGenerationStages(
  input: GenerationStageStartInput,
): Promise<GenerationStageResult> {
  const { signal, ...body } = input
  const data = await post<unknown>('/api/v1/generate/stages', body, signal)
  return parseGenerationPayload(data)
}

/**
 * Advance a staged generation by exactly **one** stage.
 *
 * The loop lives in the store: *when* to stop is a product decision, and this module only knows
 * how to make one request. `retry` is the only way a stage that already failed is attempted
 * again, and `batch` narrows a retry to the screens that are actually missing — without it the
 * server would redo every remaining batch, which would re-pay for work already on disk.
 */
export async function advanceGenerationStage(
  projectId: string,
  options: { retry?: boolean; batch?: number; signal?: AbortSignal } = {},
): Promise<GenerationStageResult> {
  const { retry, batch, signal } = options
  const body: Record<string, unknown> = {}
  if (retry === true) body.retry = true
  if (typeof batch === 'number') body.batch = batch

  const data = await post<unknown>(
    `/api/v1/projects/${encodeURIComponent(projectId)}/generate/stages`,
    body,
    signal,
  )
  return parseGenerationPayload(data)
}

/**
 * Read a generation answer into a result, or throw.
 *
 * The project is re-validated with `asProject` on the final stage for the same reason every
 * other payload is: the editor renders exactly what `projectSchema` describes, so a tree that
 * fails it is `UNRENDERABLE_PAYLOAD` rather than a Zod error escaping from a component.
 */
function parseGenerationPayload(payload: unknown): GenerationStageResult {
  const data = (payload ?? {}) as {
    mode?: string
    stage?: unknown
    outcome?: unknown
    batch?: unknown
    missingScreens?: unknown
    degraded?: unknown
    attempts?: unknown
    retryable?: unknown
    projectId?: unknown
    project?: unknown
    refusal?: { reason: string }
    usage?: Usage
    budget?: Partial<GenerationBudgetReport>
  }

  if (data.refusal !== undefined) {
    throw new ApiError(
      'LLM_REFUSED',
      data.refusal.reason || 'Model menolak permintaan ini.',
      200,
    )
  }

  if (data.mode !== 'stage' && data.mode !== 'final') {
    throw new ApiError(
      'UNRENDERABLE_PAYLOAD',
      'Server membalas dengan mode generation yang tidak dikenal.',
      200,
    )
  }

  const budget = asGenerationBudget(data.budget)
  const missingScreens = Array.isArray(data.missingScreens)
    ? data.missingScreens.filter((id): id is string => typeof id === 'string')
    : []

  const batch = asBatchProgress(data.batch)

  const result: GenerationStageResult = {
    mode: data.mode,
    stage: isGenerationStageName(data.stage) ? data.stage : null,
    outcome:
      data.outcome === 'cached' ? 'cached' : data.outcome === 'failed' ? 'failed' : 'ok',
    batch,
    missingScreens,
    degraded: data.degraded === true,
    attempts: isFiniteNumber(data.attempts) ? data.attempts : 0,
    retryable: data.retryable === true,
    projectId: typeof data.projectId === 'string' ? data.projectId : '',
    usage: data.usage ?? ZERO_USAGE,
    budget,
  }

  if (data.mode === 'final') {
    if (data.project === undefined) {
      /**
       * A final answer with no project is a protocol mismatch, not an empty application: the
       * whole point of the last stage is to hand back the assembled tree. Treating it as a
       * degraded success would show the user the pre-generation screens and call it done.
       */
      throw new ApiError(
        'UNRENDERABLE_PAYLOAD',
        'Server menyatakan generation selesai tanpa mengirim proyek.',
        200,
      )
    }
    result.project = asProject(data.project)
  }

  return result
}

/**
 * The budget on a payload that did not carry a usable one.
 *
 * Zero rather than the static cap, for the same reason `freshUnknownBudget` is: this is reached
 * only on a response the client could not read, and claiming an allowance there would offer a
 * retry the server will refuse. The real numbers arrive on the next successful response.
 */
function asGenerationBudget(candidate: Partial<GenerationBudgetReport> | undefined): GenerationBudgetReport {
  if (
    candidate === undefined ||
    !isFiniteNumber(candidate.spent) ||
    !isFiniteNumber(candidate.remaining) ||
    !isFiniteNumber(candidate.maxProviderCalls)
  ) {
    return { spent: 0, remaining: 0, maxProviderCalls: 0 }
  }

  return {
    spent: candidate.spent,
    remaining: candidate.remaining,
    maxProviderCalls: candidate.maxProviderCalls,
    ...(isFiniteNumber(candidate.reserved) ? { reserved: candidate.reserved } : {}),
  }
}

function asBatchProgress(candidate: unknown): GenerationBatchProgress | null {
  if (candidate === null || typeof candidate !== 'object') return null
  const batch = candidate as { index?: unknown; total?: unknown }
  if (!isFiniteNumber(batch.index) || !isFiniteNumber(batch.total)) return null
  return { index: batch.index, total: batch.total }
}

function isGenerationStageName(value: unknown): value is GenerationStageName {
  return (
    value === 'generate.plan' ||
    value === 'generate.tables' ||
    value === 'generate.screens' ||
    value === 'generate.assemble'
  )
}

/**
 * The budget on a payload that did not carry a usable one.
 *
 * Zero rather than the static cap: this is reached only on a response the client could not read,
 * and claiming a fresh allowance there would offer the user a button the server will refuse. The
 * real numbers arrive on the next successful response.
 */
function freshUnknownBudget(): InterviewBudgetReport {
  return { spent: 0, remaining: 0, maxProviderCalls: INTERVIEW_LIMITS.maxProviderCalls }
}

const ZERO_USAGE: Usage = { inputTokens: 0, outputTokens: 0, durationMs: 0 }

/**
 * Persistence, against the platform D1 database.
 *
 * These responses are validated with `asProject` exactly like an LLM answer. The reasoning is
 * the same one at the top of this file and the temptation to skip it is stronger here —
 * "the database is ours, it holds what we put there" — which is precisely why it is applied:
 * a row written by an older version of the schema, or edited by hand with `wrangler d1
 * execute`, is exactly as capable of breaking the preview as a bad model answer, and a crash
 * in render is harder to trace back to its cause.
 */

/** Every stored project. Ordered by the server, newest first. */
export async function listProjects(signal?: AbortSignal): Promise<ParsedProject[]> {
  const data = await request<unknown>('GET', '/api/v1/projects', undefined, signal)

  if (!Array.isArray(data)) {
    throw new NetworkError('Server membalas daftar proyek dengan format tak dikenal.')
  }

  return data.map(asProject)
}

/* ---------------------------------------------------------------------------------------
 * Pipeline status — the free read that makes a reload recoverable.
 * ------------------------------------------------------------------------------------- */

/**
 * One stage's status, as the server reports it.
 *
 * `hasArtifact` rather than the artifact itself: the server deliberately does not send the
 * block tree, because a status poll would then carry the whole project on every tick. Nothing in
 * this client needs the artifact — a stage that has one is a stage that will not be paid for
 * again, which is exactly what `hasArtifact` says.
 */
export interface PipelineStageStatus {
  stage: string
  part: number
  status: 'pending' | 'running' | 'done' | 'failed' | 'refused' | 'cancelled'
  attempts: number
  durationMs?: number
  errorCode?: string
  hasArtifact: boolean
}

export interface PipelineBudgetStatus {
  used: number
  /**
   * Headroom the runner keeps for paid stages not yet finished.
   *
   * Reported by the server rather than derived here: the paid-stage list belongs to the
   * pipeline, and a client that recomputed it would disagree with the runner the first time a
   * stage was added. Optional so an orchestrator built before the field existed still parses —
   * a missing reserve reads as zero, which is the safe direction (it never hides a remaining
   * call the user actually has).
   */
  reserved?: number
  cap: number
  remaining: number
}

/**
 * The statuses a **run** can hold.
 *
 * Mirrors the database CHECK constraint in `migrations/0003_pipeline.sql` and `RunStatus` in the
 * orchestrator's repository, and deliberately omits `cancelled`: a stage can be cancelled, a run
 * cannot. `cancelRun` pauses the run and cancels its in-flight *steps*, so a repeated cancel is
 * idempotent instead of needing a second run state. Listing `cancelled` here made this client
 * accept a value the server never sends — the kind of extra tolerance that hides a real contract
 * drift behind a passing test.
 */
export type PipelineRunState = 'running' | 'paused' | 'done' | 'failed' | 'superseded'

export interface PipelineRunStatus {
  runId: string
  projectId: string
  kind: 'interview' | 'generation'
  status: PipelineRunState
  budget: PipelineBudgetStatus
  stages: PipelineStageStatus[]
  counts: Record<'done' | 'failed' | 'cancelled' | 'pending' | 'running', number>
}

export interface PipelineStatus {
  active: PipelineRunStatus | null
  /** The interview run specifically, when one exists. */
  interview: PipelineRunStatus | null
  /** The generation run specifically, when one exists. */
  generation: PipelineRunStatus | null
  history: Array<{
    runId: string
    kind: 'interview' | 'generation'
    status: PipelineRunStatus['status']
    createdAt: string
    budgetUsed: number
    budgetCap: number
  }>
}

/**
 * Derived from the type above so the parser and the interface cannot disagree.
 *
 * They did disagree: this list carried `cancelled` while the run type did not, which meant a
 * response the client could not type was still accepted at runtime. `satisfies` keeps the two
 * tied to one source without widening either.
 */
const RUN_STATUSES = [
  'running', 'paused', 'done', 'failed', 'superseded',
] as const satisfies readonly PipelineRunState[]

/**
 * Stage statuses, a separate set: a stage *can* be `cancelled`, and `refused` is a stage-level
 * outcome with no run-level equivalent.
 */
const STAGE_STATUSES: readonly string[] = [
  'pending', 'running', 'done', 'failed', 'refused', 'cancelled',
]

function isFiniteNumber(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value)
}

/**
 * Read one run, or throw something the caller can act on.
 *
 * Validated rather than cast for the same reason every other payload in this module is: a status
 * response is read after a refresh, when nothing else is on screen, so a malformed field would
 * crash the one view that exists to tell the user their work survived. A stage status this build
 * does not recognise is *not* rejected — it is the forward-compatibility case, and a newer
 * deployment adding a status should not blank the panel on an older client.
 */
function isRunState(value: string): value is PipelineRunState {
  return (RUN_STATUSES as readonly string[]).includes(value)
}

function asRunStatus(candidate: unknown): PipelineRunStatus | null {
  if (candidate === null || candidate === undefined) return null
  const run = candidate as Partial<PipelineRunStatus>

  if (
    typeof run.runId !== 'string' ||
    typeof run.projectId !== 'string' ||
    (run.kind !== 'interview' && run.kind !== 'generation') ||
    typeof run.status !== 'string' ||
    !isRunState(run.status)
  ) {
    throw new NetworkError('Server membalas status pipeline dengan format tak dikenal.')
  }

  const budget = run.budget as Partial<PipelineBudgetStatus> | undefined
  if (
    budget === undefined ||
    !isFiniteNumber(budget.used) ||
    !isFiniteNumber(budget.cap) ||
    !isFiniteNumber(budget.remaining)
  ) {
    throw new NetworkError('Server membalas anggaran pipeline dengan format tak dikenal.')
  }

  const stages = Array.isArray(run.stages) ? run.stages : []
  const counts = run.counts ?? { done: 0, failed: 0, cancelled: 0, pending: 0, running: 0 }

  return {
    runId: run.runId,
    projectId: run.projectId,
    kind: run.kind,
    status: run.status,
    budget: {
      used: budget.used,
      ...(isFiniteNumber(budget.reserved) ? { reserved: budget.reserved } : {}),
      cap: budget.cap,
      remaining: budget.remaining,
    },
    stages: stages
      .filter((s): s is PipelineStageStatus => {
        const stage = s as Partial<PipelineStageStatus>
        return (
          typeof stage.stage === 'string' &&
          isFiniteNumber(stage.part) &&
          typeof stage.status === 'string' &&
          STAGE_STATUSES.includes(stage.status)
        )
      })
      .map((s) => ({
        stage: s.stage,
        part: s.part,
        status: s.status,
        attempts: isFiniteNumber(s.attempts) ? s.attempts : 0,
        ...(isFiniteNumber(s.durationMs) ? { durationMs: s.durationMs } : {}),
        ...(typeof s.errorCode === 'string' ? { errorCode: s.errorCode } : {}),
        hasArtifact: s.hasArtifact === true,
      })),
    counts: {
      done: counts.done ?? 0,
      failed: counts.failed ?? 0,
      cancelled: counts.cancelled ?? 0,
      pending: counts.pending ?? 0,
      running: counts.running ?? 0,
    },
  }
}

/**
 * The pipeline's status for a project. **Free**: the server reads rows and calls no provider.
 *
 * This is the call that makes a reload recoverable. Everything the editor needs to decide
 * "where was this run, and can it continue?" is here: which stages finished, whether one
 * failed, and how much budget is spent versus reserved. Without it a refreshed editor has only
 * the last transcript it managed to store, and cannot tell a brief that was never requested
 * from one whose finalisation is three stages done and one failure away.
 *
 * Errors are deliberately not fatal to the caller. The store treats a failed status read as
 * "unknown" and leaves the panel as it was, because this endpoint being down must not discard a
 * perfectly good local transcript.
 */
export async function fetchPipelineStatus(
  projectId: string,
  options: { kind?: 'interview' | 'generation'; history?: number; signal?: AbortSignal } = {},
): Promise<PipelineStatus> {
  const query = new URLSearchParams()
  if (options.kind !== undefined) query.set('kind', options.kind)
  if (options.history !== undefined) query.set('history', String(options.history))
  const suffix = query.size > 0 ? `?${query.toString()}` : ''

  const data = await request<Partial<PipelineStatus>>(
    'GET',
    `/api/v1/projects/${encodeURIComponent(projectId)}/pipeline${suffix}`,
    undefined,
    options.signal,
  )

  const history = Array.isArray(data.history) ? data.history : []

  return {
    active: asRunStatus(data.active),
    interview: asRunStatus(data.interview),
    generation: asRunStatus(data.generation),
    history: history.filter((row) => typeof (row as { runId?: unknown }).runId === 'string'),
  }
}

/** Load one project with its revision history. */
export async function getProject(id: string, signal?: AbortSignal): Promise<ParsedProject> {
  const data = await request<{ project: unknown }>(
    'GET',
    `/api/v1/projects/${encodeURIComponent(id)}`,
    undefined,
    signal,
  )
  return asProject(data.project)
}

/**
 * Create a project. Used after generation, where the id is already final.
 *
 * Not an upsert: a second `POST` for the same id must fail loudly rather than silently
 * overwrite, because generating twice should produce two projects, not one project that
 * quietly replaced the other.
 */
export async function createProject(
  project: ParsedProject,
  signal?: AbortSignal,
): Promise<ParsedProject> {
  const data = await post<{ project: unknown }>('/api/v1/projects', project, signal)
  return asProject(data.project)
}

/**
 * Save a project's current tree, creating the row if it does not exist.
 *
 * Used by every path that mutates a project the user already has: a free inspector edit, a
 * revision, a status change.
 *
 * The revision is sent **explicitly** as `baseRevision`, taken from the `revision` stamp the
 * server put on the project when this client last read it. It used to be implicit — the server
 * fell back to the body's own `revision` field — but relying on that meant the guarantee lived
 * in a field the client could so easily lose (a spread that drops it, a project rebuilt from
 * parts) that a lost update would become an unguarded write with no error at all. Naming it
 * here makes the assertion the caller's explicit act.
 *
 * A project with no stamp is one this client built itself (a seed, a first save), and it is
 * sent unguarded: there is no earlier copy whose update could have been lost.
 */
export async function upsertProject(
  project: ParsedProject,
  signal?: AbortSignal,
): Promise<ParsedProject> {
  const { revision, ...document } = project
  const body = revision === undefined ? document : { ...document, baseRevision: revision }

  const data = await request<{ project: unknown }>(
    'PUT',
    `/api/v1/projects/${encodeURIComponent(project.id)}`,
    body,
    signal,
  )
  return asProject(data.project)
}

/**
 * Save only the interview transcript, leaving everything else in the row alone.
 *
 * The distinction from `upsertProject` is not stylistic. A `PUT` writes the whole document the
 * editor holds, so an interview saved from a tab that has been open across a generation would
 * write its own pre-generation `screens` back over the generated ones. `PATCH` merges server-side
 * — the stored row is spread first and only `interview` replaced — so a generation that landed
 * while the user was in the interview view survives their save.
 *
 * `baseRevision` is sent explicitly from the stamp, exactly as `upsertProject` does; the server
 * also accepts a PATCH with none, asserting the revision it reads, so a client that has no stamp
 * is still protected against a write racing its own request.
 */
export async function patchInterview(
  projectId: string,
  interview: unknown,
  revision: number | undefined,
  signal?: AbortSignal,
): Promise<ParsedProject> {
  const body = revision === undefined ? interview : { ...(interview as object), baseRevision: revision }

  const data = await request<{ project: unknown }>(
    'PATCH',
    `/api/v1/projects/${encodeURIComponent(projectId)}/interview`,
    body,
    signal,
  )
  return asProject(data.project)
}

/**
 * Delete a project and its revision history.
 *
 * The one call whose success has no payload: the orchestrator answers `204 No Content`, so
 * there is nothing to parse and nothing to validate — a 2xx *is* the result. A `4xx`/`5xx`
 * still carries the usual error envelope and is forwarded as an `ApiError`, which is why this
 * reads one on failure but not on success.
 *
 * The server treats "no such project" as success, so this resolves for a project someone else
 * already removed. That is deliberate: the caller's goal is for it to be gone, and it is.
 */
export async function deleteProject(id: string, signal?: AbortSignal): Promise<void> {
  let response: Response
  try {
    response = await fetch(
      `${BASE}/api/v1/projects/${encodeURIComponent(id)}`,
      initFor('DELETE', undefined, signal),
    )
  } catch (cause) {
    if (cause instanceof DOMException && cause.name === 'AbortError') throw cause
    throw networkFailure()
  }

  if (response.ok) return

  // Not `readEnvelope`: it throws on `data: null`, and a delete's failure body is shaped like
  // any other error, so only the `error` half is read here.
  let envelope: Envelope<null>
  try {
    envelope = (await response.json()) as Envelope<null>
  } catch {
    throw new NetworkError(`Server membalas dengan format tak dikenal (HTTP ${response.status}).`)
  }

  throw new ApiError(
    envelope.error?.code ?? 'DELETE_FAILED',
    envelope.error?.message ?? `Proyek tidak dapat dihapus (HTTP ${response.status}).`,
    response.status,
    envelope.error?.details,
  )
}
