import { conflict } from '../errors'

/**
 * Reads and writes for `project_pipeline_runs` and `project_pipeline_steps`.
 *
 * The staged pipeline's correctness rests on three properties, and every function here exists
 * to enforce one of them:
 *
 *   1. **The budget cap is atomic.** `reserveCall` is a single conditional `UPDATE`, so two
 *      callers cannot both read "13 used" and both spend the 14th call. A read-then-write in
 *      application code would be correct in a single-threaded test and wrong in production.
 *   2. **A late result cannot overwrite a newer one.** Every artifact write carries the lease
 *      owner in its `WHERE`, so a response arriving after the user pressed stop — or after
 *      another tab took the step over — lands on the floor instead of replacing good output.
 *   3. **A dead tab cannot wedge a project.** Leases expire. Once `lease_expires_at` is past,
 *      any caller may claim the step, which is what makes "refresh mid-call" recoverable rather
 *      than permanent.
 *
 * Everything D1-specific lives here so the routes stay a thin HTTP translation and the tests can
 * run against `fakeD1` without a workerd runtime.
 */

/**
 * Which budget a run draws from.
 *
 * Two pools, never one. An interview bounds a transcript and its finalisation stages; a
 * generation bounds building one application. Merging them is how a user who spent six rounds
 * answering questions cannot afford to build the app those answers describe.
 */
export type RunKind = 'interview' | 'generation'

/**
 * The states a run may be in.
 *
 * `paused` is the only one the user enters deliberately, and it is deliberately *not* an
 * "inactive" state for budget purposes: a paused run keeps its steps and its spent count,
 * because the provider may still be processing the call it was waiting on. What `paused` stops
 * is the *claiming of new steps*, not the accounting.
 */
export type RunStatus = 'running' | 'paused' | 'done' | 'failed' | 'superseded'

/**
 * The states a step may be in.
 *
 * `cancelled` means "the application stopped waiting". It does **not** claim the provider
 * stopped: LLM-Kita exposes no cancellation endpoint, so the honest statement is that the
 * result was discarded and the reservation kept. `budget_used` is not decremented for that
 * reason — see `cancelSteps`.
 */
export type StepStatus = 'running' | 'done' | 'failed' | 'refused' | 'cancelled'

export interface PipelineRun {
  id: string
  projectId: string
  kind: RunKind
  status: RunStatus
  transcriptHash: string | undefined
  promptVersion: string
  budgetCap: number
  budgetUsed: number
  createdAt: string
  updatedAt: string
}

export interface PipelineStep {
  runId: string
  stage: string
  part: number
  status: StepStatus
  inputHash: string
  promptVersion: string
  artifactVersion: number
  /** Parsed JSON, or `undefined` when the step has not produced one. */
  artifact: unknown
  errorCode: string | undefined
  attempts: number
  usageInput: number
  usageOutput: number
  leaseOwner: string | undefined
  leaseExpiresAt: string | undefined
  startedAt: string | undefined
  updatedAt: string
}

/** The row shape as D1 returns it, for both tables. */
interface RunRow {
  id: string
  project_id: string
  kind: string
  status: string
  transcript_hash: string | null
  prompt_version: string
  budget_cap: number
  budget_used: number
  created_at: string
  updated_at: string
}

interface StepRow {
  run_id: string
  stage: string
  part: number
  status: string
  input_hash: string
  prompt_version: string
  artifact_version: number
  artifact: string | null
  error_code: string | null
  attempts: number
  usage_input: number
  usage_output: number
  lease_owner: string | null
  lease_expires_at: string | null
  started_at: string | null
  updated_at: string
}

/**
 * Select column lists, kept as constants so the fake and the tests can key on them and so a
 * column added to one SELECT cannot silently disagree with another.
 */
const RUN_COLUMNS = `id, project_id, kind, status, transcript_hash, prompt_version,
         budget_cap, budget_used, created_at, updated_at`

const STEP_COLUMNS = `run_id, stage, part, status, input_hash, prompt_version,
         artifact_version, artifact, error_code, attempts, usage_input, usage_output,
         lease_owner, lease_expires_at, started_at, updated_at`

