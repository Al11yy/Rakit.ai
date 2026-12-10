import { describe, expect, it } from 'vitest'
import {
  PipelineBatchMismatchError,
  SCREENS_PER_BATCH,
  WHITELISTED_KINDS,
  interviewBriefSchema,
  projectSchema,
  type InterviewBrief,
} from '@rakit/schema'
import {
  GENERATION_MAX_PROVIDER_CALLS,
  advanceGenerationStage,
  startGenerationStages,
  type GenerationRunnerDeps,
  type GenerationStageOutcome,
} from './generation-stages'
import { MAX_STAGE_ATTEMPTS } from '../pipeline/interview-runner'
import {
  FakePipelineProvider,
  completion,
  timeoutScript,
} from '../testing/fake-pipeline-provider'
import { fakeD1, type FakeD1 } from '../testing/fake-d1'
import { clientBrief } from '../testing/fixtures'
import { createProject, getProject } from '../repositories/projects'
import { getActiveRun, listRuns, listSteps, reserveCall } from '../repositories/pipeline'
import { ApiErrorException } from '../errors'
import { LlmTimeoutError } from '../llm/errors'

/**
 * The staged generation runner, against the fake provider and `fakeD1`.
 *
 * **What these prove.** The properties the runner is responsible for: that one request advances
 * one stage and makes at most one paid call; that a cache hit costs nothing; that every stage is
 * stored before the walk moves on; that a failed batch does not erase the batches that succeeded;
 * that a retry costs exactly one call and never re-pays for a finished batch; that the pool is
 * bounded and a run that cannot afford the stages ahead stops before spending; that `assemble`
 * makes no provider call.
 *
 * **What they cannot prove.** Anything about LLM-Kita: latency, token counts, or whether these
 * prompts produce usable artifacts from a real model. None of these prompts has been run against
 * the real provider, and no amount of fake agreement changes that.
 */

/* ---------------------------------------------------------------------------------------
 * Fixtures
 * ------------------------------------------------------------------------------------- */

const PROMPT = 'sistem kasir untuk warung kecil dengan stok dan laporan harian'

/** A mini-PRD shaped for `generatePlanSchema`; `screens` is what fixes the manifest. */
const planJson = (screens: string[] = ['Dasbor', 'Transaksi', 'Stok', 'Laporan']) =>
  JSON.stringify({
    name: 'Kasir Warung',
    summary: 'Aplikasi kasir untuk warung kecil.',
    actors: [{ name: 'Kasir', description: 'Penjaga warung', canDo: ['catat transaksi'] }],
    userFlow: ['Kasir membuka aplikasi', 'Kasir mencatat transaksi', 'Kasir melihat laporan'],
    entities: [
      {
        name: 'Transaksi',
        description: 'Satu penjualan',
        fields: [{ name: 'total', description: 'Total bayar' }],
      },
    ],
    screens: screens.map((name) => ({ name, purpose: `Tujuan ${name}` })),
  })

/** The tables stage's answer: `name`, `slug`, `tables` — deliberately no `screens`. */
const tablesJson = () =>
  JSON.stringify({
    name: 'Kasir Warung',
    slug: 'kasir-warung',
    tables: [
      {
        name: 'transaksi',
        rows: 0,
        columns: [
          { name: 'id', type: 'TEXT', primary: true },
          { name: 'total', type: 'REAL' },
          { name: 'dibuat_pada', type: 'TEXT' },
        ],
      },
    ],
  })

/** One screen's blocks, using only the kinds the contract whitelists. */
const blocksFor = (prefix: string) => [
  {
    id: `${prefix}-nav`,
    kind: WHITELISTED_KINDS[0],
    title: 'Navigasi',
    body: 'Dasbor · Transaksi · Laporan',
  },
  {
    id: `${prefix}-stat`,
    kind: WHITELISTED_KINDS[1],
    title: 'Ringkasan',
    body: '10 transaksi hari ini',
  },
]

/** A batch answer with exactly `count` items — the length `bindScreenBatch` demands. */
const batchJson = (count: number) =>
  JSON.stringify({
    items: Array.from({ length: count }, (_, index) => ({ blocks: blocksFor(`b${index}`) })),
  })

