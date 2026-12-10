import { describe, expect, it } from 'vitest'
import { createApp } from '../app'
import { createProject } from '../repositories/projects'
import {
  claimStep,
  failStep,
  getOrCreateActiveRun,
  saveStepArtifact,
} from '../repositories/pipeline'
import { fakeD1 } from '../testing/fake-d1'
import { clientReturning, clientProject, validProjectJson } from '../testing/fixtures'
import { projectSchema } from '@rakit/schema'
import type { Env } from '../config'

/**
 * `GET /api/v1/projects/:id/pipeline`, through the real handler chain.
 *
 * The point of these tests is the route's *contract*: the envelope, the status codes, and the
 * two positions in the middleware stack that matter — below the token check and above the
 * generation gate.
 */

const ENV: Env = { LLM_KITA_API_KEY: 'test-key', FEATURE_GENERATE_ENABLED: 'true' }

const NOW = new Date('2026-12-03T00:00:00.000Z')

/**
 * Seed a stored project through the real repository function.
 *
 * `clientProject` rather than `validProjectJson`: the latter is a JSON *string* of the model's
 * answer, which has no `id`/`status`/`updatedAt`. `createProject` takes a `ParsedProject`, so the
 * client-facing shape is the one that fits — and going through the repository means these tests
 * would notice if the stored projection changed.
 */
async function seedProject(db: ReturnType<typeof fakeD1>, id = 'p-1'): Promise<string> {
  const project = await createProject(
    db,
    projectSchema.parse({ ...clientProject(), id, slug: id }),
  )
  return project.id
}

/**
 * `await` rather than `.then()`: Hono's `fetch` is typed `Response | Promise<Response>`, so
 * chaining on the result is a type error even though it works at runtime for the async case.
 */
async function get(
  path: string,
  env: Env,
): Promise<{ status: number; body: any }> {
  const response = await createApp(clientReturning(validProjectJson())).fetch(
    new Request(`http://localhost${path}`),
    env,
  )
  return { status: response.status, body: await response.json() }
}

describe('GET /projects/:id/pipeline — the shape', () => {
  it('reports a project that never ran, with a null active run', async () => {
    const db = fakeD1()
    const id = await seedProject(db)

    const { status, body } = await get(`/api/v1/projects/${id}/pipeline`, { ...ENV, DB: db })

    expect(status).toBe(200)
    expect(body.error).toBeNull()
    expect(body.data.active).toBeNull()
    expect(body.data.history).toEqual([])
  })

  it('returns 404 for a project that does not exist', async () => {
    /**
     * Not an empty pipeline. A route that answered "no runs" for any guessed id would be a probe
     * for which project ids exist, and the client could not tell "nothing generated yet" from
     * "wrong id".
     */
    const db = fakeD1()
    const { status, body } = await get('/api/v1/projects/p-nope/pipeline', { ...ENV, DB: db })

    expect(status).toBe(404)
    expect(body.data).toBeNull()
  })

  it('lists the stages in pipeline order after work has happened', async () => {
    const db = fakeD1()
    const id = await seedProject(db)
    await getOrCreateActiveRun(db, {
      id: 'r-1', projectId: id, kind: 'interview', promptVersion: 'v1', budgetCap: 14,
    })

    await claimStep(db, { runId: 'r-1', stage: 'interview.assemble', inputHash: 'h1', promptVersion: 'v1', owner: 'req-a', now: NOW })
    await saveStepArtifact(db, { runId: 'r-1', stage: 'interview.assemble', owner: 'req-a', artifact: {}, now: NOW })

    const { body } = await get(`/api/v1/projects/${id}/pipeline`, { ...ENV, DB: db })
    expect(body.data.active.stages.map((s: { stage: string }) => s.stage)).toEqual([
      'interview.questions',
      'interview.prd-core',
      'interview.prd-supplement',
      'interview.diagram',
      'interview.assemble',
    ])
  })

  /**
   * The budget and the pending denominator after the same partial run.
   *
   * Both figures moved when the diagram became a listed stage: the run now reserves for three
   * paid stages (not two), and four stages are pending (not three). Asserted through the route,
   * not only through `pipelineStatus`, because a serialising layer that dropped `reserved` or
   * recomputed the count would be invisible to the unit test.
   */
  it('reports the budget and pending count that match the five-stage run', async () => {
    const db = fakeD1()
    const id = await seedProject(db)
    await getOrCreateActiveRun(db, {
      id: 'r-1', projectId: id, kind: 'interview', promptVersion: 'v1', budgetCap: 14,
    })

    await claimStep(db, { runId: 'r-1', stage: 'interview.assemble', inputHash: 'h1', promptVersion: 'v1', owner: 'req-a', now: NOW })
    await saveStepArtifact(db, { runId: 'r-1', stage: 'interview.assemble', owner: 'req-a', artifact: {}, now: NOW })

    const { body } = await get(`/api/v1/projects/${id}/pipeline`, { ...ENV, DB: db })
    expect(body.data.active.budget).toEqual({ used: 0, reserved: 3, cap: 14, remaining: 14 })
    expect(body.data.active.counts.pending).toBe(4)
  })

  it('narrows to one kind, and reports both when asked for neither', async () => {
    const db = fakeD1()
    const id = await seedProject(db)
    await getOrCreateActiveRun(db, { id: 'r-i', projectId: id, kind: 'interview', promptVersion: 'v1', budgetCap: 14 })
    await getOrCreateActiveRun(db, { id: 'r-g', projectId: id, kind: 'generation', promptVersion: 'v1', budgetCap: 14 })

    const both = await get(`/api/v1/projects/${id}/pipeline`, { ...ENV, DB: db })
    expect(both.body.data.interview.runId).toBe('r-i')
    expect(both.body.data.generation.runId).toBe('r-g')

    const only = await get(`/api/v1/projects/${id}/pipeline?kind=generation`, { ...ENV, DB: db })
    expect(only.body.data.generation.runId).toBe('r-g')
    expect(only.body.data.interview).toBeNull()
  })

  it('rejects an unknown kind with 400 INVALID_REQUEST', async () => {
    const db = fakeD1()
    const id = await seedProject(db)

    const { status, body } = await get(`/api/v1/projects/${id}/pipeline?kind=nonsense`, { ...ENV, DB: db })
    expect(status).toBe(400)
    expect(body.error.code).toBe('INVALID_REQUEST')
  })

  it('caps an absurd history limit instead of failing', async () => {
    const db = fakeD1()
    const id = await seedProject(db)

    const { status } = await get(`/api/v1/projects/${id}/pipeline?history=100000`, { ...ENV, DB: db })
    expect(status).toBe(200)
  })
})

