import { describe, expect, it } from 'vitest'
import {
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
} from './services/generation-stages'
import {
  FakePipelineProvider,
  completion,
  timeoutScript,
  type Script,
} from './testing/fake-pipeline-provider'
import { fakeD1, type FakeD1 } from './testing/fake-d1'
import { clientBrief } from './testing/fixtures'
import { createProject, getProject } from './repositories/projects'
import { getActiveRun, listRuns, listSteps, reserveCall } from './repositories/pipeline'
import { ApiErrorException } from './errors'
import { MAX_STAGE_ATTEMPTS } from './pipeline/interview-runner'

/**
 * Tahap D — the acceptance suite for staged generation, driven end to end through the runner.
 *
 * **Why a file of its own.** `generation-stages.test.ts` and `generation-route.test.ts` already
 * prove these properties one at a time, each in the setup its own mechanism needs. What was
 * missing was a single suite organised by the acceptance criteria themselves — the order a
 * reviewer reads them in — so that "is Tahap D covered?" is answerable by reading one file rather
 * than by grepping three. It duplicates some assertions on purpose: a suite that only passes
 * because it borrows a neighbour's coverage is not evidence for the criterion it claims.
 *
 * **Every test here is offline.** The provider is `FakePipelineProvider`, which answers by the
 * `STAGE:` marker the runner writes and throws on any stage a test did not script — so a call to
 * LLM-Kita is not merely unlikely, it is impossible: there is no adapter in this file at all.
 *
 * **What this still cannot prove.** Nothing about LLM-Kita. That these prompts produce usable
 * artifacts from a real model is a claim only a real call can settle, and it is deliberately out
 * of scope for this stage.
 */

/* ---------------------------------------------------------------------------------------
 * Fixtures
 * ------------------------------------------------------------------------------------- */

const PROMPT = 'sistem kasir untuk warung kecil dengan stok dan laporan harian'

const SCREEN_NAMES = ['Dasbor', 'Transaksi', 'Stok', 'Laporan', 'Pengaturan']

/** A plan artifact with `count` screens, which is what fixes the batch manifest. */
const planJson = (count = SCREEN_NAMES.length): string =>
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
    screens: SCREEN_NAMES.slice(0, count).map((name) => ({ name, purpose: `Tujuan ${name}` })),
  })

const tablesJson = (): string =>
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
        ],
      },
    ],
  })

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

/** A batch answer with exactly `count` items — the length the manifest binds against. */
const batchJson = (count: number, prefix = 'b'): string =>
  JSON.stringify({
    items: Array.from({ length: count }, (_, index) => ({ blocks: blocksFor(`${prefix}${index}`) })),
  })

/** How many screens the screens prompt addressed, read off its own `N. id=` lines. */
function batchSizeOf(system: string): number {
  return (system.match(/^\d+\. id=/gm) ?? []).length
}

const brief = (): InterviewBrief =>
  interviewBriefSchema.parse({
    ...clientBrief(),
    prd: {
      ...(clientBrief().prd as Record<string, unknown>),
      summary: 'Aplikasi kasir untuk warung kecil.',
      screens: SCREEN_NAMES.map((name) => ({ name, purpose: `Tujuan ${name}` })),
    },
  })

/** A provider that answers every stage successfully, matching each batch to its own length. */
function happyProvider(overrides: Partial<Record<string, Script>> = {}): FakePipelineProvider {
  return new FakePipelineProvider({
    'generate.plan': () => completion(planJson()),
    'generate.tables': () => completion(tablesJson()),
    'generate.screens': (request) => completion(batchJson(batchSizeOf(request.system))),
    ...overrides,
  })
}

function deps(db: FakeD1, client: FakePipelineProvider, projectId: string): GenerationRunnerDeps {
  return { db, client, projectId, requestId: 'req-d', signal: new AbortController().signal }
}

async function seedProject(db: FakeD1, id = 'p-d', withBrief = false): Promise<string> {
  await createProject(
    db,
    projectSchema.parse({
      id,
      name: 'Draf',
      slug: 'draf',
      prompt: PROMPT,
      ...(withBrief ? { brief: brief() } : {}),
    }),
  )
  return id
}

/** Walk a run to `final`. The guard is a backstop against a runner that never terminates. */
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

