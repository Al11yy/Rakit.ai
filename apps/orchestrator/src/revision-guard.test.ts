import { describe, expect, it } from 'vitest'
import { interviewTranscriptSchema, projectSchema } from '@rakit/schema'
import { createApp } from './app'
import { createProject, getProject, currentRevision } from './repositories/projects'
import { getActiveRun } from './repositories/pipeline'
import { fakeD1, type FakeD1 } from './testing/fake-d1'
import { clientProject } from './testing/fixtures'
import { FakePipelineProvider, completion } from './testing/fake-pipeline-provider'
import type { Env } from './config'

/**
 * Tahap C: the revision and generation guards on `PUT /projects/:id`, and the `PATCH` interview
 * endpoint that writes one field.
 *
 * The runner's behaviour is pinned elsewhere. What these tests are about is the HTTP contract
 * the guards expose: that a stale `baseRevision` is a 409, that a content change during a run is
 * a 409, that a PATCH touches only `interview`, and that the pipeline's own writes — which do not
 * go through this route — are unaffected.
 */

const ENV: Env = { LLM_KITA_API_KEY: 'test-key', FEATURE_GENERATE_ENABLED: 'true' }

/**
 * A valid stored transcript, in the shape `interviewTranscriptSchema` actually describes:
 * `{ idea, turns: [{ question, answer }], … }` — not the in-memory editor shape.
 */
const transcript = interviewTranscriptSchema.parse({
  idea: 'sistem kasir untuk warung kecil',
  turns: [{ question: 'Siapa pengguna utamanya?', answer: 'Penjaga warung.' }],
  questions: ['Apa yang paling sering dicatat?'],
  failedCalls: 0,
  projectId: 'p-c',
})

async function seed(db: FakeD1, id = 'p-c'): Promise<string> {
  await createProject(db, projectSchema.parse(clientProject({ id })))
  return id
}

function withDb(): { app: ReturnType<typeof createApp>; db: FakeD1 } {
  const db = fakeD1()
  return { app: createApp(new FakePipelineProvider({})), db }
}

async function call(
  app: ReturnType<typeof createApp>,
  method: string,
  path: string,
  body: unknown,
  env: Env = ENV,
  db?: FakeD1,
): Promise<{ status: number; body: any }> {
  const response = await app.fetch(
    new Request(`http://localhost${path}`, {
      method,
      headers: { 'content-type': 'application/json' },
      body: body === undefined ? undefined : JSON.stringify(body),
    }),
    { ...env, ...(db === undefined ? {} : { DB: db }) },
  )
  return { status: response.status, body: await response.json() }
}

