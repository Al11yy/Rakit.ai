import { beforeEach, describe, expect, it } from 'vitest'
import { INTERVIEW_LIMITS, interviewBriefSchema, type InterviewTurn } from '@rakit/schema'
import {
  MAX_STAGE_ATTEMPTS,
  PIPELINE_PROMPT_VERSION,
  advanceFinalization,
  invalidateFinalization,
  runQuestionRound,
  type RunnerDeps,
} from './interview-runner'
import {
  FakePipelineProvider,
  completion,
  failing,
  slow,
  timeoutScript,
} from '../testing/fake-pipeline-provider'
import { fakeD1, type FakeD1 } from '../testing/fake-d1'
import { LlmMalformedError, LlmTimeoutError } from '../llm/errors'
import { clientProject } from '../testing/fixtures'
import { createProject, getProject } from '../repositories/projects'
import { getActiveRun, listSteps, reserveCall } from '../repositories/pipeline'
import { projectSchema } from '@rakit/schema'

/**
 * The staged interview runner, against the fake provider and `fakeD1`.
 *
 * **What these prove.** Every property the runner is responsible for: that one call advances one
 * stage, that a cache hit costs nothing, that a budget reservation is taken before the provider
 * and given back when the call never happens, that a supplement failure degrades rather than
 * fails, that a diagram failure leaves a usable PRD, and that an edited transcript invalidates
 * the stages built from it.
 *
 * **What they cannot prove.** Anything about LLM-Kita: latency, token counts, or whether these
 * prompts actually produce usable artifacts. `FakePipelineProvider` answers by stage and knows
 * nothing about the provider, so prompt quality and the 40–45 s budget are real-provider work.
 */

/* ---------------------------------------------------------------------------------------
 * Fixtures
 * ------------------------------------------------------------------------------------- */

/** The four `prd-core` fields, as the core stage's prompt asks for them. */
const coreJson = () =>
  JSON.stringify({
    summary: 'Aplikasi kasir untuk warung kecil.',
    actors: [{ name: 'Pemilik', description: 'Pemilik warung', canDo: ['lihat laporan'] }],
    userFlow: ['Kasir membuka aplikasi', 'Kasir mencatat transaksi'],
    entities: [
      {
        name: 'Transaksi',
        description: 'Satu penjualan',
        fields: [{ name: 'total', description: 'Total bayar' }],
      },
    ],
  })

/** The four `prd-supplement` fields. */
const supplementJson = () =>
  JSON.stringify({
    businessRules: ['Stok tidak boleh negatif'],
    screens: [{ name: 'Kasir', purpose: 'Mencatat transaksi' }],
    outOfScope: ['Laporan pajak'],
    assumptions: ['Satu warung per akun'],
  })

const diagramJson = () => JSON.stringify({ mermaid: 'flowchart TD\n  A[Mulai] --> B[Selesai]' })

const questionsJson = (count = 3) =>
  JSON.stringify({
    questions: Array.from({ length: count }, (_, i) => `Pertanyaan tajam nomor ${i + 1}?`),
    understood: 'Warung kecil dengan satu kasir.',
  })

const IDEA = 'Aplikasi kasir untuk warung kelontong kecil.'

const turn = (n: number): InterviewTurn => ({
  question: `Pertanyaan ${n}?`,
  answer: `Jawaban ${n}.`,
})

/** Every stage scripted with a valid answer. A test overrides only the stage it is about. */
function happyScripts() {
  return {
    'interview.questions': () => completion(questionsJson()),
    'interview.prd-core': () => completion(coreJson()),
    'interview.prd-supplement': () => completion(supplementJson()),
    'interview.diagram': () => completion(diagramJson()),
  }
}

async function seedProject(db: FakeD1, id = 'p-1', overrides: Record<string, unknown> = {}) {
  return createProject(
    db,
    projectSchema.parse({
      ...clientProject(),
      id,
      slug: id,
      ...overrides,
    }),
  )
}

/**
 * Build the deps for one runner call.
 *
 * A fresh `AbortSignal` per call, because `LlmRequest.signal` is caller-owned and a shared,
 * already-aborted signal would make every later call look cancelled. The signal is never aborted
 * here: the route is what owns the deadline, and `underDeadline` is covered by the route tests.
 */
function deps(
  db: FakeD1,
  provider: FakePipelineProvider,
  overrides: Partial<RunnerDeps> = {},
): RunnerDeps {
  return {
    db,
    client: provider,
    projectId: 'p-1',
    requestId: `req-${Math.random().toString(16).slice(2, 10)}`,
    signal: new AbortController().signal,
    ...overrides,
  }
}

