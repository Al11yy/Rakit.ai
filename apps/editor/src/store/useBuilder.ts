import { create } from 'zustand'
import type { Project, Screen } from '../lib/types'
import { SEED_PROJECTS } from '../lib/seed'
import { parseProjectsOrThrowAtStartup, ContractError } from '../lib/parse'
import {
  ApiError,
  generateProject,
  reviseProject,
  listProjects,
  createProject,
  upsertProject,
  patchInterview,
  interviewTurn,
  advanceInterviewStage,
  advanceGenerationStage,
  startGenerationStages,
  // Aliased: the action below shares the name, and inside the store body `deleteProject` would
  // resolve to the action rather than the client.
  deleteProject as removeProject,
  fetchPipelineStatus,
  type GenerationBudgetReport,
  type GenerationStageName,
  type GenerationStageResult,
  type InterviewBudgetReport,
  type InterviewResult,
  type InterviewRefusalDetails,
  type PipelineStatus,
} from '../lib/api'
import {
  INTERVIEW_LIMITS,
  SKIPPED_ANSWER,
  usedBudget,
  buildBriefProjection,
  type InterviewBrief,
  type InterviewTurn,
  type InterviewTranscript,
} from '../lib/contract'

/**
 * `'ledger'` is gone. It was the coin-history view, and there are no coins.
 *
 * `'interview'` is registered here but has no view component in this wave — the rail entry and
 * the panel that renders `questions`/`drafts` land in Wave 3. Registering the value now keeps the
 * store's actions callable from tests and lets the view land without a second store change.
 */
export type View = 'builder' | 'schema' | 'interview'

export type Toast = {
  id: string
  tone: 'ok' | 'warn' | 'danger'
  title: string
  body?: string
}

type RunState = 'idle' | 'running' | 'done' | 'failed'

/**
 * Where the interview is. Distinct from `RunState` because an interview has a shape question
 * rounds move through, and `'questions'` is not a run status.
 *
 * `'failed'` is a terminal-looking state that still admits a retry: `submitAnswers` can be
 * called again with the same round, which is why the transcript is left exactly as it was on
 * failure rather than truncated to the last good turn.
 */
export type InterviewPhase = 'idle' | 'questions' | 'final' | 'refused' | 'failed'

/**
 * A question round's editable drafts, keyed by index.
 *
 * Held separately from `turns` because a draft is not yet a turn: `turns` is the transcript the
 * server counts, and putting half-typed answers in it would spend budget on keystrokes.
 */
export type InterviewDrafts = Record<number, string>

interface InterviewState {
  phase: InterviewPhase
  idea: string
  turns: InterviewTurn[]
  questions: string[]
  understood: string | undefined
  drafts: InterviewDrafts
  brief: InterviewBrief | undefined
  /**
   * The Mermaid source of a finished diagram.
   *
   * `undefined` when the brief has no diagram — either the server dropped one the grammar
   * refused, or the brief was stored before `mermaid` became optional. The panel shows the PRD
   * either way and names the absence, so this is a state to render, not a failure to report.
   */
  mermaid: string | undefined
  /** Revision turns this transcript has completed. Forwarded so the server can price the next. */
  revisions: number
  /** The server's last word on spend. `freshBudget()` until the first answer. */
  budget: InterviewBudgetReport
  /**
   * Paid calls this transcript got nothing usable from.
   *
   * Tracked separately from `budget` because only the client can remember them: a failed call
   * leaves no turn, so the server prices the transcript as unchanged and would fund the same
   * failing call forever. This is sent on every turn as `failedCalls`, and it is what makes the
   * budget the server computes include failures it cannot see in the transcript.
   */
  failedCalls: number
  /**
   * Derived from `budget.remaining`, never computed independently.
   *
   * Kept as a field rather than a selector because both `submitAnswers` and `reviseBrief` must
   * consult it *before* calling the API — a selector would be recomputed on read and could
   * disagree with the value the guard was written against.
   */
  canSpendCall: boolean
  /**
   * The project row this interview belongs to, once the server has named one.
   *
   * Set from the first answer's `projectId` and sent on every request afterwards. This single
   * field is what makes a session one session: the server keys the pipeline run — the budget, the
   * steps, the lease — on the project, so a client that omitted it would get a new project (and a
   * new budget) per request. `undefined` means "not started yet", which is the only state in
   * which it is correct to let the server mint one.
   *
   * It is *not* the same thing as `activeId`. The active project is what the editor is looking at;
   * this is what the transcript is attached to. They coincide once the interview has a project,
   * but an interview can begin with no project at all — the rail's "Rancangan" entry is reachable
   * from an empty account, which is exactly when it matters most.
   */
  projectId: string | undefined
  /**
   * The stage the current finalisation is on, for the waiting line.
   *
   * `undefined` between finalisations. Kept on state rather than local to the action so the
   * panel re-renders as each of the four stages completes, instead of naming "finalisasi" for the
   * whole loop and looking stalled.
   */
  stage: InterviewStageName | undefined
  /**
   * Set when the PRD assembled without its diagram.
   *
   * The diagram is optional, so this is a complete document with one absent section — worth
   * saying out loud, because a missing Mermaid box otherwise reads as a broken panel.
   */
  diagramSkipped: boolean
  /**
   * The run's stages, as the server last reported them.
   *
   * Empty until a status read lands. This is what lets a *refreshed* panel say which stage
   * stopped the PRD instead of a generic line: `error` is a message about a call this client
   * made, and a page that was reloaded made none, so the failure has to be re-read from the run
   * rather than remembered.
   *
   * Populated from `GET /projects/:id/pipeline` and from nothing else — no provider call, and no
   * local guess from the transcript. The transcript cannot name a stage: a paid stage writes its
   * artifact to a step row, not back onto the project.
   */
  stages: InterviewStageView[]
  /**
   * True from the moment the user asks for a PRD until a brief exists or the walk gives up.
   *
   * Stated explicitly rather than inferred from `projectId` plus an absent brief, because that
   * combination is also true of a plain question round: every round now carries a project id, and
   * a round whose questions were just answered has neither questions nor a brief yet. Inferring
   * would have shown the "PRD belum selesai" screen in the middle of a healthy interview.
   *
   * It is what the view branches on, and it is deliberately *not* the same as `state: 'running'`:
   * a resume that stopped half-way is `finalizing: true, state: 'failed'`, which is exactly the
   * state that needs the continue button rather than a spinner.
   *
   * It is also the one field a reload has to *reconstruct*, because nothing in the stored
   * transcript records it: a stage writes its artifact to the pipeline's step row, not back onto
   * the project. `syncPipelineStatus` sets it from the run's own stages for exactly that reason —
   * a refresh mid-finalisation would otherwise restore as an interview that never started one.
   */
  finalizing: boolean
  state: RunState
  error: string | null
  /** Set when a brief could not be persisted; the brief itself is still held in memory. */
  unsavedNotice: string | null
}

/**
 * Every stage an interview run reports, mirrored for the waiting line and the resume list.
 *
 * `interview.questions` is here even though it is not finalisation work: the status endpoint
 * reports the whole run, so a list built from that report starts with the question round. The
 * type is "a stage this client can name", not "a stage this client pays for" — `FINALIZATION_STAGES`
 * below is the narrower list for anything that needs the latter.
 */
export type InterviewStageName =
  | 'interview.questions'
  | 'interview.prd-core'
  | 'interview.prd-supplement'
  | 'interview.diagram'
  | 'interview.assemble'

/**
 * The finalisation stages, in the order the server runs them.
 *
 * A local copy rather than an import from `@rakit/schema`: `FINALIZE_STAGES` lives in the
 * orchestrator's runner, which the editor does not depend on, and `PIPELINE_STAGES` in the schema
 * package also carries the four `generate.*` stages. The list is used to bound a loop, so a drift
 * would show up as a refused stage rather than a silently wrong order.
 */
const FINALIZATION_STAGES: readonly InterviewStageName[] = [
  'interview.prd-core',
  'interview.prd-supplement',
  'interview.diagram',
  'interview.assemble',
]

/**
 * The finalisation stages that hold a paid artifact, derived from the list above.
 *
 * Used for one inference after a reload: a stored *paid* artifact with no brief means a
 * finalisation began and stopped. A question round writes a step row too, so "any artifact"
 * would mistake a finished question round for an unfinished PRD and offer to resume it.
 *
 * `assemble` is excluded because it is free and never written on its own — an artifact there
 * but no brief is not a state the pipeline produces, so it would only ever mask a real signal.
 */
const PAID_STAGE_NAMES: readonly string[] = FINALIZATION_STAGES.filter(
  (stage) => stage !== 'interview.assemble',
)

/**
 * What each stage is called in front of a user.
 *
 * Written as the work it does, not as its identifier: `prd-core` is a name for the pipeline, and
 * a failure line reading `Tahap "interview.prd-supplement" gagal` tells the person who just paid
 * for it nothing at all. Distinct from `subtitle` in the waiting component, which describes the
 * *set* of stages while the loop runs.
 *
 * Keyed by every stage an interview run can report, `questions` included. That one is not a
 * *finalisation* stage — it is the round the user already answered — but the resume screen lists
 * the whole run, so its row appears above the PRD halves. Leaving it out would not hide it: the
 * lookup falls back to the raw identifier, so the first line of the list would read
 * `interview.questions` in front of a user who has never seen a stage name.
 */
const STAGE_LABELS: Record<InterviewStageName, string> = {
  'interview.questions': 'Wawancara',
  'interview.prd-core': 'Bagian inti PRD',
  'interview.prd-supplement': 'Bagian pelengkap PRD',
  'interview.diagram': 'Diagram alur',
  'interview.assemble': 'Penyusunan akhir',
}

/**
 * A stage as the panel shows it, derived from the server's own report.
 *
 * Narrower than `PipelineStageStatus`: the view needs to answer three questions — which stage,
 * how it ended, and whether that ending is the reason the PRD is missing — and nothing else. The
 * `durationMs` and `attempts` the server also sends are deliberately dropped, because this panel
 * never renders them and a field carried "just in case" is a field that silently drifts.
 *
 * `label` is resolved here rather than in the view for the same reason `STAGE_LABELS` exists at
 * all: the name is presentation, but *which* stage failed is domain information, and keeping the
 * lookup next to the pipeline's own vocabulary stops the view from re-deriving it.
 */
export interface InterviewStageView {
  stage: string
  label: string
  status: 'pending' | 'running' | 'done' | 'failed' | 'refused' | 'cancelled'
  /**
   * True for the statuses that stopped the run and can be retried.
   *
   * `refused` counts: the server refused the stage's output as unusable, which is a failure the
   * user can act on by revising the transcript, not a success. `cancelled` does not — its work
   * was superseded, and the next attempt is the one that matters.
   */
  blocked: boolean
}

/* ---------------------------------------------------------------------------------------
 * Staged generation
 *
 * The same shape as the staged finalisation slice, for the same reason: a staged run is a
 * named progress line, and the banner needs to say which stage ran and which batch it is on,
 * not a generic "menyusun aplikasi" that covers a run that may have already failed half its
 * screens. `state` is the lock; `stage`/`batch`/`budget` are the progress line.
 * ------------------------------------------------------------------------------------- */

/**
 * The four `generate.*` stages, in the order the server runs them.
 *
 * A local copy for the same reason `FINALIZATION_STAGES` is: `GENERATION_STAGES` lives in
 * `@rakit/schema` alongside the `interview.*` names, and the list here is used to bound a loop,
 * so a drift shows up as a refused stage rather than a silently wrong order.
 */
const GENERATION_STAGE_ORDER: readonly GenerationStageName[] = [
  'generate.plan',
  'generate.tables',
  'generate.screens',
  'generate.assemble',
]

/** What each stage is called in front of a user — the work it does, not its identifier. */
const GENERATION_STAGE_LABELS: Record<GenerationStageName, string> = {
  'generate.plan': 'Perencanaan aplikasi',
  'generate.tables': 'Skema & tabel',
  'generate.screens': 'Layar aplikasi',
  'generate.assemble': 'Penyusunan akhir',
}

/**
 * The banner for one batch of the screens stage.
 *
 * `index` is 0-based, `total` is the manifest's batch count. Empty when a run is not on the
 * screens stage, and on a run that has no screens to build at all — a `null` total is never a
 * valid answer from the server, so the banner treats an absent `total` as "not batching".
 */
export interface StagedGenerationBatch {
  index: number
  total: number
}

/**
 * The budget as the server last reported it, kept here exactly so the banner can say how many
 * calls remain *out of the generation pool*, not the interview's.
 */
export interface StagedGenerationBudget extends GenerationBudgetReport {
  /** Whether another paid stage fits inside the remaining pool. */
  canSpendCall: boolean
}

export interface StagedGenerationState {
  state: RunState
  /** The project this run is filling. `undefined` until the server mints one on the prompt path. */
  projectId: string | undefined
  /** The stage the run is on, or the one that stopped it. `undefined` between runs. */
  stage: GenerationStageName | undefined
  /** Present while `stage === 'generate.screens'`, for "batch 2 dari 3". */
  batch: StagedGenerationBatch | undefined
  /** Screen ids the run could not produce. Empty on a clean run. */
  missingScreens: string[]
  /** True when at least one screen batch was skipped or degraded. */
  degraded: boolean
  budget: StagedGenerationBudget
  /** The run's stages as the server last reported them, for a resume after refresh. */
  stages: StagedGenerationStageView[]
  /** A human message: progress line while running, the server's words on failure. */
  message: string
  /** Set when the server's own list of contract violations accompanies a failure. */
  issues?: { path: string; message: string }[]
  /**
   * A generation is *started* the moment the user asks for it, so a reload that finds a paid
   * artifact with no assembled project knows a run began and stopped. Like the interview's
   * `finalizing`, this is reconstructed from the run's stages on `syncGenerationStatus`.
   */
  started: boolean
}

/**
 * A generation stage as the panel shows it, derived from the server's own report.
 *
 * Narrower than `PipelineStageStatus`, the same way `InterviewStageView` is: the panel answers
 * three questions — which stage, how it ended, and whether that ending is the reason the app is
 * missing — and nothing else.
 */
export interface StagedGenerationStageView {
  stage: string
  label: string
  status: 'pending' | 'running' | 'done' | 'failed' | 'refused' | 'cancelled'
  blocked: boolean
}

/** A generation pool before the server has reported one. */
function emptyGenerationBudget(): StagedGenerationBudget {
  return { spent: 0, remaining: 0, maxProviderCalls: 0, canSpendCall: false }
}

/** A generation slice before any run is started. */
function emptyStagedGeneration(): StagedGenerationState {
  return {
    state: 'idle',
    projectId: undefined,
    stage: undefined,
    batch: undefined,
    missingScreens: [],
    degraded: false,
    budget: emptyGenerationBudget(),
    stages: [],
    message: '',
    started: false,
  }
}

/** Translate the server's budget into the slice's, deriving the lock. */
function generationBudgetOf(report: GenerationBudgetReport): StagedGenerationBudget {
  return { ...report, canSpendCall: report.remaining > 0 }
}

/** Resolve a stage name to a human label, falling back to the identifier for an unknown one. */
function generationStageLabel(stage: string): string {
  return GENERATION_STAGE_LABELS[stage as GenerationStageName] ?? stage
}

let seq = 0
const uid = (p: string) => `${p}_${(++seq).toString(16).padStart(4, '0')}`

/**
 * The newest status read issued per project, so a stale answer cannot overwrite a fresh one.
 *
 * The `activeId` guard below already drops a read for a project the user has *left*. This covers
 * the case it cannot: two reads for the *same* project in flight at once. Nothing stops that —
 * `restoreInterview` can run again for the project already open (a project re-selected, or a
 * refresh followed closely by a load), and two `GET`s race. Both describe the same run, so the
 * damage is a stale figure rather than a wrong one, but "the older answer arrived last" is a
 * real ordering bug with a cheap fix.
 *
 * A monotonic counter per project rather than an abort signal: the request has already been
 * sent, and cancelling it would save nothing but would throw inside `fetchPipelineStatus` and
 * land in the `catch` that deliberately stays quiet. Dropping the *result* is the whole fix.
 *
 * Module-level and keyed by project because the store is a singleton and the gap this closes is
 * between two calls to one action, not within a single render.
 */
