import { describe, expect, it } from 'vitest'
import { WHITELISTED_KINDS, interviewBriefSchema, projectSchema } from '@rakit/schema'
import { createApp } from './app'
import { createProject, getProject } from './repositories/projects'
import { fakeD1, type FakeD1 } from './testing/fake-d1'
import { clientBrief } from './testing/fixtures'
import { FakePipelineProvider, completion, timeoutScript } from './testing/fake-pipeline-provider'
import { generationDeadlineMs } from './routes/index'
import { PIPELINE_HARD_DEADLINE_MS } from './pipeline/interview-runner'
import type { Env } from './config'

/**
 * `POST /generate/stages`, `POST /projects/:id/generate/stages` and `GET /projects/:id/generate`,
 * through the real handler chain.
 *
 * The runner's own behaviour is pinned in `services/generation-stages.test.ts`. What these tests
 * are about is the HTTP contract: the `{ data, error }` envelope, the status codes, the two
 * positions in the middleware stack that matter — below the token check and on the right side of
 * the generation gate — and the fact that a failed stage becomes an *error* rather than a 200 that
 * looks like success.
 */

const ENV: Env = { LLM_KITA_API_KEY: 'test-key', FEATURE_GENERATE_ENABLED: 'true' }

const PROMPT = 'sistem kasir untuk warung kecil dengan stok dan laporan harian'

const planJson = () =>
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
    screens: [
      { name: 'Dasbor', purpose: 'Ringkasan' },
      { name: 'Transaksi', purpose: 'Catat penjualan' },
      { name: 'Stok', purpose: 'Sisa barang' },
      { name: 'Laporan', purpose: 'Rekap' },
    ],
  })

const tablesJson = () =>
  JSON.stringify({
    name: 'Kasir Warung',
    slug: 'kasir-warung',
    tables: [
      {
        name: 'transaksi',
        rows: 0,
        columns: [{ name: 'id', type: 'TEXT', primary: true }],
      },
    ],
  })

const batchJson = (count: number) =>
  JSON.stringify({
    items: Array.from({ length: count }, (_, index) => ({
      blocks: [
        { id: `b${index}-nav`, kind: WHITELISTED_KINDS[0], title: 'Navigasi', body: 'Dasbor' },
      ],
    })),
  })

const batchSizeOf = (system: string) => (system.match(/^\d+\. id=/gm) ?? []).length

const brief = () =>
  interviewBriefSchema.parse({
    ...clientBrief(),
    prd: {
      ...(clientBrief().prd as Record<string, unknown>),
      summary: 'Aplikasi kasir untuk warung kecil.',
      screens: [
        { name: 'Dasbor', purpose: 'Ringkasan harian' },
        { name: 'Transaksi', purpose: 'Catat penjualan' },
        { name: 'Stok', purpose: 'Sisa barang' },
        { name: 'Laporan', purpose: 'Rekap penjualan' },
      ],
    },
  })

function happyProvider(): FakePipelineProvider {
  return new FakePipelineProvider({
    'generate.plan': () => completion(planJson()),
    'generate.tables': () => completion(tablesJson()),
    'generate.screens': (request) => completion(batchJson(batchSizeOf(request.system))),
  })
}