/** How many screens the screens prompt addressed, read off the `N. id=` lines it lists. */
function batchSizeOf(system: string): number {
  return (system.match(/^\d+\. id=/gm) ?? []).length
}

/** The finished brief, as the PRD path receives it. */
const brief = (): InterviewBrief =>
  interviewBriefSchema.parse({
    ...clientBrief(),
    prd: {
      ...(clientBrief().prd as Record<string, unknown>),
      summary: 'Aplikasi kasir untuk warung kecil.',
      screens: [
        { name: 'Dasbor', purpose: 'Ringkasan harian' },
        { name: 'Transaksi', purpose: 'Catat penjualan' },
        { name: 'Stok', purpose: 'Lihat sisa barang' },
        { name: 'Laporan', purpose: 'Rekap penjualan' },
      ],
    },
  })

/** A provider that answers every stage successfully, with batches matching their own length. */
function happyProvider(
  overrides: Partial<Record<string, (request: never) => unknown>> = {},
): FakePipelineProvider {
  return new FakePipelineProvider({
    'generate.plan': () => completion(planJson()),
    'generate.tables': () => completion(tablesJson()),
    'generate.screens': (request) => completion(batchJson(batchSizeOf(request.system))),
    ...(overrides as Record<string, never>),
  })
}

function deps(db: FakeD1, client: FakePipelineProvider, projectId: string): GenerationRunnerDeps {
  return { db, client, projectId, requestId: 'req-test', signal: new AbortController().signal }
}

async function seedEmptyProject(db: FakeD1, id = 'p-gen'): Promise<string> {
  await createProject(db, projectSchema.parse({ id, name: 'Draf', slug: 'draf', prompt: PROMPT }))
  return id
}

async function seedBriefProject(db: FakeD1, id = 'p-brief'): Promise<string> {
  await createProject(
    db,
    projectSchema.parse({
      id,
      name: 'Kasir Warung',
      slug: 'kasir-warung',
      prompt: PROMPT,
      brief: brief(),
    }),
  )
  return id
}

/** Walk a run to `final`, one call per stage. */
async function walk(
  db: FakeD1,
  client: FakePipelineProvider,
  projectId: string,
  start: 'prompt' | 'brief',
): Promise<GenerationStageOutcome> {
  const d = deps(db, client, projectId)
  let outcome = await startGenerationStages(d, {
    prompt: PROMPT,
    ...(start === 'brief' ? { brief: brief() } : {}),
  })
  for (let guard = 0; guard < 40 && outcome.mode !== 'final'; guard += 1) {
    outcome = await advanceGenerationStage(d)
  }
  expect(outcome.mode, 'run never reached final').toBe('final')
  return outcome
}

/**
 * The project's newest generation run, whatever its status.
 *
 * `getActiveRun` deliberately only sees `running|paused`, so it reports nothing once a run has
 * finished — which is correct for the runner and wrong for a test that inspects a finished run.
 */
async function newestRun(db: FakeD1, projectId: string) {
  const runs = await listRuns(db, projectId)
  return runs.find((run) => run.kind === 'generation')
}

/** The error a rejected promise carried, as the API envelope's parts. */
async function rejectionOf(promise: Promise<unknown>): Promise<ApiErrorException> {
  try {
    await promise
  } catch (error) {
    expect(error).toBeInstanceOf(ApiErrorException)
    return error as ApiErrorException
  }
  throw new Error('expected the promise to reject')
}

/* ---------------------------------------------------------------------------------------
 * The happy paths
 * ------------------------------------------------------------------------------------- */