const latestStatusRead = new Map<string, number>()
let statusReadSeq = 0

/**
 * Pull the contract-violation list out of a 422, for display.
 *
 * The server sends `error.details` as `[{ path, message }]` for both `INVALID_SCHEMA` and
 * `REVISION_DROPPED_DATA`. `details` is typed `unknown` on the client because not every error
 * carries a list — a provider failure carries none — so this validates the shape rather than
 * asserting it, and returns `undefined` rather than `[]` when there is nothing to show. The
 * difference matters to the caller: an empty list would render an empty bulleted section.
 *
 * A cap of five is deliberate. The server sends every issue at once so the user can fix them in
 * one pass, but a tree with forty violations would push the retry button off-screen; the first
 * five carry the pattern, and the preview scrolls if the user wants the rest.
 */
function issuesFrom(details: unknown): { path: string; message: string }[] | undefined {
  if (!Array.isArray(details)) return undefined
  const parsed = details.flatMap((issue) => {
    if (typeof issue !== 'object' || issue === null) return []
    const { path, message } = issue as { path?: unknown; message?: unknown }
    if (typeof path !== 'string' || typeof message !== 'string') return []
    return [{ path, message }]
  })
  return parsed.length === 0 ? undefined : parsed.slice(0, 5)
}

/**
 * The budget before the server has said anything.
 *
 * Local on purpose: the client must not invent a spend, but it also cannot start with
 * `remaining: 0`, or the first question round would look unaffordable. `maxProviderCalls` is a
 * static cap, not a spend, so mirroring it here is honest — it describes what the server will
 * allow, and the first answer overwrites it with what the server says was spent.
 */
function freshBudget(): InterviewBudgetReport {
  return {
    spent: 0,
    remaining: INTERVIEW_LIMITS.maxProviderCalls,
    maxProviderCalls: INTERVIEW_LIMITS.maxProviderCalls,
    failedCalls: 0,
  }
}

/**
 * How many calls this transcript has paid for and got nothing from.
 *
 * Read from state rather than from the budget's own field, because the two answer different
 * questions: `budget` is the server's last word, while this is what the *next* request must
 * declare. It survives a response that omits the field (an older server) and it is what the
 * failure path increments, so a transcript that failed twice keeps saying so even after a reload
 * that rebuilt `budget` from the project row.
 *
 * Falls back through the budget on purpose: if a future server reports the number without the
 * store having tracked it, the server's figure is the better one to send back.
 */
function failedCallsOf(interview: Pick<InterviewState, 'failedCalls' | 'budget'>): number {
  return Math.max(0, Math.trunc(interview.failedCalls ?? interview.budget.failedCalls ?? 0))
}

/**
 * Project the in-memory interview down to what is worth storing.
 *
 * The asymmetry is deliberate. `drafts` is dropped (half-typed answers are not worth a write, and
 * restoring them would put text in a box the server never priced), `budget` is dropped (it is
 * derived, and a stored counter would be a second source of truth), and `mermaid` is dropped
 * because it already rides on the brief.
 *
 * A transcript with nothing in it is stored as `undefined` so `restoreInterview` treats the
 * project as having no interview at all — an empty object would restore an empty panel that looks
 * like a real, abandoned session.
 *
 * `failedCalls` is stored, unlike `budget`, for the one reason that separates them: `budget.spent`
 * can be recomputed from the turns, and this cannot. A call that failed produced no turn, so if
 * this number is not written down it is simply gone after a reload, and the budget it was supposed
 * to bound grows back. It is written unconditionally rather than only when non-zero, because the
 * schema defaults it and a row without it is ambiguous between "no failures" and "an older client".
 */
function buildStoredTranscript(interview: InterviewState): InterviewTranscript | undefined {
  if (interview.idea === '' && interview.turns.length === 0) return undefined
  return {
    idea: interview.idea,
    turns: interview.turns.map((turn) => ({ question: turn.question, answer: turn.answer })),
    questions: [...interview.questions],
    ...(interview.understood !== undefined ? { understood: interview.understood } : {}),
    revisions: interview.revisions,
    failedCalls: interview.failedCalls,
    /**
     * Carried so the id survives a reload *and* a project switch.
     *
     * It is already in state, but state is rebuilt from this row: `restoreInterview` has no other
     * source for it. Dropping it here left a restored transcript that could be read but not
     * advanced — the staged finalisation puts the id in the path, so a refresh mid-finalisation
     * lost the only handle the resume button needs.
     *
     * Absent when the server never named one: `persistInterview` runs before the first round
     * answers, so a transcript can be stored without ever having been sent anywhere.
     */
    ...(interview.projectId === undefined ? {} : { projectId: interview.projectId }),
  }
}

/**
 * The round on screen as transcript turns — but only when the user actually typed in it.
 *
 * Used by `finalizeInterview` to recover answers that a failed submit rolled out of `turns`
 * while leaving them in `drafts`. The "only when typed" condition is what keeps it from
 * inventing a round that does not exist: `questions` is populated as soon as a round arrives,
 * so a user who reads five fresh questions and immediately presses "Cukup, buat PRD sekarang"
 * would otherwise send five `[dilewati]` turns describing a round they never engaged with.
 * That is a different request from the one they made, and it spends transcript slots on it.
 *
 * A blank box within a round the user *did* fill is still "no preference", encoded as the
 * sentinel — the same rule `submitAnswers` applies, so the two buttons cannot disagree about
 * what an empty answer means.
 */
function pendingAnsweredRound(interview: InterviewState): InterviewTurn[] {
  const typed = interview.questions.some((_, i) => (interview.drafts[i] ?? '').trim() !== '')
  if (!typed) return []

  return interview.questions.map((question, i) => {
    const draft = interview.drafts[i]?.trim()
    return {
      question,
      answer: draft === undefined || draft === '' ? SKIPPED_ANSWER : draft,
    }
  })
}

/**
 * The interview state a brand-new transcript starts from.
 *
 * A function rather than a shared const so `startInterview` cannot hand two transcripts the same
 * `drafts` object — the store is mutable and a leaked reference would make one interview's
 * keystrokes appear in another's.
 */
function emptyInterview(): InterviewState {
  return {
    phase: 'idle',
    idea: '',
    turns: [],
    questions: [],
    understood: undefined,
    drafts: {},
    brief: undefined,
    mermaid: undefined,
    revisions: 0,
    budget: freshBudget(),
    failedCalls: 0,
    canSpendCall: true,
    projectId: undefined,
    stage: undefined,
    stages: [],
    diagramSkipped: false,
    finalizing: false,
    state: 'idle',
    error: null,
    unsavedNotice: null,
  }
}

/**
 * Turn any thrown value into the interview's failure fields.
 *
 * Returns a patch rather than calling `set`, because every caller needs to fold other state into
 * the same update (rolling `turns` back, for instance) and two `set` calls would render twice with
 * the transcript briefly in the wrong state.
 *
 * A failure can mean two very different things, and the budget must move for exactly one of them:
 *
 *   - the request was refused before any provider call, either by the server's checks or by the
 *     client's own guards — genuinely nothing was spent;
 *   - the request reached the provider and then failed, and a gateway timeout is the likeliest of
 *     these: the call is real, and the provider charged for it.
 *
 * This patch used to leave the budget alone for *both*, because it could not tell them apart. The
 * consequence was a transcript that could not remember a paid failure: repeat a finalisation that
 * times out and each attempt costs a call while `spent` never moves, so the guard that exists to
 * bound spending never stops anything. That is not hypothetical — the interview log has two
 * consecutive `providerStatus: 504` finalisations describing themselves as "4 of 6".
 *
 * The server now says which case it is. A charged failure returns `details.charged: true` with a
 * `budget` already counting the attempt, and this mirrors it and raises `failedCalls` so the next
 * request declares it. A failure without that field spent nothing and is left alone, exactly as
 * before — incrementing there would overcharge a round the user could safely retry for free.
 *
 * `canSpendCall` follows `budget.remaining` in both branches for the same reason it always did:
 * it is derived, and only a server figure may move it.
 */
function failurePatch(
  error: unknown,
  current: Pick<InterviewState, 'failedCalls' | 'budget'>,
): Partial<InterviewState> {
  if (error instanceof ApiError) {
    /**
     * A refusal is a successful call with an unusable answer: the provider was reached and
     * charged, and the API attaches the updated budget to the error for exactly this reason.
     * Mirroring it here is what keeps `canSpendCall` honest after a refusal — without it the
     * client would offer one more round than the server will fund.
     *
     * It is *not* counted as a failed call: the transcript recorded the round, so the server's own
     * arithmetic already prices it, and counting it twice would charge the user for one answer.
     */
    if (error.code === 'LLM_REFUSED') {
      const budget = (error.details as InterviewRefusalDetails | undefined)?.budget
      return {
        phase: 'refused',
        state: 'failed',
        error: error.message,
        ...(budget === undefined ? {} : { budget, canSpendCall: budget.remaining > 0 }),
      }
    }

    /**
     * A charge the provider collected and the transcript cannot show.
     *
     * `failedCalls` takes the server's number when it sent one, rather than adding to a local
     * tally that a reload may have reset — the two must agree, and the server counted this exact
     * attempt. The local fallback (`current.failedCalls + 1`) exists only for a response that
     * reports a charge without a budget, which no current server sends.
     */
    const charged = readChargedFailure(error)
    if (charged !== undefined) {
      const failedCalls =
        charged.budget?.failedCalls ?? Math.max(current.failedCalls, failedCallsOf(current)) + 1
      return {
        phase: 'failed',
        state: 'failed',
        error: error.message,
        failedCalls,
        ...(charged.budget === undefined
          ? {}
          : { budget: charged.budget, canSpendCall: charged.budget.remaining > 0 }),
      }
    }

    return { phase: 'failed', state: 'failed', error: error.message }
  }

  return {
    phase: 'failed',
    state: 'failed',
    error: 'Wawancara tidak dapat dilanjutkan. Periksa koneksi lalu coba lagi.',
  }
}

/**
 * The budget the API attached to a failure it billed for, or `undefined`.
 *
 * Validated rather than cast: `details` is `unknown` on the client, and this decides whether the
 * user is told a call was spent. A shape that does not parse is treated as "not charged", which
 * understates the bill rather than inventing one — the conservative direction for a number the
 * user is asked to trust.
 */
function readChargedFailure(
  error: ApiError,
): { budget?: InterviewBudgetReport } | undefined {
  const details = error.details
  if (details === null || typeof details !== 'object') return undefined
  if ((details as { charged?: unknown }).charged !== true) return undefined

  const candidate = (details as { budget?: unknown }).budget
  if (candidate === null || typeof candidate !== 'object') return {}
  const budget = candidate as Partial<InterviewBudgetReport>
  const isNumber = (v: unknown): v is number => typeof v === 'number' && Number.isFinite(v)
  if (!isNumber(budget.spent) || !isNumber(budget.remaining) || !isNumber(budget.maxProviderCalls)) {
    return {}
  }
  return {
    budget: {
      spent: budget.spent,
      remaining: budget.remaining,
      maxProviderCalls: budget.maxProviderCalls,
      ...(isNumber(budget.failedCalls) ? { failedCalls: budget.failedCalls } : {}),
    },
  }
}

/**
 * Seed data is parsed exactly once, at module load. It is authored in this repo rather than
 * produced by a model, so a failure here is a coding error and throws loudly instead of
 * degrading to an empty app — an app that renders nothing is far harder to diagnose than
 * one that names the seed field that broke the contract.
 *
 * The seed is now a *fallback*, not the source of truth: `loadProjects` replaces it with what
 * the server holds as soon as that call answers. It stays visible until then so the first
 * paint is not an empty rail, and it stays as the offline result if the server is unreachable.
 */
const INITIAL_PROJECTS = parseProjectsOrThrowAtStartup(SEED_PROJECTS)

/**
 * How a failed load is described to the user.
 *
 * `NetworkError` here almost always means the Worker is unreachable or CORS rejected the
 * origin — not that the user did anything wrong. Naming that possibility is the difference
 * between a fixable setup problem and a mystery.
 */
function loadFailureMessage(error: unknown): string {
  if (error instanceof ApiError) return error.message
  if (error instanceof ContractError) return error.message
  return 'Tidak dapat menghubungi server. Periksa koneksi, atau pastikan origin editor diizinkan Worker.'
}

/**
 * Where the user was, so a refresh puts them back.
 *
 * This exists because of a reproducible bug: an interview could be completed, the browser
 * refreshed, and the app came back on the **Editor** view with an empty canvas — "0 tables,
 * 0 screens" — while the interview itself was safely stored on the project. The transcript was
 * never lost; the *location* was. `view` lives only in memory and defaulted to `'builder'` on
 * every load, so the stored transcript was never shown.
 *
 * Deliberately `localStorage` and not D1. This is a UI preference, not domain data: it describes
 * where this browser was looking, not what the project is. Storing it server-side would put a
 * per-device setting into the project document and change the API contract to carry it.
 *
 * Every read is defensive. `localStorage` throws in private-mode Safari and when disabled by
 * policy, and it holds arbitrary strings a user or an older build may have written — so a bad
 * value must degrade to "no preference", never to a crash on first paint.
 */
const VIEW_STORAGE_KEY = 'rakit.view'
const ACTIVE_ID_STORAGE_KEY = 'rakit.activeId'
/**
 * The in-progress interview, kept in the browser as a crash/refresh net.
 *
 * This is not a second source of truth for the *transcript* — the project row is, and
 * `persistInterview` writes it. This key exists for the window the server cannot cover: the
 * answers a user is currently typing, and the round they just sent whose provider call has not
 * returned yet. Those live only in memory, so before this key a failed call plus a refresh lost
 * them outright.
 *
 * Deliberately `localStorage` and not the database: a draft is written on every keystroke, and
 * a network round trip per character would be a worse bug than the one being fixed.
 */
const INTERVIEW_DRAFT_STORAGE_KEY = 'rakit.interviewDraft'

const KNOWN_VIEWS: readonly View[] = ['builder', 'schema', 'interview']

function readStorage(key: string): string | null {
  try {
    return globalThis.localStorage?.getItem(key) ?? null
  } catch {
    // Disabled, private mode, or no DOM at all (unit tests). No preference is a valid answer.
    return null
  }
}

function writeStorage(key: string, value: string): void {
  try {
    globalThis.localStorage?.setItem(key, value)
  } catch {
    // A preference that cannot be saved is not worth surfacing: the app works, it just
    // forgets where the user was.
  }
}

/** A stored view, or `undefined` when absent or not one we recognise. */
function storedView(): View | undefined {
  const raw = readStorage(VIEW_STORAGE_KEY)
  return KNOWN_VIEWS.includes(raw as View) ? (raw as View) : undefined
}

/** A stored project id, or `undefined` when absent or blank. */
function storedActiveId(): string | undefined {
  const raw = readStorage(ACTIVE_ID_STORAGE_KEY)?.trim()
  return raw === undefined || raw === '' ? undefined : raw
}

/**
 * A local interview draft: the round on screen plus whatever is typed into it.
 *
 * `projectId` is what makes it safe to keep one of these at a time. A draft belongs to the
 * project it was typed under, so switching projects discards it rather than restoring one
 * project's answers into another's boxes — the same hazard `restoreInterview` guards against
 * for the stored transcript.
 */
interface InterviewDraftSnapshot {
  projectId: string
  idea: string
  questions: string[]
  drafts: InterviewDrafts
}

/**
 * Read the local draft, or `undefined` if there is none or it is unreadable.
 *
 * Parsed defensively and never trusted: `localStorage` is user-writable and survives across
 * deployments, so a snapshot from an older shape would otherwise be spread straight into store
 * state. A malformed value is treated as absent — the user loses a draft, which is exactly what
 * they would have had without this key, and the alternative is a crash on load.
 */
