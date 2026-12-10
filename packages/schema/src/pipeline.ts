import { z } from 'zod'
import {
  idSchema,
  LIMITS,
  screenSchema,
  tableSchema,
  type ParsedProject,
  type ParsedScreen,
} from './contract'
import { assembleProject, type AssembleOptions } from './assemble'
import { INTERVIEW_LIMITS, interviewPrdSchema, type InterviewPrd } from './interview'

/**
 * The staged-pipeline contract: PRD decomposed into two paid halves, and the screen manifest
 * that lets generation run in batches of two.
 *
 * **Why this module exists.** A single finalisation asked one provider call for the whole PRD
 * plus a diagram, and a single generation asked another for every table and every screen. Both
 * shapes failed at the same wall — the provider gateway answered `504` at ~57–58 s while the
 * app's own deadlines (60 s / 150 s) were still waiting. The fix is structural: every provider
 * call has to finish well inside that wall, and the only way to guarantee it is to make each
 * call produce a smaller artifact.
 *
 * **What must not change.** The *stored* shapes. `interviewPrdSchema`, `interviewBriefSchema`,
 * `projectSchema` and `assembleProject` remain the only things that decide what is written to
 * D1. The schemas here are strictly *pieces* of those shapes, reassembled by a pure function
 * and re-validated against the original. If this module ever grew an alternate final shape,
 * every stored project would have two possible sources of truth.
 *
 * Pure — `zod` and sibling modules only — so the orchestrator, the editor and the tests can all
 * import it without a runtime.
 */

/* ---------------------------------------------------------------------------------------
 * The stage sequence.
 *
 * One ordered list, declared here rather than in the orchestrator, because two separate
 * consumers need to agree on it and nothing else makes them:
 *
 *   - `invalidateFrom` deletes a stage and everything *after* it, so "after" has to mean one
 *     thing. A second copy of this ordering in the orchestrator is how a PRD revision would
 *     invalidate the diagram but forget the schema.
 *   - The status endpoint reports stages in pipeline order. `listSteps` orders alphabetically
 *     (the repository deliberately does not know what the stages are), so a caller that showed
 *     its output directly would present `interview.assemble` before `interview.prd-core`.
 *
 * Pure data — no functions, no orchestrator import — so the editor can read the same list to
 * label a progress bar without pulling in the Worker's repository layer.
 * ------------------------------------------------------------------------------------- */

/**
 * Every stage, in the order a run executes them.
 *
 * The two families are independent: an interview run never executes a `generate.*` stage and a
 * generation run never executes an `interview.*` one. They are kept in one list because the
 * invalidation rule and the progress display both need a total order, and two lists would need
 * a third rule for "which list am I in".
 *
 * `interview.diagram` is **optional** — the brief schema permits a PRD with no mermaid source —
 * so a run may legitimately end without it. That is why it is absent from `REQUIRED_STAGES`.
 */
export const PIPELINE_STAGES = [
  'interview.questions',
  'interview.prd-core',
  'interview.prd-supplement',
  'interview.diagram',
  'interview.assemble',
  'generate.plan',
  'generate.tables',
  'generate.screens',
  'generate.assemble',
] as const

export type PipelineStage = (typeof PIPELINE_STAGES)[number]

/** The stages an interview run must produce. `interview.diagram` is deliberately excluded. */
export const INTERVIEW_STAGES = [
  'interview.questions',
  'interview.prd-core',
  'interview.prd-supplement',
  'interview.assemble',
] as const satisfies readonly PipelineStage[]

/** The stages a generation run must produce. */
export const GENERATION_STAGES = [
  'generate.plan',
  'generate.tables',
  'generate.screens',
  'generate.assemble',
] as const satisfies readonly PipelineStage[]

/**
 * Index of a stage in the total order, or `-1`.
 *
 * Returned rather than thrown so callers can decide: `invalidateFrom` treats an unknown stage as
 * a programming error and throws, while a status renderer can skip a row it does not recognise.
 */
export function stageIndex(stage: string): number {
  return (PIPELINE_STAGES as readonly string[]).indexOf(stage)
}