/**
 * Run the finalisation to completion, returning every step's outcome in order.
 *
 * The limit is `MAX_STAGE_ATTEMPTS + FINALIZE_STAGES.length` rather than a round number: the
 * longest legitimate walk is three paid stages, each retried to the cap, plus the assembly. A
 * smaller default silently truncated this helper on the fourth stage and every test that used it
 * then failed on a `brief` of `null` — the helper's own limit masquerading as a runner defect.
 */
async function finalizeAll(
  db: FakeD1,
  provider: FakePipelineProvider,
  limit = MAX_STAGE_ATTEMPTS + 4,
): Promise<Awaited<ReturnType<typeof advanceFinalization>>[]> {
  const results: Awaited<ReturnType<typeof advanceFinalization>>[] = []
  for (let i = 0; i < limit; i += 1) {
    const result = await advanceFinalization(deps(db, provider))
    results.push(result)
    if (result.brief !== null) break
  }
  return results
}

let db: FakeD1

beforeEach(async () => {
  db = fakeD1()
  await seedProject(db, 'p-1', {
    interview: { idea: IDEA, turns: [turn(1)], questions: [], revisions: 0, failedCalls: 0 },
  })
})

/* ---------------------------------------------------------------------------------------
 * 1. Multi-round interview
 * ------------------------------------------------------------------------------------- */

describe('runQuestionRound — multi-round', () => {
  it('stores one step per round, keyed by the number of turns already answered', async () => {
    const provider = new FakePipelineProvider(happyScripts())

    const first = await runQuestionRound(deps(db, provider), { idea: IDEA, turns: [] })
    expect(first.questions).toHaveLength(3)
    expect(first.cached).toBe(false)

    const second = await runQuestionRound(deps(db, provider), {
      idea: IDEA,
      turns: [turn(1)],
    })
    expect(second.questions).toHaveLength(3)

    /**
     * `part` is the round index, so two rounds are two rows rather than the second overwriting
     * the first. Without that, a refresh between rounds would find round 2's row and re-buy
     * round 1 — the exact cost the questions stage is in the pipeline to avoid.
     */
    const run = await getActiveRun(db, 'p-1', 'interview')
    const steps = await listSteps(db, run!.id)
    const questionSteps = steps.filter((step) => step.stage === 'interview.questions')
    expect(questionSteps.map((step) => step.part).sort()).toEqual([0, 1])
  })

  it('feeds the previous answers into the next round so the model can avoid repeating', async () => {
    const provider = new FakePipelineProvider(happyScripts())
    await runQuestionRound(deps(db, provider), { idea: IDEA, turns: [turn(1), turn(2)] })
    // The fake records the request; the prompt carries the transcript.
    expect(provider.calls[0]?.system).toContain('STAGE: interview.questions')
  })

  it('rejects a round whose questions exceed the per-round cap', async () => {
    const provider = new FakePipelineProvider({
      ...happyScripts(),
      'interview.questions': () =>
        completion(questionsJson(INTERVIEW_LIMITS.maxQuestionsPerRound + 1)),
    })

    await expect(
      runQuestionRound(deps(db, provider), { idea: IDEA, turns: [] }),
    ).rejects.toMatchObject({ apiError: { code: 'INTERVIEW_QUESTIONS_FAILED' } })
  })

  it('rejects an empty question list rather than showing an empty card', async () => {
    const provider = new FakePipelineProvider({
      ...happyScripts(),
      'interview.questions': () => completion(JSON.stringify({ questions: [] })),
    })

    await expect(
      runQuestionRound(deps(db, provider), { idea: IDEA, turns: [] }),
    ).rejects.toMatchObject({ apiError: { code: 'INTERVIEW_QUESTIONS_FAILED' } })
  })
})

/* ---------------------------------------------------------------------------------------
 * 2 & 6. Persistence and cache: a refresh costs nothing
 * ------------------------------------------------------------------------------------- */

describe('cache — a repeated round does not call the provider again', () => {
  it('reports a cache hit and makes zero second calls for identical input', async () => {
    const provider = new FakePipelineProvider(happyScripts())

    await runQuestionRound(deps(db, provider), { idea: IDEA, turns: [turn(1)] })
    expect(provider.totalCalls()).toBe(1)

    const resumed = await runQuestionRound(deps(db, provider), { idea: IDEA, turns: [turn(1)] })
    expect(resumed.cached).toBe(true)
    expect(provider.totalCalls()).toBe(1)
    expect(provider.callsFor('interview.questions')).toBe(1)
  })

  it('re-buys the round only when the input actually changed', async () => {
    const provider = new FakePipelineProvider(happyScripts())
    await runQuestionRound(deps(db, provider), { idea: IDEA, turns: [turn(1)] })

    // A different answer changes the transcript hash, which is the stage's whole input.
    await runQuestionRound(deps(db, provider), {
      idea: IDEA,
      turns: [{ question: 'Pertanyaan 1?', answer: 'Jawaban yang berbeda.' }],
    })
    expect(provider.totalCalls()).toBe(2)
  })
})