function readInterviewDraft(): InterviewDraftSnapshot | undefined {
  const raw = readStorage(INTERVIEW_DRAFT_STORAGE_KEY)
  if (raw === null) return undefined

  try {
    const parsed: unknown = JSON.parse(raw)
    if (typeof parsed !== 'object' || parsed === null) return undefined
    const candidate = parsed as Partial<InterviewDraftSnapshot>
    if (typeof candidate.projectId !== 'string' || typeof candidate.idea !== 'string') {
      return undefined
    }
    if (!Array.isArray(candidate.questions)) return undefined

    return {
      projectId: candidate.projectId,
      idea: candidate.idea,
      questions: candidate.questions.filter((q): q is string => typeof q === 'string'),
      drafts:
        typeof candidate.drafts === 'object' && candidate.drafts !== null
          ? Object.fromEntries(
              Object.entries(candidate.drafts).filter(
                (entry): entry is [string, string] => typeof entry[1] === 'string',
              ),
            )
          : {},
    }
  } catch {
    return undefined
  }
}

/** Persist the draft, or clear the key when there is nothing worth keeping. */
function writeInterviewDraft(snapshot: InterviewDraftSnapshot | undefined): void {
  try {
    if (snapshot === undefined) {
      globalThis.localStorage?.removeItem(INTERVIEW_DRAFT_STORAGE_KEY)
      return
    }
    globalThis.localStorage?.setItem(INTERVIEW_DRAFT_STORAGE_KEY, JSON.stringify(snapshot))
  } catch {
    // A draft that cannot be saved leaves the app fully working; it only removes the safety net.
  }
}

interface BuilderState {
  projects: Project[]
  activeId: string
  view: View
  toasts: Toast[]
  /** Which inspectable block is selected, per screen. */
  selectedBlockId: string | null
  inspectOpen: boolean
  /**
   * Which of the active project's screens the preview is showing, by id.
   *
   * Held by id rather than by index, and *not* reset on generation. Generation replaces the
   * project wholesale and assigns fresh screen ids, so an id that no longer resolves falls back
   * to the first screen — see `activeScreenId`. Index-based state would survive regeneration by
   * accident and land the user on an unrelated screen; an unresolvable id is at least detectable.
   */
  activeScreenId: string | null

  /**
   * `issues` is the server's own list of contract violations, for a 422.
   *
   * Without it a failed generation could only say "Model mengembalikan struktur yang tidak
   * sesuai kontrak", which is true and useless: it does not say *which* field, so the only
   * available response was to rephrase and hope. The server already computes the list and
   * already sends it in `error.details`; it was being discarded one layer up, in the store.
   *
   * Optional rather than required because every writer replaces the whole `generation` object
   * rather than merging into it — so an absent field clears on the next run, and no site can
   * carry a previous failure's issues into a fresh attempt.
   */
  generation: {
    state: RunState
    stage: number
    message: string
    issues?: { path: string; message: string }[]
  }

  /**
   * The staged generation, kept **beside** `generation` rather than replacing it.
   *
   * `generation` describes the legacy single-call path (`/generate`), which stays for
   * compatibility with older clients and with the plain-prompt flow this editor still offers.
   * The staged path answers a different shape — a run with named stages, its own budget pool and
   * screen batches — and folding the two into one object would force every consumer to branch on
   * which path produced the numbers. `generation` therefore keeps its meaning exactly; a new
   * reader that wants the staged run reads `stagedGeneration`.
   *
   * `state: 'running'` is what locks editing: an autosave that wrote its own `screens` over an
   * assembled result is the data-loss case the lock exists to prevent. The lock is released by
   * the same action that settles the run, and never by a timer.
   */
  stagedGeneration: StagedGenerationState
  publish: { state: RunState; message: string }
  revision: { state: RunState; message: string }
  hasGenerated: boolean

  /**
   * Whether `projects` reflects the server yet. The rail shows seed data until this is true,
   * so a load failure is visible rather than looking like a working app with four projects.
   */
  loaded: boolean
  loading: boolean
  loadError: string | null
  /** A save is in flight. Kept separate from `loading` so the two indicators cannot collide. */
  saving: boolean
  saveError: string | null

  /**
   * The project the editor is showing, or `undefined` when the server returned none.
   *
   * `undefined` is a real state, not a defensive flourish: a fresh account has zero projects,
   * and the editor is loaded before its first one exists. The seed masks that locally, so
   * every component that read `activeProject()` unguarded crashed the moment the list came
   * back empty from a real D1 — a white screen, not a "no projects yet" message. Callers must
   * handle the undefined case; `App` renders `EmptyState` for it.
   */
  activeProject: () => Project | undefined

  /**
   * The screen the preview should render, or `undefined` when the project has none.
   *
   * Resolves `activeScreenId` against the project, falling back to the first screen so a stale
   * id — one belonging to a project the user has since left, or to a project that has since been
   * regenerated — cannot leave the preview blank.
   */
  activeScreen: () => Screen | undefined

  setView: (v: View) => void
  setActive: (id: string) => void
  setActiveScreen: (id: string) => void
  selectBlock: (id: string | null) => void
  toggleInspect: (open?: boolean) => void
  updateBlock: (
    blockId: string,
    patch: { title?: string; body?: string; accent?: 'warn' | 'action' | 'ok' | undefined },
  ) => void

  loadProjects: () => Promise<void>
  runGeneration: (prompt: string) => Promise<void>

  /**
   * Generate this project's schema from its finished PRD (M-10).
   *
   * A separate action from `runGeneration` because it is a different operation on a different
   * subject: `runGeneration` reads a description and *creates* a project, while this reads a
   * brief and *completes* one. Sharing an action would force a branch on "is there a brief"
   * inside the create path, which is exactly the seam that produced the split this closes.
   *
   * Resolves without throwing: failures are reported as toasts, matching every other action here.
   */
  runGenerationFromBrief: () => Promise<void>

  /**
   * Generate by walking the staged pipeline, one paid call at a time.
   *
   * `prompt` non-empty starts the plain-prompt path (plan → tables → screens → assemble);
   * an empty `prompt` with the active project's brief starts the brief path (tables → screens →
   * assemble, no plan). The two share this one action because everything after the first stage
   * is identical, and a caller should not have to choose an entry point by whether a PRD exists.
   *
   * `retry`/`batch` resume a run that stopped: `retry` is the user's consent to re-attempt a
   * failed stage (and is sent on every call of a resumed walk, exactly as the interview loop
   * does), `batch` narrows a screens retry to the missing batch so completed screens are never
   * re-paid for and never overwritten.
   */
  runStagedGeneration: (
    prompt: string,
    options?: { retry?: boolean; batch?: number },
  ) => Promise<void>

  /** Renames the active project; resolves `true` once the server has accepted the new name. */
  renameProject: (name: string) => Promise<boolean>

  /**
   * Removes a project from D1, then from the list.
   *
   * Resolves `true` once the server has it gone; `false` leaves the list exactly as it was, so
   * a failed delete cannot make a project look removed while the next reload brings it back.
   * The caller owns the confirmation — this performs whatever it is asked to.
   */
  deleteProject: (id: string) => Promise<boolean>

  /**
   * The AI-free way to start a project, behind the rail's "+ Proyek baru".
   *
   * The button used to be decoration — it had no handler at all, so it looked broken to anyone
   * who pressed it. Generation is the only other path to a new project and it is locked on
   * some deployments, which left those deployments unable to create one through the UI at all.
   * This creates an empty project directly, so the editor is never a dead end.
   */
  createBlankProject: () => Promise<void>

  runRevision: (prompt: string) => Promise<void>
  runPublish: () => Promise<void>

  interview: InterviewState

  /**
   * Begin a transcript. Clears any previous one so a second interview cannot inherit a spent
   * budget it did not earn.
   */
  startInterview: (idea: string) => void

  /**
   * Send one round of answers.
   *
   * Rolls `turns` back on failure so a retry re-sends the same round. Without that, a failed
   * call would leave the round recorded as answered, and the retry would send a transcript the
   * server prices differently from the one the user believes they are continuing.
   */
  submitAnswers: (answers: string[]) => Promise<void>

  /**
   * Record one keystroke in the current round.
   *
   * Drafts are kept apart from `turns` so a half-typed answer is never sent: the transcript is
   * what the server prices, and an answer only becomes a turn when the round is submitted.
   */
  setDraft: (index: number, value: string) => void

  /** Ask for the PRD. Allowed at any point — not only at the question cap. */
  finalizeInterview: () => Promise<void>

  /**
   * Walk the staged finalisation to completion for a project.
   *
   * Separate from `finalizeInterview` because it is a different operation on a different input:
   * `finalizeInterview` sends the transcript and asks the server to begin, while this addresses
   * the project by id and advances whatever stage is outstanding. That split is what makes the
   * loop resumable — a refresh calls this again and the server answers `cached` for the stages
   * already done.
   */
  runFinalizationStages: (
    projectId: string,
    options?: { retry?: boolean },
  ) => Promise<void>

  /**
   * Continue a finalisation that was interrupted, from whatever stage is outstanding.
   *
   * Does nothing when there is no project or a brief already exists. A no-op is the right answer
   * for "there is nothing to resume", and it means the panel can wire a button to it without
   * first proving the state.
   */
  resumeFinalization: () => Promise<void>

  /**
   * Continue a staged generation that stopped, from whatever stage or batch is outstanding.
   *
   * A no-op when there is no project or the run is still `running`; the panel wires a button to
   * it without first proving the state, mirroring `resumeFinalization`.
   */
  resumeStagedGeneration: (options?: { batch?: number }) => Promise<void>

  /**
   * Reconcile the staged generation slice with the pipeline's own record of the run.
   *
   * The free read that makes a reload recoverable: the server answers from rows and calls no
   * provider, and the slice's budget and stage come from the run rather than from the client's
   * re-derivation — which cannot see a stored artifact and would under-report what was spent.
   */
  syncGenerationStatus: (projectId: string) => Promise<void>

  /** Stop a running staged generation, marking the run for pause server-side. */
  stopStagedGeneration: () => void

  /** Revise the finished PRD. Never sends `finalize: true`; that was the defect. */
  reviseBrief: (instruction: string) => Promise<void>

  resetInterview: () => void

  /**
   * Mirror one server answer onto state. Internal to the three actions above, but on the state
   * so a test can drive it directly without a network fake.
   */
  applyInterviewResult: (result: InterviewResult, wasRevision?: boolean) => void

  /**
   * Save the interview as it currently stands onto the active project.
   *
   * Takes no argument on purpose: it reads the live state, so the transcript and the brief are
   * always written from the same snapshot. Passing them separately would let two writers race, and
   * the loser would resurrect a stale transcript over a newer brief (or the reverse).
   *
   * A finished interview keeps its transcript — it is what lets the panel render the Q&A next to
   * the PRD after a reload. Only `questions` is emptied, because there is no pending round left.
   */
  persistInterview: () => Promise<void>

  /**
   * Restore a project's stored interview into the panel.
   *
   * Does not call the provider: `questions`, `understood` and the transcript were stored when they
   * were produced, precisely so returning to a project costs nothing.
   */
  restoreInterview: (projectId: string) => void

  /**
   * Reconcile the panel with the pipeline's own record of the run.
   *
   * The transcript stored on the project row says what the user *answered*; it cannot say what
   * the finalisation did after that, because a stage writes its artifact to the pipeline's step
   * row rather than back onto the transcript. So a reload in the middle of a finalisation used
   * to come back as "an interview with a transcript and no brief", which is indistinguishable
   * from an interview that was never finalised — and the panel offered to ask for a fresh
   * question round instead of resuming the three quarters of a PRD already paid for.
   *
   * This is the read that closes it, and it is free: the server answers from rows and calls no
   * provider. Three things follow from it:
   *
   * 1. `budget` becomes the *server's* numbers (`used`/`reserved`/`remaining`) rather than the
   *    client's re-derivation. A refreshed editor was recomputing spend from the stored
   *    transcript, which cannot see a stage artifact and therefore under-reported it.
   * 2. `finalizing` is set when the run holds a paid artifact but no brief has arrived, which is
   *    exactly the state that must show the resume screen rather than the question screen.
   * 3. A stage reported `failed` keeps the resume button meaningful, so the error the user sees
   *    on return names the stage that actually failed.
   *
   * Deliberately tolerant: a status read that throws leaves the panel exactly as the transcript
   * restored it. This endpoint being unreachable is a reason to show less, never a reason to
   * discard a transcript that is sitting safely in memory.
   */
  syncPipelineStatus: (projectId: string) => Promise<void>

  dismissToast: (id: string) => void
}

