import { describe, expect, it } from 'vitest'
import { projectSchema } from '@rakit/schema'
import { createApp } from './app'
import { fakeD1 } from './testing/fake-d1'
import {
  clientBrief,
  clientProject,
  clientReturning,
  validProjectJson,
} from './testing/fixtures'
import type { Env } from './config'

/**
 * The interview must survive a revision, and survive the round trip through D1.
 *
 * `generation.test.ts` proves the preservation at the service boundary and
 * `repositories/projects.test.ts` proves the query; neither proves the *composed* path a user
 * actually takes — store the interview, revise the tree, store the result, reload. That seam is
 * where the data was being lost, because `assembleProject` builds a fresh candidate from the
 * model's envelope, which carries neither the transcript nor the brief.
 *
 * These go through the real HTTP handlers rather than calling the services, so the request
 * schemas and `toApiError` are in the path too: a field the route schema strips would look
 * perfectly preserved to a service-level test and be gone in production.
 */

const ENV: Env = { LLM_KITA_API_KEY: 'test-key', FEATURE_GENERATE_ENABLED: 'true' }

const IDEA = 'sistem kasir untuk warung kecil'

/** A transcript as the editor stores it: an answered round plus the round still on screen. */
const transcript = (overrides: Record<string, unknown> = {}) => ({
  idea: IDEA,
  turns: [
    { question: 'Siapa yang memakai sistem ini setiap hari?', answer: 'Pemilik warung' },
    { question: 'Data apa yang dicatat setiap transaksi?', answer: 'terserah' },
  ],
  questions: ['Berapa cabang yang akan dikelola?'],
  understood: 'kasir warung untuk pemilik sendiri',
  revisions: 1,
  /**
   * Present on the fixture because the schema defaults it, so every read carries it.
   *
   * It is not decoration: this is the field that makes a reload remember a call that was paid
   * for and produced nothing. A round trip that dropped it would restore the transcript with a
   * budget that had grown back, which is the defect it exists to prevent — see the dedicated
   * case below.
   */
  failedCalls: 0,
  ...overrides,
})

/**
 * A saved project carrying both halves of the interview.
 *
 * The 32 kB body limit is not decorative — it is the reason the transcript schema is bounded —
 * so the fixture includes it and the write is expected to succeed well inside it.
 */
const storedProject = (overrides: Record<string, unknown> = {}) =>
  clientProject({ id: 'p-keep', brief: clientBrief(), interview: transcript(), ...overrides })

const setup = (client = clientReturning(validProjectJson())) => {
  const db = fakeD1()
  const app = createApp(client)
  const env: Env = { ...ENV, DB: db }

  const call = (method: string, path: string, body?: unknown) =>
    app.fetch(
      new Request(`http://localhost${path}`, {
        method,
        ...(body === undefined
          ? {}
          : { headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) }),
      }),
      env,
    )

  return { db, env, call, client }
}

/**
 * `app.fetch` is typed as returning `Response | Promise<Response>` (Hono allows a synchronous
 * handler), so the helper is typed to match and awaited rather than narrowed to `Promise`.
 */
type Call = (method: string, path: string, body?: unknown) => Response | Promise<Response>

const readProject = async (call: Call) => {
  const response = await call('GET', '/api/v1/projects/p-keep')
  expect(response.status).toBe(200)
  const body = (await response.json()) as any
  return body.data.project as Record<string, any>
}

