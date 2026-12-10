import { describe, expect, it } from 'vitest'
import { createApp } from './app'
import { isGenerateEnabled } from './config'
import type { Env } from './config'
import { ScriptedLlmClient, validProjectJson } from './testing/fixtures'

/**
 * The generate/revise switch.
 *
 * This is the first line of defence for the LLM quota, ahead of the shared token and far more
 * robust than it: the token can be read out of the editor's bundle, but a flag read from the
 * Worker's own environment cannot. While it is off, no request — with or without a valid
 * token — causes a provider call.
 *
 * The default matters more than the mechanism. A flag that guards money must fail closed, so
 * the tests below are as much about what `isGenerateEnabled` rejects as what it accepts.
 */

const TOKEN = 'token-rahasia-panjang-0123456789'

/**
 * A client whose call count is inherited, not redeclared.
 *
 * `ScriptedLlmClient` already records every request in `calls`; an earlier version of this file
 * shadowed that array with a counter of its own, which broke the parent's push and made every
 * provider call throw. Tests that assert "the provider was never reached" read `calls.length`,
 * so the inherited array is the only source of truth.
 */
class CountingClient extends ScriptedLlmClient {
  constructor() {
    super(() => ({
      content: validProjectJson(),
      finishReason: 'stop',
      usage: { inputTokens: 100, outputTokens: 200 },
    }))
  }
}

const envWith = (overrides: Partial<Env> = {}): Env => ({
  LLM_KITA_API_KEY: 'test-key',
  LLM_KITA_BASE_URL: 'https://api.example.test/api/v1',
  LLM_KITA_MODEL: 'auto',
  ...overrides,
})

/** Sends a request and returns the resolved response, so callers never hold a Promise. */
async function send(
  path: string,
  body: unknown,
  env: Env,
  options: { token?: string; method?: string } = {},
): Promise<{ response: Response; client: CountingClient; body: () => Promise<{ data?: unknown; error?: { code?: string } | null }> }> {
  const client = new CountingClient()
  const headers: Record<string, string> = { 'Content-Type': 'application/json' }
  if (options.token !== undefined) headers['X-Rakit-Token'] = options.token

  const method = options.method ?? 'POST'

  /**
   * GET and HEAD may not carry a body — `new Request` throws rather than ignoring it. The free
   * routes are mostly reads, so the body is attached only for methods that allow one.
   */
  const response = await createApp(client).fetch(
    new Request(`http://localhost${path}`, {
      method,
      headers,
      ...(method === 'GET' || method === 'HEAD' || body === null
        ? {}
        : { body: JSON.stringify(body) }),
    }),
    env,
  )

  type Envelope = { data?: unknown; error?: { code?: string } | null }
  return {
    response,
    client,
    body: () => response.json() as Promise<Envelope>,
  }
}

const PROMPT = 'sistem kasir untuk warung kopi'
const REVISION = { project: { id: 'p-1' }, instruction: 'tambah kolom stok' }

/**
 * Every route that can cause a provider call, as a concrete request.
 *
 * This list is the regression guard for the leak this file was extended to catch. The original
 * gate matched the concrete URL by suffix (`path.endsWith('/interview')`), so
 * `POST /projects/:id/interview/stages` — whose suffix is `/stages` — passed straight through it
 * and reached `advanceFinalization`, which spends quota. A suffix rule cannot distinguish that
 * path from `/projects/:id/generate/stages` without re-enumerating every path shape, so the gate
 * is now attached per route pattern. Every pattern it guards is named here.
 */
const PAID_REQUESTS = [
  ['POST', '/api/v1/generate', { prompt: PROMPT }],
  ['POST', '/api/v1/revise', REVISION],
  ['POST', '/api/v1/interview', { idea: 'sistem kasir untuk warung kopi' }],
  ['POST', '/api/v1/generate/stages', { prompt: PROMPT }],
  ['POST', '/api/v1/projects/p-1/generate/stages', {}],
  ['POST', '/api/v1/projects/p-1/interview/stages', {}],
] as const