export const useBuilder = create<BuilderState>((set, get) => ({
  projects: INITIAL_PROJECTS,
  activeId: INITIAL_PROJECTS[0].id,
  view: 'builder',
  toasts: [],
  selectedBlockId: null,
  inspectOpen: false,
  activeScreenId: null,

  generation: { state: 'idle', stage: 0, message: '' },
  stagedGeneration: emptyStagedGeneration(),
  publish: { state: 'idle', message: '' },
  revision: { state: 'idle', message: '' },
  hasGenerated: true,

  interview: emptyInterview(),

  loaded: false,
  loading: false,
  loadError: null,
  saving: false,
  saveError: null,

  activeProject: () => {
    const { projects, activeId } = get()
    return projects.find((p) => p.id === activeId) ?? projects[0]
  },

  /**
   * Falls back to the first screen rather than returning undefined when `activeScreenId` does
   * not resolve. A project with screens must always show one: generation assigns new screen ids
   * on every run, and a preview that went blank until the user picked again would look like the
   * generation had failed.
   */
  activeScreen: () => {
    const project = get().activeProject()
    if (project === undefined) return undefined
    const { activeScreenId } = get()
    return project.screens.find((s) => s.id === activeScreenId) ?? project.screens[0]
  },

  setView: (view) => {
    /**
     * Written through so a refresh returns to this view. Deliberately not awaited or guarded by
     * the `state` flags: it is a synchronous preference write with no failure the user could act
     * on, and gating it behind a store transition would add a render for nothing.
     */
    writeStorage(VIEW_STORAGE_KEY, view)
    set({ view })
  },
  setActive: (activeId) => {
    writeStorage(ACTIVE_ID_STORAGE_KEY, activeId)
    /**
     * The current view is preserved, which is a deliberate change from forcing `'builder'`.
     *
     * Selecting a project is how a user resumes work, and the app used to answer it by throwing
     * them into the editor canvas regardless of where they were. Combined with `view` defaulting
     * to `'builder'` on load, that made an in-progress interview look lost while it sat safely in
     * storage. Staying put is also the less surprising rule: the rail selects a *project*, not a
     * *view*, and the view has its own controls directly above it.
     *
     * `selectedBlockId` and `inspectOpen` are still cleared, because they refer to a block in the
     * project being left and would otherwise select whatever now shares that id.
     */
    set((s) => ({
      activeId,
      selectedBlockId: null,
      /**
       * Cleared for the same reason `selectedBlockId` is: the screen belongs to the project being
       * left. Clearing rather than keeping means the next project opens on its first screen,
       * which is the only screen guaranteed to exist.
       */
      activeScreenId: null,
      inspectOpen: false,
      view: s.view,
    }))
    /**
     * Bring the target project's interview back with it. A project that stored nothing leaves the
     * current panel untouched, so switching to an interview-less project does not wipe a
     * transcript the user is partway through.
     */
    get().restoreInterview(activeId)
  },
  /**
   * Switching screens clears the block selection for the same reason `setActive` does: the
   * selected block belongs to the screen being left, and block ids are only unique *within* a
   * screen, so the same id can name a different block on the screen being entered.
   */
  setActiveScreen: (activeScreenId) => set({ activeScreenId, selectedBlockId: null }),
  selectBlock: (selectedBlockId) => set({ selectedBlockId }),
  toggleInspect: (open) =>
    set((s) => ({ inspectOpen: open ?? !s.inspectOpen, selectedBlockId: open === false ? null : s.selectedBlockId })),

  /**
   * Replace the project list with the server's.
   *
   * A failure leaves the seed in place and records why. The app stays usable for reading and
   * for the free edit path; only the actions that need the server (generate, revise, publish)
   * will fail, and they say so themselves. Blanking the list instead would make a transient
   * network blip look like data loss.
   *
   * `activeId` is only changed if the id it points at no longer exists — otherwise the user's
   * selection would jump on every refresh.
   */
  loadProjects: async () => {
    set({ loading: true, loadError: null })
    try {
      const projects = await listProjects()
      set((s) => {
        /**
         * Three candidates for the active project, in order of authority: what this session
         * already chose, then what the last session chose (a refresh is a new session), then the
         * server's own ordering. The stored id is only a *hint* — it is validated against the
         * server's list, so a project deleted in another tab cannot leave the editor pointing at
         * a row that no longer exists.
         */
        const stored = storedActiveId()
        const preferred = [s.activeId, stored].find(
          (id): id is string => id !== undefined && projects.some((p) => p.id === id),
        )
        return {
          projects,
          activeId: preferred ?? projects[0]?.id ?? s.activeId,
          loaded: true,
          loading: false,
        }
      })
      /**
       * Restore after the list is in place, because `restoreInterview` reads the project off
       * `projects` — before this `set` the freshly loaded transcripts are not visible to it.
       */
      get().restoreInterview(get().activeId)

      /**
       * Put the user back on the view they left, if it still makes sense for this project.
       *
       * Two rules, both learned from the bug this fixes:
       *
       * 1. A stored view wins, because the user chose it. It is what makes a refresh mid-interview
       *    land back on the interview instead of the editor canvas.
       * 2. With no stored view, an *unfinished* interview opens itself. A fresh session has no
       *    preference, and a transcript with a pending round or turns is work the user cannot
       *    otherwise find — the rail entry is easy to miss, and it reads as "Rancangan", not
       *    "your interview is still here".
       *
       * A finished interview does **not** force its view: the PRD is stored on the project and is
       * reachable from there, so the user is not losing a live session by landing on the editor.
       *
       * "Finished" is `brief !== undefined`, not "has no turns" — a completed interview keeps its
       * transcript so the Q&A can render beside the PRD, so a turn count alone would classify
       * every finished interview as still in progress and open the panel on every refresh.
       */
      const interview = get().interview
      const unfinished = interview.brief === undefined
      const hasWork = interview.turns.length > 0 || interview.questions.length > 0
      const nextView = storedView() ?? (unfinished && hasWork ? 'interview' : undefined)
      if (nextView !== undefined && nextView !== get().view) {
        set({ view: nextView })
      }
    } catch (error) {
      set({ loading: false, loadError: loadFailureMessage(error) })
    }
  },

  /**
   * Rename the active project and save it, resolving `true` only once D1 has it.
   *
   * The rename applies to local state first so the new name appears the instant the user
   * presses Enter, but this one returns a promise where `updateBlock` fires and forgets: a
   * rename is a deliberate, once-per-session action, so a silent failure would leave the user
   * believing a name is saved when it is not. The `false` lets the top bar say so and revert.
   */
  renameProject: async (name) => {
    const current = get().activeProject()
    if (current === undefined) return false

    const trimmed = name.trim()
    // An empty title leaves the project unnameable in the rail and the top bar, so it is
    // rejected rather than saved. Returning `false` rather than `true` keeps the caller from
    // closing the editor as if it had worked.
    if (trimmed === '') return false

    // Unchanged is not an error, but it is also not worth a round trip to D1.
    if (trimmed === current.name) return true

    const previous = current.name
    set((s) => ({
      projects: s.projects.map((p) =>
        p.id === s.activeId ? { ...p, name: trimmed, updatedAt: 'baru saja' } : p,
      ),
    }))

    try {
      /**
       * `PUT` with the whole project, because that is the server's contract. The rename is only
       * a change in `name`; everything else is sent back as held so a concurrent edit in the
       * inspector is not clobbered by a stale copy.
       */
      const saved = await upsertProject({ ...get().activeProject()!, name: trimmed })
      set((s) => ({
        projects: s.projects.map((p) => (p.id === saved.id ? saved : p)),
      }))
      return true
    } catch (error) {
      // Put the old name back: leaving the unsaved one on screen would be a claim D1 cannot
      // back up, and the next reload would silently contradict it.
      set((s) => ({
        projects: s.projects.map((p) =>
          p.id === s.activeId ? { ...p, name: previous } : p,
        ),
        toasts: [
          ...s.toasts,
          {
            id: uid('t'),
            tone: 'danger',
            title: 'Gagal mengganti nama',
            body: error instanceof ApiError ? error.message : 'nama tidak tersimpan',
          },
        ],
      }))
      return false
    }
  },

  /**
   * The server first, then the list — the reverse of `renameProject`.
   *
   * The two orders are deliberate. A rename has something to show immediately (the typed name)
   * and reverting it is free, so it leads locally. A delete has nothing to show: dropping the
   * row before the server agrees would leave a project missing from the rail that is still in
   * D1 and returns on the next load, which reads as data coming back from the dead. Waiting
   * costs one round trip and makes "gone from the rail" mean "gone from the database".
   */
  deleteProject: async (id) => {
    // Captured before the await so the toast names the project that was asked for even if the
    // list changes while the request is in flight.
    const removed = get().projects.find((p) => p.id === id)

    try {
      await removeProject(id)
    } catch (error) {
      set((s) => ({
        toasts: [
          ...s.toasts,
          {
            id: uid('t'),
            tone: 'danger',
            title: 'Gagal menghapus proyek',
            body: error instanceof ApiError ? error.message : 'proyek tidak terhapus',
          },
        ],
      }))
      return false
    }

    set((s) => {
      const removedAt = s.projects.findIndex((p) => p.id === id)
      const remaining = s.projects.filter((p) => p.id !== id)
      const wasActive = s.activeId === id

      /**
       * Deleting the active project must land somewhere real. The item that slides into its
       * slot is the closest thing to "where I was" — taking `remaining[0]` instead would jump
       * the user to the newest project regardless of where in the rail they were. The last
       * item when the deleted one was last; with none left at all, `activeId` keeps pointing
       * at nothing, `activeProject()` returns `undefined` and `App` renders the empty state.
       *
       * The selection-derived UI is cleared only when the deleted project was the active one:
       * a block id from it would otherwise survive into the next project and select whatever
       * happened to share that id. Deleting some *other* project must not close an inspector
       * the user is working in.
       */
      const nextActive = wasActive
        ? (remaining[Math.min(removedAt, remaining.length - 1)]?.id ?? s.activeId)
        : s.activeId

      return {
        projects: remaining,
        activeId: nextActive,
        selectedBlockId: wasActive ? null : s.selectedBlockId,
        inspectOpen: wasActive ? false : s.inspectOpen,
        toasts:
          removed === undefined
            ? s.toasts
            : [
                ...s.toasts,
                {
                  id: uid('t'),
                  tone: 'ok',
                  title: 'Proyek dihapus',
                  body: `"${removed.name}" tidak lagi tersimpan.`,
                },
              ],
      }
    })

    return true
  },

  /**
   * The free path. It writes to the local JSON node tree and then to the server.
   *
   * It has no cost and no confirmation — the save is fire-and-forget with the tree already
   * updated optimistically, because a visual editor that waits on a round trip before showing
   * a colour change is not a visual editor. A failed save is surfaced in `saveError` and does
   * not revert the edit; the next successful save carries the current tree wholesale, so local
   * state and the server converge on the next edit rather than fighting each other now.
   */
  updateBlock: (blockId, patch) => {
    set((s) => ({
      projects: s.projects.map((p) =>
        p.id !== s.activeId
          ? p
          : {
              ...p,
              updatedAt: 'baru saja',
              screens: p.screens.map((sc) => ({
                ...sc,
                blocks: sc.blocks.map((b) => (b.id === blockId ? { ...b, ...patch } : b)),
              })),
            },
      ),
    }))
    void persistActive(set, get)
  },

  runGeneration: async (prompt) => {
    /**
     * A prompt too vague to derive a schema is refused before the call is made, so the wait
     * never starts for input that cannot succeed. The length is checked here as well as on the
     * server because the server's version costs a round trip to discover.
     */
    if (prompt.trim().length < 12) {
      set((s) => ({
        generation: {
          state: 'failed',
          stage: 0,
          message: 'Deskripsi terlalu pendek untuk menurunkan skema.',
        },
        toasts: [
          ...s.toasts,
          {
            id: uid('t'),
            tone: 'danger',
            title: 'Generate gagal',
            body: 'Deskripsi terlalu pendek untuk menurunkan skema.',
          },
        ],
      }))
      return
    }

    set({
      generation: { state: 'running', stage: 0, message: 'Membaca deskripsi…' },
      hasGenerated: false,
    })

    /**
     * The stage messages advance on a timer rather than from server progress, because the
     * orchestrator answers in one response and reports nothing mid-flight — so these are a
     * plausible narration of what the server is doing, not a live status. They stop the moment
     * the answer lands, and the final stage is set from the result, never reached by the timer
     * alone.
     */
    const stages = [
      'Membaca deskripsi…',
      'Menyusun PRD & skema…',
      'Memvalidasi skema…',
      'Menyusun layar…',
    ]
    const timers = stages.map((message, i) =>
      // `globalThis` rather than `window`: the store is exercised in Node by its tests, where
      // `window` does not exist. In a browser the two are the same function. This matches the
      // `runGenerationFromBrief` path, which already used `globalThis` — the divergence is why
      // the plain-path failure message had no test.
      globalThis.setTimeout(() => {
        // Guard: a late timer must not overwrite a result that already arrived.
        if (get().generation.state !== 'running') return
        set({ generation: { state: 'running', stage: i, message } })
      }, 700 * (i + 1)),
    )

    try {
      const { project } = await generateProject(prompt)
      timers.forEach((t) => globalThis.clearTimeout(t))

      /**
       * The generated project gets its own row, rather than replacing the active project.
       *
       * Generating used to overwrite whatever was selected, which made a prompt a destructive
       * operation on work the user already had. With persistence the honest mapping is that a
       * prompt creates a project.
       *
       * The save happens before the success toast: telling the user it worked while the write
       * is still in flight would be a claim this code cannot yet make.
       */
      await createProject(project)

      set((s) => ({
        projects: [project, ...s.projects],
        activeId: project.id,
        generation: { state: 'done', stage: stages.length, message: '' },
        hasGenerated: true,
        selectedBlockId: null,
        /** Generation assigns fresh screen ids — start on the first screen, not a stale id. */
        activeScreenId: null,
        toasts: [
          ...s.toasts,
          {
            id: uid('t'),
            tone: 'ok',
            title: 'Aplikasi siap ditinjau',
            body: 'Sunting teks dan warna lewat panel kanan.',
          },
        ],
      }))
    } catch (error) {
      timers.forEach((t) => globalThis.clearTimeout(t))

      const detail =
        error instanceof ApiError
          ? error.message
          : error instanceof ContractError
            ? error.message
            : 'output tidak dapat dibaca'

      set((s) => ({
        generation: {
          state: 'failed',
          stage: 0,
          message: detail,
          issues: error instanceof ApiError ? issuesFrom(error.details) : undefined,
        },
        toasts: [
          ...s.toasts,
          { id: uid('t'), tone: 'danger', title: 'Generate gagal', body: detail },
        ],
      }))
    }
  },

  runGenerationFromBrief: async () => {
    const current = get().activeProject()

    /**
     * A brief is the whole input of this operation, so its absence is not a degraded run — there
     * is nothing to generate from. The UI only offers the button when a brief exists, but the
     * action is callable from anywhere and a silent no-op would look like a broken button.
     */
    if (current?.brief === undefined) {
      set((s) => ({
        toasts: [
          ...s.toasts,
          {
            id: uid('t'),
            tone: 'warn',
            title: 'Belum ada PRD',
            body: 'Selesaikan dulu wawancara sampai PRD difinalisasi.',
          },
        ],
      }))
      return
    }

    /**
     * Cost note, deliberate and easy to get wrong later: this call sits **outside** the
     * interview's provider budget. `usedBudget` counts interview turns; a generation is a
     * separate charge, exactly like `/generate` on a plain prompt today, and pressing this
     * button twice spends twice. It is not counted against `maxProviderCalls` because that
     * budget bounds the *interview*, and a finished brief is proof the interview is over.
     */
    set({ generation: { state: 'running', stage: 0, message: 'Membaca PRD…' } })

    const stages = [
      'Membaca PRD…',
      'Menyusun skema dari kebutuhan…',
      'Memvalidasi skema…',
      'Menyusun layar…',
    ]
    const timers: number[] = stages.map((message, i) =>
      // `globalThis` rather than `window`: the store is exercised in Node by its tests, where
      // `window` does not exist. In a browser the two are the same function.
      globalThis.setTimeout(() => {
        if (get().generation.state !== 'running') return
        set({ generation: { state: 'running', stage: i, message } })
      }, 700 * (i + 1)),
    )

    try {
      /**
       * Which text to send as `prompt`.
       *
       * The server echoes this back as the project's `prompt`, so it has to be the *idea* the
       * interview started from — not the PRD (that travels separately as `brief`) and not a text
       * the user typed into the prompt box, which was never the source of this schema.
       *
       * `interview.idea` first: an interview that produced a brief always has one, and it is the
       * verbatim idea. `current.prompt` next, for a project whose brief was assembled another
       * way. `brief.prd.summary` last: it is real prose describing the application, and unlike a
       * project name it is a description rather than a label.
       *
       * `current.name` used to be the final fallback and was removed deliberately. A name is a
       * heading, not a description — "Cukur Rapi" is ten characters and describes nothing — and
       * sending it as the prompt meant a project with a complete PRD could still be refused for
       * having a too-short description. The server no longer applies a minimum when a brief is
       * present, so an empty string here is now a legitimate value rather than a failure the
       * fallback had to paper over.
       */
      const idea =
        current.interview?.idea.trim() ||
        current.prompt.trim() ||
        current.brief?.prd.summary.trim() ||
        ''

      const { project } = await generateProject(
        idea,
        undefined,
        {
          /**
           * The id is the *active project's*. This is what keeps the brief and the schema on one
           * row: the server writes this id into the generated project, and the save below is an
           * update rather than an insert.
           */
          projectId: current.id,
          brief: current.brief,
          interview: current.interview,
        },
      )

      timers.forEach((t) => globalThis.clearTimeout(t))

      /**
       * `upsertProject`, not `createProject`. A generation driven by a PRD completes the project
       * that holds that PRD; inserting would produce a second row, leaving the brief on one and
       * the schema on another — the exact split this bridge exists to close.
       *
       * The returned row is re-validated by `upsertProject`'s own `asProject`, so what lands in
       * state is what the server stored, brief included.
       */
      const saved = await upsertProject(project)

      set((s) => ({
        projects: s.projects.map((p) => (p.id === saved.id ? saved : p)),
        generation: { state: 'done', stage: stages.length, message: '' },
        hasGenerated: true,
        selectedBlockId: null,
        /** Generation assigns fresh screen ids — start on the first screen, not a stale id. */
        activeScreenId: null,
        toasts: [
          ...s.toasts,
          {
            id: uid('t'),
            tone: 'ok',
            title: 'Skema dibuat dari PRD',
            body: 'Buka Editor untuk meninjau layar yang dihasilkan.',
          },
        ],
      }))
    } catch (error) {
      timers.forEach((t) => globalThis.clearTimeout(t))

      const detail =
        error instanceof ApiError
          ? error.message
          : error instanceof ContractError
            ? error.message
            : 'output tidak dapat dibaca'

      set((s) => ({
        /**
         * `'failed'` rather than left at `'running'`: the timers above stop firing once this
         * state settles, and a run stuck at `running` would disable every button that reads it.
         *
         * `message` carries the server's own words so the preview renders the real cause. It
         * previously stayed `''`, which left `FailedState` showing its hardcoded fallback — a
         * short-description complaint on what was in fact a provider timeout. The toast and the
         * preview now cannot disagree about why the run failed.
         */
        generation: {
          state: 'failed',
          stage: 0,
          message: detail,
          issues: error instanceof ApiError ? issuesFrom(error.details) : undefined,
        },
        toasts: [
          ...s.toasts,
          { id: uid('t'), tone: 'danger', title: 'Generate dari PRD gagal', body: detail },
        ],
      }))
    }
  },

  runStagedGeneration: async (prompt, options = {}) => {
    /**
     * Two entry points through one action: a non-empty prompt starts the plain-prompt path,
     * which the server answers with `generate.plan`; an empty prompt with a brief already on the
     * active project starts the brief path, which skips the plan. Everything after the first
     * stage is identical, so the loop does not branch on which path it is on.
     */
    const active = get().activeProject()
    const briefDriven = prompt.trim() === '' && active?.brief !== undefined

    if (prompt.trim() !== '' && prompt.trim().length < 12) {
      set((s) => ({
        stagedGeneration: {
          ...s.stagedGeneration,
          state: 'failed',
          message: 'Deskripsi terlalu pendek untuk menurunkan skema.',
        },
        toasts: [
          ...s.toasts,
          {
            id: uid('t'),
            tone: 'danger',
            title: 'Generate gagal',
            body: 'Deskripsi terlalu pendek untuk menurunkan skema.',
          },
        ],
      }))
      return
    }

    /**
     * The editing lock. `state: 'running'` is what `persistActive` will check before it writes,
     * and a run that is not `running` does not lock — so the flag settles itself when the loop
     * ends, in every branch that can end it. No timer is involved.
     */
    set((s) => ({
      stagedGeneration: {
        ...emptyStagedGeneration(),
        state: 'running',
        projectId: active?.id ?? s.stagedGeneration.projectId,
        budget: s.stagedGeneration.budget,
        message: briefDriven ? 'Membaca PRD…' : 'Merencanakan aplikasi…',
        started: true,
      },
    }))

    let firstResult: GenerationStageResult
    try {
      if (briefDriven) {
        const idea =
          active!.interview?.idea.trim() ||
          active!.prompt.trim() ||
          active!.brief?.prd.summary.trim() ||
          ''
        firstResult = await startGenerationStages({
          prompt: idea,
          projectId: active!.id,
          brief: active!.brief,
          interview: active!.interview,
        })
      } else {
        firstResult = await startGenerationStages({ prompt })
      }
    } catch (error) {
      settleStagedFailure(set, error)
      return
    }

    /**
     * The first call mints a project on the prompt path, so adopt its id for every later call.
     * On the brief path the id was already known; re-stating it is harmless and keeps one code
     * path for both.
     */
    const runProjectId = firstResult.projectId || active?.id || ''
    if (runProjectId !== '') {
      set((s) => ({ stagedGeneration: { ...s.stagedGeneration, projectId: runProjectId } }))
    }

    await walkGenerationStages(set, get, runProjectId, firstResult, options)
  },

  resumeStagedGeneration: async (options = {}) => {
    const current = get().stagedGeneration
    if (current.projectId === undefined || current.state === 'running') return

    set((s) => ({
      stagedGeneration: { ...s.stagedGeneration, state: 'running', message: 'Melanjutkan…' },
    }))

    let result: GenerationStageResult
    try {
      result = await advanceGenerationStage(current.projectId, {
        retry: true,
        ...(options.batch !== undefined ? { batch: options.batch } : {}),
      })
    } catch (error) {
      settleStagedFailure(set, error)
      return
    }

    await walkGenerationStages(set, get, current.projectId, result, { retry: true })
  },

  stopStagedGeneration: () => {
    set((s) => ({
      stagedGeneration: {
        ...s.stagedGeneration,
        state: 'failed',
        message: 'Dihentikan. Tahap yang sudah selesai tetap tersimpan.',
      },
      toasts: [
        ...s.toasts,
        { id: uid('t'), tone: 'warn', title: 'Generate dihentikan', body: 'Lanjutkan kapan saja.' },
      ],
    }))
  },

  syncGenerationStatus: async (projectId) => {
    const ticket = (statusReadSeq += 1)
    latestStatusRead.set(projectId, ticket)

    let status: PipelineStatus
    try {
      status = await fetchPipelineStatus(projectId, { kind: 'generation' })
    } catch {
      // A status read that fails is not a reason to disturb the slice. The transcript and the
      // pre-generation screens are real and already on screen; showing an error here would
      // suggest the run was lost when only this extra query failed.
      return
    }

    const run = status.generation
    if (run === null || run.status === 'superseded') return
    if (get().activeId !== projectId) return
    if (latestStatusRead.get(projectId) !== ticket) return

    set((s) => {
      const prev = s.stagedGeneration
      const budget: StagedGenerationBudget = {
        spent: run.budget.used,
        remaining: run.budget.remaining,
        maxProviderCalls: run.budget.cap,
        ...(run.budget.reserved === undefined ? {} : { reserved: run.budget.reserved }),
        canSpendCall: run.budget.remaining > 0,
      }

      const stages: StagedGenerationStageView[] = run.stages.map((stage) => ({
        stage: stage.stage,
        label: generationStageLabel(stage.stage),
        status: stage.status,
        blocked: stage.status === 'failed' || stage.status === 'refused',
      }))

      const hasPaidArtifact = run.stages.some(
        (stage) => stage.hasArtifact && stage.stage !== 'generate.assemble',
      )
      const unfinished = run.status === 'running' || run.status === 'paused' || run.status === 'failed'
      const started = prev.started || (hasPaidArtifact && unfinished)
      const currentStage =
        run.stages.find((stage) => stage.status === 'running' || stage.status === 'failed')?.stage ??
        undefined

      return {
        stagedGeneration: {
          ...prev,
          projectId,
          stage: (currentStage as GenerationStageName | undefined) ?? prev.stage,
          budget,
          stages,
          started,
          ...(run.status === 'failed' && prev.state !== 'running'
            ? { state: 'failed' as const }
            : {}),
        },
      }
    })
  },

  createBlankProject: async () => {
    /**
     * A real project, but with no tables and no screens — nothing invented.
     *
     * An empty project is honest where a seeded one is not: the user sees "0 tabel · 0 layar"
     * and the schema view's empty message, rather than example data that could be mistaken for
     * their own. The id is generated here so the row's identity does not depend on the
     * server's response shape.
     */
    const now = new Date()
    const stamp = String(now.getTime()).slice(-6)
    const blank: Project = {
      id: `p-${stamp}`,
      name: 'Proyek tanpa judul',
      slug: `proyek-${stamp}`,
      prompt: '',
      status: 'draft',
      tablesCount: 0,
      screensCount: 0,
      updatedAt: 'baru saja',
      tables: [],
      screens: [],
    }

    try {
      // The server normalises and returns the row; use that as the truth rather than the local
      // guess, so a reload cannot disagree with what was just added.
      const saved = await createProject(blank)
      /**
       * The new row becomes "where the user is", so it is written to storage as well. Without
       * this a refresh right after creating a project would fall back to the server's ordering
       * and could land on a different project than the one being set up.
       */
      writeStorage(ACTIVE_ID_STORAGE_KEY, saved.id)
      writeStorage(VIEW_STORAGE_KEY, 'interview')
      set((s) => ({
        projects: [saved, ...s.projects],
        activeId: saved.id,
        selectedBlockId: null,
        inspectOpen: false,
        /**
         * Land on the interview, not the builder.
         *
         * "Proyek baru" exists to start something, and a brand-new project has nothing to build
         * yet — the builder's empty canvas is a dead end, while the interview is the one thing
         * that can produce content from here.
         */
        view: 'interview',
        /**
         * A new project starts a *new* interview. Without this the panel would keep showing the
         * previous project's transcript, and the first answer would be appended to a conversation
         * about something else entirely.
         */
        interview: emptyInterview(),
        toasts: [
          ...s.toasts,
          { id: uid('t'), tone: 'ok', title: 'Proyek dibuat', body: 'Ubah namanya lewat editor.' },
        ],
      }))
    } catch (error) {
      const detail = error instanceof ApiError ? error.message : 'proyek tidak dapat dibuat'
      set((s) => ({
        toasts: [...s.toasts, { id: uid('t'), tone: 'danger', title: 'Gagal membuat proyek', body: detail }],
      }))
    }
  },

  runRevision: async (prompt) => {
    const current = get().activeProject()
    // Nothing to revise: a revision edits an existing project's tree, so a zero-project store
    // has no subject. The UI never offers this path in that state, but the action is callable
    // from anywhere and silently posting an undefined project would be worse than a no-op.
    if (current === undefined) return

    set({ revision: { state: 'running', message: 'Menerapkan revisi…' } })

    /**
     * The instruction goes to the server with the tree the user is holding right now. The
     * server refuses a revision that discards their ids (M-7), and that refusal is the case
     * this branch exists for: the requested change did not happen.
     *
     * The revision keeps the project's id — the server enforces that — so the save below is
     * an update of the same row, not a second project.
     */
    try {
      const { project } = await reviseProject(current, prompt)
      /**
       * The row the server stored, not the one the model proposed: the revision bump happens on
       * write, and the store must hold the counter that came back or the next edit asserts a
       * revision that is already gone.
       */
      const saved = await upsertProject(project)

      set((s) => ({
        projects: s.projects.map((p) => (p.id === saved.id ? saved : p)),
        revision: { state: 'done', message: '' },
        toasts: [...s.toasts, { id: uid('t'), tone: 'ok', title: 'Revisi diterapkan' }],
      }))
    } catch (error) {
      /**
       * `REVISION_DROPPED_DATA` is the one failure worth its own copy. The server is telling
       * us the model threw away something the user still had — a problem with the model's
       * answer, not with the instruction — and the useful advice is to retry or edit by hand,
       * not to rephrase as if the prompt were at fault.
       */
      const dropped = error instanceof ApiError && error.code === 'REVISION_DROPPED_DATA'
      const detail =
        error instanceof ApiError
          ? error.message
          : error instanceof ContractError
            ? error.message
            : 'revisi tidak dapat diterapkan'

      set((s) => ({
        revision: { state: 'failed', message: '' },
        toasts: [
          ...s.toasts,
          {
            id: uid('t'),
            tone: 'danger',
            title: dropped ? 'Revisi ditolak — proyek tidak diubah' : 'Revisi gagal',
            body: dropped ? `${detail} Coba lagi, atau sunting lewat panel kanan.` : detail,
          },
        ],
      }))
    }
  },

  /* ------------------------------------------------------------------------------------
   * Interview
   * ---------------------------------------------------------------------------------- */

  startInterview: (idea) => {
    const trimmed = idea.trim()
    /**
     * The same guard the server applies, for the same reason `runGeneration` duplicates its
     * length check: discovering it costs a round trip and a provider call otherwise. The number
     * is not repeated here — it is read from the contract, so the two cannot drift.
     */
    if (trimmed.length < 12) {
      set((s) => ({
        interview: {
          ...s.interview,
          phase: 'failed',
          state: 'failed',
          error: 'Deskripsi terlalu pendek untuk memulai wawancara.',
        },
      }))
      return
    }

    /**
     * `emptyInterview()` rather than a patch: a new interview must not inherit the previous
     * transcript's spend, revisions or brief.
     *
     * `state: 'idle'`, not `'running'`. Starting a transcript sends no request — the first
     * question round is what calls the API, and it comes from `submitAnswers`. Marking the
     * transcript as running here would make that very first call bail out on its own
     * already-in-flight guard, leaving the user on a spinner that never resolves.
     */
    set({ interview: { ...emptyInterview(), idea: trimmed, state: 'idle' } })
  },

  submitAnswers: async (answers) => {
    const before = get().interview
    if (before.idea === '' || before.state === 'running') return

    /**
     * The budget check is on `canSpendCall`, mirrored from the server's last response — not a
     * local count. A local count is what produced the two-revision defect this feature was
     * revised to fix, so the guard asks the server's number or nothing.
     */
    if (!before.canSpendCall) {
      set((s) => ({ interview: { ...s.interview, error: 'Kuota panggilan sudah habis.' } }))
      return
    }

    /**
     * The round is built from the `answers` argument, not from `drafts`.
     *
     * The view passes what the inputs currently hold, which lets a caller submit text without a
     * `setDraft` round-trip. `pendingRound` is the same rule applied to stored drafts, and the
     * two agree because the view derives `answers` from `drafts` in the first place.
     */
    const round = before.questions.map((question, i) => ({
      question,
      answer:
        answers[i]?.trim() === '' || answers[i] === undefined
          ? SKIPPED_ANSWER
          : answers[i].trim(),
    }))

    const nextTurns = [...before.turns, ...round]

    /**
     * Refuse a round that would overflow the transcript cap, rather than letting the server do it.
     *
     * The server answers `INTERVIEW_TOO_LONG` for this (`turns.length > maxTurns`), and it checks
     * that *before* it checks anything else — so this round could never succeed. Catching it here
     * turns an opaque rejection into a state the UI can act on, and keeps the transcript the
     * client prices identical to the one it sends.
     *
     * Reachable whenever the model returns more questions than there are slots left: the prompt
     * permits up to `maxQuestionsPerRound` questions in any round, and nothing tells it how many
     * turns the transcript has already spent. The view does not offer the answer form in this
     * state; this guard is what makes the action safe when called from anywhere else.
     */
    if (nextTurns.length > INTERVIEW_LIMITS.maxTurns) {
      set((s) => ({
        interview: {
          ...s.interview,
          error: 'Putaran jawaban tidak lagi muat. Buat PRD dari jawaban yang sudah ada.',
        },
      }))
      return
    }

    /**
     * `finalize` is decided from the transcript this call will actually send — AFTER the round is
     * appended, not before.
     *
     * This is the whole defect this line used to carry: it read `before.turns.length`, so a round
     * that *filled* the transcript was still announced as a question round. The server then saw
     * `turns.length >= maxTurns` with `finalize: false` and refused with `INTERVIEW_INCOMPLETE` —
     * the "Putaran sudah penuh" the user met. Since `maxQuestionsPerRound` equals `maxTurns`, a
     * first round of five questions filled the transcript immediately, which is why it looked
     * like it happened at the very start of an interview.
     *
     * At the cap the answers the user just gave are still included: they are appended above and
     * sent with the finalisation. Refusing the round instead would discard work the user did.
     */
    const finalize = nextTurns.length >= INTERVIEW_LIMITS.maxTurns

    /**
     * Write the net *before* the state change, because the `set` below is what clears `drafts`.
     *
     * Both writes describe the round the user just sent, and both must run while that round is
     * still in hand. Doing them first also puts them strictly before the provider call, which is
     * the whole point: the answers exist only here until the call succeeds, so a refresh in
     * between would otherwise lose them.
     *
     * `questions: []` deliberately: this round is being *answered*, so there is nothing left to
     * show until the reply arrives. `restoreInterview` reads an empty `questions` as "no pending
     * round", which is the truth while the call is in flight.
     */
    const project = get().activeProject()
    if (project !== undefined) {
      writeInterviewDraft({
        projectId: project.id,
        idea: before.idea,
        questions: [],
        drafts: before.drafts,
      })
    }

    set((s) => ({
      interview: {
        ...s.interview,
        turns: nextTurns,
        drafts: {},
        state: 'running',
        error: null,
      },
    }))

    /**
     * If the project row holds no transcript yet, write one now — before the call, not after.
     *
     * This is the case the original design missed. `persistInterview` only ever ran on a
     * *successful* round, so a first round that failed left the project with nothing stored:
     * no idea, no turns, no sign the user had started. A refresh then showed an empty panel
     * and the idea was gone, even though it had never been sent anywhere.
     *
     * After the `set` rather than before it, because `persistInterview` reads state when it
     * runs — written before, it would store the transcript as it was *before* this round, which
     * for a first round means no turns at all. The local draft above already covers the
     * synchronous gap, so this write is free to happen a few microseconds later and capture more.
     *
     * Deliberately not awaited here: a failed write is already reported through
     * `unsavedNotice`, and blocking the provider call on a network write would cost a round
     * trip for nothing. It is awaited below, only to order it against the post-response write.
     */
    const preCallWrite =
      project !== undefined && project.interview === undefined
        ? get().persistInterview()
        : undefined

    try {
      /**
       * The provider call is started first and the pre-call write only awaited when there is
       * one, and even then *after* the call has been issued.
       *
       * Both orderings matter and neither can be dropped. The call must go out synchronously so
       * a second `submitAnswers` still sees `state: 'running'` and bails — awaiting anything
       * before it reopens that window. The writes must settle in issue order, because
       * `persistInterview` reads state when it runs: overlapping them lets the newer transcript
       * land first and the older one overwrite it.
       *
       * So: issue the call, then let the writes drain while it is in flight. `preCallWrite` is
       * `undefined` for every round after the first, which is the common path.
       */
      const pending = interviewTurn({
        /**
         * The session's project, once the server has named one. Omitting it is correct exactly
         * once — on the first round — where the server mints a project and reports its id back.
         * Every later round that omitted it would mint another, and with it a fresh budget.
         */
        ...(before.projectId === undefined ? {} : { projectId: before.projectId }),
        idea: before.idea,
        turns: nextTurns,
        finalize,
        revisions: before.revisions,
        failedCalls: failedCallsOf(before),
      })
      if (preCallWrite !== undefined) {
        // A failed write is not this turn's failure: `persistInterview` already recorded it in
        // `unsavedNotice`, and the provider's answer is still worth applying.
        await preCallWrite.catch(() => undefined)
      }
      const result = await pending
      get().applyInterviewResult(result)

      /**
       * The round that hit the turn cap asks for a PRD, and the server now answers with a stage
       * rather than a document. Continuing here is what makes that automatic: the user pressed
       * "Kirim jawaban" on their last allowed round, which *is* the request to finalise, and
       * stopping to ask them to press another button would be a second confirmation for a
       * decision they already made.
       */
      if (result.mode === 'stage') {
        const projectId = get().interview.projectId
        if (projectId !== undefined) await get().runFinalizationStages(projectId)
      }
    } catch (error) {
      /**
       * Roll the round back. The transcript the server priced must match the one the user
       * believes they are continuing, so a failed round is not recorded — the retry re-sends
       * exactly these answers.
       *
       * The budget is left alone rather than decremented. A timeout is the failure this catch
       * exists for, and a timeout means the call did reach the provider, so crediting the call
       * back would understate what this interview has spent. See `failurePatch`.
       *
       * `drafts` is restored along with `turns` and `questions`, and that restoration is the
       * whole point of this block. The optimistic `set` above clears drafts so the user is not
       * looking at text the server has already accepted; on failure that clear would otherwise
       * be permanent, and a timeout — the most likely failure here, since a finalisation asks
       * for a document many times larger than a question round — would cost the user every
       * answer they just typed. `before.drafts` is untouched between the snapshot at the top of
       * this action and this catch, so it is exactly the round that failed.
       */
      set((s) => ({
        interview: {
          ...s.interview,
          turns: before.turns,
          questions: before.questions,
          drafts: before.drafts,
          ...failurePatch(error, s.interview),
        },
      }))
    }
  },

  setDraft: (index, value) => {
    set((s) => ({ interview: { ...s.interview, drafts: { ...s.interview.drafts, [index]: value } } }))

    /**
     * Mirror the keystroke into the local draft.
     *
     * This runs on every character, which is why the draft lives in `localStorage` and not in
     * the database: the write is synchronous and local, so the cost is a string serialization
     * rather than a request. Without it, text typed into a box exists only in memory and a
     * refresh — the ordinary response to a stuck request — throws it away.
     */
    const { interview } = get()
    const project = get().activeProject()
    if (project === undefined || interview.idea === '') return

    writeInterviewDraft({
      projectId: project.id,
      idea: interview.idea,
      questions: [...interview.questions],
      drafts: { ...interview.drafts },
    })
  },

  finalizeInterview: async () => {
    const before = get().interview
    if (before.idea === '' || before.state === 'running') return
    if (!before.canSpendCall) {
      set((s) => ({ interview: { ...s.interview, error: 'Kuota panggilan sudah habis.' } }))
      return
    }

    /**
     * A finalisation sends the round the user is looking at, not only the rounds already
     * recorded — but never at the cost of overflowing the transcript.
     *
     * Including the pending round matters most after a failed "Kirim jawaban": that failure
     * rolls `turns` back to the last recorded round, so the answers on screen are visible in
     * `drafts` and absent from `turns`. Sending `before.turns` alone would ask for a PRD built
     * from an empty transcript while the user's answers sat unread in the boxes in front of
     * them, which is precisely what "retry without retyping" must not do.
     *
     * `pendingAnsweredRound` uses the same blank-to-sentinel rule as `submitAnswers`, so "no
     * preference" means the same thing on both buttons.
     */
    const withPending = [...before.turns, ...pendingAnsweredRound(before)]

    /**
     * When the pending round cannot fit it is dropped, which restores the older behaviour.
     *
     * This is the state `submitAnswers` refuses with "Putaran jawaban tidak lagi muat" — the
     * server returned more questions than there are transcript slots, and the round the user is
     * looking at can never be sent. The message tells them to build the PRD from the answers
     * they already have, so *this* button is the way out. Refusing here as well would strand
     * them with no action left at all, and sending the overflow would earn the server's
     * `INTERVIEW_TOO_LONG`. Dropping the round keeps that escape hatch open; the answers in it
     * were never sendable, and the user has already been told so.
     */
    const turns =
      withPending.length > INTERVIEW_LIMITS.maxTurns ? before.turns : withPending

    /**
     * `finalizing: true` from the first moment, before the server has answered.
     *
     * It stays true through every stage and is cleared only when a brief arrives or the walk
     * stops for good. Marked here rather than once the first `stage` answer lands because a
     * failure on that very first call must still show the resume screen — that is the case where
     * the answers are saved and the PRD is not, which is precisely what the screen is for.
     */
    set((s) => ({
      interview: { ...s.interview, state: 'running', error: null, finalizing: true },
    }))

    try {
      /**
       * Allowed at any point, not only at the cap: a user satisfied after two rounds has no
       * reason to answer four more.
       *
       * `finalize: true` no longer returns the PRD. It records the final answering transcript and
       * tells the server the finalisation may begin; the four stages themselves are walked below,
       * one request each. The transcript is sent here rather than on every stage call because the
       * stage endpoint takes no body — it re-reads the transcript from the project row, which is
       * what makes a refresh mid-finalisation resumable instead of requiring the client to hold
       * the whole conversation.
       */
      const result = await interviewTurn({
        ...(before.projectId === undefined ? {} : { projectId: before.projectId }),
        idea: before.idea,
        turns,
        finalize: true,
        revisions: before.revisions,
        failedCalls: failedCallsOf(before),
      })

      /**
       * `applyInterviewResult` adopts `projectId` and mirrors the budget. It also persists the
       * transcript, and that write must land **before** the first stage call: the stage runner
       * reads the transcript off the project row, so a stage started against a row that does not
       * yet hold these turns would build a PRD from the previous round.
       */
      get().applyInterviewResult(result)

      /**
       * `applyInterviewResult` above persists, but fire-and-forget — so it is *ordered after* the
       * first stage, not before it. This write is awaited for exactly that reason.
       *
       * The stage runner reads the transcript off the project row and has no other source. In the
       * normal case the server's own `finalize: true` call already wrote it, so this is a local
       * mirror; the case it closes is a response that never reached that route. Awaiting costs one
       * round trip that the first stage would otherwise spend racing, and `persistInterview`
       * already swallows its own failures into `unsavedNotice`, so a failed mirror never strands
       * a run the server can complete.
       */
      await get().persistInterview()

      const projectId = get().interview.projectId
      if (projectId === undefined) {
        // Unreachable for a `questions`/`final` answer — both carry an id, and a payload without
        // one is refused by the parser. Stated so a future change fails here rather than looping.
        set((s) => ({
          interview: { ...s.interview, ...failurePatch(new Error('no project id'), s.interview) },
        }))
        return
      }

      /**
       * A server that still finalises in one call answers `mode: 'final'` here, and there is
       * nothing to walk. Checked rather than assumed, because the two shapes must both work: an
       * editor deploy can outlive the Worker it talks to.
       */
      if (get().interview.phase === 'final') return

      await get().runFinalizationStages(projectId)
    } catch (error) {
      /**
       * `drafts` is deliberately untouched here — this action never cleared them, so they are
       * still the round the user typed. `turns` is not rolled back because it was never
       * optimistically advanced. Only the failure fields change.
       */
      set((s) => ({
        interview: { ...s.interview, ...failurePatch(error, s.interview), stage: undefined },
      }))
    }
  },

  /**
   * Walk the finalisation to completion, one stage per request.
   *
   * The loop is here and not in `api.ts` because stopping is a product decision: it stops on a
   * finished brief, on a spent budget, and on a failure that needs the user's consent to retry.
   * The API client only knows how to make one request, and putting a loop in it would bury all
   * three rules inside a function named after a single call.
   *
   * Terminates on exactly five conditions, and each has to be distinguishable to the user:
   *
   *   - `final` → done. The brief is on the project row, validated and stored by the server's
   *     assemble stage, and `applyInterviewResult` has already put it in state.
   *   - an HTTP failure → stop and report. A timeout or a 409 lands here.
   *   - a stage whose `outcome` is `failed` → stop and report. This arrives as a 200, so it has
   *     its own branch; neither is retried automatically, because the next attempt costs another
   *     provider call and retrying is the user's decision, taken with the price in front of them.
   *   - budget exhausted → stop. A stage that cannot be paid for would be refused anyway, and
   *     asking would turn one clear message into a second, worse one.
   *   - a repeated stage → stop. `cached` answers can repeat the same stage name; treating that as
   *     progress would loop forever against a stuck run. Bounded so a bug upstream cannot spend
   *     the whole budget without ever reaching the panel.
   */
  runFinalizationStages: async (projectId, options = {}) => {
    /**
     * Four stages plus a small allowance for `cached` catch-up answers. The server's own run
     * bounds the work; this bounds the *client's* loop, and it exists so a server that repeated
     * itself could not hold the interface in `running` indefinitely.
     */
    const maxSteps = FINALIZATION_STAGES.length * 2 + 2
    let previousStage: InterviewStageName | undefined

    for (let step = 0; step < maxSteps; step += 1) {
      const current = get().interview
      if (current.state !== 'running') return

      if (!current.canSpendCall) {
        set((s) => ({
          interview: {
            ...s.interview,
            state: 'failed',
            stage: undefined,
            error:
              'Kuota panggilan habis sebelum PRD selesai. Percakapan Anda tetap tersimpan, dan PRD yang sudah ada masih bisa dipakai.',
          },
        }))
        return
      }

      let result: InterviewResult
      try {
        /**
         * `retry` is forwarded on **every** call of a resumed run, not only the first.
         *
         * A resume can find a failed stage more than once — the user may resume, fail the
         * supplement, and resume again — and a call that dropped the flag after the first attempt
         * would hit `409 PIPELINE_STAGE_FAILED` on the second, which reads as a new failure when
         * the user has already consented to exactly this charge.
         */
        result = await advanceInterviewStage(projectId, {
          ...(options.retry === true ? { retry: true } : {}),
        })
      } catch (error) {
        /**
         * A stage failure is reported with its stage, not as a generic finalisation failure: the
         * user needs to know whether it was the core (no PRD without it) or the diagram (the PRD
         * is complete, one optional section is not).
         */
        set((s) => ({
          interview: {
            ...s.interview,
            ...failurePatch(error, s.interview),
            stage: undefined,
            diagramSkipped:
              s.interview.stage === 'interview.diagram'
                ? true
                : s.interview.diagramSkipped,
          },
        }))
        return
      }

      if (result.mode === 'final') {
        get().applyInterviewResult(result)
        return
      }

      if (result.mode !== 'stage') {
        set((s) => ({
          interview: {
            ...s.interview,
            state: 'failed',
            stage: undefined,
            error: 'Server membalas dengan tahap finalisasi yang tidak dikenal.',
          },
        }))
        return
      }

      /**
       * A **failed** stage ends the loop here, and is never retried automatically.
       *
       * The realistic shape is a rejection caught above — the route converts a failed stage into
       * an HTTP error (`stageFailure`: 504 for a timeout, 422 for a malformed artifact). This
       * branch covers the other shape, a 200 that still carries `outcome: 'failed'`, which is what
       * this client was originally written against. Both must stop the loop; a guard that assumed
       * only one of them would treat the other as progress and ask for the next stage against an
       * unfinished prerequisite.
       *
       * Retrying on the client's own initiative would cost another provider call for a decision
       * the user has not made, and the server refuses it anyway (`409 PIPELINE_STAGE_FAILED`)
       * unless the request set `retry: true`. The panel therefore says what failed and offers the
       * retry; that button calls `resumeFinalization`, the only path that ever sends `retry: true`.
       *
       * The diagram is the one exception, and it is not a failure of the PRD: that stage is
       * optional by contract, so a diagram that could not be drawn is reported as a skipped
       * section while the assembly still runs. Continuing past it is what produces the complete
       * document the user paid for instead of stranding it over an optional illustration.
       */
      if (result.outcome === 'failed' && result.stage !== 'interview.diagram') {
        set((s) => ({
          interview: {
            ...s.interview,
            state: 'failed',
            stage: undefined,
            budget: result.budget,
            canSpendCall: result.budget.remaining > 0,
            failedCalls: Math.max(failedCallsOf(s.interview), result.budget.failedCalls ?? 0),
            error: `Tahap "${STAGE_LABELS[result.stage ?? 'interview.prd-core']}" gagal. PRD belum selesai, dan percakapan Anda tetap tersimpan.`,
          },
        }))
        return
      }

      /**
       * A stage that reports no progress twice is a stuck run, not a slow one. Reported rather
       * than retried: the alternative is spending the remaining budget on identical answers.
       */
      if (result.stage === previousStage) {
        set((s) => ({
          interview: {
            ...s.interview,
            state: 'failed',
            stage: undefined,
            error:
              'Finalisasi berhenti di tahap yang sama dua kali. Coba lagi, atau buka wawancara Anda kembali setelah memuat ulang halaman.',
          },
        }))
        return
      }

      previousStage = result.stage ?? previousStage

      set((s) => ({
        interview: {
          ...s.interview,
          budget: result.budget,
          canSpendCall: result.budget.remaining > 0,
          failedCalls: Math.max(failedCallsOf(s.interview), result.budget.failedCalls ?? 0),
          stage: result.stage ?? s.interview.stage,
        },
      }))
    }

    set((s) => ({
      interview: {
        ...s.interview,
        state: 'failed',
        stage: undefined,
        error: 'Finalisasi belum selesai setelah beberapa tahap. Coba lanjutkan lagi.',
      },
    }))
  },

  resumeFinalization: async () => {
    const current = get().interview
    if (current.projectId === undefined || current.state === 'running') return

    /**
     * `retry: true` is what makes this a *resume* rather than a re-ask.
     *
     * The server refuses a stage that has already failed with `409 PIPELINE_STAGE_FAILED` unless
     * the request carries this flag, so that no retry is ever charged without someone having
     * chosen it. Pressing this button is that choice — the panel states next to it that resuming
     * spends one call. Stages that already succeeded are skipped by the run regardless of the
     * flag, so it never re-pays for work that is done.
     */
    set((s) => ({ interview: { ...s.interview, state: 'running', error: null } }))
    await get().runFinalizationStages(current.projectId, { retry: true })
  },

  reviseBrief: async (instruction) => {
    const before = get().interview
    if (before.brief === undefined || before.state === 'running') return
    if (!before.canSpendCall) {
      set((s) => ({ interview: { ...s.interview, error: 'Kuota panggilan sudah habis.' } }))
      return
    }

    set((s) => ({ interview: { ...s.interview, state: 'running', error: null } }))

    try {
      const result = await interviewTurn({
        /*
         * Sent so a revision is priced against the same session the brief came from. A revision
         * without it would mint a new project for a conversation that already has one, splitting
         * the revised brief from the transcript that produced it.
         */
        ...(before.projectId === undefined ? {} : { projectId: before.projectId }),
        idea: before.idea,
        turns: before.turns,
        /**
         * Never `finalize: true`. That was the defect: a revision is not a finalisation, and
         * declaring it one consumed the single finalisation slot the old counter had, making
         * every later revision impossible.
         */
        finalize: false,
        revisions: before.revisions,
        failedCalls: failedCallsOf(before),
        /** The projection, never the brief object — the server caps this field. */
        brief: buildBriefProjection(before.brief),
        instruction,
      })
      get().applyInterviewResult(result, true)
    } catch (error) {
      /**
       * A failed revision keeps `phase: 'final'`.
       *
       * `failurePatch` returns `phase: 'failed'`, which is right for a question round — the
       * transcript is still being built and the round is on screen to retry. It is wrong here,
       * where a finished brief already exists: `questions` is empty, so `'failed'` matches no
       * branch of the view that can show a brief and the user would watch a complete PRD
       * disappear over a request that changed nothing. The brief is real and still in state, so
       * the phase that renders it is the honest one.
       *
       * `state: 'failed'` and the error message still come from `failurePatch`, so the request
       * failure is reported as a failure rather than as success — that distinction is what
       * keeps the retry button, and a second revision, available.
       */
      set((s) => ({
        interview: { ...s.interview, ...failurePatch(error, s.interview), phase: 'final' },
      }))
    }
  },

  /**
   * Starting over discards the local draft as well.
   *
   * Without this the clears would look successful and a refresh would bring the abandoned round
   * back, which reads as the reset not having worked.
   */
  resetInterview: () => {
    set({ interview: emptyInterview() })
    writeInterviewDraft(undefined)
  },

  /**
   * Mirror one server answer onto state.
   *
   * Centralised because all three actions end here, and the budget mirroring is the part that
   * must not differ between them: a call that reached the provider was spent, whatever the
   * outcome, so `budget` is always taken from the response rather than incremented locally.
   */
  applyInterviewResult: (result, wasRevision = false) => {
    const budget = result.budget
    set((s) => {
      const interview = {
        ...s.interview,
        budget,
        /**
         * The session's project, adopted from the server when it names one.
         *
         * Only `questions` and `stage` answers carry it; a `final` from a server that still
         * finalises in one call may omit it, and that leaves whatever the client already had.
         * Never overwritten with `undefined` or `''`: losing the id mid-session would make the
         * next request mint a second project and start the budget over, which is the exact defect
         * this field exists to prevent.
         */
        ...(result.mode !== 'final' && result.projectId !== ''
          ? { projectId: result.projectId }
          : {}),
        /**
         * The server's count wins over the local one, and it should be the larger of the two
         * whenever anything failed: the request that produced this response declared every
         * failure the editor knew about, so a smaller figure from the server would mean the
         * declaration was lost. `max` keeps the bill monotonic — a budget may never shrink just
         * because a response arrived.
         */
        failedCalls: Math.max(failedCallsOf(s.interview), budget.failedCalls ?? 0),
        canSpendCall: budget.remaining > 0,
        /**
         * A stage answer is **not** a settled answer.
         *
         * Setting `state: 'done'` here was a defect that stopped the finalisation after the first
         * of four stages: `runFinalizationStages` re-reads state at the top of every iteration and
         * returns as soon as it is no longer `running`, so the loop would exit with no brief, no
         * error, and the panel still on the question round — a paid call that looked like nothing
         * happened. A stage keeps the run `running`; only a `final` (or the loop's own failure
         * paths) settles it.
         */
        ...(result.mode === 'stage'
          ? { state: 'running' as const, stage: result.stage ?? s.interview.stage }
          : { state: 'done' as const, stage: undefined }),
        error: null,
      }

      if (result.mode === 'questions') {
        return {
          interview: {
            ...interview,
            phase: 'questions' as const,
            questions: result.questions,
            understood: result.understood,
            drafts: {},
            /**
             * A question round means no PRD was requested, so any finalisation in progress is
             * over. Cleared here rather than left for the view to infer: a stale `finalizing`
             * would keep showing the resume screen for a session that is now answering questions.
             */
            finalizing: false,
          },
        }
      }

      /**
       * A stage answer is progress, not a result: no brief exists yet, so nothing about the
       * transcript, the phase or the panel changes. Only the budget, the stage name and the two
       * diagnostics are carried forward — and the early return keeps a half-finished finalisation
       * from rewriting `phase` before there is anything to show for it.
       */
      if (result.mode === 'stage') {
        return {
          interview: {
            ...interview,
            ...(result.diagramSkipped ? { diagramSkipped: true } : {}),
          },
        }
      }

      return {
        interview: {
          ...interview,
          phase: 'final' as const,
          questions: [],
          /** The brief exists, so there is nothing left to resume. */
          finalizing: false,
          brief: result.prd,
          mermaid: result.mermaid,
          /**
           * A brief with no diagram is a complete PRD missing one optional section, and the
           * server's flag is preferred over an inference from `mermaid === undefined`: the two
           * differ in *why* the diagram is absent — a stage that failed versus a brief that never
           * carried one — and the panel words those differently. The fallback keeps an older
           * server truthful, since a brief with no diagram at all still renders without one.
           */
          diagramSkipped: result.diagramSkipped ?? result.mermaid === undefined,
          // Only a revision increments this; a plain finalisation is priced by `finalized`.
          revisions: wasRevision ? s.interview.revisions + 1 : s.interview.revisions,
        },
      }
    })

    /**
     * Persist after every successful round, not only the final one.
     *
     * A refresh mid-interview is the case this feature exists to survive, so saving only at the
     * end would lose exactly the work most people would be annoyed to lose. The write carries
     * whatever the new state holds: a question round stores the transcript with its unanswered
     * `questions`, and a finalisation stores the brief *and* clears `questions` because there is
     * none left to restore.
     *
     * Fire-and-forget: the panel is already updated, and a failed write is reported through
     * `unsavedNotice` rather than blocking the next round.
     */
    void get().persistInterview()

    /**
     * A successful round is now reflected in the project row, so the local draft has done its
     * job. Clearing it here — rather than leaving it until the next keystroke overwrites it —
     * stops a stale draft from resurrecting answers the user already moved past, which is what
     * would happen if a refresh restored a round the server had since superseded.
     *
     * The finalisation path also lands here, which clears the draft for good once a brief exists.
     */
    writeInterviewDraft(undefined)
  },

  /**
   * Save a finished brief onto the active project.
   *
   * A failure is a warning rather than an error: the brief is real and stays in memory, so the
   * user can read and revise it. Reporting it as a failure would suggest the PRD was lost when it
   * was not.
   */
  persistInterview: async () => {
    const project = get().activeProject()
    if (project === undefined) {
      set((s) => ({
        interview: {
          ...s.interview,
          unsavedNotice: 'Belum ada proyek untuk menyimpan wawancara ini.',
        },
      }))
      return
    }

    const { interview } = get()
    const transcript = buildStoredTranscript(interview)

    /**
     * The brief goes with the transcript, because both belong to the interview and the server
     * replaces only `interview` — a brief omitted here would be dropped from storage, not left
     * behind. Everything else in the row is deliberately *not* sent: that is what makes this a
     * PATCH, and what stops a save from an old tab writing its pre-generation screens back over
     * a generation that landed meanwhile.
     */
    const next = {
      ...(interview.brief !== undefined ? { brief: interview.brief } : {}),
      ...(transcript !== undefined ? { interview: transcript } : { interview: undefined }),
    }

    try {
      const saved = await patchInterview(project.id, next, project.revision)
      set((s) => ({
        projects: s.projects.map((p) => (p.id === saved.id ? saved : p)),
        interview: { ...s.interview, unsavedNotice: null },
      }))
    } catch (error) {
      set((s) => ({
        interview: {
          ...s.interview,
          unsavedNotice: error instanceof ApiError ? error.message : 'Wawancara belum tersimpan.',
        },
      }))
    }
  },

  restoreInterview: (projectId) => {
    const project = get().projects.find((p) => p.id === projectId)
    /**
     * A project with nothing stored leaves the panel alone rather than clearing it: switching to
     * a project that has no interview must not destroy a transcript the user is in the middle of
     * on the one they came from.
     *
     * The local draft still has to be consulted, though. It belongs to the project that was
     * being typed in, so arriving at a *different* project must retire it — otherwise the previous
     * project's answers would sit in this project's boxes, and `setDraft` would then overwrite
     * them with a snapshot belonging to this one. Retiring it here is not the same as clearing
     * the panel: only the draft is dropped, and the transcript above stays as it was.
     */
    const stored = project?.interview
    if (stored === undefined) {
      const draft = readInterviewDraft()
      if (draft !== undefined && draft.projectId !== projectId) {
        writeInterviewDraft(undefined)
        set((s) => ({ interview: { ...s.interview, drafts: {} } }))
      }
      return
    }

    set(() => {
      /**
       * The budget is recomputed, not restored. `usedBudget` is the contract's own arithmetic over
       * the transcript, so a stored counter would be a second source of truth free to drift —
       * the same reason the server derives `spent` instead of persisting it.
       *
       * `finalized` comes from the *project*, not from state: the brief is what proves the
       * finalisation call was made, and it is stored on the project row.
       *
       * `failedCalls` is the one part that genuinely cannot be recomputed — a failed call leaves
       * no turn — so it is read from the stored transcript, which is the only record that survives
       * a reload. Omitting it here would restore every failed call as unspent and hand back the
       * budget the persistence exists to protect.
       */
      const used = usedBudget(
        stored.turns,
        stored.revisions,
        project?.brief !== undefined,
        stored.failedCalls ?? 0,
      )
      return {
        interview: {
          ...emptyInterview(),
          /**
           * Derived from what was actually stored, in the order the panel asks: a pending round
           * wins (it is what the user can act on), then a stored brief means the interview is
           * finished, and anything else is a transcript that never got its first round — `idle`,
           * which is the state that offers to ask for one.
           */
          phase:
            stored.questions.length > 0
              ? ('questions' as const)
              : project?.brief !== undefined
                ? ('final' as const)
                : ('idle' as const),
          idea: stored.idea,
          turns: [...stored.turns],
          questions: [...stored.questions],
          understood: stored.understood,
          revisions: stored.revisions,
          budget: {
            spent: used.spent,
            remaining: used.remaining,
            maxProviderCalls: INTERVIEW_LIMITS.maxProviderCalls,
            failedCalls: used.failedCalls,
          },
          failedCalls: used.failedCalls,
          canSpendCall: used.remaining > 0,
          /**
           * The id the transcript was stored under, so a reload can keep walking the run.
           *
           * Read from the stored transcript rather than assumed to be `projectId` — the id the
           * caller passed is a project being *opened*, and for a transcript restored from a
           * different row those are the same thing only by coincidence. The stored value is the
           * one the server actually attached the session to, and it is what `resumeFinalization`
           * puts in the stage request's path.
           *
           * `?? projectId` covers the older rows: transcripts written before the field existed
           * are still this project's transcript, so falling back to the row being opened is
           * correct, and it keeps a resume working for a session that predates the field.
           */
          projectId: stored.projectId ?? projectId,
          /**
           * The brief is restored from the project, so the PRD panel is populated again. Without
           * this the transcript would come back but the finished PRD would look lost.
           */
          brief: project?.brief,
          mermaid: project?.brief?.mermaid,
          state: 'done' as const,
        },
      }
    })

    /**
     * Re-apply the local draft on top of the restored project, which is the half the project row
     * cannot carry.
     *
     * Order matters: the `set` above rebuilds from `stored`, so any draft applied before it would
     * be overwritten. This runs after, and only when the draft belongs to this project — a draft
     * kept from another project must not be poured into this one's boxes.
     *
     * `questions` is taken from the draft only when the draft has a round and the stored
     * transcript does not. A stored `questions` is the server's own last word and is newer than
     * a draft captured before that round was answered; the draft's `questions` exists for the
     * case where nothing was ever stored — a failed first round, whose questions would otherwise
     * vanish with it.
     */
    const draft = readInterviewDraft()
    if (draft === undefined || draft.projectId !== projectId) {
      /**
       * The draft is not this project's, but the pipeline still might be. Nothing above this
       * point consults it, because a project with a stored transcript restores without one.
       */
      void get().syncPipelineStatus(projectId)
      return
    }

    set((s) => ({
      interview: {
        ...s.interview,
        drafts: { ...s.interview.drafts, ...draft.drafts },
        questions:
          s.interview.questions.length > 0
            ? s.interview.questions
            : [...draft.questions],
        phase:
          s.interview.questions.length > 0 || draft.questions.length > 0
            ? ('questions' as const)
            : s.interview.phase,
      },
    }))

    /**
     * The stored transcript is now in place, so the run can be consulted for what it did after
     * that transcript was written. Last, because `syncPipelineStatus` only ever *narrows* what
     * this just restored: it moves the budget to the server's figures and turns the resume screen
     * on, and it would have nothing to move onto before this `set`.
     */
    void get().syncPipelineStatus(projectId)
  },

  syncPipelineStatus: async (projectId) => {
    /**
     * Claim this read's slot before anything is awaited, so a second call for the same project
     * is unambiguously newer regardless of which answer comes back first.
     */
    const ticket = (statusReadSeq += 1)
    latestStatusRead.set(projectId, ticket)

    /**
     * Only the interview kind: this panel renders an interview, and a generation run's budget
     * describes a different poll of calls. Asking for both would put a generation figure on the
     * interview's budget line the first time both ran for one project.
     */
    let status: PipelineStatus
    try {
      status = await fetchPipelineStatus(projectId, { kind: 'interview' })
    } catch {
      /**
       * A status read that fails is not a reason to disturb the panel. The transcript restored
       * from the project row is real and already on screen; showing an error here would suggest
       * the interview was lost when only this *extra* query failed. The user can still answer,
       * finalise or reset — every one of those writes is independent of this read.
       */
      return
    }

    const run = status.interview
    // No run at all is the honest "this interview never reached the pipeline" — nothing to say.
    if (run === null) return

    /**
     * A `superseded` run is a previous transcript's, not this one's: the repository retires a run
     * when the idea or prompt version changes, so its budget and its stages describe spending the
     * current interview is not continuing. Drawing from it would show a resume screen for a run
     * the server already refuses to advance.
     */
    if (run.status === 'superseded') return

    /**
     * The await above is long enough for the user to switch projects, and `interview` in this
     * store is the *active* project's panel rather than a per-project map. Without this guard,
     * a status read for project A that lands after the user opened project B writes A's budget
     * and A's resume flag onto B — and B's panel would claim a finalisation it never had, with
     * a budget the user cannot account for. Same class as the race `persistInterview` avoids by
     * reading live state; the fix there was to snapshot, and here it is to re-check.
     */
    if (get().activeId !== projectId) return

    /**
     * Same project, but a newer read has since been issued. Its answer describes a later moment
     * in the same run, so this one is stale by definition and applying it would move the panel
     * backwards — a `pending` stage painted over a `done` one, or a budget refilled to an older
     * `used`. Dropped rather than merged: the newer read is the whole truth, since each read is a
     * complete snapshot of the run rather than a delta.
     */
    if (latestStatusRead.get(projectId) !== ticket) return

    set((s) => {
      const interview = s.interview

      /**
       * The resume screen is for "a finalisation started and did not finish". Two signals, and it
       * needs both:
       *
       * - a paid stage holds an artifact, which only a finalisation produces. A question round
       *   also stores a step row, but `interview.questions` is never a paid stage, which is why
       *   the check names the paid ones rather than "any artifact".
       * - no brief has arrived, which `phase: 'final'` already proves either way.
       *
       * Without the first, an interview that finished its questions and stopped would show the
       * resume screen, and pressing resume would go straight to `assemble` — producing a PRD from
       * a transcript the user had not yet said they were done with.
       */
      const hasPaidArtifact = run.stages.some(
        (stage) => stage.hasArtifact && PAID_STAGE_NAMES.includes(stage.stage),
      )
      const unfinished = run.status === 'running' || run.status === 'paused' || run.status === 'failed'

      const finalizing =
        interview.brief === undefined && hasPaidArtifact && unfinished

      /**
       * The budget becomes the server's numbers.
       *
       * This is the correction that matters most after a reload. The transcript restored above
       * prices spend as `turns + revisions + finalized + failedCalls`, which cannot see a stage
       * artifact: a finalisation that stored three paid stages and then failed would restore as
       * *less* spent than it really was, and hand the user calls they had already paid for. The
       * run's `used` includes those reservations, so it is the figure that survives a refresh.
       *
       * `failedCalls` is deliberately left alone. It is the client's own record of answers it
       * never got, `budgetFrom` on the server derives it from stage failures instead, and taking
       * the server's number here would either double-count a failure (the reservation is already
       * inside `used`) or drop one only this client knows about.
       */
      const budget: InterviewBudgetReport = {
        spent: run.budget.used,
        remaining: run.budget.remaining,
        maxProviderCalls: run.budget.cap,
        ...(run.budget.reserved === undefined ? {} : { reserved: run.budget.reserved }),
        failedCalls: interview.failedCalls,
      }

      /**
       * The run's stages, resolved for display.
       *
       * The stage name comes from the server; only the human label is local. `blocked` is the
       * one derived bit, and it is derived from the *stage* status rather than the run's, because
       * that is the distinction the resume screen needs: a run is `running` while one of its
       * stages has failed, so "which stage stopped the PRD" is answerable only from the rows.
       *
       * `refused` is folded in with `failed` on purpose — the server uses it when a stage's
       * output was unusable, which is just as much a reason the PRD is missing and just as
       * retryable. A `cancelled` stage is not blocked: its work was replaced, not lost.
       */
      const stages: InterviewStageView[] = run.stages.map((stage) => ({
        stage: stage.stage,
        label:
          STAGE_LABELS[stage.stage as InterviewStageName] ??
          // A stage this build does not know, from a newer deployment. Its identifier is all
          // there is to show, and showing it beats dropping the row and under-reporting progress.
          stage.stage,
        status: stage.status,
        blocked: stage.status === 'failed' || stage.status === 'refused',
      }))

      /**
       * Only a resume-able finalisation keeps the run open. A run reported `done` with no brief
       * is the core-failed-permanently case the server answers with 422; leaving `state: 'done'`
       * there is honest, and the resume button would fail anyway.
       *
       * Nothing is set to `running` at restore time: no request is in flight, and a spinner that
       * never resolves is exactly the defect this whole path exists to avoid.
       */
      /**
       * `canSpendCall` keeps its old meaning — "the pool is not empty" — and is deliberately not
       * tightened to `remaining - reserved > 0`.
       *
       * That tighter rule would be right for a *question round*, which must leave the whole
       * finalisation funded, and wrong for a resume, whose reserve is only the stages *after* the
       * one it retries. One boolean cannot be correct for both, and the wrong direction is the
       * harmful one: it would grey out a "Lanjutkan" the server would happily fund. The reserve is
       * reported in `budget.reserved` instead, so a view that knows which action it is offering
       * can decide for itself.
       */
      return {
        interview: {
          ...interview,
          budget,
          stages,
          ...(finalizing ? { finalizing: true } : {}),
          canSpendCall: run.budget.remaining > 0,
        },
      }
    })
  },

  /**
   * Publish is still a simulation — no Worker or Pages project is created for the user.
   *
   * What is real is the `status: 'live'` write. It is saved, so a reload shows the project as
   * live rather than silently reverting to draft, which is the behaviour persistence exists to
   * stop. The step narration stays: it describes what publishing *will* do, and removing it
   * would imply the feature already does it.
   */
  runPublish: async () => {
    const project = get().activeProject()
    // Publishing marks an existing project live; with no project there is nothing to publish.
    if (project === undefined) return

    set({ publish: { state: 'running', message: 'Menyiapkan database…' } })

    const steps = ['Menyiapkan database…', 'Membangun Worker…', 'Menerbitkan Pages…']
    steps.forEach((message, i) => {
      window.setTimeout(() => {
        set({ publish: { state: 'running', message } })
      }, 900 * (i + 1))
    })

    const published: Project = { ...project, status: 'live', updatedAt: 'baru saja' }

    try {
      const saved = await upsertProject(published)
      set((s) => ({
        projects: s.projects.map((p) => (p.id === saved.id ? saved : p)),
        publish: { state: 'done', message: '' },
        toasts: [
          ...s.toasts,
          {
            id: uid('t'),
            tone: 'ok',
            title: 'Aplikasi terbit',
            body: `Aktif di ${published.slug}.pages.dev`,
          },
        ],
      }))
    } catch (error) {
      set((s) => ({
        publish: { state: 'failed', message: '' },
        toasts: [
          ...s.toasts,
          {
            id: uid('t'),
            tone: 'danger',
            title: 'Gagal menerbitkan',
            body: error instanceof ApiError ? error.message : 'Status tidak dapat disimpan.',
          },
        ],
      }))
    }
  },

  dismissToast: (id) => set((s) => ({ toasts: s.toasts.filter((t) => t.id !== id) })),
}))

