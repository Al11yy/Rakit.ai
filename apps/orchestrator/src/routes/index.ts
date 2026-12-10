import { Hono } from 'hono'
import { createMiddleware } from 'hono/factory'
import { z } from 'zod'
import {
  INTERVIEW_LIMITS,
  checkInterviewInput,
  interviewBriefSchema,
  interviewTranscriptSchema,
  interviewTurnSchema,
  projectSchema,
  type InterviewInputProblem,
  type ParsedProject,
  type InterviewTurn,
} from '@rakit/schema'
import type { LlmClient } from '../llm/client'
import { LlmError, LlmTimeoutError } from '../llm/errors'
import { generateProject, reviseProject } from '../services/generation'
import {
  advanceGenerationStage,
  startGenerationStages,
  type GenerationStageOutcome,
} from '../services/generation-stages'
import {
  advanceFinalization,
  runQuestionRound,
  PIPELINE_HARD_DEADLINE_MS,
} from '../pipeline/interview-runner'
import type {
  FinalizeStepResult,
  RunnerStatusView,
} from '../pipeline/interview-runner'
import { projectId } from '../ids'
import {
  ApiErrorException,
  badRequest,
  conflict,
  databaseUnavailable,
  featureDisabled,
  unprocessableEntity,
} from '../errors'
import { checkToken } from '../auth'
import { isGenerateEnabled } from '../config'
import { logger } from '../logger'
import { pipelineStatus } from '../pipeline/status'
import {
  createProject,
  deleteProject,
  getProject,
  getProjectWithRevision,
  listProjects,
  upsertProject,
} from '../repositories/projects'
import { getActiveRun } from '../repositories/pipeline'
import type { Env } from '../config'
import type { AppEnv } from '../app'

/**
 * The D1 binding, or a 503 that names it.
 *
 * Checked at the edge of every persistence route rather than assumed. A `c.env.DB` that
 * silently became `undefined` because a `wrangler.toml` binding was removed would otherwise
 * throw a `TypeError` on the first `.prepare`, which `toApiError` flattens into a generic
 * 500 and hides the actual cause — a missing binding — from whoever has to fix it.
 */
function requireDb(env: Env | undefined): D1Database {
  const db = env?.DB
  if (db === undefined) {
    throw databaseUnavailable(
      'Database D1 belum terhubung. Tambahkan binding DB pada wrangler.toml, lalu deploy ulang.',
    )
  }
  return db
}

/**
 * Request bodies.
 *
 * `z.object` strips unknown keys, so `{"prompt": "...", "model": "gpt-4"}` loses `model`
 * and the server's configured model is used. Model selection is not a client decision:
 * letting a caller name the model is letting a caller choose what it costs us.
 *
 * Length bounds are deliberately NOT enforced here. A `.min()`/`.max()` on this schema would
 * reject an over-length prompt with a generic `INVALID_REQUEST` before `checkPrompt` ever
 * runs, turning the specific `PROMPT_TOO_SHORT`/`PROMPT_TOO_LONG` codes — the ones a client
 * can act on — into dead code. Only the type is checked here; the service owns the bounds,
 * applied to the trimmed value, so the two checks cannot disagree.
 *
 * The generate body additionally accepts three **optional** fields for the PRD → schema bridge
 * (M-10). A request carrying none of them behaves exactly as it did before, which is what keeps
 * the plain-prompt path working and every existing caller valid.
 *
 * - `brief` — the finished interview. When present the provider is driven by a deterministic
 *   serialization of the PRD rather than by `prompt` alone (`buildBriefGenerationMessage`).
 * - `projectId` — the row this generation belongs to. Supplied so a PRD-driven generation lands
 *   on the project that *holds* the brief instead of minting a second project beside it. Absent,
 *   the server generates a fresh id exactly as before.
 * - `interview` — the transcript, carried through so a generation cannot erase an interview the
 *   user has not finished revising. Same reasoning as M-9 for revisions: `assembleProject` builds
 *   from the model's envelope, which carries neither field, so anything not threaded here is
 *   dropped by a write that was never asked to drop it.
 */
const generateRequestSchema = z.object({
  prompt: z.string(),
  projectId: z.string().optional(),
  brief: interviewBriefSchema.optional(),
  interview: interviewTranscriptSchema.optional(),
})

const reviseRequestSchema = z.object({
  project: projectSchema,
  instruction: z.string(),
})

/**
 * The interview body.
 *
 * Lengths are deliberately **not** bounded for `idea` or the answers. A `.min()`/`.max()` here
 * would reject an over-length idea with a generic `INVALID_REQUEST` before `checkInterviewInput`
 * ever runs, turning the specific `IDEA_TOO_SHORT` / `TRANSCRIPT_TOO_LARGE` codes — the ones a
 * client can act on — into dead code. Same reasoning as `generateRequestSchema`; the service owns
 * the bounds, applied to the trimmed value, so the two checks cannot disagree.
 *
 * `revisions` *is* bounded, for a different reason: it feeds the budget arithmetic, so an absurd
 * number must fail as a malformed request rather than inflate `spent`. Note this is a soft field —
 * a client that understates it gets extra calls, which `what.md` §5 accepts because the budget
 * bounds a transcript, not a user.
 *
 * `brief` and `instruction` are bounded because they enlarge the request body rather than the
 * transcript: the caps mirror `maxBriefProjectionChars` and `maxInstructionChars` so a revision
 * cannot push the body towards the 32 kB middleware ceiling.
 */
const interviewRequestSchema = z.object({
  idea: z.string(),
  /**
   * The project row this transcript belongs to.
   *
   * Optional so an older editor that never sent it keeps working: a request without one gets a
   * project created for it. Present is the normal case, and it is what ties the pipeline run —
   * the budget, the steps, the lease — to the row the user is looking at.
   */
  projectId: z.string().min(1).max(64).optional(),
  turns: z.array(interviewTurnSchema).optional().default([]),
  finalize: z.boolean().optional().default(false),
  revisions: z
    .number()
    .int()
    .min(0)
    .max(INTERVIEW_LIMITS.maxRevisions)
    .optional()
    .default(0),
  /**
   * Paid calls this transcript already made that produced no turn.
   *
   * Bounded by the total budget, like a count that can never exceed what it counts. Soft in the
   * same way `revisions` is — a client that understates it buys itself extra calls — because this
   * bounds one transcript, not one user, and the client is the only party that knows a call was
   * charged. Without the field the counter described only successes, which is how two 504
   * finalisations in a row were both sent while `spent` stood still at 4.
   */
  failedCalls: z
    .number()
    .int()
    .min(0)
    .max(INTERVIEW_LIMITS.maxProviderCalls)
    .optional()
    .default(0),
  brief: z.string().max(INTERVIEW_LIMITS.maxBriefProjectionChars).optional(),
  instruction: z.string().max(INTERVIEW_LIMITS.maxInstructionChars).optional(),
})

/**
 * A body that failed to parse is reported as INVALID_REQUEST rather than allowed to throw.
 *
 * Under Express a malformed body surfaced as a middleware error; Hono's `c.req.json()` simply
 * rejects. Catching it here keeps the promise the envelope makes — every failure has a `code`
 * a client can branch on — instead of letting a SyntaxError become an opaque 500.
 */