describe('the walk — prompt path', () => {
  it('starts at plan and makes exactly one provider call per request', async () => {
    const db = fakeD1()
    const client = happyProvider()
    const id = await seedEmptyProject(db)

    const first = await startGenerationStages(deps(db, client, id), { prompt: PROMPT })

    expect(first.mode).toBe('stage')
    expect(first.stage).toBe('generate.plan')
    expect(client.totalCalls()).toBe(1)
  })

  it('runs plan, tables, one call per batch, then assembles for free', async () => {
    const db = fakeD1()
    const client = happyProvider()
    const id = await seedEmptyProject(db)

    const final = await walk(db, client, id, 'prompt')

    /**
     * Four planned screens at two per batch is two batches. Assemble is the fifth *stage* but not
     * a fifth *call*, which is the property the budget depends on.
     */
    expect(client.stageOrder()).toEqual([
      'generate.plan',
      'generate.tables',
      'generate.screens',
      'generate.screens',
    ])
    expect(final.mode).toBe('final')
    expect(final.stage).toBe('generate.assemble')
    expect(final.missingScreens).toEqual([])
    expect(final.degraded).toBe(false)
  })

  it('stores every batch before moving on, so a later failure cannot erase it', async () => {
    const db = fakeD1()
    const client = happyProvider()
    const id = await seedEmptyProject(db)

    await walk(db, client, id, 'prompt')

    const run = await newestRun(db, id)
    const steps = await listSteps(db, run!.id)
    const batches = steps.filter((step) => step.stage === 'generate.screens')

    expect(batches).toHaveLength(2)
    // Each batch owns its own row with its own artifact — not one shared blob.
    expect(batches.every((step) => step.status === 'done' && Array.isArray(step.artifact))).toBe(true)
    expect(batches.map((step) => (step.artifact as unknown[]).length).sort()).toEqual([2, 2])
  })

  it('assembles a project the editor can render', async () => {
    const db = fakeD1()
    const client = happyProvider()
    const id = await seedEmptyProject(db)

    const final = await walk(db, client, id, 'prompt')

    expect(final.project).toBeDefined()
    // The project that reaches the client is exactly what `projectSchema` describes.
    expect(() => projectSchema.parse(final.project)).not.toThrow()
    expect(final.project?.id).toBe(id)
    expect(final.project?.screens).toHaveLength(4)
    // Ids come from the manifest, never from the model.
    expect(final.project?.screens.map((screen) => screen.id)).toEqual([
      's-plan-01',
      's-plan-02',
      's-plan-03',
      's-plan-04',
    ])
  })

  it('writes the project onto the row, so a reload finds it', async () => {
    const db = fakeD1()
    const client = happyProvider()
    const id = await seedEmptyProject(db)

    await walk(db, client, id, 'prompt')

    const stored = await getProject(db, id)
    expect(stored.screens).toHaveLength(4)
    expect(stored.tables).toHaveLength(1)
    expect(stored.name).toBe('Kasir Warung')
  })
})

describe('the walk — brief path', () => {
  it('skips the plan stage, because the brief is the plan', async () => {
    const db = fakeD1()
    const client = happyProvider()
    const id = await seedBriefProject(db)

    await walk(db, client, id, 'brief')

    // No plan call: a human already approved a PRD, and re-deriving one would pay to overwrite it.
    expect(client.stageOrder()).not.toContain('generate.plan')
    expect(client.stageOrder()).toEqual([
      'generate.tables',
      'generate.screens',
      'generate.screens',
    ])
  })

  it('derives the manifest from the brief screens, not from a plan artifact', async () => {
    const db = fakeD1()
    const client = happyProvider()
    const id = await seedBriefProject(db)

    await walk(db, client, id, 'brief')

    const run = await newestRun(db, id)
    const steps = await listSteps(db, run!.id)
    // There is no plan row at all on this path.
    expect(steps.some((step) => step.stage === 'generate.plan')).toBe(false)
  })

  it('keeps the brief on the project it assembled', async () => {
    const db = fakeD1()
    const client = happyProvider()
    const id = await seedBriefProject(db)

    await walk(db, client, id, 'brief')

    /**
     * The brief must survive the write. `assembleProject` builds from the model's envelope, which
     * carries no brief — dropping it here would delete the user's PRD the moment they generated
     * from it.
     */
    const stored = await getProject(db, id)
    expect(stored.brief).toBeDefined()
    expect(stored.brief?.prd.summary).toBe('Aplikasi kasir untuk warung kecil.')
  })

  it('sends the brief to the tables stage as data, fenced off from instructions', async () => {
    const db = fakeD1()
    const client = happyProvider()
    const id = await seedBriefProject(db)

    await walk(db, client, id, 'brief')

    const userMessage = client.messagesFor('generate.tables')[0]!.content
    expect(userMessage).toContain('<kebutuhan>')
    expect(userMessage).toContain('Aplikasi kasir untuk warung kecil.')
  })
})