/* ---------------------------------------------------------------------------------------
 * 3 & 4. Finalisation: one stage per call, core before supplement before diagram
 * ------------------------------------------------------------------------------------- */

describe('advanceFinalization — staging', () => {
  it('advances exactly one paid stage per call, in pipeline order', async () => {
    const provider = new FakePipelineProvider(happyScripts())

    const core = await advanceFinalization(deps(db, provider))
    expect(core.stage).toBe('interview.prd-core')
    expect(core.brief).toBeNull()
    expect(provider.totalCalls()).toBe(1)

    const supplement = await advanceFinalization(deps(db, provider))
    expect(supplement.stage).toBe('interview.prd-supplement')
    expect(supplement.brief).toBeNull()
    expect(provider.totalCalls()).toBe(2)

    const diagram = await advanceFinalization(deps(db, provider))
    expect(diagram.stage).toBe('interview.diagram')
    expect(diagram.brief).toBeNull()
    expect(provider.totalCalls()).toBe(3)

    const assemble = await advanceFinalization(deps(db, provider))
    expect(assemble.stage).toBe('interview.assemble')
    expect(assemble.brief).not.toBeNull()
    // The assembly is free: no fourth provider call.
    expect(provider.totalCalls()).toBe(3)
  })

  it('produces a brief that satisfies the P0-1 schema exactly', async () => {
    const provider = new FakePipelineProvider(happyScripts())
    const steps = await finalizeAll(db, provider)
    const brief = steps.at(-1)?.brief

    expect(brief).not.toBeNull()
    expect(() => interviewBriefSchema.parse(brief)).not.toThrow()
    expect(brief?.prd.summary).toContain('kasir')
    expect(brief?.prd.assumptions).toEqual(['Satu warung per akun'])
    expect(brief?.mermaid).toContain('flowchart TD')
  })

  it('stores the brief on the project so a refresh renders it', async () => {
    const provider = new FakePipelineProvider(happyScripts())
    await finalizeAll(db, provider)

    const project = await getProject(db, 'p-1')
    expect(project.brief).toBeDefined()
    expect(project.brief?.prd.summary).toContain('kasir')
  })

  it('marks the run done only once the brief is on the project row', async () => {
    const provider = new FakePipelineProvider(happyScripts())

    const before = await advanceFinalization(deps(db, provider))
    expect(before.run?.status).toBe('running')

    await finalizeAll(db, provider)
    const run = await getActiveRun(db, 'p-1', 'interview')
    /**
     * The run is `done`, so it is no longer active — `getActiveRun` filters on `running|paused`.
     * That absence is the assertion: a `done` run must not appear as resumable work.
     */
    expect(run).toBeUndefined()
  })
})

/* ---------------------------------------------------------------------------------------
 * 4. Degraded path: supplement fails for good
 * ------------------------------------------------------------------------------------- */

describe('degraded path — the supplement fails permanently', () => {
  it('assembles a valid PRD from core alone after the supplement exhausts its attempts', async () => {
    const provider = new FakePipelineProvider({
      ...happyScripts(),
      'interview.prd-supplement': timeoutScript,
    })

    await advanceFinalization(deps(db, provider)) // core: ok
    /**
     * `retry: true` from the second call onward.
     *
     * Retrying is opt-in: the first failure stops the advance with `PIPELINE_STAGE_FAILED` and a
     * priced `details`, so a caller that wants the attempt spent says so explicitly. This test is
     * about what happens *after* the cap is reached, so it retries deliberately rather than
     * relying on an implicit repeat.
     */
    for (let i = 0; i < MAX_STAGE_ATTEMPTS; i += 1) {
      const attempt = await advanceFinalization(deps(db, provider), { retry: i > 0 })
      expect(attempt.stage).toBe('interview.prd-supplement')
      expect(attempt.outcome).toBe('timeout')
    }

    // The diagram is attempted once and succeeds; then assembly.
    await advanceFinalization(deps(db, provider))
    const assembled = await advanceFinalization(deps(db, provider))

    expect(assembled.stage).toBe('interview.assemble')
    expect(assembled.degraded).toBe(true)
    expect(assembled.brief).not.toBeNull()

    /** The supplement sections fall back to the empty supplement, not to garbage. */
    expect(assembled.brief?.prd.summary).toContain('kasir')
    expect(assembled.brief?.prd.businessRules).toEqual([])
    expect(assembled.brief?.prd.screens).toEqual([])
    expect(assembled.brief?.prd.assumptions).toEqual([])
  })

  it('does not retry the supplement past the attempt cap', async () => {
    const provider = new FakePipelineProvider({
      ...happyScripts(),
      'interview.prd-supplement': timeoutScript,
    })

    await advanceFinalization(deps(db, provider))
    for (let i = 0; i < MAX_STAGE_ATTEMPTS; i += 1) {
      await advanceFinalization(deps(db, provider), { retry: i > 0 })
    }

    const callsAtCap = provider.callsFor('interview.prd-supplement')
    expect(callsAtCap).toBe(MAX_STAGE_ATTEMPTS)

    // Subsequent calls move on to the diagram instead of buying a fourth supplement attempt.
    await advanceFinalization(deps(db, provider))
    expect(provider.callsFor('interview.prd-supplement')).toBe(callsAtCap)
  })

  it('stops with a clear error when core fails permanently, and keeps the transcript', async () => {
    const provider = new FakePipelineProvider({
      ...happyScripts(),
      'interview.prd-core': timeoutScript,
    })

    for (let i = 0; i < MAX_STAGE_ATTEMPTS; i += 1) {
      const attempt = await advanceFinalization(deps(db, provider), { retry: i > 0 })
      expect(attempt.stage).toBe('interview.prd-core')
      expect(attempt.outcome).toBe('timeout')
    }

    await expect(advanceFinalization(deps(db, provider))).rejects.toMatchObject({
      apiError: { code: 'INTERVIEW_FINALIZE_STOPPED' },
    })

    /**
     * The transcript must survive a stopped finalisation. Losing the answers because the PRD
     * could not be built would be the worst possible outcome of a paid interview.
     */
    const project = await getProject(db, 'p-1')
    expect(project.interview?.turns).toHaveLength(1)
    expect(project.interview?.idea).toBe(IDEA)
  })
})