describe('interview persistence across a revision', () => {
  it('keeps the transcript and the brief after a revise, and both reload from D1', async () => {
    const { call } = setup()

    // 1. The editor saves the interview as it stands.
    const write = await call('PUT', '/api/v1/projects/p-keep', storedProject())
    expect(write.status).toBe(200)

    // 2. A revision replaces the tree. The project body it sends is the stored one, which is
    //    exactly what the editor sends — including the interview.
    const revise = await call('POST', '/api/v1/revise', {
      project: await readProject(call),
      instruction: 'tambah kolom alergi',
    })
    expect(revise.status).toBe(200)
    const revised = ((await revise.json()) as any).data.project as Record<string, any>

    /**
     * The revision's *own* response must already carry both. A test that only checked the
     * reload would pass on a stale row even if `reviseProject` had dropped the interview and
     * the client never saved the response.
     */
    expect(revised.interview).toBeDefined()
    expect(revised.interview.turns).toHaveLength(2)
    expect(revised.brief).toBeDefined()

    // 3. The editor stores the revised project, then reloads from scratch.
    expect((await call('PUT', '/api/v1/projects/p-keep', revised)).status).toBe(200)
    const reloaded = await readProject(call)

    expect(reloaded.interview).toEqual(transcript())
    expect(reloaded.brief).toEqual(clientBrief())
    // The tree really did change — otherwise this would prove nothing about preservation.
    expect(reloaded.tables).toEqual(revised.tables)
  })

  it('keeps the pending question round, which is what the panel renders on reload', async () => {
    const { call } = setup()
    await call('PUT', '/api/v1/projects/p-keep', storedProject())

    const revise = await call('POST', '/api/v1/revise', {
      project: await readProject(call),
      instruction: 'tambah kolom alergi',
    })
    const revised = ((await revise.json()) as any).data.project
    await call('PUT', '/api/v1/projects/p-keep', revised)

    const reloaded = await readProject(call)
    // The unanswered round cost a provider call to produce; losing it would spend it twice.
    expect(reloaded.interview.questions).toEqual(['Berapa cabang yang akan dikelola?'])
    expect(reloaded.interview.understood).toBe('kasir warung untuk pemilik sendiri')
  })

  /**
   * The one budget input that cannot be recomputed, so the round trip must preserve it.
   *
   * `spent` is derivable from the turns; a failed call leaves no turn behind, so the only record
   * that it happened is this counter. Drop it in either direction — the store not writing it, the
   * API not accepting it, the read not returning it — and a reload hands the user back a budget
   * for a call the provider already charged. The revise path is the sharp edge: it rebuilds the
   * project row from the client's copy, so a field it forgets to carry is a field erased.
   */
  it('keeps failed calls across a revise and a reload', async () => {
    const { call } = setup()
    await call('PUT', '/api/v1/projects/p-keep', storedProject({ interview: transcript({ failedCalls: 2 }) }))

    const revise = await call('POST', '/api/v1/revise', {
      project: await readProject(call),
      instruction: 'tambah kolom alergi',
    })
    expect(revise.status).toBe(200)
    const revised = ((await revise.json()) as any).data.project

    expect(revised.interview.failedCalls).toBe(2)

    await call('PUT', '/api/v1/projects/p-keep', revised)
    const reloaded = await readProject(call)
    expect(reloaded.interview.failedCalls).toBe(2)
  })

  it('keeps the revision counter, so the budget is not reset by editing the tree', async () => {
    const { call } = setup()
    await call('PUT', '/api/v1/projects/p-keep', storedProject({ interview: transcript({ revisions: 3 }) }))

    const revise = await call('POST', '/api/v1/revise', {
      project: await readProject(call),
      instruction: 'tambah kolom alergi',
    })
    const revised = ((await revise.json()) as any).data.project
    await call('PUT', '/api/v1/projects/p-keep', revised)

    const reloaded = await readProject(call)
    /**
     * `revisions` prices the next revision call. A reset would hand back budget the user already
     * spent, which is a billing bug before it is a UI bug.
     */
    expect(reloaded.interview.revisions).toBe(3)
  })

  it('refuses a malformed stored transcript rather than writing it', async () => {
    const { call } = setup()
    const response = await call(
      'PUT',
      '/api/v1/projects/p-keep',
      // Over the `maxTurns` bound: the transcript schema is what keeps the document small, so a
      // client cannot use it to smuggle an oversized body past the contract.
      storedProject({
        interview: transcript({
          turns: Array.from({ length: 6 }, () => ({ question: 'Q?', answer: 'A' })),
        }),
      }),
    )

    expect(response.status).toBe(400)
    const body = (await response.json()) as any
    expect(body.error.code).toBe('INVALID_REQUEST')
  })

  it('treats a project with no interview as valid on reload', async () => {
    const { call } = setup()
    // Every row written before the interview existed looks like this.
    await call('PUT', '/api/v1/projects/p-keep', clientProject({ id: 'p-keep' }))

    const reloaded = await readProject(call)
    expect(reloaded.interview).toBeUndefined()
    expect(projectSchema.safeParse(reloaded).success).toBe(true)
  })
})

describe('interview persistence — the revise request is what carries it', () => {
  /**
   * The negative half of the preservation claim, and the one that makes the tests above mean
   * something: if the client omits the interview, the revision must *not* invent one. Otherwise
   * the preservation could be coming from somewhere other than the incoming project.
   */
  it('does not resurrect an interview the incoming project does not carry', async () => {
    const { call } = setup()

    const revise = await call('POST', '/api/v1/revise', {
      project: clientProject({ id: 'p-keep' }),
      instruction: 'tambah kolom alergi',
    })
    expect(revise.status).toBe(200)
    const revised = ((await revise.json()) as any).data.project

    expect(revised.interview).toBeUndefined()
    expect(revised.brief).toBeUndefined()
  })

  it('keeps the transcript out of the provider message', async () => {
    const { call, client } = setup()

    await call('POST', '/api/v1/revise', {
      project: storedProject(),
      instruction: 'tambah kolom alergi',
    })

    /**
     * A revision edits the tree; the transcript is `/interview`'s input and every answer in it is
     * already reflected in that tree. Sending it would spend the user's tokens re-reading their
     * own conversation, and would let them smuggle instructions in through an answer.
     */
    const sent = (client as any).calls[0]?.messages[0]?.content ?? ''
    expect(sent).toContain('tambah kolom alergi')
    expect(sent).toContain('Kasir Klinik Sehat')
    expect(sent).not.toContain('Berapa cabang yang akan dikelola?')
    expect(sent).not.toContain('kasir warung untuk pemilik sendiri')
  })
})