/**
 * Walk the staged generation from a first answer to its end, one paid call per step.
 *
 * The server's own run bounds the work; this bounds the *client's* walk, for the same reason
 * `runFinalizationStages` bounds its own loop: a server that repeated itself must not be able to
 * hold the interface in `running` indefinitely. The bound is the full stage list plus every
 * batch — a batch is a stage answer, so the walk's worst case is one answer per screen batch,
 * which `MAX_PLANNED_SCREENS / SCREENS_PER_BATCH` already caps at 8.
 *
 * Stopping rules, each deliberate:
 *   - `mode: 'final'` → the run is done; adopt the assembled project and release the lock.
 *   - a rejected call → stop and report. Never retried automatically: a retry re-spends a call,
 *     and the decision belongs to the user with the price in front of them.
 *   - a `failed` outcome → stop. The route normally converts it to an HTTP error, and this
 *     branch covers the 200-with-`failed` shape so neither looks like progress.
 *   - budget exhausted → stop. A stage that cannot be paid for would be refused anyway.
 *   - a repeated stage → stop. `cached` answers can repeat; treating that as progress would loop
 *     forever against a stuck run.
 *   - the run is no longer `running` (the user pressed stop, or a view switch reset it) → stop
 *     without touching state; `stopStagedGeneration` already said what it needs to say.
 */