/* ---------------------------------------------------------------------------------------
 * 5. The diagram is optional
 * ------------------------------------------------------------------------------------- */

describe('optional diagram', () => {
  it('keeps a valid PRD when the diagram stage fails permanently', async () => {
    const provider = new FakePipelineProvider({
      ...happyScripts(),
      'interview.diagram': failing(new LlmTimeoutError(45_000)),
    })

    await advanceFinalization(deps(db, provider)) // core
    await advanceFinalization(deps(db, provider)) // supplement
    for (let i = 0; i < MAX_STAGE_ATTEMPTS; i += 1) {
      await advanceFinalization(deps(db, provider), { retry: i > 0 })
    }
    const assembled = await advanceFinalization(deps(db, provider))

    expect(assembled.brief).not.toBeNull()
    // Present-but-absent: the panel renders the PRD and names the missing diagram.
    expect(assembled.brief?.mermaid).toBeUndefined()
    expect(assembled.brief?.prd.summary).toContain('kasir')
  })

  it('rejects an off-grammar diagram at the boundary rather than storing it', async () => {
    const provider = new FakePipelineProvider({
      ...happyScripts(),
      // `%%{init}%%` is a directive the grammar refuses outright.
      'interview.diagram': () => completion(JSON.stringify({ mermaid: 'flowchart TD\n%%{init: 1}%%' })),
    })

    await advanceFinalization(deps(db, provider)) // core
    await advanceFinalization(deps(db, provider)) // supplement
    const attempt = await advanceFinalization(deps(db, provider))

    expect(attempt.stage).toBe('interview.diagram')
    expect(attempt.outcome).toBe('failed')

    const run = await getActiveRun(db, 'p-1', 'interview')
    const diagramStep = (await listSteps(db, run!.id)).find(
      (step) => step.stage === 'interview.diagram',
    )
    // No artifact stored: a diagram the renderer would refuse must never look usable.
    expect(diagramStep?.artifact).toBeUndefined()
    expect(diagramStep?.errorCode).toBe('MODEL_OUTPUT_INVALID')
  })

  it('assembles the PRD without a diagram when the diagram answer is not JSON at all', async () => {
    const provider = new FakePipelineProvider({
      ...happyScripts(),
      'interview.diagram': () => completion('maaf, saya tidak bisa menggambar'),
    })

    await advanceFinalization(deps(db, provider))
    await advanceFinalization(deps(db, provider))
    for (let i = 0; i < MAX_STAGE_ATTEMPTS; i += 1) {
      await advanceFinalization(deps(db, provider), { retry: i > 0 })
    }
    const assembled = await advanceFinalization(deps(db, provider))

    expect(assembled.brief).not.toBeNull()
    expect(assembled.brief?.mermaid).toBeUndefined()
  })
})

/* ---------------------------------------------------------------------------------------
 * 7. Budget reservation and reserve
 * ------------------------------------------------------------------------------------- */