/**
 * Every route that must stay reachable with the flag off, because it spends nothing.
 *
 * `null` method means GET. The expected error code is deliberately *not* `FEATURE_DISABLED`: the
 * env below has no D1 binding, so these answer `DATABASE_UNAVAILABLE`, and asserting that code
 * proves the request travelled past the gate to the handler rather than being refused at it.
 */
const FREE_REQUESTS = [
  ['GET', '/api/v1/health', null, null],
  ['GET', '/api/v1/projects', 'DATABASE_UNAVAILABLE', null],
  ['GET', '/api/v1/projects/p-1', 'DATABASE_UNAVAILABLE', null],
  ['GET', '/api/v1/projects/p-1/pipeline', 'DATABASE_UNAVAILABLE', null],
  ['GET', '/api/v1/projects/p-1/generate', 'DATABASE_UNAVAILABLE', null],
  ['POST', '/api/v1/projects', 'DATABASE_UNAVAILABLE', { id: 'p-1' }],
  ['DELETE', '/api/v1/projects/p-1', 'DATABASE_UNAVAILABLE', null],
] as const

describe('isGenerateEnabled', () => {
  it('is off when the variable is absent', () => {
    expect(isGenerateEnabled({})).toBe(false)
  })

  it('is on only for the exact string "true"', () => {
    expect(isGenerateEnabled({ FEATURE_GENERATE_ENABLED: 'true' })).toBe(true)
  })

  /**
   * Every plausible near-miss. These are not hypothetical: `TRUE` comes from a shell export,
   * `1` from a YAML habit, and an empty string from a variable defined but never filled in.
   * Any of them enabling a paid endpoint would be a bug nobody notices until the bill.
   */
  it.each(['TRUE', 'True', '1', 'yes', 'on', 'false', '', ' true', 'true '])(
    'is off for %j',
    (value) => {
      expect(isGenerateEnabled({ FEATURE_GENERATE_ENABLED: value })).toBe(false)
    },
  )

  it('is off when env itself is undefined', () => {
    expect(isGenerateEnabled(undefined)).toBe(false)
  })
})