/* ---------------------------------------------------------------------------------------
 * Caching and resume
 * ------------------------------------------------------------------------------------- */

describe('caching', () => {
  it('does not re-pay for a stage whose artifact is already stored', async () => {
    const db = fakeD1()
    const client = happyProvider()
    const id = await seedBriefProject(db)

    const first = await startGenerationStages(deps(db, client, id), { prompt: PROMPT, brief: brief() })
    expect(first.stage).toBe('generate.tables')

    /**
     * A second start on the same brief does not buy the tables again: the walk resumes at the
     * stage that is still outstanding. What it does *not* do is answer `cached` for the whole
     * call — the cache is per stage, and the stage it now runs (the first batch) has no stored
     * artifact yet.
     */
    const second = await startGenerationStages(deps(db, client, id), { prompt: PROMPT, brief: brief() })
    expect(second.stage).toBe('generate.screens')
    expect(client.callsFor('generate.tables')).toBe(1)
  })

  it('answers `cached` when the same stage is asked for twice', async () => {
    const db = fakeD1()
    const client = happyProvider()
    const id = await seedEmptyProject(db)
    const d = deps(db, client, id)

    await startGenerationStages(d, { prompt: PROMPT }) // plan
    await advanceGenerationStage(d) // tables

    /**
     * A resume walks from the top of the outstanding work. Re-asking for the plan stage — which
     * is what a fresh `startGenerationStages` does on the prompt path — finds its artifact already
     * stored for the same input hash, so it costs nothing.
     */
    const callsBefore = client.callsFor('generate.plan')
    const again = await startGenerationStages(d, { prompt: PROMPT })
    expect(client.callsFor('generate.plan')).toBe(callsBefore)
    // It moved on to the next outstanding stage rather than serving the plan again.
    expect(again.stage).not.toBe('generate.plan')
  })

  it('resumes a half-finished run after a reload without re-paying for finished stages', async () => {
    const db = fakeD1()
    const client = happyProvider()
    const id = await seedEmptyProject(db)

    // Two stages in, then "a refresh": a brand-new deps object, same database.
    const d = deps(db, client, id)
    await startGenerationStages(d, { prompt: PROMPT })
    await advanceGenerationStage(d)
    expect(client.totalCalls()).toBe(2)

    const afterReload = await advanceGenerationStage(deps(db, client, id))

    // The resumed walk goes straight to the first screens batch; plan and tables are not re-run.
    expect(afterReload.stage).toBe('generate.screens')
    expect(client.totalCalls()).toBe(3)
  })
})

/* ---------------------------------------------------------------------------------------
 * Failure, retry and resume
 * ------------------------------------------------------------------------------------- */