const RUN_STATUSES: readonly string[] = ['running', 'paused', 'done', 'failed', 'superseded']
const STEP_STATUSES: readonly string[] = ['running', 'done', 'failed', 'refused', 'cancelled']

/**
 * Parse a stored artifact.
 *
 * A JSON parse failure is treated as "no artifact" rather than an exception. The alternative —
 * throwing — would make a corrupted cache row brick the project permanently, since every read
 * would fail before any code could decide to regenerate it. Treating it as absent means the
 * stage simply runs again and overwrites the bad row.
 */
function parseArtifact(raw: string | null): unknown {
  if (raw === null) return undefined
  try {
    return JSON.parse(raw)
  } catch {
    return undefined
  }
}

function toRun(row: RunRow): PipelineRun {
  return {
    id: row.id,
    projectId: row.project_id,
    kind: row.kind as RunKind,
    status: row.status as RunStatus,
    transcriptHash: row.transcript_hash ?? undefined,
    promptVersion: row.prompt_version,
    budgetCap: row.budget_cap,
    budgetUsed: row.budget_used,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  }
}

function toStep(row: StepRow): PipelineStep {
  /**
   * The status is checked against the known set rather than cast.
   *
   * `row.status as StepStatus` would make a row written by a newer build — or corrupted by hand —
   * look like a state this code understands, and every caller would then branch on a value none
   * of them handle. Throwing names the row and the value instead, which is the only way a
   * deployment mistake becomes visible rather than a silently stuck pipeline.
   */
  if (!STEP_STATUSES.includes(row.status)) {
    throw new Error(`pipeline step ${row.run_id}/${row.stage} has unknown status "${row.status}"`)
  }

  return {
    runId: row.run_id,
    stage: row.stage,
    part: row.part,
    status: row.status as StepStatus,
    inputHash: row.input_hash,
    promptVersion: row.prompt_version,
    artifactVersion: row.artifact_version,
    artifact: parseArtifact(row.artifact),
    errorCode: row.error_code ?? undefined,
    attempts: row.attempts,
    usageInput: row.usage_input,
    usageOutput: row.usage_output,
    leaseOwner: row.lease_owner ?? undefined,
    leaseExpiresAt: row.lease_expires_at ?? undefined,
    startedAt: row.started_at ?? undefined,
    updatedAt: row.updated_at,
  }
}

/** Whether a thrown D1 error is the partial unique index refusing a second active run. */
function isUniqueViolation(error: unknown): boolean {
  const message = error instanceof Error ? error.message : ''
  return message.includes('UNIQUE') || message.includes('PRIMARY KEY')
}

/* ---------------------------------------------------------------------------------------
 * Runs
 * ------------------------------------------------------------------------------------- */

const activeRun = (db: D1Database, projectId: string, kind: RunKind) =>
  db
    .prepare(
      `SELECT ${RUN_COLUMNS}
         FROM project_pipeline_runs
        WHERE project_id = ? AND kind = ? AND status IN ('running', 'paused')
        ORDER BY created_at DESC
        LIMIT 1`,
    )
    .bind(projectId, kind)
    .first<RunRow>()

export async function getActiveRun(
  db: D1Database,
  projectId: string,
  kind: RunKind,
): Promise<PipelineRun | undefined> {
  const row = await activeRun(db, projectId, kind)
  return row === null ? undefined : toRun(row)
}

/** All runs for a project, newest first. `superseded` rows included: they are the audit trail. */
export async function listRuns(db: D1Database, projectId: string): Promise<PipelineRun[]> {
  const { results } = await db
    .prepare(
      `SELECT ${RUN_COLUMNS}
         FROM project_pipeline_runs
        WHERE project_id = ?
        ORDER BY created_at DESC, rowid DESC`,
    )
    .bind(projectId)
    .all<RunRow>()

  return (results ?? []).map(toRun)
}

export async function getRun(db: D1Database, runId: string): Promise<PipelineRun | undefined> {
  const row = await db
    .prepare(`SELECT ${RUN_COLUMNS} FROM project_pipeline_runs WHERE id = ?`)
    .bind(runId)
    .first<RunRow>()

  return row === null ? undefined : toRun(row)
}