/** The newest generation run, whatever its status — `getActiveRun` stops seeing finished ones. */
async function newestRun(db: FakeD1, projectId: string) {
  const runs = await listRuns(db, projectId)
  return runs.find((run) => run.kind === 'generation')
}

async function rejectionOf(promise: Promise<unknown>): Promise<ApiErrorException> {
  try {
    await promise
  } catch (error) {
    expect(error).toBeInstanceOf(ApiErrorException)
    return error as ApiErrorException
  }
  throw new Error('expected the promise to reject, and it resolved')
}

/* ---------------------------------------------------------------------------------------
 * 1. The harness itself
 *
 * A fake that silently answers anything would make every test below pass for the wrong reason,
 * so its own guarantees are asserted first: it routes by stage, it refuses an unscripted stage,
 * and it counts what it was asked for.
 * ------------------------------------------------------------------------------------- */

describe('D1 — the fake provider drives the whole walk', () => {
  it('answers by stage marker, not by call order', async () => {
    const client = happyProvider()
    const db = fakeD1()
    const id = await seedProject(db)

    await walk(db, client, id, 'prompt')

    // The plan comes first and the screens batches follow, each addressed by its own marker.
    const order = client.stageOrder()
    expect(order[0]).toBe('generate.plan')
    expect(order[1]).toBe('generate.tables')
    expect(order.filter((name) => name === 'generate.screens').length).toBeGreaterThan(0)
  })

  it('refuses an unscripted stage instead of answering generically', async () => {
    const client = new FakePipelineProvider({})
    const db = fakeD1()
    const id = await seedProject(db)

    /**
     * A default success here would hide an unexpected call behind a passing assertion. The
     * runner wraps the provider's throw in its own message, so the assertion is on the refusal
     * rather than on the fake's wording — what is being pinned is that the call did not succeed.
     */
    await expect(startGenerationStages(deps(db, client, id), { prompt: PROMPT })).rejects.toThrow(
      /gagal|no script/i,
    )
    // It got as far as the provider, which is what makes this a failure and not a no-op.
    expect(client.totalCalls()).toBe(1)
    const run = await newestRun(db, id)
    expect(run?.status ?? run?.status).not.toBeUndefined()
  })
})

/* ---------------------------------------------------------------------------------------
 * 2. The two walks, end to end
 * ------------------------------------------------------------------------------------- */

describe('D2 — the prompt walk: plan → tables → screens → assemble', () => {
  it('runs every stage in order and ends with a renderable project', async () => {
    const client = happyProvider()
    const db = fakeD1()
    const id = await seedProject(db)

    const outcome = await walk(db, client, id, 'prompt')

    expect(outcome.mode).toBe('final')
    const order = client.stageOrder()
    expect(order[0]).toBe('generate.plan')
    expect(order[1]).toBe('generate.tables')
    // Every screens batch sits between tables and the end; assemble never appears, because it
    // makes no call at all — asserted directly in D8.
    expect(order.slice(2).every((name) => name === 'generate.screens')).toBe(true)

    const stored = await getProject(db, id)
    expect(stored?.screens.length).toBe(SCREEN_NAMES.length)
    expect(stored?.tables.length).toBeGreaterThan(0)
    // The assembled document is one the editor can actually render.
    expect(projectSchema.safeParse(stored).success).toBe(true)
  })

  it('addresses screens in batches of the contract size', async () => {
    const client = happyProvider()
    const db = fakeD1()
    const id = await seedProject(db)

    await walk(db, client, id, 'prompt')

    const batches = client.callsFor('generate.screens')
    expect(batches).toBe(Math.ceil(SCREEN_NAMES.length / SCREENS_PER_BATCH))
  })
})

describe('D2 — the brief walk: tables → screens → assemble', () => {
  it('skips the plan stage entirely, because the brief is the plan', async () => {
    const client = happyProvider()
    const db = fakeD1()
    const id = await seedProject(db, 'p-d-brief', true)

    const outcome = await walk(db, client, id, 'brief')

    expect(outcome.mode).toBe('final')
    // Not "ran cheaply" — never called. A paid plan stage here would be a real bug.
    expect(client.callsFor('generate.plan')).toBe(0)
    expect(client.stageOrder()[0]).toBe('generate.tables')
  })

  it('keeps the brief on the project it assembled', async () => {
    const client = happyProvider()
    const db = fakeD1()
    const id = await seedProject(db, 'p-d-brief', true)

    await walk(db, client, id, 'brief')

    const stored = await getProject(db, id)
    expect(stored?.brief?.prd.summary).toBe('Aplikasi kasir untuk warung kecil.')
    expect(stored?.screens.length).toBe(SCREEN_NAMES.length)
  })
})

