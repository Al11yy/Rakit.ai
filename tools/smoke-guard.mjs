/**
 * Refuses to drive a UI whose server is wired to the real provider.
 *
 * `tools/smoke.mjs` and `tools/smoke-refusal.mjs` both press buttons that spend quota: they
 * generate, and the refusal one also revises. They drive `http://localhost:5180`, the *dev* stack
 * — which `tools/dev-all.mjs` points at the real LLM-Kita whenever a key is present, and which
 * `npm run dev` will too. Running them was therefore only safe by accident, for as long as
 * `FEATURE_GENERATE_ENABLED` happened to be `false`; a flag left on for an E2E session turned
 * `npm run smoke` into a purchase.
 *
 * **The check asks the running process, not a file.** `.env` and `process.env` can disagree, and
 * `wrangler dev` reads `.dev.vars` which this harness never touches. The only authority on what
 * will actually be spent is the server that will spend it. `GET /api/v1/health` is the one route
 * that answers without a token and without a provider call, and it reports `llmConfigured`.
 *
 * **What this cannot tell you.** The health route reports whether a key exists, not where it
 * points. A stack with a key present is refused even if that key is a dummy and the base URL is
 * the fake — a false refusal, which costs a re-run. The opposite mistake costs money, so the
 * asymmetry is intentional. If you genuinely want to drive a keyed stack, use
 * `tools/e2e-fake-stack.mjs`, which sets a throwaway key on an isolated port.
 *
 * Set `SMOKE_ALLOW_REAL_PROVIDER=1` to override, deliberately and one run at a time.
 */

const HEALTH_TIMEOUT_MS = 5_000

/**
 * @param {{ baseUrl: string }} options
 * @returns {Promise<{ llmConfigured: boolean }>}
 */
export async function assertSafeToDrive({ baseUrl }) {
  if (process.env.SMOKE_ALLOW_REAL_PROVIDER === '1') {
    console.log(
      '\x1b[33mSMOKE_ALLOW_REAL_PROVIDER=1 — driving a stack that may spend real quota.\x1b[0m',
    )
    return { llmConfigured: true }
  }

  /**
   * The editor proxies `/api` to the orchestrator, so asking the editor's own origin covers both
   * the dev stack and the E2E one without hardcoding a second port.
   */
  const url = new URL('/api/v1/health', baseUrl).toString()

  let response
  try {
    response = await fetch(url, {
      signal: AbortSignal.timeout(HEALTH_TIMEOUT_MS),
      headers: { Accept: 'application/json' },
    })
  } catch (error) {
    console.error(
      `\x1b[31mCannot reach ${url} — is the stack running?\x1b[0m\n` +
        `  ${error instanceof Error ? error.message : String(error)}\n` +
        '  Start it with `npm run dev:all`, or run the isolated fake stack for E2E.',
    )
    process.exit(1)
  }

  if (!response.ok) {
    console.error(`\x1b[31m${url} answered ${response.status}; refusing to drive an unknown stack.\x1b[0m`)
    process.exit(1)
  }

  const body = await response.json().catch(() => null)
  const llmConfigured = body?.data?.llmConfigured

  if (typeof llmConfigured !== 'boolean') {
    // A shape this guard does not recognise is not a licence to proceed: the whole point is that
    // "unexpected" must not be treated as "safe".
    console.error(
      `\x1b[31m${url} did not report llmConfigured; refusing to drive an unknown stack.\x1b[0m\n` +
        `  Got: ${JSON.stringify(body)}`,
    )
    process.exit(1)
  }

  if (llmConfigured) {
    console.error(
      '\x1b[31mRefusing to run: the server on this port has an LLM key configured.\x1b[0m\n' +
        '  This script presses Generate, so that would be a real, billable provider call.\n' +
        '\n' +
        '  Safe options:\n' +
        '    1. `node tools/e2e-fake-stack.mjs` — isolated ports, throwaway key, no billing.\n' +
        '    2. Temporarily set FEATURE_GENERATE_ENABLED=false and restart the stack — a\n' +
        '       disabled feature refuses before any provider call, so the run is free.\n' +
        '\n' +
        '  To override for one run: SMOKE_ALLOW_REAL_PROVIDER=1 npm run smoke',
    )
    process.exit(1)
  }

  console.log('\x1b[32mHealth reports no LLM key — the run cannot spend quota.\x1b[0m')
  return { llmConfigured: false }
}