describe('PUT /projects/:id — the revision guard', () => {
  it('refuses a stale baseRevision with 409 STALE_PROJECT and reports the current revision', async () => {
    const { app, db } = withDb()
    const id = await seed(db)

    // The client loads the project at revision 1, then a second tab saves (revision -> 2).
    await call(
      app,
      'PUT',
      `/api/v1/projects/${id}`,
      { ...clientProject({ id, name: 'Tab Dua' }), baseRevision: 1 },
      ENV,
      db,
    )

    // The first tab writes with its stale revision 1 against a row now at 2.
    const { status, body } = await call(
      app,
      'PUT',
      `/api/v1/projects/${id}`,
      { ...clientProject({ id, name: 'Tab Satu' }), baseRevision: 1 },
      ENV,
      db,
    )

    expect(status).toBe(409)
    expect(body.data).toBeNull()
    expect(body.error.code).toBe('PROJECT_STALE')
    expect(body.error.details.currentRevision).toBe(2)
    expect(body.error.details.baseRevision).toBe(1)
    // The stale write did not land: the row still holds the second tab's name.
    expect((await getProject(db, id)).name).toBe('Tab Dua')
  })

  it('accepts a write whose baseRevision matches', async () => {
    const { app, db } = withDb()
    const id = await seed(db)

    const { body: first } = await call(app, 'PUT', `/api/v1/projects/${id}`, { ...clientProject({ id }), baseRevision: 1 }, ENV, db)

    const { status, body } = await call(
      app,
      'PUT',
      `/api/v1/projects/${id}`,
      { ...clientProject({ id, name: 'Baru' }), baseRevision: first.data.project.revision },
      ENV,
      db,
    )

    expect(status).toBe(200)
    expect(body.data.project.name).toBe('Baru')
    // Two guarded writes, two bumps: 1 -> 2 -> 3.
    expect(await currentRevision(db, id)).toBe(3)
    // The response carries the new revision, so the client can chain its next guarded write.
    expect(body.data.project.revision).toBe(3)
  })

  it('behaves exactly as before when no baseRevision is sent', async () => {
    const { app, db } = withDb()
    const id = await seed(db)

    const { status } = await call(app, 'PUT', `/api/v1/projects/${id}`, clientProject({ id, name: 'Tanpa Guard' }), ENV, db)

    expect(status).toBe(200)
    expect((await getProject(db, id)).name).toBe('Tanpa Guard')
  })

  it('refuses a baseRevision for a row that does not exist, rather than creating it', async () => {
    const { app, db } = withDb()

    const { status, body } = await call(
      app,
      'PUT',
      '/api/v1/projects/p-nope',
      { ...clientProject({ id: 'p-nope' }), baseRevision: 1 },
      ENV,
      db,
    )

    expect(status).toBe(409)
    expect(body.error.code).toBe('PROJECT_STALE')
    expect(body.error.details.currentRevision).toBeNull()
  })

  it('refuses a malformed baseRevision rather than treating it as absent', async () => {
    const { app, db } = withDb()
    const id = await seed(db)

    const { status, body } = await call(
      app,
      'PUT',
      `/api/v1/projects/${id}`,
      { ...clientProject({ id }), baseRevision: 'dua' },
      ENV,
      db,
    )

    expect(status).toBe(400)
    expect(body.error.code).toBe('INVALID_REQUEST')
  })

  it('ignores a client-supplied revision and keeps its own counter', async () => {
    const { app, db } = withDb()
    const id = await seed(db)

    // A client that smuggles `revision: 99` into the document must not be believed: the counter
    // is the column's, and the write bumps the column's to 2 regardless.
    const { body } = await call(
      app,
      'PUT',
      `/api/v1/projects/${id}`,
      { ...clientProject({ id, revision: 99 }), baseRevision: 1 },
      ENV,
      db,
    )

    expect(body.data.project.revision).toBe(2)
    expect(await currentRevision(db, id)).toBe(2)
  })
})

describe('PUT /projects/:id — the generation guard', () => {
  it('refuses a tables/screens change while a generation run is active', async () => {
    const { app, db } = withDb()
    const id = await seed(db)

    // Start a generation run and leave it running.
    await call(
      app,
      'POST',
      '/api/v1/generate/stages',
      { prompt: 'sistem kasir untuk warung kecil dengan stok dan laporan harian', projectId: id },
      ENV,
      db,
    )
    expect(await getActiveRun(db, id, 'generation')).toBeDefined()

    const project = clientProject({ id, name: 'Diubah' })
    const { status, body } = await call(
      app,
      'PUT',
      `/api/v1/projects/${id}`,
      // Add a screen — a content change.
      { ...project, screens: [{ id: 's-new', name: 'Baru', blocks: [] }] },
      ENV,
      db,
    )

    expect(status).toBe(409)
    expect(body.error.code).toBe('GENERATION_IN_PROGRESS')
    expect(body.error.details.runStatus).toBe('running')
  })

  it('allows a non-content change during a run (e.g. renaming)', async () => {
    const { app, db } = withDb()
    const id = await seed(db)

    await call(
      app,
      'POST',
      '/api/v1/generate/stages',
      { prompt: 'sistem kasir untuk warung kecil dengan stok dan laporan harian', projectId: id },
      ENV,
      db,
    )

    const { status, body } = await call(
      app,
      'PUT',
      `/api/v1/projects/${id}`,
      { ...clientProject({ id, name: 'Nama Baru' }), baseRevision: 1 },
      ENV,
      db,
    )

    expect(status).toBe(200)
    expect(body.data.project.name).toBe('Nama Baru')
  })

  it('allows a content change when no run is active', async () => {
    const { app, db } = withDb()
    const id = await seed(db)
    // No generation started — no run exists.

    const { status } = await call(
      app,
      'PUT',
      `/api/v1/projects/${id}`,
      { ...clientProject({ id, name: 'Diubah', screens: [{ id: 's-new', name: 'Baru', blocks: [] }] }) },
      ENV,
      db,
    )

    expect(status).toBe(200)
  })

  it('guards a content change even when the client sends no baseRevision', async () => {
    const { app, db } = withDb()
    const id = await seed(db)

    await call(
      app,
      'POST',
      '/api/v1/generate/stages',
      { prompt: 'sistem kasir untuk warung kecil dengan stok dan laporan harian', projectId: id },
      ENV,
      db,
    )

    /**
     * The generation guard is **not** gated on `baseRevision`, unlike the revision guard: it
     * protects the server's own output, and the client that omits a revision is the one most
     * likely to clobber it. Refusing here is the point of the stage, not a compatibility break.
     */
    const { status, body } = await call(
      app,
      'PUT',
      `/api/v1/projects/${id}`,
      { ...clientProject({ id, screens: [{ id: 's-new', name: 'Baru', blocks: [] }] }) },
      ENV,
      db,
    )

    expect(status).toBe(409)
    expect(body.error.code).toBe('GENERATION_IN_PROGRESS')
  })
})