describe('a failing batch', () => {
  it('does not erase the batches that already succeeded', async () => {
    const db = fakeD1()
    const id = await seedEmptyProject(db)

    let batchNumber = 0
    const client = new FakePipelineProvider({
      'generate.plan': () => completion(planJson()),
      'generate.tables': () => completion(tablesJson()),
      'generate.screens': (request) => {
        batchNumber += 1
        if (batchNumber === 2) return Promise.reject(new LlmTimeoutError(45_000))
        return completion(batchJson(batchSizeOf(request.system)))
      },
    })

    const d = deps(db, client, id)
    await startGenerationStages(d, { prompt: PROMPT })
    await advanceGenerationStage(d)
    await advanceGenerationStage(d) // batch 0 succeeds
    const error = await rejectionOf(advanceGenerationStage(d)) // batch 1 times out

    expect(error.httpStatus).toBe(504)
    expect(error.apiError.code).toBe('LLM_TIMEOUT')

    const run = await getActiveRun(db, id, 'generation')
    const steps = await listSteps(db, run!.id)
    const batch0 = steps.find((step) => step.stage === 'generate.screens' && step.part === 0)
    const batch1 = steps.find((step) => step.stage === 'generate.screens' && step.part === 1)

    // The successful batch kept its artifact; the failed one is marked, not wiped.
    expect(batch0?.status).toBe('done')
    expect(batch0?.artifact).toBeDefined()
    expect(batch1?.status).toBe('failed')
    expect(batch1?.errorCode).toBe('LLM_TIMEOUT')
  })

  it('refuses to retry without `retry: true`, so a retry is always a priced decision', async () => {
    const db = fakeD1()
    const id = await seedEmptyProject(db)
    const client = new FakePipelineProvider({
      'generate.plan': () => completion(planJson()),
      'generate.tables': () => completion(tablesJson()),
      'generate.screens': timeoutScript,
    })

    const d = deps(db, client, id)
    await startGenerationStages(d, { prompt: PROMPT })
    await advanceGenerationStage(d)
    await rejectionOf(advanceGenerationStage(d)) // the timeout itself

    const callsBefore = client.totalCalls()
    const error = await rejectionOf(advanceGenerationStage(d))

    expect(error.httpStatus).toBe(409)
    expect(error.apiError.code).toBe('PIPELINE_STAGE_FAILED')
    // Nothing was spent: the refusal happened before any reservation.
    expect(client.totalCalls()).toBe(callsBefore)
    expect((error.apiError.details as { charged: boolean }).charged).toBe(false)
  })

  it('retries the failed batch and nothing else when `retry: true`', async () => {
    const db = fakeD1()
    const id = await seedEmptyProject(db)

    let batchNumber = 0
    const client = new FakePipelineProvider({
      'generate.plan': () => completion(planJson()),
      'generate.tables': () => completion(tablesJson()),
      'generate.screens': (request) => {
        batchNumber += 1
        if (batchNumber === 2) return Promise.reject(new LlmTimeoutError(45_000))
        return completion(batchJson(batchSizeOf(request.system)))
      },
    })

    const d = deps(db, client, id)
    await startGenerationStages(d, { prompt: PROMPT })
    await advanceGenerationStage(d)
    await advanceGenerationStage(d)
    await rejectionOf(advanceGenerationStage(d))

    const before = client.totalCalls()
    const retried = await advanceGenerationStage(d, { retry: true })

    // Exactly one call: the retry does not re-run the plan, the tables, or batch 0.
    expect(client.totalCalls()).toBe(before + 1)
    expect(retried.stage).toBe('generate.screens')
    expect(retried.batch).toEqual({ index: 1, total: 2 })
  })

  it('skips a batch that burned its attempts, assembles the rest, and names what is missing', async () => {
    const db = fakeD1()
    const id = await seedEmptyProject(db)

    let batchOneCalls = 0
    const client = new FakePipelineProvider({
      'generate.plan': () => completion(planJson()),
      'generate.tables': () => completion(tablesJson()),
      'generate.screens': (request) => {
        // The second batch (s-plan-03, s-plan-04) always fails.
        const isSecond = request.system.includes('s-plan-03')
        if (isSecond) {
          batchOneCalls += 1
          return Promise.reject(new LlmTimeoutError(45_000))
        }
        return completion(batchJson(batchSizeOf(request.system)))
      },
    })

    const d = deps(db, client, id)
    let outcome = await startGenerationStages(d, { prompt: PROMPT })

    // Walk, retrying the bad batch up to the attempt cap.
    for (let guard = 0; guard < 40 && outcome.mode !== 'final'; guard += 1) {
      try {
        outcome = await advanceGenerationStage(d, { retry: true })
      } catch {
        // the batch failure itself; loop and retry
      }
    }

    expect(batchOneCalls).toBe(MAX_STAGE_ATTEMPTS)
    expect(outcome.mode).toBe('final')
    expect(outcome.degraded).toBe(true)
    /**
     * The two screens of the failed batch are named, and only those. The application assembled
     * from the batch that succeeded, which is the whole reason batching exists.
     */
    expect(outcome.missingScreens).toEqual(['s-plan-03', 's-plan-04'])
    expect(outcome.project?.screens.map((screen) => screen.id)).toEqual(['s-plan-01', 's-plan-02'])
  })
})