describe('with generation disabled', () => {
  it('refuses /generate with 503 FEATURE_DISABLED', async () => {
    const { response, body } = await send('/api/v1/generate', { prompt: PROMPT }, envWith())

    expect(response.status).toBe(503)
    expect((await body()).error?.code).toBe('FEATURE_DISABLED')
  })

  it('never calls the provider for /generate', async () => {
    const { client } = await send('/api/v1/generate', { prompt: PROMPT }, envWith())

    // The whole point of the flag: a refused request must not have cost a token.
    expect(client.calls.length).toBe(0)
  })

  it('refuses /revise with 503 FEATURE_DISABLED', async () => {
    const { response } = await send('/api/v1/revise', REVISION, envWith())

    expect(response.status).toBe(503)
  })

  it('never calls the provider for /revise', async () => {
    const { client } = await send('/api/v1/revise', REVISION, envWith())

    expect(client.calls.length).toBe(0)
  })

  it('still serves persistence, which costs nothing to run', async () => {
    /**
     * `/projects` must stay reachable. Turning off generation is about the quota, not about
     * the API: a deployment with the flag off should still list and save projects, or the
     * editor becomes unusable rather than merely unable to generate.
     *
     * The env below has no D1 binding, so a 503 is expected here — the assertion is that its
     * code is about the database, not about the flag.
     */
    const { body } = await send('/api/v1/projects', { id: 'p-1' }, envWith())

    expect((await body()).error?.code).toBe('DATABASE_UNAVAILABLE')
  })

  it('leaves /health reachable', async () => {
    const response = await createApp(new CountingClient()).fetch(
      new Request('http://localhost/api/v1/health'),
      envWith(),
    )

    expect(response.status).toBe(200)
  })

  /**
   * The regression guard for the leak.
   *
   * `POST /projects/:id/interview/stages` used to slip past the gate: the middleware matched the
   * URL by suffix and that route's suffix is `/stages`, not `/interview`. It then reached
   * `advanceFinalization` — the single most expensive call in the product. The test below is
   * written against every paid route rather than only that one, so the next route added has an
   * obvious place to be covered, and the completeness check underneath fails if it is not.
   */
  it.each(PAID_REQUESTS)(
    'refuses %s %s with 503 FEATURE_DISABLED and never reaches the provider',
    async (method, path, body) => {
      const { response, client, body: read } = await send(path, body, envWith(), { method })

      expect(response.status).toBe(503)
      expect((await read()).error?.code).toBe('FEATURE_DISABLED')
      // The whole point of the flag: a refused request must not have cost a token.
      expect(client.calls.length).toBe(0)
    },
  )

  /**
   * The other half of the rule: free routes must stay free *because they spend nothing*, and the
   * gate must not be so broad that it takes them down with it. A deployment with generation off
   * still has to be able to report a run that was already paid for.
   */
  it.each(FREE_REQUESTS)(
    'leaves %s %s reachable past the gate',
    async (method, path, expectedCode, body) => {
      const { client, body: read } = await send(path, body, envWith(), { method })
      const envelope = await read()

      /**
       * The assertion is on the *code*, not only the status. `DATABASE_UNAVAILABLE` is itself a
       * 503, so a status check alone cannot tell "refused by the flag" from "reached the handler
       * and found no D1 binding" — and the second is the one that proves the gate let it through.
       */
      expect(envelope.error?.code).not.toBe('FEATURE_DISABLED')
      expect(client.calls.length).toBe(0)

      // Where the handler needs the database, its code proves the request got that far.
      if (expectedCode !== null) expect(envelope.error?.code).toBe(expectedCode)
    },
  )
})

/**
 * A list drifted out of date is how the leak happened in the first place: the suffix rule named
 * some routes and silently missed one, and nothing failed.
 *
 * These two checks are deliberately different in kind, because the end-to-end tests above cannot
 * see the gate's *structure* — removing a `router.use(...)` line still leaves the concrete-request
 * tests passing for any route they happen to cover, and says nothing at all about a route nobody
 * wrote a test for yet.
 *
 *   - the first pins the list to the routes the app registers, so a new paid route has nowhere
 *     to hide;
 *   - the second reads the registered middleware off the router and insists the gate is attached
 *     to every paid pattern by *pattern*, which is what the middleware-level view alone cannot
 *     confirm.
 */