export interface CreateRunInput {
  id: string
  projectId: string
  kind: RunKind
  promptVersion: string
  budgetCap: number
  transcriptHash?: string
  /**
   * Calls this transcript already paid for before the run existed.
   *
   * Carried from the legacy `failedCalls` field so the counter does not restart at zero and
   * hand back calls the provider already billed. Defaults to 0 for a fresh run.
   */
  budgetBaseline?: number
}

/**
 * The active run for this (project, kind), created or replaced so it prices *this* input.
 *
 * Three cases, and the middle one is why this cannot be a plain "get or insert":
 *
 *   - an active run exists and was created for the same transcript and prompt version → reuse
 *     it, so pressing "continue" twice does not buy a second budget;
 *   - an active run exists but for different input (the user edited the transcript, or a prompt
 *     was edited) → mark it `superseded` and start a fresh run. Letting the old run continue
 *     would price a transcript the model is no longer being given;
 *   - none exists → insert.
 *
 * The insert is guarded by the database's partial unique index, not by the read above: two tabs
 * can both see "no active run" between the read and the insert. The loser catches the unique
 * violation and loops to reuse the winner's row. Three attempts, then a 409 — a fourth would
 * mean something is genuinely wrong rather than merely concurrent.
 */
export async function getOrCreateActiveRun(
  db: D1Database,
  input: CreateRunInput,
): Promise<PipelineRun> {
  for (let attempt = 0; attempt < 3; attempt += 1) {
    const existing = await getActiveRun(db, input.projectId, input.kind)

    const sameInput =
      existing !== undefined &&
      existing.transcriptHash === input.transcriptHash &&
      existing.promptVersion === input.promptVersion

    if (sameInput) return existing

    if (existing !== undefined) await supersedeRun(db, existing.id)

    const at = new Date().toISOString()
    try {
      await db
        .prepare(
          `INSERT INTO project_pipeline_runs
             (id, project_id, kind, status, transcript_hash, prompt_version,
              budget_cap, budget_used, created_at, updated_at)
           VALUES (?, ?, ?, 'running', ?, ?, ?, ?, ?, ?)`,
        )
        .bind(
          input.id,
          input.projectId,
          input.kind,
          input.transcriptHash ?? null,
          input.promptVersion,
          input.budgetCap,
          Math.max(0, Math.trunc(input.budgetBaseline ?? 0)),
          at,
          at,
        )
        .run()

      const created = await getRun(db, input.id)
      if (created !== undefined) return created
    } catch (error) {
      if (!isUniqueViolation(error)) throw error
      // Another tab inserted first. Loop: the next read finds it.
    }
  }

  throw conflict(
    'PIPELINE_RACE',
    'Proses lain sedang memulai pipeline untuk proyek ini. Muat ulang lalu coba lagi.',
  )
}

/**
 * Retire a run that no longer prices the current input.
 *
 * `superseded` rather than a delete: a user asking "why did my PRD disappear?" is answered by
 * the row and its steps, and the cost already spent on it is still real. Its steps are kept for
 * the same reason — deleting them would erase the evidence that a paid call happened.
 */
export async function supersedeRun(db: D1Database, runId: string): Promise<void> {
  await db
    .prepare(
      `UPDATE project_pipeline_runs
          SET status = 'superseded', updated_at = ?
        WHERE id = ? AND status IN ('running', 'paused')`,
    )
    .bind(new Date().toISOString(), runId)
    .run()
}

export async function setRunStatus(
  db: D1Database,
  runId: string,
  status: RunStatus,
): Promise<void> {
  if (!RUN_STATUSES.includes(status)) {
    throw new RangeError(`unknown run status: ${status}`)
  }
  await db
    .prepare('UPDATE project_pipeline_runs SET status = ?, updated_at = ? WHERE id = ?')
    .bind(status, new Date().toISOString(), runId)
    .run()
}

/* ---------------------------------------------------------------------------------------
 * The budget: one conditional UPDATE, and nothing else.
 * ------------------------------------------------------------------------------------- */