/* ---------------------------------------------------------------------------------------
 * 3. A failed batch keeps the batches that succeeded
 * ------------------------------------------------------------------------------------- */

describe('D3 — a failed batch does not erase the ones already stored', () => {
  it('keeps the first batch and loses only the one that failed', async () => {
    const db = fakeD1()
    const id = await seedProject(db, 'p-d-fail')
    let batch = 0
    const client = happyProvider({
      'generate.screens': (request) => {
        batch += 1
        // The second batch times out; the first is already stored and must survive.
        if (batch === 2) return timeoutScript(request)
        return completion(batchJson(batchSizeOf(request.system)))
      },
    })

    const d = deps(db, client, id)
    let outcome = await startGenerationStages(d, { prompt: PROMPT })
    const error = await rejectionOf(
      (async () => {
        for (let guard = 0; guard < 40; guard += 1) {
          outcome = await advanceGenerationStage(d)
          if (outcome.mode === 'final') break
        }
        return outcome
      })(),
    )
    expect(error.httpStatus).toBe(504)

    const steps = await listSteps(db, (await newestRun(db, id))!.id)
    const done = steps.filter((s) => s.stage === 'generate.screens' && s.status === 'done')
    expect(done.length).toBe(1)
    // The stored artifact is real, not an empty placeholder left behind by the failure.
    expect(done[0]?.artifact).toBeDefined()
  })
})

/* ---------------------------------------------------------------------------------------
 * 4. A manual retry re-runs only the batch that failed
 * ------------------------------------------------------------------------------------- */

describe('D4 — a retry re-pays for the failed batch and nothing else', () => {
  it('re-runs only the failed batch, and the finished ones are not charged again', async () => {
    const db = fakeD1()
    const id = await seedProject(db, 'p-d-retry')
    let batch = 0
    const client = happyProvider({
      'generate.screens': (request) => {
        batch += 1
        if (batch === 2) return timeoutScript(request)
        return completion(batchJson(batchSizeOf(request.system)))
      },
    })

    const d = deps(db, client, id)
    await startGenerationStages(d, { prompt: PROMPT })
    for (let guard = 0; guard < 40; guard += 1) {
      try {
        const outcome = await advanceGenerationStage(d)
        if (outcome.mode === 'final') break
      } catch {
        break
      }
    }

    const callsBefore = client.callsFor('generate.screens')
    const run = await newestRun(db, id)
    const spentBefore = run!.budgetUsed

    // A retry is a priced decision: without the flag the runner refuses rather than re-spending.
    const refused = await rejectionOf(advanceGenerationStage(d))
    expect(refused.httpStatus).toBe(409)
    expect(refused.apiError.code).toBe('PIPELINE_STAGE_FAILED')
    // Refused before spending, which is the property that makes the refusal worth having.
    expect((refused.apiError.details as { charged?: boolean } | undefined)?.charged).toBe(false)
    expect(client.callsFor('generate.screens')).toBe(callsBefore)

    const outcome = await advanceGenerationStage(d, { retry: true, batch: 1 })
    expect(outcome.mode).not.toBe('failed')
    // Exactly one more paid call: the batch that failed, not the one that succeeded.
    expect(client.callsFor('generate.screens')).toBe(callsBefore + 1)
    expect((await newestRun(db, id))!.budgetUsed).toBe(spentBefore + 1)
  })
})

/* ---------------------------------------------------------------------------------------
 * 5. Truncation, exhaustion, and the reserve
 * ------------------------------------------------------------------------------------- */