/**
 * Sort steps into pipeline order.
 *
 * Stable on `part`, so the screen batches of `generate.screens` come back 0, 1, 2 rather than
 * being interleaved. A stage this build does not recognise sorts last rather than disappearing:
 * a step written by a newer deployment should be visible in the status response, labelled, not
 * silently dropped from a progress count.
 */
export function sortByStageOrder<T extends { stage: string; part: number }>(steps: readonly T[]): T[] {
  return [...steps].sort((a, b) => {
    const ai = stageIndex(a.stage)
    const bi = stageIndex(b.stage)
    if (ai !== bi) {
      if (ai === -1) return 1
      if (bi === -1) return -1
      return ai - bi
    }
    return a.part - b.part
  })
}

/* ---------------------------------------------------------------------------------------
 * PRD decomposition.
 *
 * The split is a *cost* boundary, not a semantic one: core is what a PRD cannot be understood
 * without, supplement is what makes it complete. The test in `pipeline.test.ts` asserts that
 * every key of `interviewPrdSchema` appears in exactly one half, so adding a section to the PRD
 * without assigning it a stage fails there rather than silently producing an incomplete brief.
 * ------------------------------------------------------------------------------------- */

/**
 * The half that must exist before any supplement can be written.
 *
 * `summary`, `actors`, `userFlow` and `entities` are all that the generator needs to derive
 * tables — see `buildBriefGenerationMessage`, which reads exactly these plus the supplement.
 * Keeping the schema fields identical to `interviewPrdSchema`'s is deliberate: `assembleInterviewPrd`
 * spreads them back together and the final schema re-checks every bound.
 */
export const interviewPrdCoreSchema = z.object({
  summary: interviewPrdSchema.shape.summary,
  actors: interviewPrdSchema.shape.actors,
  userFlow: interviewPrdSchema.shape.userFlow,
  entities: interviewPrdSchema.shape.entities,
})

/**
 * The half that completes the PRD.
 *
 * Every field here is `.default([])` in `interviewPrdSchema`, which is what makes the degraded
 * path possible: when this stage fails permanently, `assembleInterviewPrd(core, emptySupplement)`
 * still produces a valid brief. The user is told it is a "PRD dasar" rather than being handed
 * nothing after four paid question rounds.
 */
export const interviewPrdSupplementSchema = z.object({
  businessRules: interviewPrdSchema.shape.businessRules,
  screens: interviewPrdSchema.shape.screens,
  outOfScope: interviewPrdSchema.shape.outOfScope,
  assumptions: interviewPrdSchema.shape.assumptions,
})

export type InterviewPrdCore = z.infer<typeof interviewPrdCoreSchema>
export type InterviewPrdSupplement = z.infer<typeof interviewPrdSupplementSchema>

/** The key names of each half, for the invariant test and any diagnostics. */
export const PRD_CORE_KEYS = [
  'summary',
  'actors',
  'userFlow',
  'entities',
] as const satisfies readonly (keyof InterviewPrd)[]

export const PRD_SUPPLEMENT_KEYS = [
  'businessRules',
  'screens',
  'outOfScope',
  'assumptions',
] as const satisfies readonly (keyof InterviewPrd)[]

/**
 * A supplement that changes nothing.
 *
 * Used by the degraded path when `interview.prd-supplement` fails for good. Typed as the
 * *output* of its schema (all four keys present) rather than as `Partial`, because the merge
 * below relies on every supplement key being defined — a missing key would let
 * `interviewPrdSchema` apply its own default, which is the same value but through a second code
 * path that the tests would not exercise.
 */
export const EMPTY_PRD_SUPPLEMENT: InterviewPrdSupplement = {
  businessRules: [],
  screens: [],
  outOfScope: [],
  assumptions: [],
}

/**
 * Reassemble the eight-section PRD from its two paid halves.
 *
 * The result is parsed by `interviewPrdSchema` — the same schema every stored brief has always
 * gone through — so this function cannot admit anything the single-call path would have refused.
 * That property is the whole reason the split is allowed to exist: the decomposition is a
 * transport detail, and the contract stays the arbiter.
 *
 * Pure and deterministic, so the same halves always yield the same PRD.
 */