async function readJson(c: {
  req: { json: () => Promise<unknown> }
}): Promise<unknown> {
  try {
    return await c.req.json()
  } catch {
    throw badRequest('INVALID_REQUEST', 'Isi permintaan tidak valid.')
  }
}

function parseBody<T>(schema: z.ZodType<T>, raw: unknown, field: string): T {
  const result = schema.safeParse(raw)

  if (!result.success) {
    throw badRequest(`INVALID_REQUEST`, `Field "${field}" tidak valid.`, {
      issues: result.error.issues.map((i) => ({
        path: i.path.join('.') || '(root)',
        message: i.message,
      })),
    })
  }

  return result.data
}

/** The body of a project write as it arrives: a project, plus the guards layered on top. */
interface ProjectWriteBody {
  baseRevision?: unknown
  /** The stamp this server put on the project when the client last read it. */
  revision?: unknown
}

/**
 * The revision a write asserts, or absent when the client stated none.
 *
 * Two sources, in order of authority:
 *
 *  1. `baseRevision` — the explicit form. A malformed value is refused rather than ignored:
 *     silently treating `baseRevision: "3"` as "no guard" would turn a client's attempt at
 *     protection into an unguarded overwrite.
 *  2. `revision` — the stamp the server put on the project when the client last read it. The
 *     editor saves the *whole* project object, so a client that never learned about
 *     `baseRevision` still echoes this back, and that echo is enough to detect a lost update.
 *     Without this fallback every existing client would stay unguarded until it was updated —
 *     which is the two-tab data loss this stage exists to close.
 *
 * A project the client built itself (a seed, a first save) carries no stamp, and its write is
 * unguarded: there is no earlier copy to have lost an update to.
 */
function readBaseRevision(raw: unknown): number | undefined {
  if (typeof raw !== 'object' || raw === null) return undefined
  const value = (raw as ProjectWriteBody).baseRevision

  if (value === undefined || value === null) {
    const stamped = (raw as ProjectWriteBody).revision
    return typeof stamped === 'number' ? stamped : undefined
  }
  if (typeof value !== 'number' || !Number.isInteger(value) || value < 0) {
    throw badRequest(
      'INVALID_REQUEST',
      'Field "baseRevision" harus berupa bilangan bulat positif atau nol.',
      { field: 'baseRevision' },
    )
  }
  return value
}

/**
 * Refuse a write that changes `tables` or `screens` while a generation run is active.
 *
 * **Only called when the client sent a `baseRevision`.** That is deliberate, and it is the
 * compatibility rule: the generation guard is a behaviour change for every client that edits
 * during a run, and it must not arrive as a surprise refusal for one that never opted in. A
 * PUT without `baseRevision` behaves exactly as it did before this stage.
 */
async function assertGenerationIdleForContentChange(
  db: D1Database,
  id: string,
  incoming: ParsedProject,
): Promise<void> {
  const run = await getActiveRun(db, id, 'generation')
  if (run === undefined) return

  const stored = await getProject(db, id)
  const changesContent =
    JSON.stringify(incoming.tables) !== JSON.stringify(stored.tables) ||
    JSON.stringify(incoming.screens) !== JSON.stringify(stored.screens)

  if (!changesContent) return

  throw conflict(
    'GENERATION_IN_PROGRESS',
    'Generasi masih berjalan. Layar dan tabel tidak dapat diubah sampai selesai atau dibatalkan.',
    { runId: run.id, runStatus: run.status },
  )
}

/**
 * An AbortController that also fires on a deadline.
 *
 * Q-2 requires that *no* code path awaits the provider without an active AbortController
 * timeout. Leaving that to the adapter is not enough: the adapter's timer is its own
 * implementation detail, so any client that does not enforce one — a fake, or a future
 * adapter someone writes in a hurry — hangs the request until the socket dies. The deadline
 * belongs to the caller that owns the controller, which is here.
 *
 * The adapter keeps its own per-attempt timeout for retries; this is the outer bound that
 * spans the whole request, including backoff.
 *
 * `unref` is gone. It existed so a pending deadline would not hold a Node process open at
 * shutdown; Workers have no process to hold open, and `unref` does not exist there. The
 * optional call was a silent no-op on the Worker — deleting it removes a line that told a
 * reader something untrue about the runtime.
 */
/**
 * The deadline an interview request gets, from configuration and the pipeline's own ceiling.
 *
 * A named function rather than an inline `Math.min` at two call sites, because the rule is the
 * one thing both routes must agree on and it is easier to test here than by waiting out a real
 * deadline. Configuration may **shorten** it — an operator asking for 30 s gets 30 s — but never
 * lengthen it: 60 s and 150 s were sized for the old single-call design that asked for a whole
 * PRD at once, and honouring them now would reintroduce exactly the request the staged runner
 * exists to remove.
 *
 * Exported for that test; it has no other caller.
 */
export function interviewDeadlineMs(configuredMs: number): number {
  return Math.min(configuredMs, PIPELINE_HARD_DEADLINE_MS)
}

function abortAfter(ms: number): {
  signal: AbortSignal
  abort: () => void
  dispose: () => void
} {
  const controller = new AbortController()
  const timer = setTimeout(() => {
    controller.abort(new LlmTimeoutError(ms))
  }, ms)
  return {
    signal: controller.signal,
    abort: () => controller.abort(),
    dispose: () => clearTimeout(timer),
  }
}

/**
 * The default deadline, matching `LLM_TIMEOUT_MS`'s fallback in `loadLlmConfig()`. Read as a
 * constant rather than by calling `loadLlmConfig()`, which would demand the API key and base
 * URL just to import this module — the tests import it with no environment at all.
 */
const DEFAULT_TIMEOUT_MS = 60_000

/**
 * The name shown in `FEATURE_DISABLED`'s message, derived from the concrete request path.
 *
 * The old gate used `path.split('/').pop()`, which named the URL's last segment rather than the
 * feature: a refused staged call told the user `Fitur "stages" sedang tidak diaktifkan`, and the
 * interview walk said the same thing. This maps to the two things a user actually recognises —
 * "interview" and "generate" — so the message says which capability is off.
 *
 * Ordered most-specific first: every staged path ends in `/stages`, so the `/interview/` and
 * `/generate/` checks have to come before any generic reading of the last segment.
 */
function featureNameFor(path: string): 'interview' | 'generate' {
  return /\/interview(\/|$)/.test(path) ? 'interview' : 'generate'
}

/**
 * Run a provider call under the deadline, converting our own timeout into a 504.
 *
 * The adapter raises `LlmTimeoutError` for its per-attempt deadline, but a client that does
 * not enforce its own timeout surfaces a bare `AbortError` when *this* deadline fires — and a
 * bare AbortError maps to a generic 500, reporting a slow provider as a bug in this process.
 * Translating here means the bound holds for any `LlmClient`, not only the one adapter that
 * happens to be careful.
 */
