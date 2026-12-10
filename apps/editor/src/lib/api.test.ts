import { beforeEach, describe, expect, it, vi } from 'vitest'
import {
  ApiError,
  NetworkError,
  advanceInterviewStage,
  deleteProject,
  fetchPipelineStatus,
  interviewTurn,
  patchInterview,
  upsertProject,
} from './api'
import { INTERVIEW_LIMITS } from './contract'

/**
 * Only `deleteProject` is exercised here, and only because its success path is the unusual one:
 * every other call in this module answers with a JSON envelope, so `request`'s parsing is
 * covered implicitly by the store tests. A delete answers `204 No Content`, and reading a body
 * that is not there is exactly the kind of thing that passes review and fails in production —
 * so the contract is pinned here against a stubbed `fetch` rather than a real server.
 */

const fetchMock = vi.fn()

beforeEach(() => {
  fetchMock.mockReset()
  vi.stubGlobal('fetch', fetchMock)
})

const jsonResponse = (status: number, body: unknown) =>
  new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } })

describe('deleteProject', () => {
  it('resolves on 204 without trying to read a body', async () => {
    // A real 204 has no content at all; `new Response(null, { status: 204 })` reproduces that,
    // and it is the case `response.json()` throws on.
    fetchMock.mockResolvedValue(new Response(null, { status: 204 }))

    await expect(deleteProject('p-klinik')).resolves.toBeUndefined()
  })

  it('sends DELETE to the project\'s own URL, with the id escaped', async () => {
    fetchMock.mockResolvedValue(new Response(null, { status: 204 }))

    await deleteProject('p/a b')

    const [url, init] = fetchMock.mock.calls[0] as [string, RequestInit]
    expect(url.endsWith('/api/v1/projects/p%2Fa%20b')).toBe(true)
    expect(init.method).toBe('DELETE')
    // A bodyless DELETE must not claim a JSON body — the orchestrator checks that pairing.
    expect(init.body).toBeUndefined()
  })

  it('raises the server\'s own code and message when the delete is rejected', async () => {
    // A body can only be read once, so each call needs its own `Response`; `mockResolvedValue`
    // with one instance would hand the second read a consumed body.
    fetchMock.mockImplementation(async () =>
      jsonResponse(401, {
        data: null,
        error: { code: 'UNAUTHORIZED', message: 'Token tidak valid.', details: undefined },
      }),
    )

    await expect(deleteProject('p-klinik')).rejects.toBeInstanceOf(ApiError)
    await expect(deleteProject('p-klinik')).rejects.toMatchObject({
      code: 'UNAUTHORIZED',
      message: 'Token tidak valid.',
      status: 401,
    })
  })

  it('describes an unreachable server as a network failure, not a rejected delete', async () => {
    fetchMock.mockRejectedValue(new TypeError('Failed to fetch'))

    await expect(deleteProject('p-klinik')).rejects.toBeInstanceOf(NetworkError)
  })
})

/**
 * The interview transport is exercised here rather than through the store because its job is
 * narrowing a payload the *model* shaped: a list of questions, or a brief. The store trusts
 * whatever this returns, so the filters live in one place with one set of tests.
 */