/* ---------------------------------------------------------------------------------------
 * The budget
 * ------------------------------------------------------------------------------------- */

describe('the budget', () => {
  it('caps the run at the agreed ceiling', async () => {
    const db = fakeD1()
    const id = await seedBriefProject(db)
    await getActiveRun(db, id, 'generation')

    const client = happyProvider()
    const d = deps(db, client, id)
    await startGenerationStages(d, { prompt: PROMPT, brief: brief() })

    const run = await getActiveRun(db, id, 'generation')
    expect(run?.budgetCap).toBe(GENERATION_MAX_PROVIDER_CALLS)
  })

  it('refuses a stage the remaining pool cannot afford, without a provider call', async () => {
    const db = fakeD1()
    const client = happyProvider()
    const id = await seedEmptyProject(db)
    const d = deps(db, client, id)

    await startGenerationStages(d, { prompt: PROMPT })
    await advanceGenerationStage(d)

    /**
     * Drain the pool through the repository's own reserve: the same atomic counter the runner is
     * charged through, so this test is about the runner's refusal and not about hand-editing rows
     * the fake does not model.
     */
    const run = await getActiveRun(db, id, 'generation')
    let drained = 0
    while (true) {
      const result = await reserveCall(db, run!.id, 0)
      if (!result.ok) break
      drained += 1
    }
    expect(drained).toBeGreaterThan(0)

    const before = client.totalCalls()
    const error = await rejectionOf(advanceGenerationStage(d))

    expect(error.httpStatus).toBe(400)
    expect(error.apiError.code).toBe('PIPELINE_BUDGET_EXHAUSTED')
    expect(client.totalCalls()).toBe(before)
  })

  it('reports the reserve it took, so the client knows a remaining call is committed', async () => {
    const db = fakeD1()
    const client = happyProvider()
    const id = await seedEmptyProject(db)

    // The plan stage reserves for the tables stage and at least one batch.
    const first = await startGenerationStages(deps(db, client, id), { prompt: PROMPT })

    expect(first.budget.reserved).toBe(2)
    expect(first.budget.maxProviderCalls).toBe(GENERATION_MAX_PROVIDER_CALLS)
    expect(first.budget.spent).toBe(1)
  })
})

/* ---------------------------------------------------------------------------------------
 * Assembly makes no provider call
 * ------------------------------------------------------------------------------------- */

describe('assemble', () => {
  it('makes no provider call', async () => {
    const db = fakeD1()
    const client = happyProvider()
    const id = await seedEmptyProject(db)
    const d = deps(db, client, id)

    let outcome = await startGenerationStages(d, { prompt: PROMPT })
    while (outcome.mode !== 'final') {
      const before = client.totalCalls()
      const previousStage = outcome.stage
      outcome = await advanceGenerationStage(d)
      // Every non-final answer came from a call; the final one must not have.
      if (outcome.stage === 'generate.assemble') {
        expect(client.totalCalls()).toBe(before)
      }
      void previousStage
    }

    // plan + tables + 2 batches; no fifth call for the assembly.
    expect(client.totalCalls()).toBe(4)
  })

  it('is the only stage that writes a project', async () => {
    const db = fakeD1()
    const client = happyProvider()
    const id = await seedEmptyProject(db)
    const d = deps(db, client, id)

    await startGenerationStages(d, { prompt: PROMPT })
    const midway = await getProject(db, id)
    // Half a run has written no screens yet.
    expect(midway.screens).toHaveLength(0)

    await walk(db, client, id, 'prompt')
    expect((await getProject(db, id)).screens).toHaveLength(4)
  })

  it('marks the run done only after the project is on the row', async () => {
    const db = fakeD1()
    const client = happyProvider()
    const id = await seedEmptyProject(db)

    await walk(db, client, id, 'prompt')

    const runs = await db
      .prepare("SELECT status FROM project_pipeline_runs WHERE project_id = ? AND kind = 'generation'")
      .bind(id)
      .all<{ status: string }>()
    expect(runs.results?.map((row) => row.status)).toContain('done')
  })
})