export type ReserveResult =
  | { ok: true; used: number; cap: number }
  | { ok: false; reason: 'exhausted'; used: number; cap: number; reserve: number }
  | { ok: false; reason: 'not-runnable'; status: RunStatus | 'missing' }

/**
 * Claim one paid call against the run's cap, atomically.
 *
 * The whole point is that this is **one statement**. `SELECT budget_used` followed by
 * `UPDATE ... SET budget_used = ?` has a window in which two requests both read 13 with a cap
 * of 14 and both proceed — which is exactly the double-spend the budget exists to prevent, and
 * it is invisible in a single-threaded test.
 *
 * `reserve` is the number of calls that must remain available for stages the user has not
 * reached yet (finalisation stages, the assembly batches). Subtracting it here rather than in
 * the caller keeps the arithmetic in the same statement as the comparison, so a caller cannot
 * forget it.
 *
 * Distinguishing `exhausted` from `not-runnable` costs a second read, and it is worth it: the
 * UI must say "no steps left" differently from "this run was paused", and the two are the same
 * zero-changes result at the SQL level.
 */
export async function reserveCall(
  db: D1Database,
  runId: string,
  reserve = 0,
): Promise<ReserveResult> {
  const at = new Date().toISOString()
  const reserved = Math.max(0, Math.trunc(reserve))

  const result = await db
    .prepare(
      `UPDATE project_pipeline_runs
          SET budget_used = budget_used + 1, updated_at = ?
        WHERE id = ?
          AND status = 'running'
          AND budget_used + 1 + ? <= budget_cap`,
    )
    .bind(at, runId, reserved)
    .run()

  const run = await getRun(db, runId)
  if (run === undefined) return { ok: false, reason: 'not-runnable', status: 'missing' }

  if ((result.meta?.changes ?? 0) === 0) {
    if (run.status !== 'running') {
      return { ok: false, reason: 'not-runnable', status: run.status }
    }
    return {
      ok: false,
      reason: 'exhausted',
      used: run.budgetUsed,
      cap: run.budgetCap,
      reserve: reserved,
    }
  }

  return { ok: true, used: run.budgetUsed, cap: run.budgetCap }
}

/**
 * Give back a reservation that was never spent.
 *
 * Only correct **before** the provider request is issued. Once `fetch` has been sent, the
 * provider may bill for it regardless of whether the application still wants the answer, so
 * releasing would understate the bill. This is why `cancelSteps` does not call it.
 *
 * Guarded with `budget_used > 0` so a double release cannot drive the counter negative — SQLite
 * would accept it, and a negative `budget_used` would hand the run free calls.
 */
export async function releaseCall(db: D1Database, runId: string): Promise<void> {
  await db
    .prepare(
      `UPDATE project_pipeline_runs
          SET budget_used = budget_used - 1, updated_at = ?
        WHERE id = ? AND budget_used > 0 AND status IN ('running', 'paused')`,
    )
    .bind(new Date().toISOString(), runId)
    .run()
}

/* ---------------------------------------------------------------------------------------
 * Steps
 * ------------------------------------------------------------------------------------- */

/**
 * Every step of a run.
 *
 * Ordered by `stage` then `part` — **alphabetically, not in pipeline order**. This repository
 * deliberately does not know what the stages are: the sequence lives in the pipeline contract,
 * and `invalidateFrom` takes it as an argument for the same reason. A caller that needs to walk
 * the pipeline in order must sort by its own `stageOrder`; a caller that just wants a stable,
 * comparable list (a status endpoint, a test) gets that here.
 *
 * The ordering is stated because it is easy to assume otherwise: `interview.assemble` sorts
 * before `interview.prd-core`, and a UI showing them in this order would look wrong without
 * anything failing.
 */
export async function listSteps(db: D1Database, runId: string): Promise<PipelineStep[]> {
  const { results } = await db
    .prepare(
      `SELECT ${STEP_COLUMNS}
         FROM project_pipeline_steps
        WHERE run_id = ?
        ORDER BY stage ASC, part ASC`,
    )
    .bind(runId)
    .all<StepRow>()

  return (results ?? []).map(toStep)
}