async function underDeadline<T>(
  deadline: AbortSignal,
  run: () => Promise<T>,
  timeoutMs: number,
): Promise<T> {
  try {
    return await run()
  } catch (error) {
    if (deadline.aborted) {
      /**
       * Attributed to `'route'` only when nothing more specific is known.
       *
       * An `LlmError` here was raised by the adapter and already knows which of its own timers
       * fired — rethrowing it unchanged is what preserves `layer: 'client'` rather than
       * relabelling a provider timeout as a route one. A bare `AbortError` is the case this
       * wrapper exists for: the adapter never classified it, so this deadline is the only
       * timer that could have produced it.
       */
      throw error instanceof LlmError ? error : new LlmTimeoutError(timeoutMs, 'route')
    }
    throw error
  }
}

/**
 * The `/api/v1` surface.
 *
 * `client` is injected so tests can drive the routes without a provider. `env` is read at
 * request time rather than captured, because on a Worker the API key is a secret binding that
 * is not available at module scope.
 */
export function createRouter(
  client: LlmClient,
  timeoutMs: number = DEFAULT_TIMEOUT_MS,
  /**
   * Accepted and deliberately ignored for the interview path.
   *
   * Kept in the signature because `/generate` and `/revise` still use their own ceilings and a
   * deployment passes it. The interview no longer reads it: a staged call is bounded by
   * `PIPELINE_HARD_DEADLINE_MS` at the route and `PIPELINE_CALL_TIMEOUT_MS` at the adapter, and
   * honouring a configured 150 s here would let configuration outlive the pipeline deadline the
   * whole design rests on.
   */
  timeoutMsFinalize: number = timeoutMs,
  /**
   * Output ceilings, taken from configuration rather than repeated as literals.
   *
   * Both default to the values the service already used, so a caller that omits them — every
   * route test does — behaves exactly as before. They are threaded through rather than imported
   * because the Worker reads configuration from `c.env`, and a service that imported `config`
   * directly would be reading a different source than the one the deployment set.
   */
  maxTokensGenerate?: number,
  maxTokensRevise?: number,
): Hono<AppEnv> {
  const router = new Hono<AppEnv>()

  router.get('/health', (c) => {
    /**
     * Reports whether the key is present, never what it is, and does not call the provider.
     * A health check that spends tokens is a health check that gets disabled.
     *
     * Read from `c.env`, not `process.env`: on the Worker the key is a secret binding.
     */
    return c.json({
      data: { status: 'ok', llmConfigured: Boolean(c.env?.LLM_KITA_API_KEY) },
      error: null,
    })
  })

  /**
   * The gate, applied to everything registered after it.
   *
   * `/health` is registered *above* this line on purpose: it reports only whether a key exists,
   * spends nothing, and needs to stay reachable so an operator can tell "the Worker is down"
   * from "my token is wrong" without holding the token. Everything below it — the project
   * routes and both provider routes — requires the token when one is configured.
   *
   * Registered before the routes rather than inside each handler: a check that lives in each
   * handler is a check a new route can silently omit, and the omission would look exactly like
   * a working endpoint.
   */
  router.use('*', async (c, next) => {
    const rejection = checkToken(c.req.raw, c.env)
    if (rejection !== null) throw rejection
    await next()
  })

  /**
   * The generate/revise switch, attached to each route by its registered pattern.
   *
   * Placed on the routes rather than around them so `/projects` is unaffected — persistence is
   * free and stays available while generation is off. The refusal happens before any provider
   * call, which is the whole point: a disabled deployment must not spend a token's worth of quota
   * on a request it is going to refuse.
   *
   * **Why this is not one `use('*')` middleware with a string test.** That is what it used to be,
   * and it leaked. The test matched the *concrete* URL by suffix — `path.endsWith('/interview')` —
   * and the staged interview route's suffix is `/stages`, not `/interview`, so
   * `POST /projects/p-1/interview/stages` walked straight past the gate and reached
   * `advanceFinalization`, which spends quota. A suffix test cannot see the difference between
   * `/projects/:id/interview/stages` and `/projects/:id/generate/stages` without enumerating
   * every path shape again, and each new paid route is one more chance to forget. `c.req.routePath`
   * is no help either: inside `use('*')` it reports `/*`, the middleware's own pattern, not the
   * handler's (verified against Hono 4.13.19).
   *
   * So the list below is matched against the pattern the route is *registered* under, one entry
   * per route, and applied with `router.use(pattern, ...)`. Matching is exact on the pattern, so
   * there is no suffix rule left to get wrong, and it does not depend on where this router is
   * mounted.
   *
   * **Adding a paid route means adding a line here.** That obligation is visible in one place
   * rather than spread across `if` clauses, and `feature-flag.test.ts` fails if a registered
   * route that reaches the provider is missing from this list — see the completeness test there.
   */
  const requireGeneration = createMiddleware<AppEnv>(async (c, next) => {
    if (!isGenerateEnabled(c.env)) {
      logger.warn('feature.disabled', { path: c.req.path })
      throw featureDisabled(featureNameFor(c.req.path))
    }
    await next()
  })

  /**
   * `POST /projects/:id/interview/stages` — the finalisation walk. Gated although its suffix is
   * `/stages`: it calls `advanceFinalization`, which is the most expensive single call the
   * product makes (a whole PRD plus a Mermaid diagram).
   */
  router.use('/projects/:id/interview/stages', requireGeneration)
  /** `POST /generate/stages` and `POST /projects/:id/generate/stages` — the generation walk. */
  router.use('/generate/stages', requireGeneration)
  router.use('/projects/:id/generate/stages', requireGeneration)
  /** The two original provider routes. */
  router.use('/generate', requireGeneration)
  router.use('/revise', requireGeneration)
  router.use('/interview', requireGeneration)

  /**
   * `GET /projects/:id/generate` and `GET /projects/:id/pipeline` are deliberately **not** gated:
   * they read tables and return what is already there. Gating them would mean a deployment with
   * generation off could not report a run that had already been paid for, and the owner of that
   * run would have no way to see what they bought. The gate exists to stop *spending*, and these
   * spend nothing.
   *
   * The `router.use(pattern)` form above applies to every method on that pattern, so the two GET
   * routes stay reachable precisely because no `use` line names them.
   */

  router.post('/generate', async (c) => {
    const body = parseBody(generateRequestSchema, await readJson(c), 'prompt')

    /**
     * Two ways this call ends early: the deadline, and the client hanging up. Hono exposes
     * the request signal, so a disconnect aborts the provider call instead of leaving it to
     * spend tokens for a response nobody will read.
     */
    const { signal, abort, dispose } = abortAfter(timeoutMs)
    c.req.raw.signal.addEventListener('abort', () => abort())

    try {
      const outcome = await underDeadline(
        signal,
        () =>
          generateProject(client, body.prompt, signal, {
            projectId: body.projectId,
            brief: body.brief,
            interview: body.interview,
            maxTokens: maxTokensGenerate,
          }),
        timeoutMs,
      )
      return c.json({ data: outcome, error: null })
    } finally {
      dispose()
    }
  })

  /**
   * Persistence. Three verbs on the same resource, each with one job.
   *
   * `GET` lists, `POST` creates, `PUT /:id` updates. `PUT` upserts rather than 404-ing on a
   * missing row: a project can come from the editor's seed data, which was never saved, and
   * the first edit of it must create the row. `PATCH` would be the more precise verb for a
   * partial update, but the client always sends the whole tree — the server has no sight of
   * what changed inside it — so an upsert of the whole document is what the data actually is.
   */
  router.get('/projects', async (c) => {
    const db = requireDb(c.env)

    const limit = Number.parseInt(c.req.query('limit') ?? '', 10)
    const offset = Number.parseInt(c.req.query('offset') ?? '', 10)

    const projects = await listProjects(db, {
      limit: Number.isFinite(limit) ? limit : undefined,
      offset: Number.isFinite(offset) ? offset : undefined,
    })

    return c.json({ data: projects, error: null })
  })

  router.get('/projects/:id', async (c) => {
    const db = requireDb(c.env)
    const project = await getProject(db, c.req.param('id'))
    return c.json({ data: { project }, error: null })
  })

  /**
   * Pipeline status.
   *
   * Registered **above** the `/generate`-gate middleware, unlike the provider routes. The gate
   * exists to stop a disabled deployment spending quota; this route reads two tables and returns
   * what is already there. Putting it behind the gate would mean a deployment with generation off
   * could not report the results of a run that had already been paid for — and the owner of that
   * run would have no way to see what they bought.
   *
   * It stays *below* the token middleware, which is registered before everything: the status of a
   * project is not public just because it is free.
   *
   * `null` for `active` is a normal answer for a project that has never run, not a 404. A 404
   * would make the client unable to distinguish "no pipeline yet" from "no such project", and
   * those need different UI.
   */
  router.get('/projects/:id/pipeline', async (c) => {
    const db = requireDb(c.env)

    const kind = c.req.query('kind')
    if (kind !== undefined && kind !== 'interview' && kind !== 'generation') {
      throw badRequest('INVALID_REQUEST', 'Field "kind" harus "interview" atau "generation".')
    }

    const limitRaw = Number.parseInt(c.req.query('history') ?? '', 10)

    /**
     * A project that does not exist answers 404 rather than an empty pipeline. Without this
     * check the route would happily report "no runs" for any guessed id, which is a probe that
     * tells a caller which project ids are real — getProject both authorises and distinguishes.
     */
    await getProject(db, c.req.param('id'))

    const status = await pipelineStatus(db, c.req.param('id'), {
      kind: kind === undefined ? undefined : kind,
      historyLimit: Number.isFinite(limitRaw) ? limitRaw : undefined,
    })

    return c.json({ data: status, error: null })
  })

  router.post('/projects', async (c) => {
    const db = requireDb(c.env)

    /**
     * The body *is* the project, not `{ project }`. A wrapper would be a second place for the
     * shape to be stated and a second chance for it to disagree; the editor already holds a
     * project and sends exactly that.
     */
    const body = parseBody(projectSchema, await readJson(c), '(root)')
    const project = await createProject(db, body)

    return c.json({ data: { project }, error: null }, 201)
  })

  /**
   * Save a project — with two protections that are **opt-in by presence**.
   *
   * `baseRevision`, when sent, is the revision the client last read. If the row has moved on,
   * the write is refused with a 409 rather than silently overwriting whatever the other tab
   * saved. Absent means "I have no revision to assert", which is the contract for every caller
   * older than this stage — including the editor's own autosave, which does not send it yet.
   *
   * Not routed here at all: the pipeline writing *its own* generation result. It uses
   * `upsertProject` directly (see `saveGeneratedProject` below), so a user's PUT can never be
   * mistaken for a generation write, and the guards below can never block it.
   *
   * The generation guard refuses a write that would change `tables` or `screens` while a run is
   * `running` or `paused`. It exists because those two fields are what a generation is in the
   * middle of producing: an edit that replaced them mid-run would be overwritten by the next
   * stage, or would overwrite a stage that just finished — the two-tab data loss the
   * `baseRevision` guard catches for a user who sends a revision, and this guard catches for one
   * who does not.
   */
  router.put('/projects/:id', async (c) => {
    const db = requireDb(c.env)
    const raw = await readJson(c)
    const body = parseBody(projectSchema, raw, '(root)')

    /**
     * The path id wins over the body id, and a mismatch is refused rather than resolved.
     *
     * Silently trusting the path would write a project under an id it does not carry, and
     * silently trusting the body would let a request to `/projects/a` modify `b`. Neither is
     * recoverable by the client, so the ambiguity is an error.
     */
    const id = c.req.param('id')
    if (body.id !== id) {
      throw badRequest(
        'ID_MISMATCH',
        `Id pada path (${id}) tidak sama dengan id pada isi permintaan (${body.id}).`,
      )
    }

    const baseRevision = readBaseRevision(raw)

    /**
     * The generation guard runs **unconditionally**, unlike the revision guard.
     *
     * The two protect different things. `baseRevision` is opt-in because it protects a *client*
     * that holds a revision; the generation guard protects the *server's* own output, and a
     * client that omits `baseRevision` is exactly the one most likely to clobber it. Making it
     * opt-in would leave the bug this stage exists to fix open for every client older than it.
     *
     * The pipeline itself never reaches this line — it writes through `upsertProject` directly —
     * so this guard cannot block generation, only a user's write during it.
     */
    await assertGenerationIdleForContentChange(db, id, body)

    const project = await upsertProject(db, body, { expectedRevision: baseRevision })
    return c.json({ data: { project }, error: null })
  })

  /**
   * Patch the interview only.
   *
   * The endpoint exists because a project document is written as one JSON blob, so the editor's
   * save is a whole-document write — and a whole-document write from a tab that is one stage
   * behind is how a finished generation gets erased by an interview that started before it. This
   * route writes *only* the `interview` field, leaving `tables`, `screens`, `brief` and `status`
   * exactly as the row holds them.
   *
   * It is guarded unconditionally: a PATCH that carried a stale document would still only touch
   * one field, but "only one field" is not "no loss" — an interview from a stale tab can still
   * overwrite a newer one. So it reads the row's revision and passes it as `expectedRevision`,
   * refusing with the same `PROJECT_STALE` a guarded PUT would.
   */
  router.patch('/projects/:id/interview', async (c) => {
    const db = requireDb(c.env)
    const id = c.req.param('id')
    const raw = await readJson(c)

    /**
     * A body is required, and it is the transcript itself — not `{ interview }`. Same rule as
     * `POST /projects`: a wrapper would be a second place for the shape to be stated.
     */
    if (typeof raw !== 'object' || raw === null) {
      throw badRequest('INVALID_REQUEST', 'Isi permintaan harus berupa objek transkrip.')
    }

    const interview = parseBody(interviewTranscriptSchema, raw, '(root)')

    const current = await getProjectWithRevision(db, id)
    const baseRevision = readBaseRevision(raw)

    /**
     * A brief rides on this call when the interview produced one, and it is the **second** field
     * the endpoint is allowed to write.
     *
     * It has to be here rather than on a `PUT`: the brief and the transcript are produced by the
     * same finalisation, and sending the brief through `PUT` would drag the whole document —
     * including the `screens` and `tables` the caller last saw — back with it, which is the lost
     * generation this endpoint exists to prevent. Two owned fields, one write.
     *
     * Absent means "leave alone", exactly like every other field: a transcript saved before any
     * brief existed must not erase one that a later stage wrote.
     */
    const brief =
      (raw as Record<string, unknown>).brief === undefined
        ? undefined
        : parseBody(interviewBriefSchema, (raw as Record<string, unknown>).brief, 'brief')

    /**
     * The merge is the whole point: the stored project is spread first, and only the fields this
     * endpoint owns are replaced. `tables`, `screens` and `status` come from the row untouched,
     * so a PATCH cannot lose a generation that landed while the user was in the interview view.
     *
     * The revision guard is passed through so the write is refused if the row moved between the
     * read above and the write below — the read is not the protection; the `WHERE revision = ?`
     * inside `upsertProject` is.
     */
    const patched: ParsedProject = {
      ...current.project,
      interview,
      ...(brief === undefined ? {} : { brief }),
    }

    /**
     * `baseRevision ?? current.revision` — and the fallback is not a hole.
     *
     * When the client states a revision, that is what is asserted. When it states none, the
     * revision *just read* is asserted, which makes the write refuse if the row moves between
     * that read and this statement. The only case where no assertion is possible is a row that
     * does not exist, and `getProjectWithRevision` has already thrown `NOT_FOUND` for that —
     * so a PATCH never inserts a row, which is right: there is no project to patch.
     */
    const project = await upsertProject(db, patched, {
      expectedRevision: baseRevision ?? current.revision,
    })

    return c.json({ data: { project }, error: null })
  })

  router.delete('/projects/:id', async (c) => {
    const db = requireDb(c.env)
    await deleteProject(db, c.req.param('id'))
    return c.body(null, 204)
  })

  router.post('/revise', async (c) => {
    const body = parseBody(reviseRequestSchema, await readJson(c), 'instruction')

    const { signal, abort, dispose } = abortAfter(timeoutMs)
    c.req.raw.signal.addEventListener('abort', () => abort())

    try {
      const outcome = await underDeadline(
        signal,
        () => reviseProject(client, body.project, body.instruction, signal, maxTokensRevise),
        timeoutMs,
      )
      return c.json({ data: outcome, error: null })
    } finally {
      dispose()
    }
  })

  /**
   * One interview turn, served by the staged runner.
   *
   * **This replaced the single-call path.** `runInterviewTurn` — one provider request that
   * returned either questions or a whole PRD — is no longer reachable from this route. The
   * staged runner asks for one small artifact per request, which is what lets a 50 s deadline
   * cover a whole request rather than racing a ~57 s gateway wall on a document-sized answer.
   *
   * The request shape is unchanged, deliberately: `{ idea, turns, finalize, revisions,
   * failedCalls }` is what the editor already sends, and the project row is still where the
   * transcript lives. What changed is what happens underneath.
   *
   * **`finalize: true` no longer produces a PRD.** It returns the first finalisation stage's
   * progress and the client walks `POST /projects/:id/interview/stages` until the brief appears.
   * A single request that tried to do all three stages would hold the connection for ~135 s and
   * put the whole finalisation behind one deadline — the exact failure this design removes.
   *
   * `idea` and `turns` are still validated by the schema above so an oversized or malformed
   * request is refused before anything is written, and the transcript is persisted onto the
   * project row before the provider is called, so a refresh mid-round has something to restore.
   */
  router.post('/interview', async (c) => {
    const body = parseBody(interviewRequestSchema, await readJson(c), 'idea')
    const db = requireDb(c.env)

    /**
     * The transcript bounds, checked before a row is written or a call is reserved.
     *
     * `checkInterviewInput` is the schema package's one answer to "is this a usable interview",
     * and it is reused rather than restated so a bound added there cannot go unenforced here. The
     * ordering is the cost guarantee: a request that will be refused must not have paid for a
     * provider call, and it must not have written a half-transcript onto the project either.
     */
    const verdict = checkInterviewInput({
      idea: body.idea,
      turns: body.turns,
      revisions: body.revisions,
      finalize: body.finalize,
      isRevision: body.brief !== undefined,
      ...(body.brief === undefined ? {} : { brief: body.brief }),
      ...(body.instruction === undefined ? {} : { instruction: body.instruction }),
    })
    if (!verdict.ok) throw interviewInputError(verdict.problem)

    /**
     * Which project this turn belongs to.
     *
     * The runner is project-scoped because the pipeline is: budgets, steps and leases are all
     * keyed by `projectId`. The editor sends the id of the row it is editing. A request without
     * one gets a project created for it, so an older client that never sent the field keeps
     * working rather than receiving a 400 it cannot act on.
     */
    const projectId = body.projectId ?? (await createInterviewProject(db, body.idea))

    /**
     * Persist the transcript before the call.
     *
     * Written first for the reason the old path wrote it after: a round that times out must not
     * cost the user the answers they typed, and the pipeline reads the transcript from this row
     * rather than from the request — `advanceFinalization` has no other source.
     */
    await persistInterviewTranscript(db, projectId, body)

    /** Capped by the pipeline's ceiling, never extended by configuration; see `interviewDeadlineMs`. */
    const deadlineMs = interviewDeadlineMs(timeoutMs)
    const budgetStartedAt = Date.now()

    const { signal, abort, dispose } = abortAfter(deadlineMs)
    c.req.raw.signal.addEventListener('abort', () => abort())

    const runnerDeps = {
      db,
      client,
      projectId,
      requestId: c.get('requestId'),
      signal,
      callTimeoutMs: Math.max(1, deadlineMs - (Date.now() - budgetStartedAt)),
    }

    try {
      const outcome = await underDeadline(
        signal,
        async () => {
          /**
           * A finishing turn advances the finalisation; a question turn asks for questions.
           *
           * Decided from the request, never from the model's answer — the same rule the old
           * route used, and it still has to be known before the call.
           */
          if (body.finalize) {
            return { kind: 'finalizing' as const, stage: await advanceFinalization(runnerDeps) }
          }
          return {
            kind: 'questions' as const,
            round: await runQuestionRound(runnerDeps, {
              idea: body.idea,
              turns: body.turns,
              failedCalls: body.failedCalls,
            }),
          }
        },
        deadlineMs,
      )

      if (outcome.kind === 'finalizing') {
        return c.json({ data: toFinalizeData(outcome.stage, projectId), error: null })
      }

      const round = outcome.round
      return c.json({
        data: {
          /**
           * `mode: 'questions'` keeps the editor's existing branch working. The brief is not
           * produced here any more, so `mode: 'final'` never appears on this route — the
           * client learns the PRD is ready from `GET /projects/:id/interview/stages` or the
           * pipeline status endpoint.
           */
          mode: 'questions' as const,
          /**
           * The row this transcript now belongs to, echoed on **every** question response.
           *
           * This is what makes one session one project. The request may omit `projectId` (an
           * older client, or the very first call of a session), in which case the route mints a
           * project for it — and the client would otherwise have no way to learn the id it was
           * given. Every later round would then omit it again, mint another project, and start
           * the budget from zero. Echoing it closes that loop: the client adopts this id and
           * sends it back, so the transcript, the pipeline run, the steps and the budget all
           * stay on one row.
           */
          projectId,
          questions: round.questions,
          ...(round.understood === undefined ? {} : { understood: round.understood }),
          runId: round.run.id,
          cached: round.cached,
          pipeline: round.status,
          budget: budgetFrom(round.status),
          usage: { inputTokens: 0, outputTokens: 0, durationMs: 0 },
        },
        error: null,
      })
    } finally {
      dispose()
    }
  })

  /**
   * One finalisation stage per request.
   *
   * This is the endpoint the staged design exists for. Each call advances the pipeline by
   * exactly one stage — `prd-core`, `prd-supplement`, `diagram`, `assemble` — and only the first
   * three cost a provider call. The client calls it in a loop; a stage that is already stored is
   * skipped for free, which is what makes a refresh mid-finalisation resumable without paying
   * twice.
   *
   * `retry: true` is the **only** way a failed stage is attempted again. Without it a stage that
   * has already been tried stops here with 409 `PIPELINE_STAGE_FAILED` and a priced `details`,
   * so a retry is always a decision the user made with the cost in front of them.
   *
   * `GET /projects/:id/pipeline` reports the same run, so the client can render real progress
   * while this endpoint is in flight rather than narrating stages with a timer.
   */
  router.post('/projects/:id/interview/stages', async (c) => {
    const db = requireDb(c.env)
    const projectId = c.req.param('id')

    /**
     * `getProject` both authorises and distinguishes: without it, a guessed id would start a
     * pipeline for a project that does not exist and the runner would create rows under it.
     */
    await getProject(db, projectId)

    const raw = await readJson(c).catch(() => ({}))
    const retry =
      typeof raw === 'object' && raw !== null && (raw as { retry?: unknown }).retry === true

    /** Clamped for the same reason the question route is; see `interviewDeadlineMs`. */
    const deadlineMs = interviewDeadlineMs(timeoutMsFinalize)
    const budgetStartedAt = Date.now()

    const { signal, abort, dispose } = abortAfter(deadlineMs)
    c.req.raw.signal.addEventListener('abort', () => abort())

    try {
      const step = await underDeadline(
        signal,
        () =>
          advanceFinalization(
            {
              db,
              client,
              projectId,
              requestId: c.get('requestId'),
              signal,
              callTimeoutMs: Math.max(1, deadlineMs - (Date.now() - budgetStartedAt)),
            },
            { retry },
          ),
        deadlineMs,
      )

      /**
       * A stage that failed is an error, not a 200 with `outcome: 'failed'`.
       *
       * The runner reports what happened; the route decides what it *means* to a client. Those
       * are different questions, and answering the second with a 200 is how the old path let a
       * timed-out finalisation look like success in the editor while the budget quietly advanced.
       *
       * The stage is left `failed` with its `attempts` and `errorCode` on the row, so the next
       * call with `retry: true` resumes from it. `charged: true` because the reservation was
       * taken before the request — the call happened, whatever it produced.
       */
      if (step.outcome !== 'ok' && step.outcome !== 'cached') {
        throw stageFailure(step)
      }

      return c.json({ data: toFinalizeData(step, projectId), error: null })
    } finally {
      dispose()
    }
  })

  /**
   * Start a staged generation: one paid call, one stage.
   *
   * Two entry paths through one handler, told apart by whether the body carries a `brief`:
   *
   *   - a **plain prompt** starts at `generate.plan`, and the server mints a project id because a
   *     prompt genuinely creates something new — the same rule `interviewTurn` follows;
   *   - a **stored brief** starts at `generate.tables`, because the brief *is* the plan a human
   *     already approved, and re-deriving one would be paying to overwrite their decision. The
   *     caller names the project the brief lives on, so the schema lands on the row holding it.
   *
   * The response is a `stage` outcome carrying the `projectId` every later call addresses. The
   * client walks `POST /projects/:id/generate/stages` until `mode: 'final'`.
   */
  router.post('/generate/stages', async (c) => {
    const db = requireDb(c.env)
    const body = parseBody(generateStagesStartSchema, await readJson(c), 'prompt')

    /**
     * A brief-driven generation must name its project: a brief lives *on* a row, and minting a
     * second id would leave the brief on one row and the schema on another — precisely the split
     * the PRD bridge exists to close. A prompt-driven one mints its own.
     */
    const projectId = body.projectId ?? (await createGenerationProject(db, body.prompt))

    const deadlineMs = generationDeadlineMs(timeoutMs)

    const { signal, abort, dispose } = abortAfter(deadlineMs)
    c.req.raw.signal.addEventListener('abort', () => abort())

    try {
      const outcome = await underDeadline(
        signal,
        () =>
          startGenerationStages(
            {
              db,
              client,
              projectId,
              requestId: c.get('requestId'),
              signal,
              callTimeoutMs: Math.max(1, deadlineMs - 0),
            },
            {
              prompt: body.prompt,
              ...(body.brief === undefined ? {} : { brief: body.brief }),
              ...(body.interview === undefined ? {} : { interview: body.interview }),
            },
          ),
        deadlineMs,
      )

      return c.json({ data: toGenerationData(outcome), error: null })
    } finally {
      dispose()
    }
  })

  /**
   * One generation stage per request.
   *
   * This is the endpoint the staged design exists for. Each call advances the pipeline by exactly
   * one stage — `plan`, `tables`, one batch of `screens`, then the free `assemble` — and only the
   * paid ones cost a provider call. A stage already stored is skipped for free, which is what
   * makes a refresh mid-generation resumable without paying twice.
   *
   * `retry: true` is the **only** way a failed stage is attempted again. Without it a stage that
   * has already been tried stops here with 409 `PIPELINE_STAGE_FAILED` and a priced `details`, so
   * a retry is always a decision the user made with the cost in front of them. `batch` narrows a
   * screens retry to the one batch that is actually missing, so completed screens are never
   * re-paid for.
   */
  router.post('/projects/:id/generate/stages', async (c) => {
    const db = requireDb(c.env)
    const projectId = c.req.param('id')

    /** Both authorises and distinguishes: without it, a guessed id would start a pipeline for a project that does not exist. */
    await getProject(db, projectId)

    const raw = await readJson(c).catch(() => ({}))
    const options = parseGenerationAdvanceOptions(raw)

    const deadlineMs = generationDeadlineMs(timeoutMsFinalize)

    const { signal, abort, dispose } = abortAfter(deadlineMs)
    c.req.raw.signal.addEventListener('abort', () => abort())

    try {
      const outcome = await underDeadline(
        signal,
        () =>
          advanceGenerationStage(
            {
              db,
              client,
              projectId,
              requestId: c.get('requestId'),
              signal,
              callTimeoutMs: Math.max(1, deadlineMs),
            },
            options,
          ),
        deadlineMs,
      )

      return c.json({ data: toGenerationData(outcome), error: null })
    } finally {
      dispose()
    }
  })

  /**
   * The generation run's summary status.
   *
   * Registered **above** the provider gate, like the interview pipeline route: it reads two tables
   * and returns what is already there, and a deployment with generation off must still be able to
   * report a run that was already paid for. It stays below the token middleware — a project's
   * status is not public just because it is free.
   */
  router.get('/projects/:id/generate', async (c) => {
    const db = requireDb(c.env)
    const projectId = c.req.param('id')

    await getProject(db, projectId)

    const status = await pipelineStatus(db, projectId, { kind: 'generation' })

    return c.json({ data: { ...status, projectId }, error: null })
  })

  return router
}