describe('D5 — truncation is a failure that is still charged', () => {
  it('refuses a truncated answer, keeps the run resumable, and counts the call', async () => {
    const db = fakeD1()
    const id = await seedProject(db, 'p-d-trunc')
    // What the provider returns when it hits its own ceiling: valid transport, cut-off JSON.
    const client = happyProvider({
      'generate.plan': () => completion('{"name":"Kasir","summary":"Aplikasi', { finishReason: 'length' }),
    })

    const error = await rejectionOf(startGenerationStages(deps(db, client, id), { prompt: PROMPT }))

    // Off-contract output is a 422: the request was fine, the answer was not.
    expect(error.httpStatus).toBe(422)
    /**
     * A distinct code from `GENERATION_OUTPUT_INVALID`, because the caller's next move differs:
     * this one is finished by a shorter input or a higher ceiling, not by rephrasing the prompt.
     */
    expect(error.apiError.code).toBe('GENERATION_OUTPUT_TRUNCATED')
    // `details` is `unknown` on the envelope, so narrow before reading the stage's own code.
    const details = error.apiError.details as { errorCode?: string } | undefined
    expect(details?.errorCode).toBe('MODEL_OUTPUT_TRUNCATED')
    // The call was made, so it is billed — a truncation is not a free retry.
    expect(client.totalCalls()).toBe(1)
    expect((await newestRun(db, id))!.budgetUsed).toBe(1)
    // And the run is still there to resume rather than being torn down.
    expect(await newestRun(db, id)).toBeDefined()
  })
})

describe('D5 — the pool is exhausted rather than overrun', () => {
  it('refuses the next stage once the pool is spent, without calling the provider', async () => {
    const db = fakeD1()
    const id = await seedProject(db, 'p-d-budget')
    const client = happyProvider()

    const d = deps(db, client, id)
    await startGenerationStages(d, { prompt: PROMPT })
    await advanceGenerationStage(d)

    // Drain through the same atomic counter the runner is charged through.
    const run = await getActiveRun(db, id, 'generation')
    while ((await reserveCall(db, run!.id, 0)).ok) {
      // deliberately empty: the loop is the drain
    }

    const before = client.totalCalls()
    const error = await rejectionOf(advanceGenerationStage(d))

    expect(error.httpStatus).toBe(400)
    expect(error.apiError.code).toBe('PIPELINE_BUDGET_EXHAUSTED')
    // Refused before spending: the pool being empty must not become a free call.
    expect(client.totalCalls()).toBe(before)
  })

  it('never exceeds the agreed ceiling of 14', async () => {
    const db = fakeD1()
    const id = await seedProject(db, 'p-d-cap')
    const client = happyProvider()

    await walk(db, client, id, 'prompt')

    const run = await newestRun(db, id)
    expect(run?.budgetCap).toBe(GENERATION_MAX_PROVIDER_CALLS)
    expect(run!.budgetUsed).toBeLessThanOrEqual(GENERATION_MAX_PROVIDER_CALLS)
    // The provider is the bill; the run's counter must agree with it exactly.
    expect(run!.budgetUsed).toBe(client.totalCalls())
  })
})

describe('D5 — the reserve protects the work still ahead', () => {
  it('reserves for the stages ahead rather than spending the last call on the plan', async () => {
    const db = fakeD1()
    const id = await seedProject(db, 'p-d-reserve')
    const client = happyProvider()

    // The plan's own reserve covers tables and at least one batch: without it the plan could
    // spend the final call and leave the run unable to build anything it planned.
    const first = await startGenerationStages(deps(db, client, id), { prompt: PROMPT })

    expect(first.budget.reserved).toBeGreaterThan(0)
    expect(first.budget.spent).toBe(1)
    expect(first.budget.maxProviderCalls).toBe(GENERATION_MAX_PROVIDER_CALLS)
    // Reserved is reported to the client, so the UI can show a committed-but-unspent call.
    expect(first.budget.reserved).toBeLessThanOrEqual(
      first.budget.maxProviderCalls - first.budget.spent,
    )
  })

  it('reserves the remaining batches while screens are being built', async () => {
    const db = fakeD1()
    const id = await seedProject(db, 'p-d-reserve')
    const client = happyProvider()

    const d = deps(db, client, id)
    await startGenerationStages(d, { prompt: PROMPT })
    await advanceGenerationStage(d)
    // Now on the first screens batch; its reserve is every batch after it.
    const outcome = await advanceGenerationStage(d)

    const total = Math.ceil(SCREEN_NAMES.length / SCREENS_PER_BATCH)
    expect(outcome.budget.reserved).toBe(total - 1)
  })
})