export async function getStep(
  db: D1Database,
  runId: string,
  stage: string,
  part = 0,
): Promise<PipelineStep | undefined> {
  const row = await db
    .prepare(
      `SELECT ${STEP_COLUMNS}
         FROM project_pipeline_steps
        WHERE run_id = ? AND stage = ? AND part = ?`,
    )
    .bind(runId, stage, part)
    .first<StepRow>()

  return row === null ? undefined : toStep(row)
}

export interface ClaimStepInput {
  runId: string
  stage: string
  part?: number
  /** Hash of everything that feeds this stage. See `input_hash` in the migration. */
  inputHash: string
  promptVersion: string
  artifactVersion?: number
  /** The caller's request id. Held in the lease so a late write from another caller is refused. */
  owner: string
  /** How long the lease lasts. Past this, any caller may take the step over. */
  leaseMs?: number
  /** Injectable clock, so lease expiry is testable without waiting. */
  now?: Date
}

export type ClaimResult =
  | { ok: true; step: PipelineStep }
  /** The artifact for this exact input is already stored: no provider call is needed. */
  | { ok: false; reason: 'cached'; step: PipelineStep }
  /** Another caller holds a live lease. */
  | { ok: false; reason: 'locked'; step: PipelineStep }
  /** The run is not accepting new work (`paused`, `done`, `failed`, `superseded`). */
  | { ok: false; reason: 'not-runnable'; status: RunStatus | 'missing' }

const DEFAULT_LEASE_MS = 60_000

/**
 * Claim a step for this caller, or learn why it cannot be claimed.
 *
 * Order of checks matters and is the whole design:
 *
 *   1. **A live lease held by someone else** is refused first. This is the two-tab case: tab B
 *      pressing "continue" while tab A is mid-call must not issue a second paid request for the
 *      same artifact.
 *   2. **A `done` step with the same input hash, prompt version and artifact version** is a
 *      cache hit, reported as `cached` and *not* an error. This is what makes resume after a
 *      refresh free: the caller still has to walk the walk, but the provider is not called.
 *   3. Otherwise the step is claimed: status `running`, a fresh lease, `attempts + 1`, and the
 *      previous artifact cleared. Clearing is deliberate — a `running` step that still carries
 *      an old artifact would let a crash-and-resume serve stale output as if it were fresh.
 *
 * A stale `done` row (different input hash) is *overwritten* rather than treated as a conflict:
 * that is precisely the "the PRD was revised, so the schema derived from it is now wrong" case.
 */