export function assembleInterviewPrd(
  core: InterviewPrdCore,
  supplement: InterviewPrdSupplement = EMPTY_PRD_SUPPLEMENT,
): InterviewPrd {
  return interviewPrdSchema.parse({
    summary: core.summary,
    actors: core.actors,
    userFlow: core.userFlow,
    entities: core.entities,
    businessRules: supplement.businessRules,
    screens: supplement.screens,
    outOfScope: supplement.outOfScope,
    assumptions: supplement.assumptions,
  })
}

/* ---------------------------------------------------------------------------------------
 * Screen manifest.
 *
 * Generation runs in batches of two screens. That only works if the set of screens is fixed
 * *before* the first batch: otherwise batch 2 would invent a fourth screen and the project would
 * grow by one per retry. The manifest is that fixed set — server-assigned ids, derived from the
 * brief's `prd.screens` (or from `generate.plan` on the prompt path), never from the model's
 * batching answer.
 *
 * Ids are server-owned for the same reason a project id is: a model that renames a screen on a
 * retry would strand the user's edits and REACT keys. `s-plan-<n>` is stable across retries, so
 * "the screen that failed" can be addressed by id.
 * ------------------------------------------------------------------------------------- */

/** How many screens one provider call may produce. Two keeps a worst-case batch under the wall. */
export const SCREENS_PER_BATCH = 2

/** The most screens one generation may plan. Bounds the call count, not the project schema. */
export const MAX_PLANNED_SCREENS = 15

export const screenManifestEntrySchema = z.object({
  /**
   * Server-assigned, stable across retries.
   *
   * `s-plan-01` … fits `idSchema` and is unique by construction. The generator is never asked
   * to invent one — the batch prompt is handed the id this entry carries.
   */
  id: idSchema,
  name: z.string().trim().min(1).max(LIMITS.maxTitleLength),
  /** Which batch owns this screen. Derived from position, so it cannot disagree with `id`. */
  batch: z.number().int().nonnegative(),
  /** The PRD's own purpose line, when one exists. Passed to the batch prompt as context. */
  purpose: z.string().trim().max(INTERVIEW_LIMITS.maxPrdScreenPurposeChars).optional(),
})

export type ScreenManifestEntry = z.infer<typeof screenManifestEntrySchema>

export const screenManifestSchema = z
  .object({
    screens: z.array(screenManifestEntrySchema).max(MAX_PLANNED_SCREENS),
    /** What the manifest was derived from. Diagnostics only; never used to pick a prompt. */
    source: z.enum(['brief', 'plan']),
  })
  .superRefine((manifest, ctx) => {
    /**
     * Ids and batch numbers are both derived, so a duplicate here is a bug in the builder
     * rather than bad model output. Checked anyway because the manifest is the addressing
     * scheme for retries: two entries sharing an id would make "retry screen X" ambiguous.
     */
    const seen = new Set<string>()
    for (const [i, entry] of manifest.screens.entries()) {
      if (seen.has(entry.id)) {
        ctx.addIssue({
          code: 'custom',
          path: ['screens', i, 'id'],
          message: `duplicate manifest id "${entry.id}"`,
        })
      }
      seen.add(entry.id)
    }
  })

export type ScreenManifest = z.infer<typeof screenManifestSchema>

/**
 * The server-assigned id for the screen at a position.
 *
 * 1-based and zero-padded to two digits, so lexical order matches planning order and a manifest
 * of more than 99 screens would still sort correctly. `MAX_PLANNED_SCREENS` is 15, so the padding
 * is a readability choice rather than a correctness one.
 */
export function manifestScreenId(index: number): string {
  if (!Number.isInteger(index) || index < 0) {
    throw new RangeError(`manifest screen index must be a non-negative integer, got ${index}`)
  }
  return `s-plan-${String(index + 1).padStart(2, '0')}`
}

/** The batch a position belongs to. Derived in one place so id and batch cannot drift. */
export function batchOf(index: number): number {
  if (!Number.isInteger(index) || index < 0) {
    throw new RangeError(`manifest screen index must be a non-negative integer, got ${index}`)
  }
  return Math.floor(index / SCREENS_PER_BATCH)
}

/** `{ name, purpose }` pairs — the shape both `prd.screens` and `plan.screens` carry. */
export interface PlannedScreen {
  name: string
  purpose?: string
}