/**
 * The staged-generation start body.
 *
 * `prompt` is required and *unbounded here* for the same reason `generateRequestSchema` is: a
 * `.min()` would turn `PROMPT_TOO_SHORT` — the code a client can act on — into a generic
 * `INVALID_REQUEST`. The service owns the bounds, applied to the trimmed value.
 *
 * `brief` present switches the path; `projectId` names the row it lives on.
 */
const generateStagesStartSchema = z.object({
  prompt: z.string(),
  projectId: z.string().min(1).max(64).optional(),
  brief: interviewBriefSchema.optional(),
  interview: interviewTranscriptSchema.optional(),
})

/**
 * Turn a failed finalisation stage into the HTTP error its code deserves.
 *
 * The mapping is by `errorCode` because that is the only thing the runner kept: `outcome` says
 * "not ok" for a timeout, a refusal and a schema violation alike, and the client needs to tell
 * them apart — a timeout may succeed on retry, a refusal probably will not, and a schema
 * violation means the model answered *something* and the contract rejected it.
 *
 * 422 for the two that the model is responsible for, 504 for a provider timeout, 502 for a call
 * that was made and failed. All of them are retryable in principle, which is why none is a 400:
 * the request was well-formed and the failure is upstream.
 */
function stageFailure(step: FinalizeStepResult): ApiErrorException {
  const details = {
    stage: step.stage,
    outcome: step.outcome,
    errorCode: step.errorCode ?? null,
    charged: true,
    degraded: step.degraded,
    budget: budgetFrom(step.status),
  }

  switch (step.errorCode) {
    case 'LLM_TIMEOUT':
      return new ApiErrorException(504, {
        code: 'LLM_TIMEOUT',
        message: 'Model tidak menjawab dalam batas waktu. Coba lagi tahap ini.',
        details,
      })
    case 'LLM_MALFORMED':
    case 'MODEL_OUTPUT_INVALID':
      return unprocessableEntity(
        'INTERVIEW_OUTPUT_INVALID',
        'Model mengembalikan bagian PRD yang tidak sesuai kontrak. Coba ulangi tahap ini.',
        details,
      )
    // Same 422, distinct code: a truncated PRD is finished by more tokens, not a better prompt.
    case 'MODEL_OUTPUT_TRUNCATED':
      return unprocessableEntity(
        'INTERVIEW_OUTPUT_TRUNCATED',
        'Balasan model terpotong karena batas token sebelum PRD selesai. Coba lagi, atau ringkas jawaban Anda.',
        details,
      )
    case 'ABORTED':
      return new ApiErrorException(499, {
        code: 'REQUEST_ABORTED',
        message: 'Permintaan dibatalkan sebelum selesai.',
        details,
      })
    default:
      return new ApiErrorException(502, {
        code: 'INTERVIEW_STAGE_FAILED',
        message: `Tahap "${step.stage ?? 'finalisasi'}" gagal. Coba ulangi tahap ini.`,
        details,
      })
  }
}