describe('PATCH /projects/:id/interview — one field', () => {
  it('writes the interview and leaves tables, screens, brief and status untouched', async () => {
    const { app, db } = withDb()
    const id = await seed(db)

    // Establish a project with content the PATCH must not erase.
    await call(
      app,
      'PUT',
      `/api/v1/projects/${id}`,
      {
        ...clientProject({ id }),
        tables: [{ name: 'transaksi', rows: 0, columns: [{ name: 'id', type: 'TEXT' }] }],
        screens: [{ id: 's-1', name: 'Dasbor', blocks: [] }],
      },
      ENV,
      db,
    )
    const before = await getProject(db, id)

    const { status, body } = await call(app, 'PATCH', `/api/v1/projects/${id}/interview`, transcript, ENV, db)

    expect(status).toBe(200)
    const stored = await getProject(db, id)
    // The interview arrived.
    expect(stored.interview).toBeDefined()
    expect(stored.interview?.turns).toHaveLength(1)
    // Nothing else moved.
    expect(stored.tables).toEqual(before.tables)
    expect(stored.screens).toEqual(before.screens)
    expect(stored.brief).toEqual(before.brief)
    expect(stored.status).toBe(before.status)
    expect(stored.name).toBe(before.name)
    // The response itself carries the same invariants.
    expect(body.data.project.tables).toEqual(before.tables)
  })

  it('refuses a stale baseRevision with the same 409 a guarded PUT would', async () => {
    const { app, db } = withDb()
    const id = await seed(db)

    // A second tab writes first, bumping the revision past what the first tab holds.
    await call(app, 'PUT', `/api/v1/projects/${id}`, { ...clientProject({ id }), baseRevision: 1 }, ENV, db)

    const { status, body } = await call(
      app,
      'PATCH',
      `/api/v1/projects/${id}/interview`,
      { ...transcript, baseRevision: 1 },
      ENV,
      db,
    )

    expect(status).toBe(409)
    expect(body.error.code).toBe('PROJECT_STALE')
  })

  it('returns 404 for a project that does not exist', async () => {
    const { app, db } = withDb()

    const { status, body } = await call(app, 'PATCH', '/api/v1/projects/p-nope/interview', transcript, ENV, db)

    expect(status).toBe(404)
    expect(body.error.code).toBe('NOT_FOUND')
  })

  it('refuses a body that is not a transcript', async () => {
    const { app, db } = withDb()
    const id = await seed(db)

    const { status, body } = await call(app, 'PATCH', `/api/v1/projects/${id}/interview`, { nope: 1 }, ENV, db)

    expect(status).toBe(400)
    expect(body.error.code).toBe('INVALID_REQUEST')
  })

  it('accepts a PATCH with no baseRevision, and asserts the revision it read', async () => {
    const { app, db } = withDb()
    const id = await seed(db)

    const { status, body } = await call(app, 'PATCH', `/api/v1/projects/${id}/interview`, transcript, ENV, db)

    expect(status).toBe(200)
    expect(body.data.project.revision).toBe(2)
    expect((await getProject(db, id)).interview).toBeDefined()
  })

  it('refuses a baseRevision older than the row, even though it writes one field', async () => {
    const { app, db } = withDb()
    const id = await seed(db)

    await call(app, 'PUT', `/api/v1/projects/${id}`, { ...clientProject({ id }), baseRevision: 1 }, ENV, db)

    const { status, body } = await call(
      app,
      'PATCH',
      `/api/v1/projects/${id}/interview`,
      { ...transcript, baseRevision: 1 },
      ENV,
      db,
    )

    expect(status).toBe(409)
    expect(body.error.code).toBe('PROJECT_STALE')
    expect((await getProject(db, id)).interview).toBeUndefined()
  })
})

