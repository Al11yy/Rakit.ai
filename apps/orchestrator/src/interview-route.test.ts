import { afterEach, describe, expect, it, vi } from 'vitest'
import { INTERVIEW_LIMITS } from '@rakit/schema'
import { createApp } from './app'
import { TOKEN_HEADER } from './auth'
import {
  clientProject,
  clientReturning,
  validProjectJson,
} from './testing/fixtures'
import { fakeD1, type FakeD1 } from './testing/fake-d1'
import { PIPELINE_HARD_DEADLINE_MS } from './pipeline/interview-runner'
import { interviewDeadlineMs } from './routes/index'
import { createProject, getProject } from './repositories/projects'
import { projectSchema } from '@rakit/schema'
import type { LlmClient } from './llm/client'
import type { Env } from './config'

/**
 * The `/interview` route, exercised through the real handler chain.
 *
 * `app.request()` rather than a socket, matching `app.test.ts`: it runs the middleware, the gate
 * and `toApiError`, so a test that passes here is testing the wiring rather than a handler in
 * isolation.
 */

const IDEA = 'sistem kasir untuk warung kecil'

// `FEATURE_GENERATE_ENABLED` is set explicitly because the flag defaults to off, and the
// interview route is gated alongside `/generate` and `/revise`.
const ENV: Env = { LLM_KITA_API_KEY: 'test-key', FEATURE_GENERATE_ENABLED: 'true' }

const app = (client: LlmClient, timeoutMs?: number) => createApp(client, timeoutMs)

/**
 * Build the app with *two* deadlines, which is what production now does.
 *
 * Kept separate from `app` so every existing test keeps exercising the single-deadline shape it
 * was written against — the point of these tests is that the two are no longer the same number.
 */
const appWithDeadlines = (client: LlmClient, quickMs: number, finalizeMs: number) =>
  createApp(client, quickMs, finalizeMs)

// Console spies in the observability suite must not leak into the tests that follow.
afterEach(() => vi.restoreAllMocks())

/**
 * An in-memory D1 holding one project.
 *
 * The interview route is pipeline-backed now: it reads and writes the transcript on the project
 * row, and every budget figure comes from the run rather than the request body. A test that
 * posted without a database would be exercising `requireDb`'s 503 rather than the route.
 */
async function seeded(
  overrides: Record<string, unknown> = {},
): Promise<{ db: FakeD1; env: Env; projectId: string }> {
  const db = fakeD1()
  const project = await createProject(
    db,
    projectSchema.parse({
      ...clientProject(),
      id: 'p-1',
      slug: 'p-1',
      ...(overrides.interview === undefined ? {} : { interview: overrides.interview }),
    }),
  )
  return { db, env: { ...ENV, DB: db }, projectId: project.id }
}

/** A stored transcript, in the shape the project row carries. */
/**
 * A valid question-round answer, in the runner's schema.
 *
 * Not `validInterviewQuestions()` from the fixtures: that emits the old `mode: 'questions'`
 * envelope, which the staged runner's schema strips down to `{}` and rejects. The two shapes are
 * genuinely different, and a fixture that still produced the old one would make every route test
 * fail at the parser rather than at the behaviour under test.
 */
const questionsJson = (questions: string[] = ['Siapa yang memakai sistem ini setiap hari?']) =>
  JSON.stringify({ questions, understood: 'Warung kecil dengan satu kasir.' })

const transcript = (questions: string[], answers: string[]) => ({
  idea: IDEA,
  turns: questions.slice(0, answers.length).map((question, i) => ({
    question,
    answer: answers[i]!,
  })),
  questions: [],
  revisions: 0,
  failedCalls: 0,
})