/**
 * Map a refusal from `checkInterviewInput` onto the HTTP error the client acts on.
 *
 * Here rather than in the runner because the runner is deliberately unaware of HTTP: it throws
 * `badRequest` from the error module and this route only needs the *message* to be specific per
 * code. Duplicating the codes would let the two drift, so the switch covers every code the
 * schema can produce and the compiler's exhaustiveness check fails if one is added without a
 * message here.
 */
function interviewInputError(problem: InterviewInputProblem): ApiErrorException {
  const details = problem

  switch (problem.code) {
    case 'IDEA_TOO_SHORT':
      return badRequest(
        'IDEA_TOO_SHORT',
        'Ide aplikasi terlalu pendek. Jelaskan minimal satu kalimat.',
        details,
      )
    case 'IDEA_TOO_LONG':
      return badRequest('IDEA_TOO_LONG', `Ide aplikasi maksimal ${problem.limit} karakter.`, details)
    case 'ANSWER_TOO_LONG':
      return badRequest(
        'ANSWER_TOO_LONG',
        `Jawaban ${problem.turn + 1} maksimal ${problem.limit} karakter.`,
        details,
      )
    case 'INTERVIEW_TOO_LONG':
      return badRequest(
        'INTERVIEW_TOO_LONG',
        `Wawancara maksimal ${problem.maxTurns} putaran.`,
        details,
      )
    case 'INTERVIEW_INCOMPLETE':
      return badRequest(
        'INTERVIEW_INCOMPLETE',
        'Putaran sudah penuh. Selesaikan untuk mendapatkan PRD.',
        details,
      )
    case 'TRANSCRIPT_TOO_LARGE':
      return badRequest(
        'TRANSCRIPT_TOO_LARGE',
        'Percakapan terlalu panjang. Ringkas jawaban Anda.',
        details,
      )
    case 'INTERVIEW_BUDGET_EXHAUSTED':
      return badRequest(
        'INTERVIEW_BUDGET_EXHAUSTED',
        `Wawancara ini sudah memakai ${problem.spent} dari ${problem.maxProviderCalls} panggilan. Mulai wawancara baru untuk melanjutkan.`,
        details,
      )
  }
}