async function walkGenerationStages(
  set: (fn: (s: BuilderState) => Partial<BuilderState>) => void,
  get: () => BuilderState,
  projectId: string,
  first: GenerationStageResult,
  options: { retry?: boolean },
): Promise<void> {
  const maxSteps = GENERATION_STAGE_ORDER.length + 8 + 2

  let previous: GenerationStageResult | undefined = first
  let step = 0

  // The first answer is already in hand; process it before asking for another.
  for (;;) {
    const current = get().stagedGeneration
    if (current.state !== 'running') return

    const result: GenerationStageResult = previous!

    if (result.mode === 'final') {
      await settleStagedFinal(set, get, result)
      return
    }

    if (result.outcome === 'failed') {
      set((s) => ({
        stagedGeneration: {
          ...s.stagedGeneration,
          state: 'failed',
          stage: result.stage ?? s.stagedGeneration.stage,
          budget: generationBudgetOf(result.budget),
          message: `Tahap "${result.stage ? generationStageLabel(result.stage) : 'generation'}" gagal. Layar yang sudah tersimpan tetap ada, dan tahap ini bisa diulang.`,
        },
        toasts: [
          ...s.toasts,
          {
            id: uid('t'),
            tone: 'danger',
            title: 'Generate terhenti',
            body: 'Tahap gagal. Ulangi tahap ini untuk melanjutkan.',
          },
        ],
      }))
      return
    }

    /**
     * Two different zeroes, and they must not be reported as one. `maxProviderCalls === 0` means
     * the answer carried no readable budget at all; a pool that is genuinely spent reports a
     * non-zero cap with nothing remaining. Saying "kuota habis" for the first would send the user
     * to wait for an allowance that was never the problem.
     */
    if (result.budget.maxProviderCalls === 0) {
      set((s) => ({
        stagedGeneration: {
          ...s.stagedGeneration,
          state: 'failed',
          message:
            'Server tidak menyertakan sisa kuota pada jawabannya. Tahap yang sudah selesai tetap tersimpan; lanjutkan untuk membaca kuota sebenarnya.',
        },
      }))
      return
    }

    if (result.budget.remaining <= 0 && result.budget.spent >= result.budget.maxProviderCalls) {
      set((s) => ({
        stagedGeneration: {
          ...s.stagedGeneration,
          state: 'failed',
          budget: generationBudgetOf(result.budget),
          message:
            'Kuota panggilan generation habis. Tahap yang sudah selesai tetap tersimpan; lanjutkan ketika kuota tersedia kembali.',
        },
      }))
      return
    }

    // Progress: name the stage, the batch, and the run's own budget.
    set((s) => ({
      stagedGeneration: {
        ...s.stagedGeneration,
        stage: result.stage ?? s.stagedGeneration.stage,
        batch: result.batch ?? undefined,
        missingScreens: result.missingScreens,
        degraded: result.degraded,
        budget: generationBudgetOf(result.budget),
        message: stagedProgressMessage(result),
      },
    }))

    step += 1
    if (step > maxSteps) {
      set((s) => ({
        stagedGeneration: {
          ...s.stagedGeneration,
          state: 'failed',
          message: 'Generation belum selesai setelah beberapa tahap. Coba lanjutkan lagi.',
        },
      }))
      return
    }

    let next: GenerationStageResult
    try {
      next = await advanceGenerationStage(projectId, {
        // Forwarded on every call of a resumed walk, not only the first: a resume can find a
        // failed stage more than once, and a call that dropped the flag would hit
        // `409 PIPELINE_STAGE_FAILED` on the second — a new failure the user already consented
        // to paying for.
        ...(options.retry === true ? { retry: true } : {}),
      })
    } catch (error) {
      settleStagedFailure(set, error)
      return
    }

    /**
     * A repeated stage is a stuck run, not a slow one — `cached` answers can repeat the same
     * stage name, and treating that as progress would loop forever. Reported rather than
     * retried: the alternative is spending the remaining budget on identical answers.
     */
    if (next.stage === result.stage && next.mode === 'stage' && next.outcome !== 'failed') {
      set((s) => ({
        stagedGeneration: {
          ...s.stagedGeneration,
          state: 'failed',
          message:
            'Generation berhenti di tahap yang sama dua kali. Coba lagi, atau muat ulang halaman untuk melanjutkan dari tahap tersimpan.',
        },
      }))
      return
    }

    previous = next
  }
}