describe('the pipeline is not blocked by the user guards', () => {
  it('writes its generation result even while a generation run is active', async () => {
    const db = fakeD1()
    const provider = new FakePipelineProvider({
      'generate.plan': () =>
        completion(
          JSON.stringify({
            name: 'Kasir Warung',
            summary: 'Aplikasi kasir untuk warung kecil.',
            actors: [{ name: 'Kasir', description: 'Penjaga warung', canDo: ['catat transaksi'] }],
            userFlow: ['a', 'b'],
            entities: [{ name: 'Transaksi', description: 's', fields: [{ name: 'total', description: 'd' }] }],
            screens: [{ name: 'Dasbor', purpose: 'Ringkasan' }],
          }),
        ),
      'generate.tables': () =>
        completion(
          JSON.stringify({ name: 'Kasir Warung', slug: 'kasir-warung', tables: [] }),
        ),
      'generate.screens': (request) => {
        const count = (request.system.match(/^\d+\. id=/gm) ?? []).length
        return completion(
          JSON.stringify({ items: Array.from({ length: count }, () => ({ blocks: [{ id: 'b', kind: 'navbar', title: 'Nav', body: 'a' }] })) }),
        )
      },
    })
    const app = createApp(provider)
    const id = await seed(db)

    // Start the run — it is now "running".
    await call(
      app,
      'POST',
      '/api/v1/generate/stages',
      { prompt: 'sistem kasir untuk warung kecil dengan stok dan laporan harian', projectId: id },
      ENV,
      db,
    )

    // The runner's own assemble writes through `upsertProject` directly, not through the route.
    // Simulate that by writing through the repository, which is what the runner does.
    const { upsertProject } = await import('./repositories/projects')
    const stored = await getProject(db, id)
    await upsertProject(db, { ...stored, screens: [{ id: 's-gen', name: 'Generated', blocks: [] }] })

    const after = await getProject(db, id)
    expect(after.screens.map((s) => s.id)).toContain('s-gen')
    // The run is still active — the pipeline write was not blocked by the user guard.
    expect(await getActiveRun(db, id, 'generation')).toBeDefined()
  })
})

/* ---------------------------------------------------------------------------------------
 * The revision on the reads.
 *
 * A guard the client cannot satisfy is worse than no guard: the editor fills its store from
 * `GET /projects` and stamps every later write with what it read there. If the list omitted the
 * counter, every autosave would be unguarded — silently, because an absent `baseRevision` is
 * legal. The single-project read always included it; these pin that the list does too.
 * ------------------------------------------------------------------------------------- */

describe('the revision is on every read the editor stamps writes from', () => {
  it('includes revision on each project in the list', async () => {
    const { app, db } = withDb()
    await seed(db, 'p-1')
    await seed(db, 'p-2')

    const response = await app.fetch(new Request('http://localhost/api/v1/projects'), {
      ...ENV,
      DB: db,
    })
    const payload = (await response.json()) as { data: Array<{ id: string; revision?: number }> }

    expect(payload.data).toHaveLength(2)
    for (const row of payload.data) {
      expect(row.revision).toBe(1)
    }
  })

  it('advances the listed revision after a write, so a reload is not stale by one', async () => {
    const { app, db } = withDb()
    const id = await seed(db, 'p-1')

    const read = await app.fetch(new Request(`http://localhost/api/v1/projects/${id}`), {
      ...ENV,
      DB: db,
    })
    const held = ((await read.json()) as { data: { project: { revision: number } } }).data.project
      .revision

    const put = await call(
      app,
      'PUT',
      `/api/v1/projects/${id}`,
      { ...clientProject({ id }), baseRevision: held },
      ENV,
      db,
    )
    expect(put.status).toBe(200)

    const list = await app.fetch(new Request('http://localhost/api/v1/projects'), {
      ...ENV,
      DB: db,
    })
    const listed = ((await list.json()) as { data: Array<{ revision: number }> }).data[0]

    // The write moved the counter, and the list reads the column rather than the document.
    expect(listed!.revision).toBe(held + 1)
  })
})

/* ---------------------------------------------------------------------------------------
 * Two clients, one row.
 *
 * The scenario the guard exists for, end to end over HTTP: both tabs hold the same revision,
 * the first to write moves the row on, and the second is refused rather than overwriting. This
 * is asserted at the route because that is where the two halves meet — the client's asserted
 * counter and the `WHERE revision = ?` in the statement.
 * ------------------------------------------------------------------------------------- */

