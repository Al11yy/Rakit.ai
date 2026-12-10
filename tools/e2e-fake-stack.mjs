/**
 * Starts a **fully isolated** stack for the fake-provider E2E run.
 *
 * Isolation is the whole point, and it is enforced on four axes, each for a specific reason:
 *
 *   1. **Ports** — 5290/5291/5297 instead of 5180/5181/5197. The real dev stack may be running
 *      on the default ports, connected to LLM-Kita with a real key. Nothing here may disturb it.
 *
 *   2. **Database** — `wrangler dev --persist-to .e2e-fake/d1` starts miniflare against a
 *      directory of its own, so the projects under `apps/orchestrator/.wrangler/state` are never
 *      opened. This is not "a fresh copy": it is a *different file*. The existing projects
 *      cannot be read, written, or reset by this run.
 *
 *   3. **Provider** — `--var LLM_KITA_BASE_URL:http://localhost:5297/v1` points the Worker at
 *      `tools/fake-llm.mjs`. `tools/fake-llm.mjs` hardcodes :5197, so it is imported with a
 *      `PORT` override rather than duplicated — see `startFake` below.
 *
 *   4. **The key itself** — `--var LLM_KITA_API_KEY:fake-provider`. Belt and braces: even if the
 *      URL override were lost, a request carrying `fake-provider` cannot be billed. The real
 *      key lives in the root `.env`, which this script never reads.
 *
 * `--var` beats `[vars]` in `wrangler.toml`, which is what makes the two overrides above take
 * effect without editing a tracked file.
 *
 * The editor is started with `VITE_ORCHESTRATOR_URL` pointing straight at the Worker's port.
 * That is a *different* origin (5290 -> 5291), so the Worker's CORS allowlist has to include it;
 * `CORS_ALLOWED_ORIGINS` is overridden here for that reason, not as a convenience.
 */
import { spawn } from 'node:child_process'
import { setTimeout as sleep } from 'node:timers/promises'
import { fileURLToPath } from 'node:url'

const root = fileURLToPath(new URL('..', import.meta.url))

export const PORTS = { editor: 5290, orchestrator: 5291, fake: 5297 }

/** Fails the run before spending anything if a port is already taken. */
const assertPortFree = async (port) => {
  const net = await import('node:net')
  await new Promise((resolve, reject) => {
    const server = net.createServer()
    server.once('error', () => reject(new Error(`port ${port} is already in use`)))
    server.once('listening', () => server.close(resolve))
    server.listen(port, '127.0.0.1')
  })
}

const children = []

/**
 * Starts `tools/fake-llm.mjs` on the E2E port.
 *
 * The script reads its port from `process.env.PORT`, defaulting to 5197 so its documented
 * dev-all behaviour is unchanged. Running it as a child with `PORT` set is what keeps this
 * harness out of that file: the fake has no idea it is being run for a test.
 */
function startFake() {
  const child = spawn(process.execPath, ['tools/fake-llm.mjs'], {
    cwd: root,
    env: { ...process.env, PORT: String(PORTS.fake) },
    stdio: ['ignore', 'pipe', 'pipe'],
  })
  children.push(child)
  child.stdout.setEncoding('utf8')
  child.stdout.on('data', (c) => process.stdout.write(`\x1b[35m[fake]\x1b[0m ${c}`))
  child.stderr.setEncoding('utf8')
  child.stderr.on('data', (c) => process.stderr.write(`\x1b[35m[fake!]\x1b[0m ${c}`))
  return child
}

/**
 * Starts the orchestrator under `wrangler dev`, not the Node server.
 *
 * `wrangler dev` is the only entry point that accepts `--persist-to`, and a separate D1
 * directory is the requirement that cannot be waived. It also runs the real Worker code, which
 * is closer to production than `server.ts`.
 */
function startOrchestrator() {
  const child = spawn(
    'npx',
    [
      'wrangler',
      'dev',
      '--local',
      '--port',
      String(PORTS.orchestrator),
      '--persist-to',
      // Relative to `apps/orchestrator` (the cwd below), matching where
      // `wrangler d1 migrations apply --persist-to ../.e2e-fake/d1` wrote the schema.
      '../.e2e-fake/d1',
      '--var',
      `LLM_KITA_BASE_URL:http://127.0.0.1:${PORTS.fake}/v1`,
      '--var',
      'LLM_KITA_API_KEY:fake-provider',
      '--var',
      'LLM_KITA_MODEL:fake-model',
      '--var',
      'FEATURE_GENERATE_ENABLED:true',
      '--var',
      'RAKIT_SHARED_TOKEN:e2e-fake-token',
      '--var',
      `CORS_ALLOWED_ORIGINS:http://localhost:${PORTS.editor},http://127.0.0.1:${PORTS.editor}`,
    ],
    { cwd: `${root}apps/orchestrator`, env: process.env, stdio: ['ignore', 'pipe', 'pipe'], shell: true },
  )
  children.push(child)
  child.stdout.setEncoding('utf8')
  child.stdout.on('data', (c) => process.stdout.write(`\x1b[36m[orch]\x1b[0m ${c}`))
  child.stderr.setEncoding('utf8')
  child.stderr.on('data', (c) => process.stderr.write(`\x1b[36m[orch!]\x1b[0m ${c}`))
  return child
}