/**
 * The project a transcript belongs to, creating one when the client did not name it.
 *
 * Only for transcript storage, which needs a row to hang off. A generation is a separate,
 * separately-priced action and this does not start one — the project is an empty draft holding
 * an interview, exactly like one the editor created and then talked to.
 */
async function createInterviewProject(db: D1Database, idea: string): Promise<string> {
  const id = projectId()
  const name = idea.trim().split('\n')[0]?.slice(0, 60).trim() || 'Wawancara baru'

  /**
   * Parsed through the schema rather than hand-filled.
   *
   * `createProject` takes a whole `ParsedProject`, and every defaulted field — `prompt`,
   * `tables`, `screens`, the two counts, `status` — has to be present for the row to parse back
   * out of `getProject`. Spelling them out here would be a second copy of the schema's defaults,
   * which is precisely how the two fall out of step.
   */
  await createProject(
    db,
    projectSchema.parse({
      id,
      name,
      slug:
        name
          .toLowerCase()
          .replace(/[^a-z0-9]+/g, '-')
          .replace(/^-+|-+$/g, '')
          .slice(0, 60) || 'wawancara-baru',
    }),
  )
  return id
}

/**
 * Write the request's transcript onto the project row.
 *
 * Read-modify-write rather than a targeted UPDATE, because the project schema is the one place
 * that knows the whole document and `getProject` refuses a row that does not parse. The write is
 * conditional on the row existing — a project that was deleted between the lookup and this call
 * raises 404 rather than recreating itself under the user.
 */