describe('two tabs editing one project', () => {
  it('lets the first write through and refuses the second', async () => {
    const { app, db } = withDb()
    const id = await seed(db, 'p-tabs')

    // Both tabs read the same row, so both hold revision 1.
    const tabA = { ...clientProject({ id }), baseRevision: 1 }
    const tabB = { ...clientProject({ id }), baseRevision: 1 }

    const first = await call(app, 'PUT', `/api/v1/projects/${id}`, tabA, ENV, db)
    expect(first.status).toBe(200)

    const second = await call(app, 'PUT', `/api/v1/projects/${id}`, tabB, ENV, db)
    expect(second.status).toBe(409)
    expect(second.body.error?.code).toBe('PROJECT_STALE')
    // The refusal reports what the row actually is, so a client can reconcile.
    expect(second.body.error?.details?.currentRevision).toBe(2)
  })

  it('leaves the stored document as the winner wrote it', async () => {
    const { app, db } = withDb()
    const id = await seed(db, 'p-tabs')

    await call(
      app,
      'PUT',
      `/api/v1/projects/${id}`,
      { ...clientProject({ id, name: 'Nama dari Tab A' }), baseRevision: 1 },
      ENV,
      db,
    )
    await call(
      app,
      'PUT',
      `/api/v1/projects/${id}`,
      { ...clientProject({ id, name: 'Nama dari Tab B' }), baseRevision: 1 },
      ENV,
      db,
    )

    const stored = await getProject(db, id)
    // The refused write must not have landed in any part of the document.
    expect(stored?.name).toBe('Nama dari Tab A')
  })
})

/* ---------------------------------------------------------------------------------------
 * The brief rides on the PATCH.
 *
 * The transcript and the brief are produced by the same finalisation. Sending the brief with a
 * `PUT` would drag the whole document — the `screens` the caller last saw — back over a
 * generation that landed meanwhile, which is exactly the loss this endpoint prevents. So the
 * brief is the second field the PATCH owns, and the field it still must *not* touch is `screens`.
 * ------------------------------------------------------------------------------------- */

describe('PATCH /projects/:id/interview — the brief it owns', () => {
  const validBrief = {
    prd: {
      summary: 'kasir warung',
      actors: [{ name: 'Pemilik', description: 'pemilik warung' }],
      userFlow: ['buka aplikasi', 'catat transaksi'],
      features: [],
      entities: [],
    },
  }

  it('stores a brief sent with the transcript, and leaves screens alone', async () => {
    const { app, db } = withDb()
    const id = await seed(db, 'p-b')

    const { status, body } = await call(
      app,
      'PATCH',
      `/api/v1/projects/${id}/interview`,
      { ...transcript, brief: validBrief, baseRevision: 1 },
      ENV,
      db,
    )

    expect(status).toBe(200)
    expect(body.data.project.brief.prd.summary).toBe('kasir warung')

    const stored = await getProject(db, id)
    // The brief landed *and* the document the caller never sent is intact.
    expect(stored?.brief?.prd.summary).toBe('kasir warung')
    expect(stored?.screens).toEqual(projectSchema.parse(clientProject({ id })).screens)
  })

  /**
   * Absent means "leave alone", the same as every other unowned field. A transcript saved before
   * any brief existed must not erase a brief a later stage wrote.
   */
  it('keeps an existing brief when the PATCH carries none', async () => {
    const { app, db } = withDb()
    const id = await seed(db, 'p-b')

    await call(
      app,
      'PATCH',
      `/api/v1/projects/${id}/interview`,
      { ...transcript, brief: validBrief, baseRevision: 1 },
      ENV,
      db,
    )
    const { status } = await call(
      app,
      'PATCH',
      `/api/v1/projects/${id}/interview`,
      { ...transcript, baseRevision: 2 },
      ENV,
      db,
    )

    expect(status).toBe(200)
    expect((await getProject(db, id))?.brief?.prd.summary).toBe('kasir warung')
  })

  it('refuses a malformed brief rather than storing it', async () => {
    const { app, db } = withDb()
    const id = await seed(db, 'p-b')

    const { status } = await call(
      app,
      'PATCH',
      `/api/v1/projects/${id}/interview`,
      { ...transcript, brief: { prd: { summary: 'tanpa aktor' } }, baseRevision: 1 },
      ENV,
      db,
    )

    expect(status).toBe(400)
    expect((await getProject(db, id))?.brief).toBeUndefined()
  })
})