/**
 * Build the manifest from a planned screen list.
 *
 * Truncation to `MAX_PLANNED_SCREENS` is silent at this layer and reported by the caller: the
 * truncation is a cost decision the UI has to explain ("15 layar pertama"), and a log line here
 * would be the only place a user never sees it.
 */
export function buildScreenManifest(
  planned: readonly PlannedScreen[],
  source: 'brief' | 'plan',
): ScreenManifest {
  const kept = planned.slice(0, MAX_PLANNED_SCREENS)
  return screenManifestSchema.parse({
    source,
    screens: kept.map((screen, index) => ({
      id: manifestScreenId(index),
      name: screen.name,
      batch: batchOf(index),
      ...(screen.purpose === undefined || screen.purpose.trim() === ''
        ? {}
        : { purpose: screen.purpose.trim().slice(0, INTERVIEW_LIMITS.maxPrdScreenPurposeChars) }),
    })),
  })
}

/** The entries a single batch owns, in planning order. */
export function manifestBatch(
  manifest: ScreenManifest,
  batch: number,
): ScreenManifestEntry[] {
  return manifest.screens.filter((screen) => screen.batch === batch)
}

/** How many batches the manifest needs. Zero screens means zero batches, not one empty one. */
export function manifestBatchCount(manifest: ScreenManifest): number {
  if (manifest.screens.length === 0) return 0
  return Math.max(...manifest.screens.map((screen) => screen.batch)) + 1
}

/* ---------------------------------------------------------------------------------------
 * Screen batches: what the model returns for one call, and how its answer is bound to the
 * manifest ids.
 *
 * The model is *not* trusted to invent an id or to decide which screen it is building. It is
 * handed the manifest entries for its batch and asked for blocks only, in the same order. The
 * binding below is positional, and it refuses a batch whose length does not match — an
 * off-by-one there would attach the wrong blocks to the wrong screen, which is the kind of
 * corruption that survives every schema check because each individual screen is valid.
 * ------------------------------------------------------------------------------------- */

/**
 * One screen's blocks, addressing its manifest entry by position.
 *
 * No `name`: the manifest owns the name, which is what keeps a retry from renaming a screen the
 * user has already seen. A model that offers one has it stripped, exactly as `llmProjectSchema`
 * strips a hallucinated project id.
 */
export const screenBatchItemSchema = z.object({
  blocks: screenSchema.shape.blocks,
})

/**
 * The model's answer for one batch.
 *
 * `items` is positional: item `i` belongs to manifest entry `i` of that batch. Nothing here
 * carries an id, so the answer cannot address a screen outside its own batch.
 */
export const screenBatchResponseSchema = z.object({
  items: z
    .array(screenBatchItemSchema)
    .max(SCREENS_PER_BATCH, `satu batch maksimal ${SCREENS_PER_BATCH} layar`),
})

export type ScreenBatchResponse = z.infer<typeof screenBatchResponseSchema>

/**
 * Bind a batch answer to its manifest entries.
 *
 * Two refusals, both deliberate:
 *
 *   - **fewer items than entries** — the batch would silently drop a screen the manifest
 *     promised, and `screensCount` would disagree with the plan the user was shown;
 *   - **more items than entries** — the extras have no manifest id, so accepting them would
 *     create a screen the retry path cannot address.
 *
 * More than `SCREENS_PER_BATCH` is already refused by the schema; this check is about the
 * *batch*, which may legitimately be one screen (the last batch, or a split from truncation).
 *
 * Ids come from the manifest, never from the model. Blocks are re-validated per screen by
 * `screenSchema`, which is also what enforces unique block ids within one screen.
 */
export function bindScreenBatch(
  manifestEntries: readonly ScreenManifestEntry[],
  response: ScreenBatchResponse,
): ParsedScreen[] {
  if (response.items.length !== manifestEntries.length) {
    throw new PipelineBatchMismatchError(
      `Batch berisi ${response.items.length} layar, manifest menjadwalkan ${manifestEntries.length}.`,
    )
  }

  return manifestEntries.map((entry, index) => {
    const item = response.items[index]
    // Unreachable after the length check; stated so the type does not need a non-null assertion.
    if (item === undefined) {
      throw new PipelineBatchMismatchError(`Batch tidak memuat layar ke-${index + 1}.`)
    }

    return screenSchema.parse({
      id: entry.id,
      name: entry.name,
      blocks: item.blocks,
    })
  })
}

