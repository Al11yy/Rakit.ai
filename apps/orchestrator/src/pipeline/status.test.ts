import { describe, expect, it } from 'vitest'
import { GENERATION_STAGES, INTERVIEW_STAGES, PIPELINE_STAGES, sortByStageOrder, stageIndex } from '@rakit/schema'
import { fakeD1 } from '../testing/fake-d1'
import {
  cancelRun,
  claimStep,
  failStep,
  getOrCreateActiveRun,
  saveStepArtifact,
  setRunStatus,
} from '../repositories/pipeline'
import { KNOWN_STAGES, pipelineStatus } from './status'

const NOW = new Date('2026-12-03T00:00:00.000Z')
const LATER = (ms: number) => new Date(NOW.getTime() + ms)

const interviewRun = (over: Record<string, unknown> = {}) => ({
  id: 'r-1',
  projectId: 'p-1',
  kind: 'interview' as const,
  promptVersion: 'v1',
  budgetCap: 14,
  ...over,
})

const claim = (stage: string, over: Record<string, unknown> = {}) => ({
  runId: 'r-1',
  stage,
  inputHash: `in-${stage}`,
  promptVersion: 'v1',
  owner: 'req-a',
  now: NOW,
  ...over,
})

/* --------------------------------------------------------------------------------------
 * Stage order
 * ------------------------------------------------------------------------------------ */

describe('stage ordering', () => {
  it('declares the interview stages in the order the pipeline runs them', () => {
    /**
     * The order is the assertion. `interview.assemble` must come *after* both PRD halves and the
     * diagram, because it reads all three; a reordering that put it first would assemble an empty
     * PRD and nothing in the type system would notice.
     */
    expect(INTERVIEW_STAGES).toEqual([
      'interview.questions',
      'interview.prd-core',
      'interview.prd-supplement',
      'interview.assemble',
    ])
    expect(GENERATION_STAGES).toEqual([
      'generate.plan',
      'generate.tables',
      'generate.screens',
      'generate.assemble',
    ])
  })

  it('keeps every sub-list a subset of the total order', () => {
    const all = new Set(PIPELINE_STAGES)
    for (const stage of [...INTERVIEW_STAGES, ...GENERATION_STAGES]) {
      expect(all.has(stage)).toBe(true)
    }
  })

  it('puts the optional diagram between the supplement and the assembly', () => {
    // The diagram is written from the whole PRD, so it cannot precede the supplement; and the
    // assembly reads it when present, so it cannot follow the assembly.
    const order = [...PIPELINE_STAGES]
    expect(order.indexOf('interview.diagram')).toBeGreaterThan(order.indexOf('interview.prd-supplement'))
    expect(order.indexOf('interview.diagram')).toBeLessThan(order.indexOf('interview.assemble'))
  })

  it('lists every stage exactly once', () => {
    expect(new Set(PIPELINE_STAGES).size).toBe(PIPELINE_STAGES.length)
  })

  it('exposes the same list the status view uses', () => {
    expect(KNOWN_STAGES).toEqual(PIPELINE_STAGES)
  })

  it('sorts steps by pipeline order, not alphabetically', () => {
    const steps = [
      { stage: 'interview.assemble', part: 0 },
      { stage: 'interview.prd-core', part: 0 },
      { stage: 'interview.questions', part: 0 },
      { stage: 'interview.diagram', part: 0 },
    ]

    expect(sortByStageOrder(steps).map((s) => s.stage)).toEqual([
      'interview.questions',
      'interview.prd-core',
      'interview.diagram',
      'interview.assemble',
    ])
  })

  /**
   * The bug the alphabetical order caused, pinned: `interview.assemble` sorts *before*
   * `interview.prd-core` lexically, so a status list built on `listSteps` order would show the
   * final stage as already done at the top of a fresh run.
   */
  it('does not inherit the alphabetical order that `listSteps` returns', () => {
    const alphabetical = ['interview.assemble', 'interview.diagram', 'interview.prd-core', 'interview.questions']
    const pipelineOrder = sortByStageOrder(alphabetical.map((stage) => ({ stage, part: 0 }))).map((s) => s.stage)

    expect(pipelineOrder).not.toEqual(alphabetical)
    expect(pipelineOrder[0]).toBe('interview.questions')
    expect(pipelineOrder.at(-1)).toBe('interview.assemble')
  })

  it('sorts the screen batches by part within their stage', () => {
    const steps = [
      { stage: 'generate.screens', part: 2 },
      { stage: 'generate.tables', part: 0 },
      { stage: 'generate.screens', part: 0 },
      { stage: 'generate.screens', part: 1 },
    ]

    expect(sortByStageOrder(steps).map((s) => `${s.stage}#${s.part}`)).toEqual([
      'generate.tables#0',
      'generate.screens#0',
      'generate.screens#1',
      'generate.screens#2',
    ])
  })

  it('sorts an unknown stage last rather than dropping it', () => {
    const steps = [
      { stage: 'interview.from-the-future', part: 0 },
      { stage: 'interview.questions', part: 0 },
    ]
    expect(sortByStageOrder(steps).map((s) => s.stage)).toEqual([
      'interview.questions',
      'interview.from-the-future',
    ])
  })

  it('reports -1 for a stage this build does not know', () => {
    expect(stageIndex('interview.questions')).toBe(0)
    expect(stageIndex('nope')).toBe(-1)
  })
})