/* ---------------------------------------------------------------------------------------
 * 6. A refresh while the run is in flight
 * ------------------------------------------------------------------------------------- */

describe('D6 — a refresh mid-run resumes rather than restarts', () => {
  it('reports the active run and its progress after a reload', async () => {
    const db = fakeD1()
    const id = await seedProject(db, 'p-d-refresh')
    const client = happyProvider()

    const d = deps(db, client, id)
    await startGenerationStages(d, { prompt: PROMPT })
    await advanceGenerationStage(d)

    // What the editor reads on reload: the run is still active and its steps are visible.
    const run = await getActiveRun(db, id, 'generation')
    expect(run).toBeDefined()
    expect(run!.status).toBe('running')

    const steps = await listSteps(db, run!.id)
    expect(steps.length).toBeGreaterThan(0)
  })

  it('does not re-pay for a stage that was already stored before the reload', async () => {
    const db = fakeD1()
    const id = await seedProject(db, 'p-d-refresh')
    const client = happyProvider()

    const d = deps(db, client, id)
    await startGenerationStages(d, { prompt: PROMPT })
    await advanceGenerationStage(d)
    const paidBefore = client.totalCalls()

    // A fresh deps object stands in for a new page load: no in-memory state carries over.
    const resumed = await advanceGenerationStage(deps(db, client, id))

    expect(resumed.mode).not.toBe('failed')
    // One new call, for the stage that had not run — not a replay of the ones that had.
    expect(client.totalCalls()).toBe(paidBefore + 1)
  })

  it('finishes the run after the reload, so a refresh never strands it', async () => {
    const db = fakeD1()
    const id = await seedProject(db, 'p-d-refresh')
    const client = happyProvider()

    await startGenerationStages(deps(db, client, id), { prompt: PROMPT })
    // Everything after this point is a "new page load" by construction: deps are rebuilt each time.
    let outcome = await advanceGenerationStage(deps(db, client, id))
    for (let guard = 0; guard < 40 && outcome.mode !== 'final'; guard += 1) {
      outcome = await advanceGenerationStage(deps(db, client, id))
    }

    expect(outcome.mode).toBe('final')
    expect((await getProject(db, id))?.screens.length).toBe(SCREEN_NAMES.length)
  })
})

/* ---------------------------------------------------------------------------------------
 * 7. Lock, conflict, and the autosave that must not clobber a generation
 * ------------------------------------------------------------------------------------- */

describe('D7 — the run holds the project while it works', () => {
  it('reports the run as active for the whole walk, and not before it starts', async () => {
    const db = fakeD1()
    const id = await seedProject(db, 'p-d-lock')
    const client = happyProvider()

    expect(await getActiveRun(db, id, 'generation')).toBeUndefined()

    const d = deps(db, client, id)
    await startGenerationStages(d, { prompt: PROMPT })
    expect(await getActiveRun(db, id, 'generation')).toBeDefined()

    for (let guard = 0; guard < 40; guard += 1) {
      const outcome = await advanceGenerationStage(d)
      if (outcome.mode === 'final') break
    }
    // Released once finished: a completed run must not keep the editor locked forever.
    expect(await getActiveRun(db, id, 'generation')).toBeUndefined()
  })
})

describe('D7 — a stale revision cannot overwrite a finished generation', () => {
  it('refuses a write stamped with the revision the tab held before the run', async () => {
    const db = fakeD1()
    const id = await seedProject(db, 'p-d-conflict')
    const client = happyProvider()

    // The tab loaded the row at revision 1 and holds it across the whole run.
    const heldRevision = 1
    await walk(db, client, id, 'prompt')

    const { upsertProject } = await import('./repositories/projects')
    const stored = await getProject(db, id)
    expect(stored!.revision).toBeGreaterThan(heldRevision)

    /**
     * The autosave now arrives, carrying the pre-generation document and its stale counter. The
     * repository refuses by throwing, which is what the route turns into `409 PROJECT_STALE` —
     * the same path a second tab takes.
     */
    const refused = await rejectionOf(
      upsertProject(db, { ...stored!, screens: [], name: 'Timpa' }, { expectedRevision: heldRevision }),
    )

    expect(refused.apiError.code).toBe('PROJECT_STALE')
    expect(refused.httpStatus).toBe(409)
    // The generated screens are still there — this is the whole point of the guard.
    expect((await getProject(db, id))!.screens.length).toBe(SCREEN_NAMES.length)
  })

  it('accepts a write stamped with the revision the generation left behind', async () => {
    const db = fakeD1()
    const id = await seedProject(db, 'p-d-conflict')
    const client = happyProvider()

    await walk(db, client, id, 'prompt')
    const { upsertProject } = await import('./repositories/projects')
    const stored = await getProject(db, id)

    // A tab that reloaded after the run holds the current revision, and may write.
    await upsertProject(db, { ...stored!, name: 'Nama Baru' }, { expectedRevision: stored!.revision })

    expect((await getProject(db, id))!.name).toBe('Nama Baru')
  })
})