describe('interviewTurn', () => {
  const usage = { inputTokens: 1, outputTokens: 2, durationMs: 3 }
  /**
   * Read from the contract, not written out as a literal.
   *
   * The budget is one number for the whole session and it moved from 6 to 14 when the
   * finalisation became three separate paid stages. A literal here would have kept passing after
   * the move while asserting a ceiling the server no longer has — the fixture would have been the
   * wrong answer, presented as a passing test.
   */
  const budget = { spent: 1, remaining: INTERVIEW_LIMITS.maxProviderCalls - 1, maxProviderCalls: INTERVIEW_LIMITS.maxProviderCalls }
  const projectId = 'p-session'
  const turnBody = { idea: 'sistem kasir untuk warung', turns: [], finalize: false }

  const ok = (data: unknown) => jsonResponse(200, { data, error: null })

  it('returns a questions round with its budget', async () => {
    fetchMock.mockResolvedValue(
      ok({ mode: 'questions', questions: ['Siapa?', 'Apa?'], projectId, usage, budget }),
    )

    const result = await interviewTurn(turnBody)

    expect(result.mode).toBe('questions')
    if (result.mode !== 'questions') throw new Error('unreachable')
    expect(result.questions).toEqual(['Siapa?', 'Apa?'])
    expect(result.budget).toEqual(budget)
    expect(result.projectId).toBe(projectId)
  })

  it('posts to the interview endpoint with the body it was given', async () => {
    fetchMock.mockResolvedValue(
      ok({ mode: 'questions', questions: ['Q?'], projectId, usage, budget }),
    )

    await interviewTurn({ ...turnBody, revisions: 2 })

    const [url, init] = fetchMock.mock.calls[0] as [string, RequestInit]
    expect(url).toContain('/api/v1/interview')
    expect(init.method).toBe('POST')
    expect(JSON.parse(init.body as string)).toEqual({ ...turnBody, revisions: 2 })
  })

  it('drops non-string questions rather than rendering undefined', async () => {
    fetchMock.mockResolvedValue(
      ok({ mode: 'questions', questions: ['Siapa?', 42, null, { a: 1 }, 'Apa?'], projectId, usage, budget }),
    )

    const result = await interviewTurn(turnBody)

    if (result.mode !== 'questions') throw new Error('unreachable')
    expect(result.questions).toEqual(['Siapa?', 'Apa?'])
  })

  it('drops a question that is only whitespace', async () => {
    fetchMock.mockResolvedValue(
      ok({ mode: 'questions', questions: ['   ', 'Siapa?'], projectId, usage, budget }),
    )

    const result = await interviewTurn(turnBody)

    if (result.mode !== 'questions') throw new Error('unreachable')
    expect(result.questions).toEqual(['Siapa?'])
  })

  /** The cap is the server's, but a model that ignores it must not make the UI over-promise. */
  it('slices the list to the round cap', async () => {
    const many = Array.from({ length: INTERVIEW_LIMITS.maxQuestionsPerRound + 3 }, (_, i) => `Q${i}`)
    fetchMock.mockResolvedValue(
      ok({ mode: 'questions', questions: many, projectId, usage, budget }),
    )

    const result = await interviewTurn(turnBody)

    if (result.mode !== 'questions') throw new Error('unreachable')
    expect(result.questions).toHaveLength(INTERVIEW_LIMITS.maxQuestionsPerRound)
  })

  it('rejects an empty question list rather than showing a blank round', async () => {
    fetchMock.mockResolvedValue(
      ok({ mode: 'questions', questions: [], projectId, usage, budget }),
    )

    await expect(interviewTurn(turnBody)).rejects.toMatchObject({ code: 'UNRENDERABLE_PAYLOAD' })
  })

  it('rejects a list whose every entry was filtered out', async () => {
    fetchMock.mockResolvedValue(
      ok({ mode: 'questions', questions: [null, 7, ''], projectId, usage, budget }),
    )

    await expect(interviewTurn(turnBody)).rejects.toMatchObject({ code: 'UNRENDERABLE_PAYLOAD' })
  })

  it('validates the returned PRD before it reaches state', async () => {
    fetchMock.mockResolvedValue(
      ok({ mode: 'final', prd: { summary: 'terlalu tipis' }, mermaid: 'flowchart TD', usage, budget }),
    )

    await expect(interviewTurn(turnBody)).rejects.toMatchObject({ code: 'UNRENDERABLE_PAYLOAD' })
  })

  it('accepts a final answer with no diagram, and reports the absence', async () => {
    /**
     * The PRD is valid *apart from* the diagram, so a refusal here would be attributable to the
     * empty `mermaid` alone. This case used to reject as `UNRENDERABLE_PAYLOAD`, which threw away
     * a brief the provider had already been paid for over an optional section. The server now
     * drops the diagram server-side, and this side matches: the PRD is returned and `mermaid` is
     * `undefined`, which is what `PrdPanel` renders as "diagram tidak dihasilkan".
     *
     * An empty string is folded to `undefined` on purpose — the panel branches on presence, and a
     * whitespace-only diagram would otherwise open an empty Mermaid box.
     */
    const valid = {
      summary: 'Ringkasan sistem kasir untuk warung kecil.',
      actors: [{ name: 'Kasir', description: 'Penjaga', canDo: [] }],
      userFlow: ['Buka kasir', 'Catat penjualan'],
      entities: [],
      businessRules: [],
      screens: [],
      outOfScope: [],
      assumptions: [],
    }
    fetchMock.mockResolvedValue(ok({ mode: 'final', prd: valid, mermaid: '', usage, budget }))

    const result = await interviewTurn(turnBody)
    if (result.mode !== 'final') throw new Error('expected a final result')
    expect(result.mermaid).toBeUndefined()
    expect(result.prd.prd.summary).toBe(valid.summary)
  })

  /**
   * The happy path for `mode: 'final'` — which the suite above deliberately did not cover until
   * a real one failed. `asBrief` validates `{ prd, mermaid }` as a pair, and a version that
   * passed the bare PRD failed `interviewBriefSchema` on *every* final turn while the refusal
   * tests here stayed green: the bug lived exactly in the gap this test closes.
   */
  it('returns a final brief when the PRD and diagram are both valid', async () => {
    // `userFlow` needs >= 2 steps: a one-step "flow" is not a flow, so the schema refuses it.
    const valid = {
      summary: 'Ringkasan sistem kasir untuk warung kecil.',
      actors: [{ name: 'Kasir', description: 'Penjaga', canDo: [] }],
      userFlow: ['Buka kasir', 'Catat penjualan'],
      entities: [],
      businessRules: [],
      screens: [],
      outOfScope: [],
      assumptions: [],
    }
    fetchMock.mockResolvedValue(
      ok({ mode: 'final', prd: valid, mermaid: 'flowchart TD\nA[Kasir] --> B[Kasir]', usage, budget }),
    )

    const result = await interviewTurn(turnBody)

    expect(result.mode).toBe('final')
    if (result.mode !== 'final') throw new Error('unreachable')
    expect(result.prd.prd.actors).toEqual([{ name: 'Kasir', description: 'Penjaga', canDo: [] }])
    expect(result.mermaid).toContain('flowchart TD')
    expect(result.budget).toEqual(budget)
  })

  it('rejects an unknown mode instead of guessing', async () => {
    fetchMock.mockResolvedValue(ok({ mode: 'something-else', usage, budget }))

    await expect(interviewTurn(turnBody)).rejects.toMatchObject({ code: 'UNRENDERABLE_PAYLOAD' })
  })

  /**
   * A refusal is an `ApiError`, like `generateProject`'s, so the store has one failure branch.
   * The difference is the budget: a refusal still spent a call, and the store needs the number
   * to know whether the next action is affordable.
   */
  it('turns a refusal into LLM_REFUSED carrying the budget', async () => {
    fetchMock.mockResolvedValue(
      jsonResponse(200, {
        data: { refusal: { reason: 'Tidak bisa membantu itu.' }, usage, budget },
        error: null,
      }),
    )

    const error = await interviewTurn(turnBody).catch((e: unknown) => e)

    expect(error).toBeInstanceOf(ApiError)
    expect((error as InstanceType<typeof ApiError>).code).toBe('LLM_REFUSED')
    expect((error as InstanceType<typeof ApiError>).message).toBe('Tidak bisa membantu itu.')
    expect((error as InstanceType<typeof ApiError>).details).toEqual({ budget })
  })

  it('surfaces a server error envelope as an ApiError with the server code', async () => {
    fetchMock.mockResolvedValue(
      jsonResponse(429, {
        data: null,
        error: { code: 'INTERVIEW_BUDGET_EXHAUSTED', message: 'Kuota habis.' },
      }),
    )

    await expect(interviewTurn(turnBody)).rejects.toMatchObject({
      code: 'INTERVIEW_BUDGET_EXHAUSTED',
      status: 429,
    })
  })

  it('forwards an abort rather than reporting it as a network fault', async () => {
    const controller = new AbortController()
    fetchMock.mockRejectedValue(new DOMException('aborted', 'AbortError'))

    await expect(
      interviewTurn({ ...turnBody, signal: controller.signal }),
    ).rejects.toMatchObject({ name: 'AbortError' })
  })
})