function startEditor() {
  // `vite.config.ts` pins `port: 5180` with `strictPort: true`, which is `npm run dev` and must
  // stay that way. CLI flags are read after the config file, so `--port` is the override that
  // does not require editing it — without this the editor would try to bind the port the real
  // dev stack already holds and exit.
  const child = spawn(
    'npm',
    ['run', 'dev', '-w', '@rakit/editor', '--', '--port', String(PORTS.editor), '--strictPort'],
    {
      cwd: root,
      env: {
        ...process.env,
        // Both are read by Vite's `loadEnv`, which merges `process.env` over the files. That is
        // what lets the editor be pointed at this stack without writing an `.env.local` that
        // would then apply to the normal dev run too.
        VITE_ORCHESTRATOR_URL: `http://localhost:${PORTS.orchestrator}`,
        VITE_RAKIT_TOKEN: 'e2e-fake-token',
      },
      stdio: ['ignore', 'pipe', 'pipe'],
      shell: true,
    },
  )
  children.push(child)
  child.stdout.setEncoding('utf8')
  child.stdout.on('data', (c) => process.stdout.write(`\x1b[32m[editor]\x1b[0m ${c}`))
  child.stderr.setEncoding('utf8')
  child.stderr.on('data', (c) => process.stderr.write(`\x1b[32m[editor!]\x1b[0m ${c}`))
  return child
}

/** Polls a URL until it answers, so the next stage never races a server that is still booting. */
async function waitFor(url, label, timeoutMs = 120_000, init) {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    try {
      const res = await fetch(url, init)
      if (res.ok) return
    } catch {
      // Not up yet.
    }
    await sleep(500)
  }
  throw new Error(`${label} did not answer at ${url} within ${timeoutMs}ms`)
}

/**
 * Readiness probe for the fake provider.
 *
 * It implements no `/models` route — every request is answered as a chat completion — so the
 * probe is a real completion call. That is also the better check: it proves the request path
 * works, not merely that a socket is listening.
 */
const fakeProbe = {
  method: 'POST',
  headers: { 'content-type': 'application/json' },
  body: JSON.stringify({ messages: [{ role: 'user', content: 'ping' }] }),
}

export async function start() {
  for (const port of Object.values(PORTS)) await assertPortFree(port)

  console.log('\n── starting isolated fake stack ──')
  startFake()
  await waitFor(`http://127.0.0.1:${PORTS.fake}/v1/chat/completions`, 'fake provider', 30_000, fakeProbe)
  console.log(`  fake provider  http://localhost:${PORTS.fake}`)

  startOrchestrator()
  await waitFor(`http://127.0.0.1:${PORTS.orchestrator}/api/v1/health`, 'orchestrator')
  console.log(`  orchestrator   http://localhost:${PORTS.orchestrator}`)

  startEditor()
  // Vite binds `localhost`, which on this machine is `::1` only. Probing `127.0.0.1` would wait
  // out the full timeout against a server that is in fact up.
  await waitFor(`http://localhost:${PORTS.editor}/`, 'editor')
  console.log(`  editor         http://localhost:${PORTS.editor}`)
  console.log('── stack ready ──\n')
}

/**
 * Stops every process this stack started.
 *
 * `child.kill()` is not enough here: both servers are started through a shell, so the direct
 * child is `cmd.exe`/`sh` and the workerd or vite process underneath survives it, holds the
 * port, and makes the *next* run fail with "port in use". The taskkill `/T` flag kills the
 * whole tree, which is the actual requirement on Windows.
 */
export function stop() {
  for (const child of children) {
    if (child.pid === undefined) continue
    try {
      if (process.platform === 'win32') {
        spawn('taskkill', ['/PID', String(child.pid), '/T', '/F'], { stdio: 'ignore' })
      } else {
        child.kill('SIGTERM')
      }
    } catch {
      // Already gone.
    }
  }
}

/** Runs when this file is executed directly, so `node tools/e2e-fake-stack.mjs` is usable. */
if (process.argv[1] !== undefined && process.argv[1].endsWith('e2e-fake-stack.mjs')) {
  await start()
  console.log('Press Ctrl-C to stop.')
  process.on('SIGINT', () => {
    stop()
    process.exit(0)
  })
}