/** The final answer: adopt the assembled project and release the lock. */
async function settleStagedFinal(
  set: (fn: (s: BuilderState) => Partial<BuilderState>) => void,
  get: () => BuilderState,
  result: GenerationStageResult,
): Promise<void> {
  const project = result.project
  if (project === undefined) {
    // The parser already refused a `final` with no project; this is the belt to that brace, for
    // a future server that changes shape. Reported rather than guessed at.
    set((s) => ({
      stagedGeneration: {
        ...s.stagedGeneration,
        state: 'failed',
        message: 'Server menyelesaikan generation tanpa proyek. Coba ulangi tahap terakhir.',
      },
    }))
    return
  }

  /**
   * The same save rule as the legacy path: a prompt-driven generation *creates* a row, a
   * brief-driven one *completes* the row that holds the brief. Which one it is was decided at
   * the first stage; here it is only whether the row already exists in the store.
   */
  const known = get().projects.some((p) => p.id === project.id)

  try {
    const saved = known ? await upsertProject(project) : await createProject(project)
    set((s) => ({
      projects: known
        ? s.projects.map((p) => (p.id === saved.id ? saved : p))
        : [saved, ...s.projects],
      activeId: saved.id,
      stagedGeneration: {
        ...s.stagedGeneration,
        state: 'done',
        stage: 'generate.assemble',
        message: '',
        budget: generationBudgetOf(result.budget),
        degraded: result.degraded,
        missingScreens: result.missingScreens,
      },
      hasGenerated: true,
      selectedBlockId: null,
      activeScreenId: null,
      toasts: [
        ...s.toasts,
        {
          id: uid('t'),
          tone: result.degraded ? 'warn' : 'ok',
          title: result.degraded ? 'Aplikasi siap, sebagian layar kosong' : 'Aplikasi siap ditinjau',
          body: result.degraded
            ? `${result.missingScreens.length} layar gagal dibangun dan dilewati. Ulangi batch yang gagal untuk melengkapinya.`
            : 'Sunting teks dan warna lewat panel kanan.',
        },
      ],
    }))
  } catch (error) {
    settleStagedFailure(set, error)
  }
}