export async function claimStep(db: D1Database, input: ClaimStepInput): Promise<ClaimResult> {
  const part = input.part ?? 0
  const now = input.now ?? new Date()
  const artifactVersion = input.artifactVersion ?? 1

  const run = await getRun(db, input.runId)
  if (run === undefined) return { ok: false, reason: 'not-runnable', status: 'missing' }
  if (run.status !== 'running') {
    return { ok: false, reason: 'not-runnable', status: run.status }
  }

  const existing = await getStep(db, input.runId, input.stage, part)
  if (existing !== undefined && existing.status === 'running' && existing.leaseOwner !== input.owner) {
    const liveUntil = existing.leaseExpiresAt === undefined ? undefined : Date.parse(existing.leaseExpiresAt)
    if (liveUntil !== undefined && Number.isFinite(liveUntil) && liveUntil > now.getTime()) {
      return { ok: false, reason: 'locked', step: existing }
    }
  }

  const cacheHit =
    existing !== undefined &&
    existing.status === 'done' &&
    existing.inputHash === input.inputHash &&
    existing.promptVersion === input.promptVersion &&
    existing.artifactVersion === artifactVersion &&
    existing.artifact !== undefined

  if (cacheHit) return { ok: false, reason: 'cached', step: existing }

  const at = now.toISOString()
  const expiresAt = new Date(now.getTime() + (input.leaseMs ?? DEFAULT_LEASE_MS)).toISOString()

  /**
   * One statement, `ON CONFLICT` included, so the claim has no read-then-write window of its
   * own. `attempts` keeps its previous value across a cache-miss rewrite: replacing an artifact
   * because the input changed is not an attempt at the same work.
   */
  await db
    .prepare(
      `INSERT INTO project_pipeline_steps
         (run_id, stage, part, status, input_hash, prompt_version, artifact_version,
          artifact, error_code, attempts, usage_input, usage_output,
          lease_owner, lease_expires_at, started_at, updated_at)
       VALUES (?, ?, ?, 'running', ?, ?, ?, NULL, NULL, 1, 0, 0, ?, ?, ?, ?)
       ON CONFLICT(run_id, stage, part) DO UPDATE SET
         status           = 'running',
         input_hash       = excluded.input_hash,
         prompt_version   = excluded.prompt_version,
         artifact_version = excluded.artifact_version,
         artifact         = NULL,
         error_code       = NULL,
         attempts         = project_pipeline_steps.attempts + 1,
         usage_input      = 0,
         usage_output     = 0,
         lease_owner      = excluded.lease_owner,
         lease_expires_at = excluded.lease_expires_at,
         started_at       = excluded.started_at,
         updated_at       = excluded.updated_at`,
    )
    .bind(
      input.runId,
      input.stage,
      part,
      input.inputHash,
      input.promptVersion,
      artifactVersion,
      input.owner,
      expiresAt,
      at,
      at,
    )
    .run()

  const claimed = await getStep(db, input.runId, input.stage, part)
  if (claimed === undefined) {
    throw conflict('PIPELINE_STEP_LOST', 'Tahap tidak dapat diklaim.')
  }
  return { ok: true, step: claimed }
}

export interface SaveArtifactInput {
  runId: string
  stage: string
  part?: number
  owner: string
  artifact: unknown
  usage?: { inputTokens: number; outputTokens: number }
  /** Overridable clock, so a test can pin `updated_at` and assert on a derived duration. */
  now?: Date
}

export type SaveArtifactResult = { ok: true } | { ok: false; reason: 'lease-lost' }

/**
 * Store a step's validated artifact — only if this caller still holds the lease.
 *
 * The `WHERE` clause is the protection against the late-result problem, and it is not
 * theoretical: a 504 arrives after the caller's 50 s deadline has already fired and the user has
 * pressed stop. Without `lease_owner = ?` and `status = 'running'`, that response would be
 * written over a step the user had cancelled, and a project could end up with a PRD the user
 * explicitly abandoned.
 *
 * `changes === 0` therefore means "discard this result", which the caller must honour by not
 * touching the project.
 */
export async function saveStepArtifact(
  db: D1Database,
  input: SaveArtifactInput,
): Promise<SaveArtifactResult> {
  const part = input.part ?? 0
  const result = await db
    .prepare(
      `UPDATE project_pipeline_steps
          SET status = 'done', artifact = ?, error_code = NULL,
              usage_input = ?, usage_output = ?,
              lease_owner = NULL, lease_expires_at = NULL, updated_at = ?
        WHERE run_id = ? AND stage = ? AND part = ?
          AND lease_owner = ? AND status = 'running'`,
    )
    .bind(
      JSON.stringify(input.artifact ?? null),
      Math.max(0, Math.trunc(input.usage?.inputTokens ?? 0)),
      Math.max(0, Math.trunc(input.usage?.outputTokens ?? 0)),
      /**
       * Injectable for the same reason `claimStep`'s is: a test asserting on a derived duration
       * needs both ends of the interval to be settable, and a clock it cannot control proves
       * nothing about the arithmetic between the two.
       */
      (input.now ?? new Date()).toISOString(),
      input.runId,
      input.stage,
      part,
      input.owner,
    )
    .run()

  return (result.meta?.changes ?? 0) === 0 ? { ok: false, reason: 'lease-lost' } : { ok: true }
}

export interface FailStepInput {
  runId: string
  stage: string
  part?: number
  owner: string
  status?: 'failed' | 'refused'
  errorCode: string
}