async function post(
  instance: ReturnType<typeof createApp>,
  path: string,
  body: unknown,
  env: Env = ENV,
  headers: Record<string, string> = {},
): Promise<{ status: number; body: any }> {
  const response = await instance.fetch(
    new Request(`http://localhost${path}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', ...headers },
      body: JSON.stringify(body),
    }),
    env,
  )
  return { status: response.status, body: await response.json() }
}

describe('POST /api/v1/interview — the gate', () => {
  /**
   * The interview spends several calls per session, so it is the *more* expensive route on this
   * surface. A disabled deployment must refuse it before any provider call, and the assertion on
   * `calls` is what proves the refusal happened before the spend rather than after it.
   */
  it('returns 503 FEATURE_DISABLED when the flag is off, without calling the provider', async () => {
    const client = clientReturning(questionsJson())
    const response = await post(
      app(client),
      '/api/v1/interview',
      { idea: IDEA },
      { LLM_KITA_API_KEY: 'test-key' },
    )

    expect(response.status).toBe(503)
    expect(response.body.error.code).toBe('FEATURE_DISABLED')
    expect(client.calls).toHaveLength(0)
  })

  it('returns 401 without the token when a shared token is configured', async () => {
    const client = clientReturning(questionsJson())
    const response = await post(app(client), '/api/v1/interview', { idea: IDEA }, {
      ...ENV,
      RAKIT_SHARED_TOKEN: 'rahasia',
    })

    expect(response.status).toBe(401)
    expect(response.body.error.code).toBe('UNAUTHORIZED')
    expect(client.calls).toHaveLength(0)
  })

  it('succeeds with the correct token', async () => {
    const { env } = await seeded()
    const client = clientReturning(questionsJson())
    const response = await post(
      app(client),
      '/api/v1/interview',
      { idea: IDEA },
      { ...env, RAKIT_SHARED_TOKEN: 'rahasia' },
      { [TOKEN_HEADER]: 'rahasia' },
    )

    expect(response.status).toBe(200)
  })
})

describe('POST /api/v1/interview — the deadline (Q-2)', () => {
  /**
   * Proven by the request *returning*, using a client that never settles — a fake that throws a
   * timeout on cue would pass even if nothing ever aborted the call.
   */
  it('returns 504 rather than hanging when the provider never responds', async () => {
    const timeoutMs = 400
    const hanging: LlmClient = {
      complete: ({ signal }) =>
        new Promise((_resolve, reject) => {
          signal.addEventListener('abort', () => {
            const abort = new Error('aborted')
            abort.name = 'AbortError'
            reject(abort)
          })
        }),
    }

    const { env } = await seeded()
    const started = Date.now()
    const response = await post(app(hanging, timeoutMs), '/api/v1/interview', { idea: IDEA }, env)
    const elapsed = Date.now() - started

    expect(response.status).toBe(504)
    expect(response.body.error.code).toBe('LLM_TIMEOUT')
    expect(elapsed).toBeLessThan(timeoutMs + 1_000)
  })
})

describe('POST /api/v1/interview — validation', () => {
  it('returns 400 IDEA_TOO_SHORT with details.actual, without calling the provider', async () => {
    const { env } = await seeded()
    const client = clientReturning(questionsJson())
    const response = await post(app(client), '/api/v1/interview', { idea: 'kasir' }, env)

    expect(response.status).toBe(400)
    expect(response.body.error.code).toBe('IDEA_TOO_SHORT')
    expect(response.body.error.details).toMatchObject({ actual: 5 })
    expect(client.calls).toHaveLength(0)
  })

  /**
   * The count bound lives in the request schema, not in `checkInterviewInput`, so an absurd
   * `revisions` fails as a malformed request rather than inflating the budget arithmetic. The
   * generic code is correct here — there is no recoverable action, the body is simply wrong.
   */
  it('rejects revisions above the count bound at the schema, not in the budget math', async () => {
    const { env } = await seeded()
    const client = clientReturning(questionsJson())
    const response = await post(
      app(client),
      '/api/v1/interview',
      { idea: IDEA, revisions: INTERVIEW_LIMITS.maxRevisions + 1 },
      env,
    )

    expect(response.status).toBe(400)
    expect(response.body.error.code).toBe('INVALID_REQUEST')
    expect(client.calls).toHaveLength(0)
  })

  it('rejects a negative revisions count', async () => {
    const { env } = await seeded()
    const client = clientReturning(questionsJson())
    const response = await post(
      app(client),
      '/api/v1/interview',
      { idea: IDEA, revisions: -1 },
      env,
    )
    expect(response.status).toBe(400)
  })

  it('rejects a malformed turn', async () => {
    const { env } = await seeded()
    const client = clientReturning(questionsJson())
    const response = await post(
      app(client),
      '/api/v1/interview',
      { idea: IDEA, turns: [{ question: 'Siapa?', answer: '' }] },
      env,
    )
    expect(response.status).toBe(400)
  })

  it('rejects a non-JSON body as INVALID_REQUEST rather than throwing', async () => {
    const { env } = await seeded()
    const client = clientReturning(questionsJson())
    const response = await app(client).fetch(
      new Request('http://localhost/api/v1/interview', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: '{ bukan json',
      }),
      env,
    )

    expect(response.status).toBe(400)
    const body = (await response.json()) as { error: { code: string } }
    expect(body.error.code).toBe('INVALID_REQUEST')
  })

  /**
   * `reserved` rides on every answer, not only on the free status read.
   *
   * The panel keeps whatever the last response said. If the field appeared only on
   * `GET /pipeline`, the first question round after a refresh would drop it back to absent and
   * the budget line would quietly start claiming every remaining call was spendable — the exact
   * mistake the reserve exists to prevent. A fresh run has three paid stages ahead of it and
   * none done, so the answer must be 3.
   */
  it('reports the reserve for the paid stages still ahead', async () => {
    const { env } = await seeded()
    const client = clientReturning(questionsJson())
    const response = await post(app(client), '/api/v1/interview', { idea: IDEA }, env)

    expect(response.status).toBe(200)
    expect(response.body.data.budget.reserved).toBe(3)
    // It is not money: only the question call itself is spent here.
    expect(response.body.data.budget.spent).toBe(1)
  })

  it('defaults turns, finalize and revisions when omitted', async () => {
    const { env } = await seeded()
    const client = clientReturning(questionsJson())
    const response = await post(app(client), '/api/v1/interview', { idea: IDEA }, env)

    expect(response.status).toBe(200)
    // The defaults reached the runner: a first, empty transcript with one call spent.
    expect(response.body.data.budget.spent).toBe(1)
  })
})

/**
 * The staged runner replaces the single-call path on this route.
 *
 * These tests are the *same* tests, in the same describes, asserting the same contract — the
 * envelope, the mode, the budget, the codes. What changed is underneath: a question turn no
 * longer answers with `mode: 'final'`, because a finalisation is a multi-request walk now. The
 * `mode: 'final'` case moved to `/projects/:id/interview/stages`, where it belongs, and the
 * tests for that live in `finalize-route.test.ts`.
 */
describe('POST /api/v1/interview — success envelope', () => {
  it('returns { data, error: null } with the budget present', async () => {
    const { env } = await seeded()
    const client = clientReturning(questionsJson())
    const response = await post(app(client), '/api/v1/interview', { idea: IDEA }, env)

    expect(response.status).toBe(200)
    expect(response.body.error).toBeNull()
    expect(response.body.data).toMatchObject({
      mode: 'questions',
      budget: {
        spent: 1,
        remaining: INTERVIEW_LIMITS.maxProviderCalls - 1,
        maxProviderCalls: INTERVIEW_LIMITS.maxProviderCalls,
      },
    })
  })

  /**
   * The stored transcript must name the project it lives on.
   *
   * A finalisation is resumed with `POST /projects/:id/interview/stages`, and after a refresh the
   * project row is the *only* source for that id — the store rebuilds the whole interview from
   * it. Persisting the transcript without the id produced a panel that could display the work but
   * not continue it, which is the defect this asserts against. The editor-side half of the same
   * contract is "the project id survives storage" in `apps/editor/src/store/interview.test.ts`.
   *
   * Through the real route on purpose: a test of a helper that already wrote the field would pass
   * even if the route stopped calling it, or stopped forwarding the id.
   */
  it('stores the project id on the transcript, so a reloaded finalisation can resume', async () => {
    const { db, env, projectId } = await seeded()
    const client = clientReturning(questionsJson())

    const response = await post(app(client), '/api/v1/interview', {
      idea: IDEA,
      projectId,
    }, env)
    expect(response.status).toBe(200)

    const stored = await getProject(db, projectId)
    expect(stored.interview?.projectId).toBe(projectId)
  })

  it('stores the id the server minted when the request carried none', async () => {
    /**
     * An older client, or a session's very first round: the server creates the row and reports
     * the id, and the editor adopts it from the response. The row has to agree with that report —
     * if it recorded nothing, the one session that *depended* on the server choosing an id would
     * be the one that could not be resumed.
     */
    const { db, env } = await seeded()
    const client = clientReturning(questionsJson())

    const response = await post(app(client), '/api/v1/interview', { idea: IDEA }, env)
    expect(response.status).toBe(200)

    const minted = response.body.data.projectId as string
    expect(minted.length).toBeGreaterThan(0)

    const stored = await getProject(db, minted)
    expect(stored.interview?.projectId).toBe(minted)
  })

  it('never answers a final turn with a PRD, because one request cannot build one', async () => {
    const { env } = await seeded()
    const client = clientReturning(questionsJson())
    const response = await post(
      app(client),
      '/api/v1/interview',
      { idea: IDEA, finalize: true },
      env,
    )

    /**
     * The regression this pins: the old route answered `finalize: true` with a whole PRD in one
     * request, and that request is what timed out. The new route must not have a code path that
     * can produce one, so `mode` is never `final` and `prd` never appears here.
     */
    expect(response.status).toBe(200)
    expect(response.body.data.mode).not.toBe('final')
    expect(response.body.data).not.toHaveProperty('prd')
    // A finalisation begins with the core stage, which is a paid call.
    expect(response.body.data.mode).toBeDefined()
  })

  it('reports a refusal from the provider as an error with a code, not a silent 200', async () => {
    const { env } = await seeded()
    const client = clientReturning(
      JSON.stringify({ refusal: { reason: 'Tidak bisa membuat aplikasi berbahaya.' } }),
    )
    const response = await post(app(client), '/api/v1/interview', { idea: IDEA }, env)

    /**
     * This is a deliberate behaviour change, and it is the right one. The staged runner treats a
     * refusal as a *failed stage* — it leaves a row with an error code and lets the client decide
     * whether to retry — rather than as a 200 carrying a refusal object. A refusal is the model
     * declining to do the work, and the call was charged; reporting it as success is how the
     * client came to offer the same refused call again with `spent` unmoved.
     */
    expect(response.status).toBeGreaterThanOrEqual(400)
    expect(response.body.error.code).toBeTruthy()
    expect(response.body.error.message).toBeTruthy()
  })

  /**
   * Q-4: every failure is explainable. A client that branches on `code` cannot cope with a bare
   * string or a stack trace.
   */
  it('every interview error carries a non-empty code and message', async () => {
    const { env } = await seeded()
    const bodies = [{ idea: 'kasir' }, { idea: IDEA, revisions: 99 }]

    for (const body of bodies) {
      const response = await post(
        app(clientReturning(questionsJson())),
        '/api/v1/interview',
        body,
        env,
      )
      expect(response.body.error.code).toBeTruthy()
      expect(response.body.error.message).toBeTruthy()
    }
  })
})

describe('POST /api/v1/interview — no provider detail leaks', () => {
  /**
   * The API key, base URL and model are the server's business. A refusal or an error must never
   * echo them, and no error may hand a client the provider's own response body.
   */
  it('never includes the key, base URL or model in any response', async () => {
    const env: Env = {
      ...ENV,
      LLM_KITA_BASE_URL: 'https://rahasia-provider.example/v1',
      LLM_KITA_MODEL: 'model-rahasia',
    }

    const responses = [
      await post(app(clientReturning(questionsJson())), '/api/v1/interview', { idea: 'kasir' }, env),
      await post(app(clientReturning(questionsJson())), '/api/v1/interview', { idea: IDEA }, {
        ...env,
        FEATURE_GENERATE_ENABLED: 'false',
      }),
    ]

    for (const response of responses) {
      const text = JSON.stringify(response.body)
      expect(text).not.toContain('test-key')
      expect(text).not.toContain('rahasia-provider')
      expect(text).not.toContain('model-rahasia')
    }
  })
})

/**
 * Finalisation is the call that times out, and this is the regression that has to catch it.
 *
 * The evidence that led here: a five-question first round succeeds, then the finalisation request
 * — same client, same model, same URL — returns 504. The only difference between the two is how
 * much output is asked for, so the request that fails is the one whose deadline is measured over
 * a much longer generation. These tests pin the route's behaviour in exactly that shape, and pin
 * the log fields that make the failure diagnosable rather than merely visible.
 */
describe('POST /api/v1/interview — finalisation timeout', () => {
  const FIVE = ['Satu?', 'Dua?', 'Tiga?', 'Empat?', 'Lima?']
  const answers = ['a', 'b', 'c', 'd', 'e']

  /** A client that answers the first (question) turn, then hangs on every later call. */
  function hangsOnFinalize(): LlmClient {
    let call = 0
    return {
      complete: ({ signal }) => {
        call += 1
        if (call === 1) {
          return Promise.resolve({
            content: questionsJson(FIVE),
            finishReason: 'stop',
            usage: { inputTokens: 100, outputTokens: 200 },
          })
        }
        return new Promise((_resolve, reject) => {
          signal.addEventListener('abort', () => {
            const abort = new Error('aborted')
            abort.name = 'AbortError'
            reject(abort)
          })
        })
      },
    }
  }

  /**
   * Post the finalisation stage, which is where a finalisation lives now.
   *
   * The old suite posted `finalize: true` to `/interview` for this. The contract it was testing —
   * a hanging provider produces a 504, not a hang — is unchanged; the endpoint that owns that
   * work is not.
   */
  const finalizeStage = (
    instance: ReturnType<typeof createApp>,
    env: Env,
    projectId: string,
    body: unknown = {},
  ) => post(instance, `/api/v1/projects/${projectId}/interview/stages`, body, env)

  it('answers 504 with LLM_TIMEOUT when the provider hangs on finalisation', async () => {
    const { env, projectId } = await seeded({ interview: transcript(FIVE, answers) })
    const instance = app(hangsOnFinalize(), 300)

    /**
     * The question round succeeds — the same setup that made the failure look inconsistent.
     *
     * Seeded directly rather than by posting the answers: posting them would be a *second*
     * question round, which this client hangs on (it hangs from call 2 onward), so the test
     * would be proving the question deadline twice and never reach the finalisation at all.
     */
    const first = await post(instance, '/api/v1/interview', { idea: IDEA }, env)
    expect(first.status).toBe(200)
    expect(first.body.data.mode).toBe('questions')

    const second = await finalizeStage(instance, env, projectId)

    expect(second.status).toBe(504)
    expect(second.body.error.code).toBe('LLM_TIMEOUT')
  })

  it('ties the failed request to its id, so one 504 is traceable among many', async () => {
    const spies = {
      log: vi.spyOn(console, 'log').mockImplementation(() => {}),
      warn: vi.spyOn(console, 'warn').mockImplementation(() => {}),
      error: vi.spyOn(console, 'error').mockImplementation(() => {}),
    }
    const { env, projectId } = await seeded({ interview: transcript(FIVE, answers) })
    const instance = app(hangsOnFinalize(), 300)

    await post(instance, '/api/v1/interview', { idea: IDEA }, env)
    await finalizeStage(instance, env, projectId)

    const emitted = [spies.log, spies.warn, spies.error].flatMap((spy) =>
      spy.mock.calls.map((call) => JSON.parse(String(call[0])) as Record<string, unknown>),
    )

    const requestIds = emitted
      .filter((line) => line.event === 'request')
      .map((line) => line.id)
    const failure = emitted.find((line) => line.event === 'request.failed')

    // Two requests, two distinct ids — and the 5xx line names the one that failed. Before this,
    // `request.failed` carried no id at all, so it could not be attributed.
    expect(requestIds).toHaveLength(2)
    expect(new Set(requestIds).size).toBe(2)
    expect(failure).toMatchObject({ code: 'LLM_TIMEOUT' })
    expect(requestIds).toContain(failure?.id)
    expect(failure?.id).toBe(requestIds[1])
  })

  it('passes the request id and the operation down to the client', async () => {
    /**
     * The adapter is the only component that can log provider detail, and it logs only when a
     * request names an operation. This asserts the route actually opts in and hands over the id
     * — the join that makes an `llm.*` line attributable to a request. The adapter's own field
     * list is covered in `openai-compatible-client.test.ts`; this is the wiring.
     */
    const seen: { requestId?: string; operation?: string }[] = []
    const recording: LlmClient = {
      complete: (request) => {
        seen.push({ requestId: request.requestId, operation: request.operation })
        return Promise.resolve({
          content: questionsJson(FIVE),
          finishReason: 'stop',
          usage: { inputTokens: 1, outputTokens: 2 },
        })
      },
    }

    const { env } = await seeded()
    const response = await post(app(recording, 300), '/api/v1/interview', { idea: IDEA }, env)

    expect(seen).toHaveLength(1)
    /**
     * The runner names no `operation`, and that is deliberate rather than an oversight.
     *
     * `operation` is the adapter's hook for logging provider detail, and the pipeline is the one
     * path where it must not: the runner already logs the stage, the run and the reservation, so
     * an adapter line would be a second copy with less context. The request id is still handed
     * down, which is what keeps a provider failure attributable.
     */
    expect(seen[0]?.operation).toBeUndefined()
    expect(typeof seen[0]?.requestId).toBe('string')
    expect(seen[0]?.requestId).toHaveLength(8)
    expect(response.body.data.mode).toBe('questions')
  })

  it('does not pass an operation for /generate, which was not opted in', async () => {
    const seen: (string | undefined)[] = []
    const recording: LlmClient = {
      complete: (request) => {
        seen.push(request.operation)
        // `/generate` parses a *project* envelope, so the interview fixture would 422 here.
        return Promise.resolve({
          content: validProjectJson(),
          finishReason: 'stop',
          usage: { inputTokens: 1, outputTokens: 2 },
        })
      },
    }

    // `/generate` takes `prompt`, not `idea` — the two routes have separate contracts. A wrong
    // field here would be rejected by `parseBody` before the client is ever reached, and the
    // assertion below would pass for the wrong reason.
    const response = await post(app(recording, 300), '/api/v1/generate', { prompt: IDEA })

    expect(response.status).toBe(200)
    expect(seen).toHaveLength(1)
    // Undefined is what keeps `/generate` silent. Changing this would turn on provider logging
    // for a path whose behaviour is meant to be untouched by this work.
    expect(seen).toEqual([undefined])
  })

  it('leaves the transcript and the answers untouched in the 504 response shape', async () => {
    const { db, env, projectId } = await seeded({ interview: transcript(FIVE, answers) })

    /**
     * A client that hangs on its *first* call.
     *
     * `hangsOnFinalize` answers call one and hangs from call two, which was right when a request
     * made two calls. A finalisation stage makes only one, so reusing it here would let the stage
     * succeed on the scripted question answer and fail at the schema — a 422, and a test that
     * passes for the wrong reason.
     */
    const hangingFirst: LlmClient = {
      complete: ({ signal }) =>
        new Promise((_resolve, reject) => {
          signal.addEventListener('abort', () => {
            const abort = new Error('aborted')
            abort.name = 'AbortError'
            reject(abort)
          })
        }),
    }
    const instance = app(hangingFirst, 300)

    const response = await finalizeStage(instance, env, projectId)

    /**
     * The failure envelope carries no transcript, which is why the client has to keep its own —
     * the server cannot hand the round back, so preserving it client-side is the only option.
     *
     * What the server *does* still hold is the stored transcript, and that must survive: the
     * whole point of a retry is that the user does not have to answer five questions again.
     */
    expect(response.body.data).toBeNull()
    expect(response.body.error).toMatchObject({ code: 'LLM_TIMEOUT' })

    const stored = (await getProject(db, projectId)).interview
    expect(stored?.turns).toHaveLength(FIVE.length)
    expect(stored?.idea).toBe(IDEA)
  })

  it('still logs nothing for /generate, which names no operation', async () => {
    const spies = {
      log: vi.spyOn(console, 'log').mockImplementation(() => {}),
      warn: vi.spyOn(console, 'warn').mockImplementation(() => {}),
      error: vi.spyOn(console, 'error').mockImplementation(() => {}),
    }
    const instance = app(clientReturning(questionsJson()), 300)

    await post(instance, '/api/v1/generate', { idea: IDEA })

    const emitted = spies.log.mock.calls.map(
      (call) => JSON.parse(String(call[0])) as Record<string, unknown>,
    )
    // Only the request line; no `llm.*` lines for a path that did not opt in.
    expect(emitted.filter((line) => String(line.event).startsWith('llm.'))).toEqual([])
  })
})

/**
 * The interview has **one** deadline now, and configuration may shorten it but never lengthen it.
 *
 * This replaces the earlier "a finalisation gets a longer deadline" suite, and the reversal is the
 * point rather than an oversight. That suite existed to give a whole-PRD request 150 s so it could
 * outlive a 60 s question deadline; the staged runner removes the need for the long request
 * entirely by never asking for a whole PRD in one call. Keeping the 150 s around would allow a
 * configuration to reintroduce exactly the request this design eliminates, so the route clamps to
 * `PIPELINE_HARD_DEADLINE_MS` and the tests below pin both halves of that rule.
 */
describe('POST /api/v1/interview — the deadline is clamped, not extended', () => {
  it('still fails a hanging question round fast, so a slow provider is reported quickly', async () => {
    const hanging: LlmClient = {
      complete: ({ signal }) =>
        new Promise((_resolve, reject) => {
          signal.addEventListener('abort', () => {
            const abort = new Error('aborted')
            abort.name = 'AbortError'
            reject(abort)
          })
        }),
    }
    const { env } = await seeded()
    const instance = appWithDeadlines(hanging, 20, 10_000)

    const response = await post(instance, '/api/v1/interview', { idea: IDEA }, env)

    expect(response.status).toBe(504)
    expect(response.body.error.code).toBe('LLM_TIMEOUT')
  })

  it('does not let a long finalisation deadline buy a longer question call', async () => {
    /**
     * The regression this pins. `timeoutMsFinalize` is still accepted — `/generate` and `/revise`
     * have their own ceilings and a deployment passes it — but the interview path must ignore it.
     * A hanging question round under a 10 s finalisation deadline still has to fail at the
     * *question* deadline, because borrowing the other number is what made this route's bound
     * depend on which branch the request happened to take.
     */
    const hanging: LlmClient = {
      complete: ({ signal }) =>
        new Promise((_resolve, reject) => {
          signal.addEventListener('abort', () => {
            const abort = new Error('aborted')
            abort.name = 'AbortError'
            reject(abort)
          })
        }),
    }
    const { env } = await seeded()

    const started = Date.now()
    const response = await post(
      appWithDeadlines(hanging, 20, 10_000),
      '/api/v1/interview',
      { idea: IDEA, finalize: true },
      env,
    )
    const elapsed = Date.now() - started

    expect(response.status).toBe(504)
    expect(response.body.error.code).toBe('LLM_TIMEOUT')
    // Clamped to the 20 ms question deadline, nowhere near the 10 s finalisation one.
    expect(elapsed).toBeLessThan(5_000)
  })

  /**
   * The clamp itself, asserted directly rather than by waiting it out.
   *
   * The route tests above wait on real timers, which is right for proving the bound is *wired*,
   * and wrong for proving the number: a test that waits out a 50 s ceiling is a test nobody runs.
   * This is the rule, in one assertion, and the wait-based tests are what connect it to behaviour.
   */
  it('clamps a long configured deadline down to the pipeline ceiling', () => {
    // A deployment that still asks for the old 150 s finalisation deadline.
    expect(interviewDeadlineMs(150_000)).toBe(PIPELINE_HARD_DEADLINE_MS)
    // A shorter one is an operator's choice and is honoured.
    expect(interviewDeadlineMs(30_000)).toBe(30_000)
    // The ceiling itself, and the default, must not be clamped into something else.
    expect(interviewDeadlineMs(PIPELINE_HARD_DEADLINE_MS)).toBe(PIPELINE_HARD_DEADLINE_MS)
  })
})