describe('GET /projects/:id/pipeline — the middleware position', () => {
  /**
   * Above the generation gate on purpose. A deployment with generation off must still be able to
   * report what an already-paid-for run produced; hiding it would strand the user's money.
   */
  it('answers with generation disabled, because it spends nothing', async () => {
    const db = fakeD1()
    const id = await seedProject(db)

    const { status, body } = await get(`/api/v1/projects/${id}/pipeline`, {
      LLM_KITA_API_KEY: 'test-key',
      FEATURE_GENERATE_ENABLED: 'false',
      DB: db,
    })

    expect(status).toBe(200)
    expect(body.error).toBeNull()
  })

  /**
   * Below the token check, though: being free does not make a project's pipeline public.
   */
  it('still requires the shared token when one is configured', async () => {
    const db = fakeD1()
    const id = await seedProject(db)

    const { status, body } = await get(`/api/v1/projects/${id}/pipeline`, {
      LLM_KITA_API_KEY: 'test-key',
      FEATURE_GENERATE_ENABLED: 'true',
      RAKIT_SHARED_TOKEN: 'rahasia',
      DB: db,
    })

    expect(status).toBe(401)
    expect(body.error.code).toBe('UNAUTHORIZED')
  })

  it('answers without a provider key at all, because it never calls one', async () => {
    const db = fakeD1()
    const id = await seedProject(db)

    const client = clientReturning(validProjectJson())
    const response = await createApp(client).fetch(
      new Request(`http://localhost/api/v1/projects/${id}/pipeline`),
      { DB: db } as Env,
    )

    expect(response.status).toBe(200)
    expect(client.calls).toHaveLength(0)
  })
})

describe('GET /projects/:id/pipeline — failure sits in the row, not in the response', () => {
  it('reports a failed stage as data, not as an HTTP error', async () => {
    /**
     * A pipeline whose third stage failed is a *successful* status read: the question "how is my
     * run doing" was answered. Turning it into a 5xx would make the client retry a query that is
     * working, and would hide the failure's own code behind the transport status.
     */
    const db = fakeD1()
    const id = await seedProject(db)
    await getOrCreateActiveRun(db, { id: 'r-1', projectId: id, kind: 'interview', promptVersion: 'v1', budgetCap: 14 })
    await claimStep(db, { runId: 'r-1', stage: 'interview.prd-core', inputHash: 'h', promptVersion: 'v1', owner: 'req-a', now: NOW })
    await failStep(db, { runId: 'r-1', stage: 'interview.prd-core', owner: 'req-a', errorCode: 'LLM_UNAVAILABLE' })

    const { status, body } = await get(`/api/v1/projects/${id}/pipeline`, { ...ENV, DB: db })

    expect(status).toBe(200)
    const core = body.data.active.stages.find((s: { stage: string }) => s.stage === 'interview.prd-core')
    expect(core.status).toBe('failed')
    expect(core.errorCode).toBe('LLM_UNAVAILABLE')
  })
})