/**
 * One finalisation stage per request.
 *
 * The store's loop is only as correct as what this function hands back, and the three fields that
 * decide the loop's behaviour are all read here: `outcome` (does it stop?), `stage` (what does it
 * name?), and `projectId` (does the next call address the same row?). A parser bug in any of them
 * presents as a loop that spends the budget without ever producing a brief, which is why they are
 * pinned against a stubbed `fetch` rather than inferred from the store's behaviour.
 */
describe('advanceInterviewStage', () => {
  const usage = { inputTokens: 1, outputTokens: 0, durationMs: 3 }
  const budget = {
    spent: 2,
    remaining: INTERVIEW_LIMITS.maxProviderCalls - 2,
    maxProviderCalls: INTERVIEW_LIMITS.maxProviderCalls,
  }
  const projectId = 'p-session'
  const ok = (data: unknown) => jsonResponse(200, { data, error: null })

  it('addresses the project by path and sends an empty body by default', async () => {
    fetchMock.mockResolvedValue(
      ok({ mode: 'stage', stage: 'interview.prd-core', outcome: 'ok', degraded: false, projectId, usage, budget }),
    )

    await advanceInterviewStage(projectId)

    const [url, init] = fetchMock.mock.calls[0] as [string, RequestInit]
    expect(url).toContain(`/api/v1/projects/${projectId}/interview/stages`)
    expect(init.method).toBe('POST')
    /**
     * No `retry` key at all, not `retry: false`. The server reads `retry === true` as the only
     * consent to re-attempt a failed stage, and sending the key with a false value would be a
     * consent the user did not give — harmless today, wrong the moment the server treats presence
     * rather than value as the signal.
     */
    expect(JSON.parse(init.body as string)).toEqual({})
  })

  it('sends `retry: true` only when the caller asks for it', async () => {
    fetchMock.mockResolvedValue(
      ok({ mode: 'stage', stage: 'interview.prd-core', outcome: 'ok', degraded: false, projectId, usage, budget }),
    )

    await advanceInterviewStage(projectId, { retry: true })

    const [, init] = fetchMock.mock.calls[0] as [string, RequestInit]
    expect(JSON.parse(init.body as string)).toEqual({ retry: true })
  })

  it('reads a stage answer as progress, keeping the stage name and the project', async () => {
    fetchMock.mockResolvedValue(
      ok({
        mode: 'stage',
        stage: 'interview.prd-supplement',
        outcome: 'cached',
        degraded: false,
        projectId,
        usage,
        budget,
      }),
    )

    const result = await advanceInterviewStage(projectId)

    if (result.mode !== 'stage') throw new Error('expected a stage result')
    expect(result.stage).toBe('interview.prd-supplement')
    expect(result.outcome).toBe('cached')
    expect(result.projectId).toBe(projectId)
    expect(result.budget).toEqual(budget)
  })

  /**
   * `stage: null` means the run had nothing left to do — the brief is already assembled, and the
   * client is catching up after a refresh. It must not be read as an unknown stage name, because
   * the loop would then have no way to know it was finished and would ask again.
   */
  it('reports `stage: null` as such rather than inventing a name', async () => {
    fetchMock.mockResolvedValue(
      ok({ mode: 'stage', stage: null, outcome: 'ok', degraded: false, projectId, usage, budget }),
    )

    const result = await advanceInterviewStage(projectId)

    if (result.mode !== 'stage') throw new Error('expected a stage result')
    expect(result.stage).toBeNull()
  })

  it('ignores a stage name this build does not recognise', async () => {
    fetchMock.mockResolvedValue(
      ok({ mode: 'stage', stage: 'interview.something-new', outcome: 'ok', degraded: false, projectId, usage, budget }),
    )

    const result = await advanceInterviewStage(projectId)

    if (result.mode !== 'stage') throw new Error('expected a stage result')
    // Reported as `null`, the same "nothing to name" value, rather than passed through as a
    // string the progress line would print verbatim.
    expect(result.stage).toBeNull()
  })

  it('carries `diagramSkipped` through, so the panel can say why the diagram is absent', async () => {
    fetchMock.mockResolvedValue(
      ok({
        mode: 'stage',
        stage: 'interview.diagram',
        outcome: 'failed',
        degraded: true,
        diagramSkipped: true,
        projectId,
        usage,
        budget,
      }),
    )

    const result = await advanceInterviewStage(projectId)

    if (result.mode !== 'stage') throw new Error('expected a stage result')
    expect(result.diagramSkipped).toBe(true)
    expect(result.outcome).toBe('failed')
  })

  /**
   * A failed stage arrives as an HTTP error, not as a 200 with `outcome: 'failed'`.
   *
   * The route converts it (`stageFailure`): 504 for a timeout, 422 for a malformed artifact. This
   * test exists because the client was written against the other shape at first — a 200 with a
   * failed outcome — and the assumption was wrong. Pinning the real shape here means a change to
   * either side shows up as a failure rather than as a loop that treats a dead stage as progress.
   */
  it('surfaces a failed stage as an ApiError carrying the priced details', async () => {
    fetchMock.mockResolvedValue(
      jsonResponse(504, {
        data: null,
        error: {
          code: 'LLM_TIMEOUT',
          message: 'Model tidak menjawab dalam batas waktu. Coba lagi tahap ini.',
          details: { stage: 'interview.prd-core', outcome: 'failed', charged: true, budget },
        },
      }),
    )

    await expect(advanceInterviewStage(projectId)).rejects.toMatchObject({
      code: 'LLM_TIMEOUT',
      status: 504,
    })
  })

  /**
   * The 409 a second attempt gets without consent.
   *
   * `PIPELINE_STAGE_FAILED` is how the runner says "this stage already failed, and only a user
   * who has seen the price may retry it". The store must not swallow it into a retry of its own,
   * or the pricing consent the design rests on would be a comment rather than a guarantee.
   */
  it('surfaces a refused retry as PIPELINE_STAGE_FAILED', async () => {
    fetchMock.mockResolvedValue(
      jsonResponse(409, {
        data: null,
        error: { code: 'PIPELINE_STAGE_FAILED', message: 'Tahap ini sudah gagal.' },
      }),
    )

    await expect(advanceInterviewStage(projectId)).rejects.toMatchObject({
      code: 'PIPELINE_STAGE_FAILED',
      status: 409,
    })
  })
})