/* ---------------------------------------------------------------------------------------
 * Input validation
 * ------------------------------------------------------------------------------------- */

describe('input validation', () => {
  it('refuses a prompt too short to derive a schema from, without spending a call', async () => {
    const db = fakeD1()
    const client = happyProvider()
    const id = await seedEmptyProject(db)

    const error = await rejectionOf(
      startGenerationStages(deps(db, client, id), { prompt: 'pendek' }),
    )

    expect(error.httpStatus).toBe(400)
    expect(error.apiError.code).toBe('PROMPT_TOO_SHORT')
    expect(client.totalCalls()).toBe(0)
  })

  it('does not hold a brief-driven prompt to the minimum length', async () => {
    const db = fakeD1()
    const client = happyProvider()
    const id = await seedBriefProject(db)

    /**
     * The defect this pins: a good PRD beside a one-line idea must not be refused for the idea's
     * length. With a brief present the PRD is the input.
     */
    const outcome = await startGenerationStages(deps(db, client, id), { prompt: '', brief: brief() })
    expect(outcome.stage).toBe('generate.tables')
  })

  it('advances nothing when there is no active run to resume', async () => {
    const db = fakeD1()
    const client = happyProvider()
    const id = await seedEmptyProject(db)

    const error = await rejectionOf(advanceGenerationStage(deps(db, client, id)))

    expect(error.httpStatus).toBe(400)
    expect(error.apiError.code).toBe('GENERATION_NOT_STARTED')
    expect(client.totalCalls()).toBe(0)
  })
})

/* ---------------------------------------------------------------------------------------
 * The manifest
 * ------------------------------------------------------------------------------------- */

describe('the screen manifest', () => {
  it('addresses batches two screens at a time', async () => {
    const db = fakeD1()
    const client = happyProvider()
    const id = await seedEmptyProject(db)

    await walk(db, client, id, 'prompt')

    const run = await newestRun(db, id)
    const batches = (await listSteps(db, run!.id)).filter(
      (step) => step.stage === 'generate.screens',
    )
    expect(batches).toHaveLength(Math.ceil(4 / SCREENS_PER_BATCH))
  })

  it('refuses a batch answer whose length does not match its manifest entries', async () => {
    const db = fakeD1()
    const id = await seedEmptyProject(db)
    const client = new FakePipelineProvider({
      'generate.plan': () => completion(planJson()),
      'generate.tables': () => completion(tablesJson()),
      // Every batch answers one item, though the first batch addresses two screens.
      'generate.screens': () => completion(batchJson(1)),
    })

    const d = deps(db, client, id)
    await startGenerationStages(d, { prompt: PROMPT })
    await advanceGenerationStage(d)

    /**
     * The mismatch is re-raised as itself, not folded into a generic stage failure: it is two
     * server-owned artifacts disagreeing — a wiring or retry bug — and `toApiError` maps it to
     * 500 `PIPELINE_BATCH_MISMATCH`. Reporting it as 422 would send the user to rephrase a prompt
     * that had no part in the failure; reporting it as 502 would blame the provider, which
     * answered exactly what it was asked for.
     */
    /**
     * The runner raises the domain error, and `toApiError` is what turns it into 500 — that
     * mapping is pinned by `generation-route.test.ts`. What matters here is that the mismatch is
     * not swallowed into a generic stage failure before it can be classified.
     */
    await expect(advanceGenerationStage(d)).rejects.toBeInstanceOf(PipelineBatchMismatchError)

    // The attempt is still on the row, so the evidence survives the verdict.
    const run = await newestRun(db, id)
    const step = (await listSteps(db, run!.id)).find(
      (entry) => entry.stage === 'generate.screens' && entry.part === 0,
    )
    expect(step?.attempts).toBe(1)
  })
})