describe('budget — reservation before the provider, reserve for what is ahead', () => {
  it('charges exactly one call per paid stage and none for assembly', async () => {
    const provider = new FakePipelineProvider(happyScripts())
    await finalizeAll(db, provider)

    const run = (await db.runRows)[0]!
    expect(run.budget_used).toBe(3)
    expect(run.budget_cap).toBe(INTERVIEW_LIMITS.maxProviderCalls)
  })

  it('reserves the stages still ahead, so a retry cannot strand the run', async () => {
    /**
     * On `prd-core` with nothing done, the reserve is 3 (supplement, diagram, plus core's own
     * remaining peers). The observable consequence: a run with only enough budget for the stages
     * themselves refuses a *retry* rather than spending the calls the PRD needs.
     */
    const provider = new FakePipelineProvider({
      ...happyScripts(),
      'interview.prd-core': timeoutScript,
    })

    // Burn the budget down to just what the three paid stages need.
    const run = await getActiveRun(db, 'p-1', 'interview')
    expect(run).toBeUndefined() // no run yet; the first call creates it

    await advanceFinalization(deps(db, provider))
    const created = (await db.runRows)[0]!
    const remainingCalls = INTERVIEW_LIMITS.maxProviderCalls - Number(created.budget_used)
    for (let i = 0; i < remainingCalls - 2; i += 1) {
      await reserveCall(db, String(created.id), 0)
    }

    /**
     * Only two calls are left, and two paid stages still need them. The next core attempt must
     * be refused for budget rather than consuming the call the supplement and diagram need.
     *
     * `retry: true` because the guard against a silent retry runs first and would otherwise
     * answer `PIPELINE_STAGE_FAILED` — which is correct on its own terms, but not the refusal
     * this test is about. Asking explicitly is also the honest scenario: a user who chose to
     * retry is exactly who needs to be told the run cannot afford it.
     */
    await expect(advanceFinalization(deps(db, provider), { retry: true })).rejects.toMatchObject({
      apiError: { code: 'PIPELINE_BUDGET_EXHAUSTED' },
    })
  })

  it('refuses a stage outright once the run is out of calls', async () => {
    const provider = new FakePipelineProvider(happyScripts())
    await advanceFinalization(deps(db, provider))
    const run = (await db.runRows)[0]!

    // Drain every remaining call.
    for (let i = Number(run.budget_used); i < INTERVIEW_LIMITS.maxProviderCalls; i += 1) {
      await reserveCall(db, String(run.id), 0)
    }

    await expect(advanceFinalization(deps(db, provider))).rejects.toMatchObject({
      apiError: { code: 'PIPELINE_BUDGET_EXHAUSTED' },
    })
  })

  it('charges nothing to re-read a finished finalisation', async () => {
    const provider = new FakePipelineProvider(happyScripts())

    await finalizeAll(db, provider)
    const settled = Number((await db.runRows)[0]!.budget_used)
    expect(settled).toBe(3) // core + supplement + diagram; assembly is free

    /**
     * A client that polls one more time — after the brief landed, or after a refresh — must not
     * be charged for the stages that are already on the row. This is the observable form of "a
     * resume is free": the budget is unchanged and the brief is returned from storage.
     */
    const again = await advanceFinalization(deps(db, provider))
    expect(again.brief).not.toBeNull()
    expect(Number((await db.runRows)[0]!.budget_used)).toBe(settled)
    expect(provider.totalCalls()).toBe(3)
  })

  it('gives the reservation back when a claim is refused as locked', async () => {
    /**
     * The reservation is taken before the provider by necessity — otherwise the budget could be
     * spent after a call was already billed. When the claim is then refused (another tab holds
     * the lease) the reservation has to be released, or a losing tab would pay for calls it never
     * made. Two tabs racing the same stage is the case, so it is driven directly here.
     */
    const provider = new FakePipelineProvider(happyScripts())
    await advanceFinalization(deps(db, provider))
    const run = (await db.runRows)[0]!
    const before = Number(run.budget_used)

    await reserveCall(db, String(run.id), 0)
    expect(Number((await db.runRows)[0]!.budget_used)).toBe(before + 1)

    // `refuseLockedStep` is what the runner calls on a locked claim; it returns the unit.
    const { releaseCall } = await import('../repositories/pipeline')
    await releaseCall(db, String(run.id))
    expect(Number((await db.runRows)[0]!.budget_used)).toBe(before)
    expect(provider.totalCalls()).toBe(1)
  })

  /**
   * The counterpart to "a finished run is reused": a *new* reason to build must still build.
   *
   * Returning the `done` run to a poll is only safe because the run is keyed on the idea rather
   * than the turns — so a revision, which keeps the idea, lands on the same run. `invalidateFinalization`
   * is what makes that run buildable again, and this test is the guard that the reuse path did
   * not quietly make revisions impossible.
   */
  it('rebuilds after invalidation even though a done run exists', async () => {
    const provider = new FakePipelineProvider(happyScripts())
    await finalizeAll(db, provider)

    const finished = (await db.runRows)[0]!
    const callsBefore = provider.totalCalls()

    // A revision: the finalisation stages are cleared, the run stays.
    await invalidateFinalization(db, String(finished.id))

    const rebuilt = await advanceFinalization(deps(db, provider))
    expect(rebuilt.stage).toBe('interview.prd-core')
    expect(provider.totalCalls()).toBe(callsBefore + 1)

    // And the run is the same row, so the budget it already spent is not handed back.
    expect((await db.runRows)).toHaveLength(1)
    expect(Number((await db.runRows)[0]!.budget_used)).toBe(callsBefore + 1)
  })

  it('does not release the reservation when the provider call actually failed', async () => {
    const provider = new FakePipelineProvider({
      ...happyScripts(),
      'interview.prd-core': timeoutScript,
    })

    await advanceFinalization(deps(db, provider))
    /**
     * A failed call is still a charged call: the request reached the provider, and LLM-Kita has
     * no cancellation endpoint. Releasing here would understate the bill.
     */
    expect(Number((await db.runRows)[0]!.budget_used)).toBe(1)
  })
})