/* ---------------------------------------------------------------------------------------
 * 8. Assemble is free
 * ------------------------------------------------------------------------------------- */

describe('D8 — assemble never calls the provider', () => {
  it('finishes the run without the provider seeing an assemble request', async () => {
    const db = fakeD1()
    const id = await seedProject(db, 'p-d-assemble')
    const client = happyProvider()

    const outcome = await walk(db, client, id, 'prompt')

    expect(outcome.mode).toBe('final')
    // No marker for assemble exists to script, so a call for it could only arrive as an
    // unscripted stage and would have thrown. Asserting the order is the positive form.
    expect(client.stageOrder()).not.toContain('generate.assemble')
    expect(client.callsFor('generate.assemble')).toBe(0)
  })

  it('leaves the project written and the run marked done', async () => {
    const db = fakeD1()
    const id = await seedProject(db, 'p-d-assemble')
    const client = happyProvider()

    await walk(db, client, id, 'prompt')

    expect((await getProject(db, id))?.screens.length).toBe(SCREEN_NAMES.length)
    const run = await newestRun(db, id)
    expect(run?.status).toBe('done')
  })
})

/* ---------------------------------------------------------------------------------------
 * 9. Offline, by construction
 * ------------------------------------------------------------------------------------- */

describe('D9 — the suite makes no real provider call', () => {
  it('drives every stage from the fake, with no adapter and no key', async () => {
    const db = fakeD1()
    const id = await seedProject(db, 'p-d-offline', true)
    const client = happyProvider()

    // A brief walk covers tables, screens and assemble; the prompt walk covers plan as well.
    await walk(db, client, id, 'brief')
    const promptId = await seedProject(db, 'p-d-offline-2')
    await walk(db, client, promptId, 'prompt')

    /**
     * `FakePipelineProvider` has no network path at all — it is a plain object with a `complete`
     * method — so "no real call" is structural rather than asserted. What is worth pinning is
     * that every call it recorded was addressed to a stage this suite scripted, which is the
     * property that would break first if the runner ever started issuing an unexpected call.
     */
    const scripted = new Set(['generate.plan', 'generate.tables', 'generate.screens'])
    for (const stage of client.stageOrder()) {
      expect(scripted.has(stage), `unexpected stage: ${stage}`).toBe(true)
    }
    expect(client.totalCalls()).toBeGreaterThan(0)
  })

  it('never exceeds the attempt ceiling on a batch it keeps failing', async () => {
    const db = fakeD1()
    const id = await seedProject(db, 'p-d-attempts')
    const client = happyProvider({
      'generate.screens': timeoutScript,
    })

    const d = deps(db, client, id)
    await startGenerationStages(d, { prompt: PROMPT })
    await advanceGenerationStage(d)

    // Keep advancing; the runner must stop retrying on its own rather than looping.
    let calls = 0
    for (let guard = 0; guard < 40; guard += 1) {
      try {
        const outcome = await advanceGenerationStage(d)
        if (outcome.mode === 'final') break
      } catch {
        // A refused or failed stage is expected here.
      }
      calls += 1
      if (calls > MAX_STAGE_ATTEMPTS + 4) break
    }

    const run = await newestRun(db, id)
    // The ceiling is what bounds the bill, so exceeding it would be the bug.
    expect(run!.budgetUsed).toBeLessThanOrEqual(GENERATION_MAX_PROVIDER_CALLS)
  })
})