async function persistInterviewTranscript(
  db: D1Database,
  projectId: string,
  body: { idea: string; turns: InterviewTurn[]; revisions: number; failedCalls: number },
): Promise<void> {
  const project = await getProject(db, projectId)

  await upsertProject(db, {
    ...project,
    interview: {
      idea: body.idea,
      turns: body.turns,
      /**
       * The round on screen is cleared: whatever was stored there was answered by this request,
       * and keeping it would show the user a round they had already submitted after a refresh.
       */
      questions: [],
      revisions: body.revisions,
      failedCalls: body.failedCalls,
      /**
       * The row this transcript lives on, written so a refresh can find it again.
       *
       * The client adopts the id the server reports and sends it on every later round, but that
       * is only enough while the tab stays open. After a reload the store rebuilds the panel from
       * this stored row, and the staged finalisation addresses the project by id *in its path* —
       * so without this field a refresh mid-finalisation would restore the transcript and the
       * brief but leave no id to advance the run with.
       */
      projectId,
    },
  })
}

/** The response body of a finalisation step, in the shape the editor reads. */
function toFinalizeData(
  step: Awaited<ReturnType<typeof advanceFinalization>>,
  projectId: string,
): Record<string, unknown> {
  return {
    mode: step.brief === null ? ('stage' as const) : ('final' as const),
    /**
     * The stage that just ran, so the client can name it while it waits. `null` means nothing was
     * left to do — the brief was already assembled.
     */
    stage: step.stage,
    outcome: step.outcome,
    degraded: step.degraded,
    /**
     * Sent only on a finished answer, and only when the diagram is genuinely absent. The editor
     * uses it to say "PRD is complete, diagram was dropped" instead of leaving the reader to
     * infer it from a missing field — `mermaid` is already absent on a brief that never had one.
     */
    ...(step.diagramSkipped ? { diagramSkipped: true } : {}),
    ...(step.brief === null
      ? {}
      : {
          prd: step.brief.prd,
          ...(step.brief.mermaid === undefined ? {} : { mermaid: step.brief.mermaid }),
        }),
    projectId,
    pipeline: step.status,
    budget: budgetFrom(step.status),
    usage: { inputTokens: 0, outputTokens: 0, durationMs: 0 },
  }
}