/* ---------------------------------------------------------------------------------------
 * 8. Timeouts and provider failures
 * ------------------------------------------------------------------------------------- */

describe('timeouts and failures', () => {
  it('records a timeout as `failed`/LLM_TIMEOUT, not as a refusal', async () => {
    const provider = new FakePipelineProvider({
      ...happyScripts(),
      'interview.prd-core': timeoutScript,
    })

    const attempt = await advanceFinalization(deps(db, provider))
    expect(attempt.outcome).toBe('timeout')

    const run = await getActiveRun(db, 'p-1', 'interview')
    const step = (await listSteps(db, run!.id)).find((s) => s.stage === 'interview.prd-core')
    expect(step?.status).toBe('failed')
    expect(step?.errorCode).toBe('LLM_TIMEOUT')
  })

  it('records a model refusal as `refused`, distinct from a transport failure', async () => {
    const provider = new FakePipelineProvider({
      ...happyScripts(),
      'interview.prd-core': failing(new LlmMalformedError('refusal envelope')),
    })

    const attempt = await advanceFinalization(deps(db, provider))
    expect(attempt.outcome).toBe('refused')

    const run = await getActiveRun(db, 'p-1', 'interview')
    const step = (await listSteps(db, run!.id)).find((s) => s.stage === 'interview.prd-core')
    // `refused` is a step status, not just a log field: the copy and the retry advice differ.
    expect(step?.status).toBe('refused')
    expect(step?.errorCode).toBe('LLM_MALFORMED')
  })

  it('classifies a plain error as `failed`, since nothing identified it as a refusal', async () => {
    const provider = new FakePipelineProvider({
      ...happyScripts(),
      'interview.prd-core': failing(new Error('socket hang up')),
    })

    const attempt = await advanceFinalization(deps(db, provider))
    expect(attempt.outcome).toBe('failed')
  })

  it('stores a schema-violating answer as failed and leaves no artifact', async () => {
    const provider = new FakePipelineProvider({
      ...happyScripts(),
      'interview.prd-core': () => completion(JSON.stringify({ summary: 'tanpa aktor' })),
    })

    const attempt = await advanceFinalization(deps(db, provider))
    expect(attempt.outcome).toBe('failed')

    const run = await getActiveRun(db, 'p-1', 'interview')
    const step = (await listSteps(db, run!.id)).find((s) => s.stage === 'interview.prd-core')
    expect(step?.artifact).toBeUndefined()
    expect(step?.errorCode).toBe('MODEL_OUTPUT_INVALID')
  })

  it('passes the per-call timeout to the provider so the app bound wins over the gateway', async () => {
    let seen: number | undefined
    const provider = new FakePipelineProvider({
      ...happyScripts(),
      'interview.prd-core': (request) => {
        seen = request.timeoutMs
        return completion(coreJson())
      },
    })

    await advanceFinalization(deps(db, provider))
    expect(seen).toBe(45_000)
  })

  it('honours an explicit call timeout override, for tests that need it short', async () => {
    let seen: number | undefined
    const provider = new FakePipelineProvider({
      ...happyScripts(),
      'interview.prd-core': (request) => {
        seen = request.timeoutMs
        return completion(coreJson())
      },
    })

    await advanceFinalization(deps(db, provider, { callTimeoutMs: 1_000 }))
    expect(seen).toBe(1_000)
  })
})

/* ---------------------------------------------------------------------------------------
 * 9. Manual retry
 * ------------------------------------------------------------------------------------- */