/* --------------------------------------------------------------------------------------
 * Status view
 * ------------------------------------------------------------------------------------ */

describe('pipelineStatus', () => {
  it('reports a null active run for a project that never ran', async () => {
    const db = fakeD1()
    const status = await pipelineStatus(db, 'p-1')

    expect(status.active).toBeNull()
    expect(status.interview).toBeNull()
    expect(status.generation).toBeNull()
    expect(status.history).toEqual([])
  })

  it('reports the budget and the remaining calls', async () => {
    const db = fakeD1()
    await getOrCreateActiveRun(db, interviewRun())

    const status = await pipelineStatus(db, 'p-1', { kind: 'interview' })
    /**
     * A fresh interview run reserves for all three paid stages, none of which has run. Without
     * that, a client reading `remaining: 14` would believe it could spend 14 question rounds.
     */
    expect(status.active?.budget).toEqual({ used: 0, reserved: 3, cap: 14, remaining: 14 })
  })

  /**
   * `reserved` is the headroom the runner keeps, not money spent. These tests pin the two
   * properties a client depends on: it shrinks as paid stages finish, and it never enters `used`.
   * A status that reported "spent 9" for nine calls it had merely set aside would tell the user
   * their budget was gone while the runner still had it.
   */
  it('reserves only for paid stages that have not finished', async () => {
    const db = fakeD1()
    await getOrCreateActiveRun(db, interviewRun())

    await claimStep(db, claim('interview.prd-core'))
    await saveStepArtifact(db, {
      runId: 'r-1', stage: 'interview.prd-core', owner: 'req-a', artifact: {}, now: NOW,
    })

    const status = await pipelineStatus(db, 'p-1', { kind: 'interview' })
    // Core is done, so supplement + diagram remain.
    expect(status.active?.budget.reserved).toBe(2)
    // And it did not become spend: the artifact was stored, no reservation was taken here.
    expect(status.active?.budget.used).toBe(0)
  })

  it('reports no reserve once every paid stage is done', async () => {
    const db = fakeD1()
    await getOrCreateActiveRun(db, interviewRun())

    for (const stage of ['interview.prd-core', 'interview.prd-supplement', 'interview.diagram']) {
      await claimStep(db, claim(stage))
      await saveStepArtifact(db, { runId: 'r-1', stage, owner: 'req-a', artifact: {}, now: NOW })
    }

    const status = await pipelineStatus(db, 'p-1', { kind: 'interview' })
    expect(status.active?.budget.reserved).toBe(0)
  })

  it('never reports a negative remaining budget', async () => {
    // Defensive: the cap cannot be exceeded by the repository, but a hand-edited row could be,
    // and a UI showing "-2 calls left" is worse than one showing zero.
    const db = fakeD1({
      seedRuns: [{
        id: 'r-x', project_id: 'p-1', kind: 'interview', status: 'running',
        transcript_hash: 'h', prompt_version: 'v1', budget_cap: 3, budget_used: 5,
        created_at: NOW.toISOString(), updated_at: NOW.toISOString(),
      }],
    })

    const status = await pipelineStatus(db, 'p-1', { kind: 'interview' })
    expect(status.active?.budget.remaining).toBe(0)
  })

  /**
   * A stage with no row must still appear. A progress bar whose denominator came from the rows
   * would go from 1/1 to 1/4 as stages appeared, which reads as the job getting longer.
   */
  it('lists every expected stage, marking unstarted ones as pending', async () => {
    /**
     * Five rows, not four: the diagram is optional but it is still a stage of an interview run,
     * and omitting it from "expected" is what used to make its row arrive out of order (see the
     * test below). A client showing progress needs the denominator to include it, or the bar
     * counts four stages for a run that can execute five.
     */
    const db = fakeD1()
    await getOrCreateActiveRun(db, interviewRun())

    const status = await pipelineStatus(db, 'p-1', { kind: 'interview' })
    expect(status.active?.stages.map((s) => `${s.stage}:${s.status}`)).toEqual([
      'interview.questions:pending',
      'interview.prd-core:pending',
      'interview.prd-supplement:pending',
      'interview.diagram:pending',
      'interview.assemble:pending',
    ])
    expect(status.active?.counts.pending).toBe(5)
  })

  it('reports stages in pipeline order after real work', async () => {
    const db = fakeD1()
    await getOrCreateActiveRun(db, interviewRun())

    // Claimed out of order on purpose: the view must sort, not echo insertion order.
    for (const stage of ['interview.assemble', 'interview.prd-core', 'interview.questions']) {
      await claimStep(db, claim(stage))
      await saveStepArtifact(db, {
        runId: 'r-1', stage, owner: 'req-a', artifact: { stage },
      })
    }

    const status = await pipelineStatus(db, 'p-1', { kind: 'interview' })
    expect(status.active?.stages.map((s) => s.stage)).toEqual([
      'interview.questions',
      'interview.prd-core',
      'interview.prd-supplement',
      'interview.diagram',
      'interview.assemble',
    ])
  })

  /**
   * The diagram must sit between the supplement and the assembly even though it is optional.
   *
   * This is the regression that `expectedStages` reading `INTERVIEW_STAGES` caused. That list
   * omits the diagram because a brief is valid without one, so a diagram row matched none of the
   * expected stages and fell into the leftover branch — which appends after the loop, i.e. after
   * `interview.assemble`. The list then claimed the PRD was assembled before the diagram was
   * drawn, when in fact the assembly is what reads it.
   *
   * Written against a run that *has* a diagram row, because that is the only shape where the
   * ordering is observable: with no row, all five are pending and the sort is the static list.
   */
  it('keeps the optional diagram between supplement and assembly when it has a row', async () => {
    const db = fakeD1()
    await getOrCreateActiveRun(db, interviewRun())

    await claimStep(db, claim('interview.diagram'))
    await saveStepArtifact(db, {
      runId: 'r-1', stage: 'interview.diagram', owner: 'req-a', artifact: { mermaid: 'flowchart TD' },
    })

    const status = await pipelineStatus(db, 'p-1', { kind: 'interview' })
    const order = status.active?.stages.map((s) => s.stage) ?? []

    expect(order.indexOf('interview.diagram')).toBeGreaterThan(
      order.indexOf('interview.prd-supplement'),
    )
    expect(order.indexOf('interview.diagram')).toBeLessThan(order.indexOf('interview.assemble'))
  })

  it('reports one row per screen batch', async () => {
    const db = fakeD1()
    await getOrCreateActiveRun(db, interviewRun({ id: 'r-g', kind: 'generation' }))

    for (const part of [1, 0]) {
      await claimStep(db, claim('generate.screens', { runId: 'r-g', part, owner: 'req-a' }))
    }

    const status = await pipelineStatus(db, 'p-1', { kind: 'generation' })
    const screens = status.active?.stages.filter((s) => s.stage === 'generate.screens')
    expect(screens?.map((s) => s.part)).toEqual([0, 1])
  })

  it('exposes whether an artifact is present without returning it', async () => {
    const db = fakeD1()
    await getOrCreateActiveRun(db, interviewRun())
    await claimStep(db, claim('interview.prd-core'))
    await saveStepArtifact(db, {
      runId: 'r-1',
      stage: 'interview.prd-core',
      owner: 'req-a',
      artifact: { summary: 'isi lengkap yang tidak boleh ikut' },
    })

    const status = await pipelineStatus(db, 'p-1', { kind: 'interview' })
    const core = status.active?.stages.find((s) => s.stage === 'interview.prd-core')

    expect(core?.hasArtifact).toBe(true)
    expect(JSON.stringify(status)).not.toContain('isi lengkap yang tidak boleh ikut')
  })

  it('reports a failed stage with its error code and keeps it a failure', async () => {
    const db = fakeD1()
    await getOrCreateActiveRun(db, interviewRun())
    await claimStep(db, claim('interview.prd-core'))
    await failStep(db, {
      runId: 'r-1', stage: 'interview.prd-core', owner: 'req-a', errorCode: 'LLM_UNAVAILABLE',
    })

    const status = await pipelineStatus(db, 'p-1', { kind: 'interview' })
    const core = status.active?.stages.find((s) => s.stage === 'interview.prd-core')

    expect(core?.status).toBe('failed')
    expect(core?.errorCode).toBe('LLM_UNAVAILABLE')
    expect(status.active?.counts.failed).toBe(1)
  })

  it('counts a refusal as a failed stage, distinct from cancelled', async () => {
    const db = fakeD1()
    await getOrCreateActiveRun(db, interviewRun())
    await claimStep(db, claim('interview.prd-core'))
    await failStep(db, {
      runId: 'r-1', stage: 'interview.prd-core', owner: 'req-a',
      status: 'refused', errorCode: 'LLM_REFUSED',
    })

    const status = await pipelineStatus(db, 'p-1', { kind: 'interview' })
    expect(status.active?.counts.failed).toBe(1)
    expect(status.active?.counts.cancelled).toBe(0)
  })

  it('counts a cancelled stage separately', async () => {
    const db = fakeD1()
    const run = await getOrCreateActiveRun(db, interviewRun())
    await claimStep(db, claim('interview.prd-core'))
    await cancelRun(db, run.id)

    const status = await pipelineStatus(db, 'p-1', { kind: 'interview' })
    expect(status.active?.status).toBe('paused')
    expect(status.active?.counts.cancelled).toBe(1)
  })

  it('derives a duration from the step row', async () => {
    const db = fakeD1()
    await getOrCreateActiveRun(db, interviewRun())
    await claimStep(db, claim('interview.prd-core', { now: NOW }))
    await saveStepArtifact(db, {
      runId: 'r-1',
      stage: 'interview.prd-core',
      owner: 'req-a',
      artifact: { summary: 'x' },
      now: LATER(1_500),
    })

    const status = await pipelineStatus(db, 'p-1', { kind: 'interview' })
    const core = status.active?.stages.find((s) => s.stage === 'interview.prd-core')
    expect(core?.durationMs).toBe(1_500)
  })

  it('reports no duration for a stage that never started', async () => {
    const db = fakeD1()
    await getOrCreateActiveRun(db, interviewRun())

    const status = await pipelineStatus(db, 'p-1', { kind: 'interview' })
    expect(status.active?.stages.every((s) => s.durationMs === undefined)).toBe(true)
  })

  it('reports both kinds when none is requested', async () => {
    const db = fakeD1()
    await getOrCreateActiveRun(db, interviewRun())
    await getOrCreateActiveRun(db, interviewRun({ id: 'r-g', kind: 'generation' }))

    const status = await pipelineStatus(db, 'p-1')
    expect(status.interview?.runId).toBe('r-1')
    expect(status.generation?.runId).toBe('r-g')
  })

  it('reports only the requested kind', async () => {
    const db = fakeD1()
    await getOrCreateActiveRun(db, interviewRun())
    await getOrCreateActiveRun(db, interviewRun({ id: 'r-g', kind: 'generation' }))

    const status = await pipelineStatus(db, 'p-1', { kind: 'generation' })
    expect(status.generation?.runId).toBe('r-g')
    expect(status.interview).toBeNull()
    expect(status.active?.runId).toBe('r-g')
  })

  it('lists history newest first, including finished runs', async () => {
    const db = fakeD1()
    const first = await getOrCreateActiveRun(db, interviewRun())
    await setRunStatus(db, first.id, 'done')
    await getOrCreateActiveRun(db, interviewRun({ id: 'r-2', transcriptHash: 'hash-b' }))

    const status = await pipelineStatus(db, 'p-1', { kind: 'interview' })
    expect(status.history.map((h) => h.runId)).toEqual(['r-2', first.id])
    expect(status.history.map((h) => h.status)).toEqual(['running', 'done'])
  })

  it('caps history at the requested limit and at 20', async () => {
    const db = fakeD1()
    await getOrCreateActiveRun(db, interviewRun())

    const one = await pipelineStatus(db, 'p-1', { historyLimit: 1 })
    expect(one.history).toHaveLength(1)

    const huge = await pipelineStatus(db, 'p-1', { historyLimit: 999 })
    expect(huge.history.length).toBeLessThanOrEqual(20)
  })

  /**
   * A step written by a newer deployment must appear, not vanish. Dropping it would make the
   * counts disagree with `budget.used` — the run would look like it spent calls on nothing.
   */
  it('shows an unrecognised stage last rather than discarding it', async () => {
    const db = fakeD1({
      seedRuns: [{
        id: 'r-f', project_id: 'p-1', kind: 'interview', status: 'running',
        transcript_hash: 'h', prompt_version: 'v1', budget_cap: 14, budget_used: 1,
        created_at: NOW.toISOString(), updated_at: NOW.toISOString(),
      }],
      seedSteps: [{
        run_id: 'r-f', stage: 'interview.brand-new', part: 0, status: 'done',
        input_hash: 'h', prompt_version: 'v1', artifact_version: 1, artifact: '{}',
        error_code: null, attempts: 1, usage_input: 0, usage_output: 0,
        lease_owner: null, lease_expires_at: null,
        started_at: NOW.toISOString(), updated_at: NOW.toISOString(),
      }],
    })

    const status = await pipelineStatus(db, 'p-1', { kind: 'interview' })
    expect(status.active?.stages.at(-1)?.stage).toBe('interview.brand-new')
    expect(status.active?.counts.done).toBe(1)
  })

  /**
   * The requirement stated as a test: a status read must not spend a provider call.
   *
   * Asserted by *shape* rather than by observing a fake: `pipelineStatus` accepts a database and
   * nothing else that could reach a provider. `fn.length` was the first attempt and is a poor
   * assertion — it counts declared parameters before the first default, so adding an optional
   * argument changes it without changing the guarantee. Inspecting the parameter list says what
   * the test actually means.
   */
  it('takes no provider client, so it cannot call one', () => {
    const params = pipelineStatus.toString().split('\n')[0] ?? ''
    expect(params).toContain('db')
    expect(params).toContain('projectId')
    expect(params).not.toContain('client')
    expect(params).not.toContain('LlmClient')
  })
})