/**
 * The budget, read from the pipeline's own numbers.
 *
 * Derived from `budget.used` on the run row rather than counted from the transcript: the run is
 * what `reserveCall` increments, so this number is the one the provider was actually charged for.
 * The old report was transcript arithmetic and could not see a failed call at all.
 */
function budgetFrom(status: RunnerStatusView): InterviewBudgetReport {
  const budget = status.interview?.budget ?? { used: 0, cap: 0, remaining: 0, reserved: 0 }
  return {
    spent: budget.used,
    remaining: budget.remaining,
    maxProviderCalls: budget.cap,
    /**
     * Carried on every answer, not only on the free status read.
     *
     * The panel keeps whatever this function last said until another response replaces it. If
     * `reserved` appeared only on `GET /pipeline`, then the first question round after a refresh
     * would drop it back to absent — and the budget line would silently start claiming that all
     * remaining calls were spendable, which is the one thing the reserve exists to prevent.
     * Repetition here is what keeps the number stable across a whole session.
     */
    reserved: budget.reserved ?? 0,
    /**
     * Reported from the pipeline's own failure count, and **not** added to `spent`: a failed
     * stage's reservation was already charged when it was taken, so its cost is inside
     * `budget.used`. Counting it again would charge the user twice for one call.
     */
    failedCalls: status.interview?.counts.failed ?? 0,
  }
}

/**
 * The budget report the editor reads.
 *
 * Declared here rather than imported: `InterviewBudget` in `@rakit/schema` is the *derivation*
 * input (`questionTurns`, `finalized`, …), while this is the numbers the API answers with.
 * They are different shapes with confusingly similar names, and importing the wrong one is a
 * mistake that typechecks until a field goes missing at runtime.
 */
interface InterviewBudgetReport {
  spent: number
  remaining: number
  maxProviderCalls: number
  /**
   * Of `remaining`, the calls the pipeline is holding for its own unfinished stages.
   *
   * Not part of `spent`: a reservation is headroom, and `used` stays the only record of money
   * actually gone. Present so a client can distinguish "2 calls left" from "2 calls left, both
   * committed to the PRD that is half-written" — a difference the server already enforces when
   * it refuses a call, and one the UI would otherwise get wrong.
   */
  reserved: number
  failedCalls: number
}

/**
 * The deadline a staged-generation request gets, clamped by the pipeline's own ceiling.
 *
 * Same rule as `interviewDeadlineMs`: configuration may shorten it but never lengthen it past
 * `PIPELINE_HARD_DEADLINE_MS`, because 60 s and 150 s were sized for the old single-call design
 * that asked for a whole application at once. Exported for its test.
 */
export function generationDeadlineMs(configuredMs: number): number {
  return Math.min(configuredMs, PIPELINE_HARD_DEADLINE_MS)
}

/**
 * Read `{ retry?, batch? }` off a stage-advance body.
 *
 * Tolerant of an empty or non-JSON body — the ordinary "next stage, please" call sends nothing.
 * A malformed `batch` is refused rather than ignored: silently dropping it would make a narrowed
 * retry run every outstanding batch and re-pay for screens already on disk.
 */
function parseGenerationAdvanceOptions(raw: unknown): { retry?: boolean; batch?: number } {
  if (typeof raw !== 'object' || raw === null) return {}
  const retry = (raw as { retry?: unknown }).retry
  const batch = (raw as { batch?: unknown }).batch

  if (batch !== undefined && (typeof batch !== 'number' || !Number.isInteger(batch) || batch < 0)) {
    throw badRequest(
      'INVALID_REQUEST',
      'Field "batch" harus berupa bilangan bulat positif atau nol.',
      { field: 'batch' },
    )
  }

  return {
    ...(retry === true ? { retry: true } : {}),
    ...(batch === undefined ? {} : { batch }),
  }
}

/**
 * The response body of a generation stage, in the shape `parseGenerationPayload` reads.
 *
 * `outcome` is passed through as the runner reported it rather than re-derived here: the runner is
 * the only party that saw what happened, and it has already written that verdict to the step row.
 */
function toGenerationData(outcome: GenerationStageOutcome): Record<string, unknown> {
  return {
    mode: outcome.mode,
    stage: outcome.stage,
    outcome: outcome.outcome,
    ...(outcome.errorCode === undefined ? {} : { errorCode: outcome.errorCode }),
    batch: outcome.batch,
    missingScreens: outcome.missingScreens,
    degraded: outcome.degraded,
    attempts: outcome.attempts,
    retryable: outcome.retryable,
    projectId: outcome.projectId,
    ...(outcome.mode === 'final' && outcome.project !== undefined ? { project: outcome.project } : {}),
    usage: { ...outcome.usage, durationMs: 0 },
    budget: outcome.budget,
  }
}

/**
 * The project a prompt-driven staged generation writes into, when the client named none.
 *
 * Parsed through `projectSchema` rather than hand-filled: every defaulted field has to be present
 * for the row to parse back out of `getProject`, and spelling them out here would be a second copy
 * of the schema's defaults. The row is a draft holding the prompt; the run fills it in.
 */
async function createGenerationProject(db: D1Database, prompt: string): Promise<string> {
  const id = projectId()
  const name = prompt.trim().split('\n')[0]?.slice(0, 60).trim() || 'Aplikasi baru'

  await createProject(
    db,
    projectSchema.parse({
      id,
      name,
      slug:
        name
          .toLowerCase()
          .replace(/[^a-z0-9]+/g, '-')
          .replace(/^-+|-+$/g, '')
          .slice(0, 60) || 'aplikasi-baru',
      prompt: prompt.trim().slice(0, 2000),
    }),
  )
  return id
}