describe('fetchPipelineStatus', () => {
  const ok = (data: unknown) => jsonResponse(200, { data, error: null })

  const run = (over: Record<string, unknown> = {}) => ({
    runId: 'r-1',
    projectId: 'p-session',
    kind: 'interview',
    status: 'running',
    budget: { used: 2, cap: 15, remaining: 13 },
    stages: [],
    counts: { done: 0, failed: 0, cancelled: 0, pending: 0, running: 0 },
    ...over,
  })

  const envelope = (over: Record<string, unknown> = {}) => ({
    active: run(),
    interview: run(),
    generation: null,
    history: [],
    ...over,
  })

  it('accepts every status the database allows for a run', async () => {
    /**
     * The four below are the CHECK constraint's own list in `0003_pipeline.sql`, minus the ones
     * covered elsewhere. A client that rejected any of them would break the panel for a run it
     * simply had not seen yet.
     */
    for (const status of ['running', 'paused', 'done', 'failed', 'superseded']) {
      fetchMock.mockResolvedValue(ok(envelope({ active: run({ status }) })))

      const parsed = await fetchPipelineStatus('p-session')

      expect(parsed.active?.status).toBe(status)
    }
  })

  it('rejects `cancelled` as a run status, because a run can never hold it', async () => {
    /**
     * This was accepted before, and the tolerance was the bug: `cancelRun` pauses the run and
     * cancels its *steps*, so `cancelled` is a stage status only. Accepting it here meant a
     * server that started reporting it would have its answer typed as something the client's own
     * interface says cannot exist — a silent contract drift that a looser parser hides.
     *
     * A stage may still be `cancelled`; that is asserted separately below.
     */
    fetchMock.mockResolvedValue(ok(envelope({ active: run({ status: 'cancelled' }) })))

    await expect(fetchPipelineStatus('p-session')).rejects.toBeInstanceOf(NetworkError)
  })

  it('keeps `cancelled` and `refused` available on a stage', async () => {
    // The counterpart to the test above: narrowing the run vocabulary must not narrow the stage
    // one, or a cancelled or refused stage would fail the whole status parse.
    fetchMock.mockResolvedValue(
      ok(
        envelope({
          active: run({
            stages: [
              { stage: 'interview.diagram', part: 0, status: 'cancelled', attempts: 1, hasArtifact: false },
              { stage: 'interview.prd-core', part: 0, status: 'refused', attempts: 1, hasArtifact: false },
            ],
          }),
        }),
      ),
    )

    const parsed = await fetchPipelineStatus('p-session')

    expect(parsed.active?.stages.map((stage) => stage.status)).toEqual(['cancelled', 'refused'])
  })

  it('reports no active run for a project that never reached the pipeline', async () => {
    // `null` is a real answer, not an error: the project exists and simply has no run.
    fetchMock.mockResolvedValue(ok(envelope({ active: null, interview: null })))

    const parsed = await fetchPipelineStatus('p-session')

    expect(parsed.active).toBeNull()
    expect(parsed.interview).toBeNull()
  })
})