async function seedProject(db: FakeD1, id = 'p-gen', withBrief = false): Promise<string> {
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

interface Reply {
  status: number
  body: any
}

async function post(
  client: FakePipelineProvider,
  path: string,
  body: unknown,
  env: Env = ENV,
  db?: FakeD1,
): Promise<Reply> {
  const response = await createApp(client).fetch(
    new Request(`http://localhost${path}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(typeof body === 'object' && body !== null ? body : {}),
    }),
    { ...env, ...(db === undefined ? {} : { DB: db }) },
  )
  return { status: response.status, body: await response.json() }
}

async function get(
  client: FakePipelineProvider,
  path: string,
  env: Env = ENV,
  db?: FakeD1,
): Promise<Reply> {
  const response = await createApp(client).fetch(
    new Request(`http://localhost${path}`),
    { ...env, ...(db === undefined ? {} : { DB: db }) },
  )
  return { status: response.status, body: await response.json() }
}

describe('POST /generate/stages — the start', () => {
  it('runs the plan stage and mints a project for the prompt path', async () => {
    const db = fakeD1()
    const client = happyProvider()

    const { status, body } = await post(client, '/api/v1/generate/stages', { prompt: PROMPT }, ENV, db)

    expect(status).toBe(200)
    expect(body.error).toBeNull()
    expect(body.data.mode).toBe('stage')
    expect(body.data.stage).toBe('generate.plan')
    // The server minted the row, and the client adopts this id for every later call.
    expect(typeof body.data.projectId).toBe('string')
    expect(body.data.projectId.length).toBeGreaterThan(0)
    expect(client.totalCalls()).toBe(1)
  })

  it('writes the minted project, so the id it answers with is real', async () => {
    const db = fakeD1()
    const client = happyProvider()

    const { body } = await post(client, '/api/v1/generate/stages', { prompt: PROMPT }, ENV, db)
    const stored = await getProject(db, body.data.projectId)

    expect(stored.id).toBe(body.data.projectId)
  })

  it('starts at tables when a brief drives the call, and writes to the project named', async () => {
    const db = fakeD1()
    const client = happyProvider()
    const id = await seedProject(db, 'p-brief', true)

    const { body } = await post(
      client,
      '/api/v1/generate/stages',
      { prompt: PROMPT, projectId: id, brief: brief() },
      ENV,
      db,
    )

    expect(body.data.stage).toBe('generate.tables')
    expect(body.data.projectId).toBe(id)
    // No plan call: the brief is the plan.
    expect(client.stageOrder()).toEqual(['generate.tables'])
  })

  it('reports the budget in the fields the editor reads', async () => {
    const db = fakeD1()
    const client = happyProvider()

    const { body } = await post(client, '/api/v1/generate/stages', { prompt: PROMPT }, ENV, db)

    expect(body.data.budget).toMatchObject({
      spent: 1,
      maxProviderCalls: 14,
      reserved: expect.any(Number),
      remaining: expect.any(Number),
    })
  })

  it('refuses a prompt too short to derive a schema, with the code a client can act on', async () => {
    const db = fakeD1()
    const client = happyProvider()

    const { status, body } = await post(client, '/api/v1/generate/stages', { prompt: 'x' }, ENV, db)

    expect(status).toBe(400)
    expect(body.error.code).toBe('PROMPT_TOO_SHORT')
    expect(client.totalCalls()).toBe(0)
  })

  it('rejects a malformed body with INVALID_REQUEST rather than a TypeError', async () => {
    const db = fakeD1()
    const client = happyProvider()

    const { status, body } = await post(client, '/api/v1/generate/stages', { nope: 1 }, ENV, db)

    expect(status).toBe(400)
    expect(body.error.code).toBe('INVALID_REQUEST')
  })

  it('requires a database, naming it rather than throwing a TypeError', async () => {
    const client = happyProvider()

    const { status, body } = await post(client, '/api/v1/generate/stages', { prompt: PROMPT })

    expect(status).toBe(503)
    expect(body.error.code).toBe('DATABASE_UNAVAILABLE')
  })
})

describe('POST /projects/:id/generate/stages — the walk', () => {
  it('advances one stage per call and finishes with a project', async () => {
    const db = fakeD1()
    const client = happyProvider()
    const id = await seedProject(db)
    const path = `/api/v1/projects/${id}/generate/stages`

    const started = await post(client, '/api/v1/generate/stages', { prompt: PROMPT, projectId: id }, ENV, db)
    expect(started.body.data.stage).toBe('generate.plan')

    let body = started.body
    for (let guard = 0; guard < 20 && body.data.mode !== 'final'; guard += 1) {
      const reply = await post(client, path, {}, ENV, db)
      expect(reply.status).toBe(200)
      body = reply.body
    }

    expect(body.data.mode).toBe('final')
    expect(body.data.stage).toBe('generate.assemble')
    expect(body.data.project).toBeDefined()
    // The project on the wire is exactly what the editor's schema describes.
    expect(() => projectSchema.parse(body.data.project)).not.toThrow()
  })

  it('names the batch it is on while screens are being built', async () => {
    const db = fakeD1()
    const client = happyProvider()
    const id = await seedProject(db)
    const path = `/api/v1/projects/${id}/generate/stages`

    await post(client, '/api/v1/generate/stages', { prompt: PROMPT, projectId: id }, ENV, db)
    await post(client, path, {}, ENV, db) // tables
    const batch = await post(client, path, {}, ENV, db) // first batch

    expect(batch.body.data.stage).toBe('generate.screens')
    expect(batch.body.data.batch).toEqual({ index: 0, total: 2 })
  })

  it('returns 404 for a project that does not exist, before any run is created', async () => {
    const db = fakeD1()
    const client = happyProvider()

    const { status } = await post(client, '/api/v1/projects/p-nope/generate/stages', {}, ENV, db)

    expect(status).toBe(404)
    expect(client.totalCalls()).toBe(0)
  })

  it('answers GENERATION_NOT_STARTED when nothing is running for the project', async () => {
    const db = fakeD1()
    const client = happyProvider()
    const id = await seedProject(db)

    const { status, body } = await post(client, `/api/v1/projects/${id}/generate/stages`, {}, ENV, db)

    expect(status).toBe(400)
    expect(body.error.code).toBe('GENERATION_NOT_STARTED')
  })

  it('refuses a malformed batch with INVALID_REQUEST instead of ignoring it', async () => {
    const db = fakeD1()
    const client = happyProvider()
    const id = await seedProject(db)

    const { status, body } = await post(
      client,
      `/api/v1/projects/${id}/generate/stages`,
      { batch: 'dua' },
      ENV,
      db,
    )

    expect(status).toBe(400)
    expect(body.error.code).toBe('INVALID_REQUEST')
  })
})

describe('a failed stage is an error, never a 200', () => {
  it('maps a provider timeout to 504 LLM_TIMEOUT', async () => {
    const db = fakeD1()
    const client = new FakePipelineProvider({
      'generate.plan': timeoutScript,
    })

    const { status, body } = await post(client, '/api/v1/generate/stages', { prompt: PROMPT }, ENV, db)

    expect(status).toBe(504)
    expect(body.data).toBeNull()
    expect(body.error.code).toBe('LLM_TIMEOUT')
    // The call happened, whatever it produced — the client must not be told otherwise.
    expect(body.error.details.charged).toBe(true)
  })

  it('maps an off-contract answer to 422, because the request was fine', async () => {
    const db = fakeD1()
    const client = new FakePipelineProvider({
      'generate.plan': () => completion(JSON.stringify({ name: 'x' })),
    })

    const { status, body } = await post(client, '/api/v1/generate/stages', { prompt: PROMPT }, ENV, db)

    expect(status).toBe(422)
    expect(body.error.code).toBe('GENERATION_OUTPUT_INVALID')
  })

  it('maps a batch/manifest mismatch to 500, because the server is at fault', async () => {
    const db = fakeD1()
    const id = await seedProject(db)
    const client = new FakePipelineProvider({
      'generate.plan': () => completion(planJson()),
      'generate.tables': () => completion(tablesJson()),
      // A batch of two is addressed but the model answers one — the mismatch this test is for.
      'generate.screens': () => completion(batchJson(1)),
    })

    await post(client, '/api/v1/generate/stages', { prompt: PROMPT, projectId: id }, ENV, db)
    await post(client, `/api/v1/projects/${id}/generate/stages`, {}, ENV, db)
    const { status, body } = await post(client, `/api/v1/projects/${id}/generate/stages`, {}, ENV, db)

    expect(status).toBe(500)
    expect(body.error.code).toBe('PIPELINE_BATCH_MISMATCH')
  })

  it('refuses a silent retry with 409 and a priced refusal', async () => {
    const db = fakeD1()
    const id = await seedProject(db)
    const client = new FakePipelineProvider({
      'generate.plan': timeoutScript,
    })
    const path = `/api/v1/projects/${id}/generate/stages`

    await post(client, '/api/v1/generate/stages', { prompt: PROMPT, projectId: id }, ENV, db).catch(() => undefined)
    const { status, body } = await post(client, path, {}, ENV, db)

    expect(status).toBe(409)
    expect(body.error.code).toBe('PIPELINE_STAGE_FAILED')
    expect(body.error.details.retryable).toBe(true)
  })
})

describe('the feature flag', () => {
  it('refuses the start endpoint with generation disabled', async () => {
    const db = fakeD1()
    const client = happyProvider()

    const { status, body } = await post(client, '/api/v1/generate/stages', { prompt: PROMPT }, {
      ...ENV,
      FEATURE_GENERATE_ENABLED: 'false',
      DB: db,
    })

    expect(status).toBe(503)
    expect(body.error.code).toBe('FEATURE_DISABLED')
    // Refused before any provider call: a disabled deployment must not spend quota.
    expect(client.totalCalls()).toBe(0)
  })

  it('refuses the staged advance endpoint with generation disabled', async () => {
    const db = fakeD1()
    const client = happyProvider()
    const id = await seedProject(db)

    const { status, body } = await post(client, `/api/v1/projects/${id}/generate/stages`, {}, {
      ...ENV,
      FEATURE_GENERATE_ENABLED: 'false',
      DB: db,
    })

    /**
     * The suffix matcher is the thing under test: `/projects/p-1/generate/stages` ends in
     * `stages`, not `generate`, and a gate that matched on `/generate` alone would leave this
     * endpoint enabled in a disabled deployment.
     */
    expect(status).toBe(503)
    expect(body.error.code).toBe('FEATURE_DISABLED')
    expect(client.totalCalls()).toBe(0)
  })

  it('serves the status endpoint even with generation disabled, because it spends nothing', async () => {
    const db = fakeD1()
    const client = happyProvider()
    const id = await seedProject(db)

    const { status, body } = await get(client, `/api/v1/projects/${id}/generate`, {
      ...ENV,
      FEATURE_GENERATE_ENABLED: 'false',
      DB: db,
    })

    expect(status).toBe(200)
    expect(body.error).toBeNull()
    expect(client.totalCalls()).toBe(0)
  })

  it('still requires the shared token when one is configured', async () => {
    const db = fakeD1()
    const client = happyProvider()

    const { status, body } = await post(client, '/api/v1/generate/stages', { prompt: PROMPT }, {
      ...ENV,
      RAKIT_SHARED_TOKEN: 'rahasia',
      DB: db,
    })

    expect(status).toBe(401)
    expect(body.error.code).toBe('UNAUTHORIZED')
  })
})

describe('GET /projects/:id/generate — the status read', () => {
  it('reports a null run for a project that never generated', async () => {
    const db = fakeD1()
    const client = happyProvider()
    const id = await seedProject(db)

    const { status, body } = await get(client, `/api/v1/projects/${id}/generate`, ENV, db)

    expect(status).toBe(200)
    expect(body.data.generation).toBeNull()
    expect(body.data.projectId).toBe(id)
  })

  it('returns 404 for a project that does not exist', async () => {
    const db = fakeD1()
    const client = happyProvider()

    const { status } = await get(client, '/api/v1/projects/p-nope/generate', ENV, db)

    expect(status).toBe(404)
  })

  it('lists the generation stages in pipeline order once work has happened', async () => {
    const db = fakeD1()
    const client = happyProvider()
    const id = await seedProject(db)

    await post(client, '/api/v1/generate/stages', { prompt: PROMPT, projectId: id }, ENV, db)

    const { body } = await get(client, `/api/v1/projects/${id}/generate`, ENV, db)
    expect(body.data.generation.stages.map((stage: { stage: string }) => stage.stage)).toEqual([
      'generate.plan',
      'generate.tables',
      'generate.screens',
      'generate.assemble',
    ])
  })

  it('reports a failed stage as data, not as an HTTP error', async () => {
    const db = fakeD1()
    const id = await seedProject(db)
    const client = new FakePipelineProvider({ 'generate.plan': timeoutScript })

    await post(client, '/api/v1/generate/stages', { prompt: PROMPT, projectId: id }, ENV, db)

    const { status, body } = await get(client, `/api/v1/projects/${id}/generate`, ENV, db)

    // "How is my run doing" was answered; the failure is the answer, not a transport error.
    expect(status).toBe(200)
    const plan = body.data.generation.stages.find(
      (stage: { stage: string }) => stage.stage === 'generate.plan',
    )
    expect(plan.status).toBe('failed')
    expect(plan.errorCode).toBe('LLM_TIMEOUT')
  })

  it('makes no provider call of its own', async () => {
    const db = fakeD1()
    const client = happyProvider()
    const id = await seedProject(db)

    await get(client, `/api/v1/projects/${id}/generate`, ENV, db)

    expect(client.totalCalls()).toBe(0)
  })
})

describe('the deadline', () => {
  it('is clamped by the pipeline ceiling and never lengthened by configuration', () => {
    // A deployment configured for the old 150 s single-call deadline must not get it back.
    expect(generationDeadlineMs(150_000)).toBe(PIPELINE_HARD_DEADLINE_MS)
    // A shorter configuration is honoured.
    expect(generationDeadlineMs(5_000)).toBe(5_000)
  })
})
