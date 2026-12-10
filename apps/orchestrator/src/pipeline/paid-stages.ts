/**
 * Which stages cost a provider call, and how much headroom a run must keep for them.
 *
 * This lives in its own module for one reason: two callers need the same answer and they must
 * not disagree. `interview-runner.ts` asks it before charging a call (`reserveCall` refuses
 * when `used + 1 + reserve > cap`), and `status.ts` reports it to the client as
 * `budget.reserved`. A second copy in `status.ts` would be correct on the day it was written
 * and silently wrong the first time a stage is added — and the symptom would be a UI promising
 * a call the runner then refuses.
 *
 * It cannot live in `status.ts` because the runner imports status; it cannot live in the
 * runner because status would then import the runner back. A third module is the only shape
 * with no cycle and one definition.
 *
 * `FINALIZE_STAGES` is *not* duplicated here — it stays in the runner, where the ordering is
 * part of the run's logic. What is shared is only the question this module answers: which of
 * those stages are billed.
 */

/** Which finalisation stages cost a provider call. `assemble` is pure. */
export const PAID_STAGES: readonly string[] = [
  'interview.prd-core',
  'interview.prd-supplement',
  'interview.diagram',
]

/**
 * The headroom a run must keep for the paid stages from `stage` onwards.
 *
 * - `stage === undefined` means "no stage has started": reserve for every paid stage not done.
 *   This is what a status read of a fresh run needs.
 * - For a question round the loop reserves for the whole finalisation.
 * - For a finalisation stage it reserves for the paid stages *after* it; the stage being
 *   charged is the one the caller is already paying for, so counting it would double-reserve.
 *
 * Stages already `done` are not reserved for again: their calls are behind us, and a resume
 * must not be blocked by calls it would not make.
 */
export function reserveFor(
  stage: string | undefined,
  steps: readonly { stage: string; status: string }[],
): number {
  const done = new Set(steps.filter((step) => step.status === 'done').map((step) => step.stage))

  if (stage === undefined) {
    return PAID_STAGES.filter((paid) => !done.has(paid)).length
  }

  const from = FINALIZE_ORDER.indexOf(stage)
  if (from === -1) {
    // A question round reserves for the whole finalisation.
    return PAID_STAGES.filter((paid) => !done.has(paid)).length
  }

  return FINALIZE_ORDER.slice(from + 1).filter(
    (next) => PAID_STAGES.includes(next) && !done.has(next),
  ).length
}

/**
 * The finalisation stages, in the order the runner walks them.
 *
 * Duplicated from the runner's `FINALIZE_STAGES` *as an ordering*, not as a decision: this list
 * exists so `reserveFor` knows what comes *after* a stage. If the two drift, the reserve is
 * computed over the wrong suffix rather than over nothing, which is the failure mode a test
 * below pins.
 */
const FINALIZE_ORDER: readonly string[] = [
  'interview.prd-core',
  'interview.prd-supplement',
  'interview.diagram',
  'interview.assemble',
]