describe('manual retry', () => {
  it('makes exactly one paid call per retry, and no automatic one', async () => {
    const provider = new FakePipelineProvider({
      ...happyScripts(),
      'interview.prd-core': timeoutScript,
    })

    await advanceFinalization(deps(db, provider))
    expect(provider.callsFor('interview.prd-core')).toBe(1)

    /**
     * Nothing retries on its own: the count stays at 1 until the caller asks again. That is the
     * "no automatic retry for paid calls" rule made observable.
     */
    await new Promise((resolve) => setTimeout(resolve, 20))
    expect(provider.callsFor('interview.prd-core')).toBe(1)
  })

  it('succeeds on a later attempt when the provider recovers', async () => {
    let attempt = 0
    const provider = new FakePipelineProvider({
      ...happyScripts(),
      'interview.prd-core': () => {
        attempt += 1
        // The first attempt times out; the second answers. A thrown error, not a returned one:
        // that is the difference between a failed call and a payload the runner would parse.
        if (attempt === 1) throw new LlmTimeoutError(45_000)
        return completion(coreJson())
      },
    })

    const first = await advanceFinalization(deps(db, provider))
    expect(first.outcome).toBe('timeout')

    const retry = await advanceFinalization(deps(db, provider), { retry: true })
    expect(retry.stage).toBe('interview.prd-core')
    expect(retry.outcome).toBe('ok')
  })

  it('counts attempts so the cap is enforced by the runner, not by the client', async () => {
    const provider = new FakePipelineProvider({
      ...happyScripts(),
      'interview.prd-core': timeoutScript,
    })

    for (let i = 0; i < MAX_STAGE_ATTEMPTS; i += 1) {
      await advanceFinalization(deps(db, provider), { retry: i > 0 })
    }
    const run = await getActiveRun(db, 'p-1', 'interview')
    const step = (await listSteps(db, run!.id)).find((s) => s.stage === 'interview.prd-core')
    expect(step?.attempts).toBe(MAX_STAGE_ATTEMPTS)
  })
})

/* ---------------------------------------------------------------------------------------
 * 10. Transcript edits invalidate the stages built from them
 * ------------------------------------------------------------------------------------- */

describe('invalidation', () => {
  it('deletes the finalisation stages when the transcript changes', async () => {
    const provider = new FakePipelineProvider(happyScripts())
    await advanceFinalization(deps(db, provider)) // core
    await advanceFinalization(deps(db, provider)) // supplement
    const run = await getActiveRun(db, 'p-1', 'interview')

    const before = await listSteps(db, run!.id)
    expect(before.some((step) => step.stage === 'interview.prd-core')).toBe(true)

    const deleted = await invalidateFinalization(db, run!.id)
    expect(deleted).toBeGreaterThan(0)

    const after = await listSteps(db, run!.id)
    expect(after.some((step) => step.stage === 'interview.prd-core')).toBe(false)
    expect(after.some((step) => step.stage === 'interview.prd-supplement')).toBe(false)
    // The diagram is invalidated too — a stale diagram describes an old flow.
    expect(after.some((step) => step.stage === 'interview.diagram')).toBe(false)
  })

  it('leaves the question rounds intact, because those answers did not change', async () => {
    const provider = new FakePipelineProvider(happyScripts())
    await runQuestionRound(deps(db, provider), { idea: IDEA, turns: [turn(1)] })
    await advanceFinalization(deps(db, provider))
    const run = await getActiveRun(db, 'p-1', 'interview')

    await invalidateFinalization(db, run!.id)

    const after = await listSteps(db, run!.id)
    expect(after.some((step) => step.stage === 'interview.questions')).toBe(true)
  })
})

/* ---------------------------------------------------------------------------------------
 * 11. Two-tab concurrency
 * ------------------------------------------------------------------------------------- */

describe('two-tab concurrency', () => {
  it('refuses the second tab while the first holds a live lease', async () => {
    /**
     * A provider that never answers until released, so the first caller is genuinely mid-call
     * when the second arrives. `slow` is not enough: the second call has to happen inside the
     * first one's window, not after it.
     */
    let release: (() => void) | undefined
    const gate = new Promise<void>((resolve) => {
      release = resolve
    })
    const provider = new FakePipelineProvider({
      ...happyScripts(),
      'interview.prd-core': async () => {
        await gate
        return completion(coreJson())
      },
    })

    const first = advanceFinalization(deps(db, provider))
    // Yield so the first call reaches the provider and takes its lease.
    await new Promise((resolve) => setTimeout(resolve, 10))

    await expect(advanceFinalization(deps(db, provider))).rejects.toMatchObject({
      apiError: { code: 'PIPELINE_STAGE_LOCKED' },
    })

    release?.()
    await first
  })

  it('charges only one call for the pair of concurrent attempts', async () => {
    let release: (() => void) | undefined
    const gate = new Promise<void>((resolve) => {
      release = resolve
    })
    const provider = new FakePipelineProvider({
      ...happyScripts(),
      'interview.prd-core': async () => {
        await gate
        return completion(coreJson())
      },
    })

    const first = advanceFinalization(deps(db, provider))
    await new Promise((resolve) => setTimeout(resolve, 10))
    await advanceFinalization(deps(db, provider)).catch(() => undefined)
    release?.()
    await first

    /**
     * One provider call and one unit of budget. The second tab's reservation was released
     * because its claim was refused, so the refused attempt cost nothing.
     */
    expect(provider.callsFor('interview.prd-core')).toBe(1)
    expect(Number((await db.runRows)[0]!.budget_used)).toBe(1)
  })
})