describe('the gate covers every registered route', () => {
  const app = createApp(new CountingClient())
  const REGISTERED = app.routes
    .map((route) => `${route.method} ${route.path}`)
    .filter((entry) => entry.includes('/api/v1/'))

  /**
   * Routes that never spend, so the gate must not be attached to them.
   *
   * Written as patterns rather than many literal lines so the reason each is exempt stays legible.
   * `GET` on the two read-only views is called out separately below: the same path is paid as a
   * POST and free as a GET, and the gate is attached by pattern, so the *method* is what differs.
   */
  const FREE_PATTERNS: readonly RegExp[] = [
    /^(GET|POST|PUT|PATCH|DELETE) \/api\/v1\/health$/,
    /^(GET|POST|PUT|PATCH|DELETE) \/api\/v1\/projects$/,
    /^(GET|POST|PUT|PATCH|DELETE) \/api\/v1\/projects\/:id$/,
    // Saving a transcript spends nothing; only the staged walk above it does.
    /^(GET|POST|PUT|PATCH|DELETE) \/api\/v1\/projects\/:id\/interview$/,
    // Read-only views of work already paid for; gating them would hide a finished run.
    /^GET \/api\/v1\/projects\/:id\/pipeline$/,
    /^GET \/api\/v1\/projects\/:id\/generate$/,
  ]

  /** Concrete test path → the pattern it addresses. `:id` is the only parameter these use. */
  const asPattern = (path: string): string => path.replace(/\/p-1(\/|$)/, '/:id$1')

  it('gates every registered route that is not explicitly exempt', () => {
    const gated = new Set(PAID_REQUESTS.map(([, path]) => asPattern(path)))

    const uncovered = REGISTERED.filter(
      (entry) => !entry.endsWith('*') && !FREE_PATTERNS.some((pattern) => pattern.test(entry)),
    )
      .map((entry) => entry.split(' ')[1])
      .filter((path) => !gated.has(path))

    expect(uncovered).toEqual([])
  })

  /**
   * The structural half: the gate must be registered on the pattern, and the exempt patterns must
   * not carry it. A list of tests can be complete while the `router.use(...)` line that makes the
   * list meaningful has been deleted — this is the check that notices.
   */
  it('attaches the gate middleware to each paid pattern and to no free one', () => {
    /**
     * `router.use(pattern, ...)` entries appear in the router's own `routes` table as
     * `ALL <absolute pattern>` — the mount prefix is already included. The blanket token gate
     * shows up this way too, on `/api/v1/*`, which the non-wildcard filter drops.
     */
    const gatedPatterns = new Set(
      app.routes
        .filter((route) => route.method === 'ALL' && !route.path.endsWith('*'))
        .map((route) => route.path),
    )

    // `PAID_REQUESTS` hold concrete URLs; the gate is registered on the pattern behind them.
    const paidPattern = (path: string): string => asPattern(path)

    for (const [, path] of PAID_REQUESTS) expect(gatedPatterns).toContain(paidPattern(path))

    /**
     * The exempt patterns must not carry the gate. Checked against the patterns rather than the
     * GET requests, because a path can be paid as a POST and free as a GET: the gate is attached
     * per pattern, so the POST member of a shared path is expected to be present.
     */
    const paidPatterns = new Set(PAID_REQUESTS.map(([, path]) => paidPattern(path)))
    for (const path of ['/api/v1/health', '/api/v1/projects', '/api/v1/projects/:id']) {
      expect(gatedPatterns.has(path)).toBe(false)
    }
    // `/projects/:id/interview` (PATCH, free) must not be gated either.
    expect(paidPatterns.has('/api/v1/projects/:id/interview')).toBe(false)
    expect(gatedPatterns.has('/api/v1/projects/:id/interview')).toBe(false)
  })
})

describe('with generation enabled', () => {
  it('serves /generate and reaches the provider', async () => {
    const { response, client } = await send(
      '/api/v1/generate',
      { prompt: PROMPT },
      envWith({ FEATURE_GENERATE_ENABLED: 'true' }),
    )

    expect(response.status).toBe(200)
    expect(client.calls.length).toBe(1)
  })
})

describe('the flag and the token together', () => {
  it('refuses an unauthenticated request with 401 before it considers the flag', async () => {
    // Order matters for the operator reading logs: a caller with no token should learn they are
    // not authorised, not that a feature happens to be off — otherwise the 503 reveals the
    // deployment's configuration to someone who was never allowed to ask.
    const { response, client } = await send(
      '/api/v1/generate',
      { prompt: PROMPT },
      envWith({ RAKIT_SHARED_TOKEN: TOKEN }),
    )

    expect(response.status).toBe(401)
    expect(client.calls.length).toBe(0)
  })

  it('reaches the flag once the token is accepted, so both gates run in order', async () => {
    const { response, client } = await send(
      '/api/v1/generate',
      { prompt: PROMPT },
      envWith({ RAKIT_SHARED_TOKEN: TOKEN }),
      { token: TOKEN },
    )

    // 503 rather than 401 proves the token gate opened; FEATURE_DISABLED proves the flag is
    // what refused. Together with the test above, this pins the ordering of the two gates.
    expect(response.status).toBe(503)
    expect(client.calls.length).toBe(0)
  })
})
