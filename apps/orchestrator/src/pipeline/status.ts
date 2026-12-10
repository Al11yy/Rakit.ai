import {
  GENERATION_STAGES,
  INTERVIEW_STAGES,
  PIPELINE_STAGES,
  sortByStageOrder,
  type PipelineStage,
} from '@rakit/schema'
import type { D1Database } from '@cloudflare/workers-types'
import type { PipelineRun, PipelineStep } from '../repositories/pipeline'
import { getActiveRun, listRuns, listSteps } from '../repositories/pipeline'
import { reserveFor } from './paid-stages'

/**
 * The pipeline's read model: what a client may know about a run without spending anything.
 *
 * **This module never calls the provider.** Every field is derived from rows the P0-2 repository
 * already wrote. That is a requirement rather than a nicety: a status endpoint that fetched
 * anything would be polled by a refresh loop and would bill the account for a progress bar.
 *
 * It also never *writes*. Resuming, cancelling and claiming are separate operations with their
 * own POST handlers; a GET that changed state would make a browser prefetch start a paid run.
 */

/** What a caller sees for one stage. */
export interface StageStatusView {
  stage: string
  part: number
  status: 'pending' | 'running' | 'done' | 'failed' | 'refused' | 'cancelled'
  attempts: number
  /** Milliseconds this stage spent in the last attempt, when it has started. */
  durationMs: number | undefined
  errorCode: string | undefined
  /**
   * Whether the stage's artifact is present.
   *
   * A boolean rather than the artifact itself. A batch artifact is a screen's whole block tree;
   * returning every one of them would make this endpoint's response larger than the project it
   * describes, and a status poll would pay that on every tick.
   */
  hasArtifact: boolean
}

export interface RunStatusView {
  runId: string
  projectId: string
  kind: 'interview' | 'generation'
  status: PipelineRun['status']
  /**
   * The run's budget in the three numbers a client can act on.
   *
   * `reserved` is the headroom the *runner* keeps, surfaced so the editor does not have to
   * re-derive a paid-stage list it does not own. `reserveCall` refuses a call when
   * `used + 1 + reserve > cap`, so a run showing `remaining: 5, reserved: 2` can still afford
   * two more question rounds but not a third — a distinction `remaining` alone cannot express,
   * and one the UI would get wrong by treating every remaining call as spendable on any stage.
   *
   * It is not money already spent: `reserved` never enters `used`, and `remaining` is
   * deliberately `cap - used` (not `cap - used - reserved`) so the two figures do not overlap.
   */
  budget: { used: number; reserved: number; cap: number; remaining: number }
  stages: StageStatusView[]
  /** `done`, `failed`, `refused`, `cancelled` counts, across every stage. */
  counts: Record<'done' | 'failed' | 'cancelled' | 'pending' | 'running', number>
}

export interface PipelineStatusView {
  /**
   * The active run, or `null` when there is none.
   *
   * `null` is a normal answer, not a 404: a project that was never generated has no run, and
   * "there is no pipeline" is exactly what the client needs to render.
   */
  active: RunStatusView | null
  /** The most recent runs, newest first, for a history view. Never includes steps. */
  history: Array<{
    runId: string
    kind: 'interview' | 'generation'
    status: PipelineRun['status']
    createdAt: string
    budgetUsed: number
    budgetCap: number
  }>
}

/**
 * The stages a run of this kind is expected to have, in pipeline order.
 *
 * The full list for the *kind*, not just the stages with rows. A progress bar needs to know how
 * many stages remain, and a stage that has not started has no row — inferring the denominator
 * from the rows would make the bar jump from 1/1 to 1/9 as stages appear.
 *
 * Sliced out of `PIPELINE_STAGES` rather than read from `INTERVIEW_STAGES`, and that is a fix
 * rather than a preference. `INTERVIEW_STAGES` is the list of *required* stages — it omits
 * `interview.diagram` on purpose, because a brief is valid without one — so it is the wrong
 * answer to "which stages does this run have, in order". Using it here meant a diagram row fell
 * through to the leftover branch below, which appends unknown stages last: the one stage whose
 * position genuinely matters was reported *after* the assembly that consumes it. A client
 * rendering the list then showed "Penyusunan akhir" before "Diagram alur", implying the PRD was
 * assembled first and the diagram bolted on afterwards, which is the opposite of the truth.
 *
 * The slice ends at the first `generate.*` stage, so the two families stay independent without
 * a second list to keep in sync with `PIPELINE_STAGES`.
 */
function expectedStages(kind: 'interview' | 'generation'): readonly string[] {
  if (kind === 'generation') return GENERATION_STAGES
  return INTERVIEW_ORDER
}

/**
 * The interview run's full stage list, in order, including the optional diagram.
 *
 * Derived once at module load: `PIPELINE_STAGES` is a frozen const, so filtering it on every
 * status call would allocate the same five-element array per request for no gain.
 */
const INTERVIEW_ORDER: readonly string[] = PIPELINE_STAGES.filter(
  (stage) => !stage.startsWith('generate.'),
)

/**
 * Milliseconds between a step's `started_at` and `updated_at`.
 *
 * A derived figure, and worth being explicit about what it is: the time from the lease being
 * claimed to the row's last write. For a finished stage that is close to the real work time; for
 * a `running` stage it is a lower bound that grows stale. It is *not* the provider's latency and
 * a caller must not label it as such.
 */
function durationOf(step: PipelineStep): number | undefined {
  if (step.startedAt === undefined) return undefined
  const from = Date.parse(step.startedAt)
  const to = Date.parse(step.updatedAt)
  if (!Number.isFinite(from) || !Number.isFinite(to) || to < from) return undefined
  return to - from
}