/** A rejected call: report the server's own words, keep the lock released. */
function settleStagedFailure(
  set: (fn: (s: BuilderState) => Partial<BuilderState>) => void,
  error: unknown,
): void {
  const detail =
    error instanceof ApiError
      ? error.message
      : error instanceof ContractError
        ? error.message
        : 'Panggilan generation tidak dapat diselesaikan.'

  set((s) => ({
    stagedGeneration: {
      ...s.stagedGeneration,
      state: 'failed',
      message: detail,
      issues: error instanceof ApiError ? issuesFrom(error.details) : undefined,
    },
    toasts: [
      ...s.toasts,
      { id: uid('t'), tone: 'danger', title: 'Generate terhenti', body: detail },
    ],
  }))
}

/** The progress line for one stage answer: the stage's work, plus the batch it is on. */
function stagedProgressMessage(result: GenerationStageResult): string {
  if (result.stage === 'generate.screens' && result.batch !== null) {
    return `Menyusun layar — batch ${result.batch.index + 1} dari ${result.batch.total}…`
  }
  switch (result.stage) {
    case 'generate.plan':
      return 'Merencanakan aplikasi…'
    case 'generate.tables':
      return 'Menyusun skema & tabel…'
    case 'generate.screens':
      return 'Menyusun layar…'
    case 'generate.assemble':
      return 'Menyusun proyek akhir…'
    default:
      return 'Menyusun aplikasi…'
  }
}

/**
 * Save the active project, without making the caller wait or throw.
 *
 * `updateBlock` fires on every keystroke in the inspector, so this deliberately does not block
 * the edit behind a round trip and does not surface a toast per failure — a flaky connection
 * would otherwise bury the UI in error toasts. The failure lands in `saveError`, which the
 * shell renders once, and the next successful save overwrites the tree wholesale so a missed
 * write cannot leave the server holding half an edit.
 */
async function persistActive(
  set: (fn: (s: BuilderState) => Partial<BuilderState>) => void,
  get: () => BuilderState,
): Promise<void> {
  const project = get().activeProject()
  // Nothing active to save. Returning before `saving: true` matters: setting it here would
  // leave the flag raised forever, since the `saving: false` lives in the `try` below.
  if (project === undefined) return

  /**
   * The editing lock for a running staged generation (P0-5's layer 1).
   *
   * An autosave writes the *whole* document the editor holds, which mid-generation is the
   * pre-generation tree — letting it through would put that stale tree over the artifacts the
   * run is writing, and the assembled result would be assembled on top of nothing. The server
   * refuses such writes too (Tahap C); this is the client half, so the user is told locally
   * rather than discovering a 409 on a keystroke.
   *
   * `saveError` rather than a toast: this fires on every keystroke while the run is open, and a
   * toast per keystroke would bury the interface. The shell renders `saveError` once.
   */
  /**
   * The project id must match, not only the state. The slice describes the run of *one* project
   * and `setActive` does not clear it — a run still going for the project the user just left
   * would otherwise lock editing on the project they are looking at now, and the reason shown
   * would name a build they are not watching.
   */
  const run = get().stagedGeneration
  if (run.state === 'running' && run.projectId === project.id) {
    set(() => ({
      saving: false,
      saveError: 'Editing dikunci sampai pembangunan aplikasi selesai.',
    }))
    return
  }

  set(() => ({ saving: true, saveError: null }))

  try {
    /**
     * The saved row replaces the held one, and that is what keeps the guard usable: the server
     * bumps the revision on every write, so a store that kept its own copy would be asserting a
     * revision that no longer exists on the next keystroke — the second autosave would 409
     * against the first. Writing the response back is the whole reason this awaits.
     */
    const saved = await upsertProject(project)
    set((s) => ({
      saving: false,
      projects: s.projects.map((p) => (p.id === saved.id ? saved : p)),
    }))
  } catch (error) {
    set(() => ({
      saving: false,
      saveError: error instanceof ApiError ? error.message : 'Perubahan belum tersimpan.',
    }))
  }
}