/* ---------------------------------------------------------------------------------------
 * Optimistic concurrency, client side.
 *
 * The server's guard is only half the mechanism: it refuses a write whose `baseRevision` does
 * not match the row, but a client that never *sends* one is unguarded by construction. These
 * pin the sender's half — what goes on the wire, and from what field it is taken.
 * ------------------------------------------------------------------------------------- */

const ROW = (over: Record<string, unknown> = {}) => ({
  id: 'p-klinik',
  name: 'Klinik',
  slug: 'klinik',
  prompt: '',
  tables: [],
  screens: [],
  status: 'draft',
  updatedAt: 'baru saja',
  revision: 7,
  ...over,
})

describe('upsertProject sends baseRevision', () => {
  it('names the revision the server stamped, and strips it from the document', async () => {
    fetchMock.mockResolvedValue(jsonResponse(200, { data: { project: ROW() }, error: null }))

    await upsertProject(ROW() as never)

    const body = JSON.parse(fetchMock.mock.calls[0]![1].body as string)
    expect(body.baseRevision).toBe(7)
    /**
     * The document must not carry its own copy of the counter. The column is the authority and
     * `upsertProject` on the server strips the field anyway, but a second copy in the body is a
     * second value to disagree with the column, which is how off-by-one guards are born.
     */
    expect('revision' in body).toBe(false)
  })

  it('sends no baseRevision for a project this client built, rather than inventing one', async () => {
    fetchMock.mockResolvedValue(
      jsonResponse(200, { data: { project: ROW({ revision: 1 }) }, error: null }),
    )

    const { revision: _drop, ...unstamped } = ROW()
    await upsertProject(unstamped as never)

    const body = JSON.parse(fetchMock.mock.calls[0]![1].body as string)
    expect('baseRevision' in body).toBe(false)
  })
})