/**
 * Merge the expected stage list with the rows that exist.
 *
 * The merge direction matters: iterate the *expected* list and look up rows, so a stage that has
 * not run appears as `pending` rather than being absent. Then append any row whose stage this
 * build does not recognise — a step written by a newer deployment must be visible, not dropped
 * from a count that a client may be using to decide whether the run finished.
 */
function buildStages(run: PipelineRun, steps: readonly PipelineStep[]): StageStatusView[] {
  const byKey = new Map<string, PipelineStep[]>()
  for (const step of steps) {
    const key = step.stage
    const list = byKey.get(key) ?? []
    list.push(step)
    byKey.set(key, list)
  }

  const views: StageStatusView[] = []

  for (const stage of expectedStages(run.kind)) {
    const parts = byKey.get(stage)
    if (parts === undefined) {
      views.push({
        stage,
        part: 0,
        status: 'pending',
        attempts: 0,
        durationMs: undefined,
        errorCode: undefined,
        hasArtifact: false,
      })
      continue
    }

    // Screen batches share one stage name with several `part`s, so every row becomes its own view.
    for (const step of sortByStageOrder(parts)) {
      views.push({
        stage: step.stage,
        part: step.part,
        status: step.status,
        attempts: step.attempts,
        durationMs: durationOf(step),
        errorCode: step.errorCode,
        hasArtifact: step.artifact !== undefined,
      })
    }

    byKey.delete(stage)
  }

  /**
   * Whatever is left is a stage this build does not expect — a row from a newer deployment, or a
   * stage renamed since it was written. Appended last and labelled with its own name, because
   * silently discarding it would make the counts disagree with `budget.used`.
   */
  for (const [, parts] of byKey) {
    for (const step of sortByStageOrder(parts)) {
      views.push({
        stage: step.stage,
        part: step.part,
        status: step.status,
        attempts: step.attempts,
        durationMs: durationOf(step),
        errorCode: step.errorCode,
        hasArtifact: step.artifact !== undefined,
      })
    }
  }

  return views
}

function countStages(stages: readonly StageStatusView[]): RunStatusView['counts'] {
  const counts = { done: 0, failed: 0, cancelled: 0, pending: 0, running: 0 }
  for (const stage of stages) {
    if (stage.status === 'done') counts.done += 1
    else if (stage.status === 'failed' || stage.status === 'refused') counts.failed += 1
    else if (stage.status === 'cancelled') counts.cancelled += 1
    else if (stage.status === 'running') counts.running += 1
    else counts.pending += 1
  }
  return counts
}

function toRunView(run: PipelineRun, steps: readonly PipelineStep[]): RunStatusView {
  const stages = buildStages(run, steps)

  /**
   * The reserve the *runner* would ask for right now, computed by the module that owns that
   * rule so the number the client renders is the number `reserveCall` will enforce.
   *
   * Only an interview run reserves: the generation pipeline has no staged finalisation to keep
   * headroom for, and reporting a non-zero reserve there would tell the editor to hold back
   * calls nothing is holding back.
   */
  const reserved = run.kind === 'interview' ? reserveFor(undefined, steps) : 0

  return {
    runId: run.id,
    projectId: run.projectId,
    kind: run.kind,
    status: run.status,
    budget: {
      used: run.budgetUsed,
      reserved,
      cap: run.budgetCap,
      remaining: Math.max(0, run.budgetCap - run.budgetUsed),
    },
    stages,
    counts: countStages(stages),
  }
}

/**
 * The status of a project's pipeline, in either or both kinds.
 *
 * `kind` narrows the response; omitting it reports both, which is what the editor wants — it
 * has an interview panel and a generation panel and does not know which is active.
 *
 * Two queries per kind at most (`getActiveRun` + `listSteps`), plus one for history. No provider
 * call, no write.
 */
export async function pipelineStatus(
  db: D1Database,
  projectId: string,
  options: { kind?: 'interview' | 'generation'; historyLimit?: number } = {},
): Promise<{ interview: RunStatusView | null; generation: RunStatusView | null } & PipelineStatusView> {
  const kinds: Array<'interview' | 'generation'> =
    options.kind === undefined ? ['interview', 'generation'] : [options.kind]

  const active: Partial<Record<'interview' | 'generation', RunStatusView | null>> = {}
  for (const kind of kinds) {
    const run = await getActiveRun(db, projectId, kind)
    if (run === undefined) {
      active[kind] = null
      continue
    }
    active[kind] = toRunView(run, await listSteps(db, run.id))
  }

  const history = await listRuns(db, projectId)
  const limit = Math.min(Math.max(options.historyLimit ?? 5, 1), 20)

  return {
    interview: active.interview ?? null,
    generation: active.generation ?? null,
    active: active[options.kind ?? 'interview'] ?? active.generation ?? null,
    history: history.slice(0, limit).map((run) => ({
      runId: run.id,
      kind: run.kind,
      status: run.status,
      createdAt: run.createdAt,
      budgetUsed: run.budgetUsed,
      budgetCap: run.budgetCap,
    })),
  }
}

/**
 * Every stage name this build knows, in pipeline order.
 *
 * Exported so a test can assert that `PIPELINE_STAGES` and the two sub-lists agree, and so a
 * client rendering a legend does not have to hardcode the list a third time.
 */
export const KNOWN_STAGES: readonly PipelineStage[] = PIPELINE_STAGES
export { GENERATION_STAGES, INTERVIEW_STAGES }