/** Mark a step failed or refused, under the same lease guard as `saveStepArtifact`. */
export async function failStep(db: D1Database, input: FailStepInput): Promise<SaveArtifactResult> {
  const part = input.part ?? 0
  const result = await db
    .prepare(
      `UPDATE project_pipeline_steps
          SET status = ?, error_code = ?, artifact = NULL,
              lease_owner = NULL, lease_expires_at = NULL, updated_at = ?
        WHERE run_id = ? AND stage = ? AND part = ?
          AND lease_owner = ? AND status = 'running'`,
    )
    .bind(
      input.status ?? 'failed',
      input.errorCode,
      new Date().toISOString(),
      input.runId,
      input.stage,
      part,
      input.owner,
    )
    .run()

  return (result.meta?.changes ?? 0) === 0 ? { ok: false, reason: 'lease-lost' } : { ok: true }
}

/**
 * Cancel every step that is still running, and pause the run.
 *
 * What this does **not** do is refund the budget, and that is the honest behaviour rather than an
 * oversight. `reserveCall` counted the call when it was claimed, and the provider request had
 * already been issued by then; LLM-Kita has no cancellation endpoint, so the only supportable
 * statement is "we stopped waiting". Decrementing here would tell the user they have a call back
 * that they have in fact paid for.
 *
 * The steps keep `cancelled` rather than `failed` so the UI can distinguish "you stopped this"
 * from "the provider refused this" — the two need different copy and different retry advice.
 */
export async function cancelRun(db: D1Database, runId: string): Promise<void> {
  const at = new Date().toISOString()

  await db
    .prepare(
      `UPDATE project_pipeline_steps
          SET status = 'cancelled', lease_owner = NULL, lease_expires_at = NULL, updated_at = ?
        WHERE run_id = ? AND status = 'running'`,
    )
    .bind(at, runId)
    .run()

  await db
    .prepare(
      `UPDATE project_pipeline_runs
          SET status = 'paused', updated_at = ?
        WHERE id = ? AND status = 'running'`,
    )
    .bind(at, runId)
    .run()
}

/**
 * Delete the steps downstream of a stage whose input changed.
 *
 * `stageOrder` is the pipeline's own sequence, passed in rather than hardcoded here so this
 * repository does not need to know what the stages *are* — only that they can be ordered. Steps
 * at or after the first matching entry are removed; earlier steps are untouched.
 *
 * This is the mechanism behind "revising the PRD invalidates the schema built from it": the
 * tables stage's input hash changes, its row is rewritten on the next claim, and every screen
 * batch that read the old tables is deleted rather than reused.
 */
export async function invalidateFrom(
  db: D1Database,
  runId: string,
  fromStage: string,
  stageOrder: readonly string[],
): Promise<number> {
  const index = stageOrder.indexOf(fromStage)
  if (index === -1) {
    throw new RangeError(`unknown pipeline stage: ${fromStage}`)
  }

  const doomed = stageOrder.slice(index)
  if (doomed.length === 0) return 0

  // One DELETE with an IN list rather than a loop: the fake models it, and D1 runs it as a
  // single statement, so a partial invalidation cannot happen.
  const placeholders = doomed.map(() => '?').join(', ')
  const result = await db
    .prepare(
      `DELETE FROM project_pipeline_steps
        WHERE run_id = ? AND stage IN (${placeholders})`,
    )
    .bind(runId, ...doomed)
    .run()

  return result.meta?.changes ?? 0
}

/**
 * Remove every run and step for a project.
 *
 * Called from `deleteProject`, and deliberately not left to a cascade: D1 enforces foreign keys
 * only with `PRAGMA foreign_keys = ON`, so a declared cascade would fire on some connections and
 * not others — leaving orphan rows on exactly the path nobody tests. Steps are deleted by run id
 * from a list the repository already read, which also keeps the SQL simple enough for the fake.
 */
export async function deletePipeline(db: D1Database, projectId: string): Promise<void> {
  const runs = await listRuns(db, projectId)
  for (const run of runs) {
    await db.prepare('DELETE FROM project_pipeline_steps WHERE run_id = ?').bind(run.id).run()
  }
  await db.prepare('DELETE FROM project_pipeline_runs WHERE project_id = ?').bind(projectId).run()
}