describe('patchInterview', () => {
  it('PATCHes the interview URL with the transcript and the held revision', async () => {
    fetchMock.mockResolvedValue(jsonResponse(200, { data: { project: ROW() }, error: null }))

    await patchInterview('p-klinik', { idea: 'kasir warung' }, 7)

    const [url, init] = fetchMock.mock.calls[0]!
    expect(init.method).toBe('PATCH')
    expect(url).toContain('/api/v1/projects/p-klinik/interview')
    const body = JSON.parse(init.body as string)
    expect(body.idea).toBe('kasir warung')
    expect(body.baseRevision).toBe(7)
  })

  /**
   * A transcript carried only the fields the interview owns. Sending `screens` here would make
   * the call a whole-document write with a merge-shaped name, and the guard would then be the
   * only thing standing between a stale tab and a generation — exactly the layering this call
   * exists to remove.
   */
  it('never sends the fields the PATCH is meant to leave alone', async () => {
    fetchMock.mockResolvedValue(jsonResponse(200, { data: { project: ROW() }, error: null }))

    await patchInterview('p-klinik', { idea: 'kasir' }, 7)

    const body = JSON.parse(fetchMock.mock.calls[0]![1].body as string)
    expect(body).not.toHaveProperty('screens')
    expect(body).not.toHaveProperty('tables')
    expect(body).not.toHaveProperty('status')
  })
})