/**
 * A batch answer that does not match the manifest that addressed it.
 *
 * Deliberately **not** `ContractError` from `parse.ts`: that class carries a Zod issue list and
 * maps to 422 `INVALID_SCHEMA`, which would tell the user their request was malformed. This is
 * a mismatch between two server-owned artifacts — a wiring or retry bug — and belongs on the
 * 500 side. Keeping it a separate type is what lets `toApiError` tell them apart.
 */
export class PipelineBatchMismatchError extends Error {
  readonly code = 'PIPELINE_BATCH_MISMATCH' as const

  constructor(message: string) {
    super(message)
    this.name = 'PipelineBatchMismatchError'
  }
}

/* ---------------------------------------------------------------------------------------
 * Project assembly from staged artifacts.
 *
 * `assembleProject` remains the only function that turns model output into a `ParsedProject`,
 * and this one *calls it* rather than reimplementing it. The point is to make the multi-call
 * pipeline converge on exactly the same final validator the single-call path used, so a project
 * built in three paid steps cannot differ in shape from one built in one.
 * ------------------------------------------------------------------------------------- */

/**
 * The generator's own answer for `name`/`slug`/`tables`.
 *
 * Deliberately no `screens`: those arrive in batches, and letting the tables stage answer with
 * an empty `screens` array would make `llmProjectSchema` accept a generation that produced
 * nothing else.
 */
export const generateTablesStageSchema = z.object({
  name: z.string().trim().min(1).max(LIMITS.maxTitleLength),
  slug: z.string().trim().min(1).max(LIMITS.maxTitleLength),
  tables: z.array(tableSchema).max(LIMITS.maxTables),
})

export type GenerateTablesStage = z.infer<typeof generateTablesStageSchema>

/**
 * The server-side answer for the prompt path's planning step.
 *
 * It is a *mini-PRD*: the same decisions a full interview would produce, but bounded to what a
 * single cheap call can carry. Reusing `interviewPrdCoreSchema` plus `screens` is not laziness —
 * the plan is then a genuine prefix of a brief, so `buildBriefGenerationMessage` and
 * `buildScreenManifest` both consume it without a second adapter.
 */
export const generatePlanSchema = z.object({
  name: z.string().trim().min(1).max(LIMITS.maxTitleLength),
  summary: interviewPrdSchema.shape.summary,
  actors: interviewPrdSchema.shape.actors,
  userFlow: interviewPrdSchema.shape.userFlow,
  entities: interviewPrdSchema.shape.entities,
  screens: interviewPrdSchema.shape.screens,
})

export type GeneratePlan = z.infer<typeof generatePlanSchema>

/**
 * Fold the staged artifacts into the model-facing project and hand them to `assembleProject`.
 *
 * Validation happens twice and on purpose: `tables` is re-validated by `llmProjectSchema`
 * inside `assembleProject`, and the merged screens are re-validated by `projectSchema` after
 * the server-owned fields are added. A pipeline bug that dropped a batch would therefore fail
 * here with a schema path rather than reach D1 as a half-built project.
 *
 * Duplicate screen ids across batches are impossible when ids come from `manifestScreenId`, but
 * the check is not removed: `projectSchema` enforces it, and this function's contract is "a
 * caller may pass any screens array and still get either a valid project or a thrown error".
 */
export function assembleProjectFromStages(
  stage: GenerateTablesStage,
  screens: readonly ParsedScreen[],
  options: AssembleProjectFromStagesOptions,
): ParsedProject {
  /**
   * `[...screens]` rather than passing the readonly array straight through: `LlmProject.screens`
   * is mutable, and a copy here also stops a caller mutating the array it handed in while the
   * parse is running. `tables` comes off the already-parsed stage, so it needs no copy.
   */
  return assembleProject(
    {
      name: stage.name,
      slug: stage.slug,
      tables: stage.tables,
      screens: [...screens],
    },
    options,
  )
}

/** Narrowed re-export so callers of `assembleProjectFromStages` need one import. */
export type AssembleProjectFromStagesOptions = AssembleOptions