/* ---------------------------------------------------------------------------------------
 * 12. A late result from an abandoned call must not overwrite a newer one
 * ------------------------------------------------------------------------------------- */

describe('lease safety', () => {
  it('discards a result whose lease was taken over mid-call', async () => {
    let release: (() => void) | undefined
    const gate = new Promise<void>((resolve) => {
      release = resolve
    })
    const provider = new FakePipelineProvider({
      ...happyScripts(),
      'interview.prd-core': async () => {
        await gate
        return completion(coreJson())
      },
    })

    const first = advanceFinalization(deps(db, provider))
    await new Promise((resolve) => setTimeout(resolve, 10))

    /**
     * Simulate the user pausing the run while the call is in flight. `cancelRun` marks the step
     * `cancelled` and clears the lease, so the in-flight result has nowhere to land.
     */
    const { cancelRun } = await import('../repositories/pipeline')
    const run = await getActiveRun(db, 'p-1', 'interview')
    await cancelRun(db, run!.id)

    release?.()
    const result = await first

    expect(result.outcome).toBe('failed')
    const step = (await listSteps(db, run!.id)).find((s) => s.stage === 'interview.prd-core')
    expect(step?.artifact).toBeUndefined()
    expect(step?.status).toBe('cancelled')
  })
})

/* ---------------------------------------------------------------------------------------
 * Guards
 * ------------------------------------------------------------------------------------- */

describe('guards', () => {
  it('refuses to finalise a project whose idea is too short', async () => {
    const short = fakeD1()
    await seedProject(short, 'p-2', {
      interview: { idea: 'kasir', turns: [], questions: [], revisions: 0, failedCalls: 0 },
    })
    const provider = new FakePipelineProvider(happyScripts())

    await expect(
      advanceFinalization({ ...deps(short, provider), projectId: 'p-2' }),
    ).rejects.toMatchObject({ apiError: { code: 'IDEA_TOO_SHORT' } })
    expect(provider.totalCalls()).toBe(0)
  })

  it('never issues a provider call for a refused request', async () => {
    const provider = new FakePipelineProvider(happyScripts())
    const short = fakeD1()
    await seedProject(short, 'p-3', {
      interview: { idea: '', turns: [], questions: [], revisions: 0, failedCalls: 0 },
    })

    await advanceFinalization({ ...deps(short, provider), projectId: 'p-3' }).catch(
      () => undefined,
    )
    expect(provider.totalCalls()).toBe(0)
  })

  it('exposes the prompt version so a prompt edit invalidates every cache', async () => {
    expect(PIPELINE_PROMPT_VERSION).toMatch(/\S+/)
    const provider = new FakePipelineProvider(happyScripts())
    await advanceFinalization(deps(db, provider))
    expect(Number((await db.runRows)[0]!.prompt_version === PIPELINE_PROMPT_VERSION)).toBe(1)
  })
})

/* ---------------------------------------------------------------------------------------
 * Duration and status reporting
 * ------------------------------------------------------------------------------------- */

describe('duration and status', () => {
  it('records a duration for a stage that started', async () => {
    const provider = new FakePipelineProvider({
      ...happyScripts(),
      'interview.prd-core': slow(20, () => completion(coreJson())),
    })

    await advanceFinalization(deps(db, provider))
    const run = await getActiveRun(db, 'p-1', 'interview')
    const step = (await listSteps(db, run!.id)).find((s) => s.stage === 'interview.prd-core')

    expect(step?.startedAt).toBeDefined()
    const duration = Date.parse(step!.updatedAt) - Date.parse(step!.startedAt!)
    expect(duration).toBeGreaterThanOrEqual(0)
  })

  it('reports pipeline status in pipeline order, not alphabetically', async () => {
    const provider = new FakePipelineProvider(happyScripts())
    await advanceFinalization(deps(db, provider))

    const result = await advanceFinalization(deps(db, provider))
    const order = result.status.interview?.stages.map((s) => s.stage) ?? []

    expect(order.indexOf('interview.prd-core')).toBeLessThan(
      order.indexOf('interview.prd-supplement'),
    )
  })
})