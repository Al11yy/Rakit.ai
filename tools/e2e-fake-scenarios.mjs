/**
 * Drives the fake-provider E2E scenarios against the isolated stack.
 *
 * This is deliberately an HTTP-level harness rather than a browser one. Every behaviour the
 * brief asks about — persistence, refresh, resume, finalisation, the PRD landing in the
 * database — is a property of *what the client sends and what the server stores*, and both are
 * observable over the API. A browser would additionally test React rendering, which the
 * Vitest suites already cover; what it would not add is any new assertion about persistence.
 *
 * The "refresh" scenario is simulated the way a refresh actually behaves: rebuild the client
 * state from the database with no in-memory carry-over (`GET /projects/:id`), then continue from
 * that state alone. If the transcript had only ever lived in memory, the next step would fail.
 *
 * Nothing here may reach LLM-Kita. That is enforced by the stack itself (fake base URL and a
 * non-billing key), and checked at the end by asserting the fake actually served the calls.
 */
import { writeFileSync, mkdirSync } from 'node:fs'

const ORCH = process.env.E2E_ORCH ?? 'http://127.0.0.1:5291'
const TOKEN = process.env.E2E_TOKEN ?? 'e2e-fake-token'
const FAKE_LOG = '.e2e-fake/stack.log'

const results = []

const record = (name, status, detail) => {
  results.push({ name, status, detail })
  const mark = status === 'PASS' ? 'PASS' : status === 'BLOCKED' ? 'BLOCK' : 'FAIL'
  console.log(`  [${mark}] ${name}${detail === undefined ? '' : ` — ${detail}`}`)
}

async function api(method, path, body) {
  const res = await fetch(`${ORCH}${path}`, {
    method,
    headers: {
      'X-Rakit-Token': TOKEN,
      ...(body === undefined ? {} : { 'content-type': 'application/json' }),
    },
    body: body === undefined ? undefined : JSON.stringify(body),
  })
  const text = await res.text()
  let json
  try {
    json = JSON.parse(text)
  } catch {
    json = undefined
  }
  return { status: res.status, json, text }
}

const IDEA =
  'Aplikasi kasir untuk bengkel motor Maju Jaya Motor: mencatat pendaftaran servis, ' +
  'menambahkan suku cadang ke nota, dan melihat laporan pendapatan harian.'

/** Unique per run so a second run never collides with the row the first one left behind. */
const projectId = `p-e2e-fake-${Date.now()}`

// ── 1. Create a project ────────────────────────────────────────────────────────
async function scenarioCreate() {
  // The editor's own path: a project row must exist before anything can be persisted against
  // it. `POST /projects` takes a full document, mirroring what the store upserts.
  const res = await api('POST', '/api/v1/projects', {
    id: projectId,
    name: 'Maju Jaya Motor (E2E)',
    slug: `proyek-e2e-${Date.now()}`,
    prompt: IDEA,
    status: 'draft',
    tables: [],
    screens: [],
  })
  if (res.status >= 400) return record('1. Buat project', 'FAIL', `HTTP ${res.status} ${res.text.slice(0, 160)}`)

  const list = await api('GET', '/api/v1/projects')
  const found = JSON.stringify(list.json ?? {}).includes(projectId)
  record('1. Buat project', found ? 'PASS' : 'FAIL', `id=${projectId}, terdaftar=${found}`)
}

// ── 2. Start the interview ─────────────────────────────────────────────────────
let turns = []
let questions = []

async function scenarioInterviewStart() {
  const res = await api('POST', '/api/v1/interview', { idea: IDEA, turns: [] })
  if (res.status >= 400) return record('2. Mulai interview', 'FAIL', `HTTP ${res.status}`)

  const d = res.json?.data
  questions = d?.questions ?? []
  const ok = d?.mode === 'questions' && questions.length > 0
  record(
    '2. Mulai interview',
    ok ? 'PASS' : 'FAIL',
    `mode=${d?.mode}, ${questions.length} pertanyaan, provider durationMs=${d?.usage?.durationMs}`,
  )
}

// ── 3. Answer all questions, persisting the transcript to the DB ───────────────
async function scenarioAnswerAndPersist() {
  // One turn per question, accumulated the way the store accumulates them.
  for (let i = 0; i < questions.length; i += 1) {
    turns = [...turns, { question: questions[i], answer: `Jawaban untuk pertanyaan ${i + 1}.` }]

    // Persist after each answer — this is what makes a mid-interview refresh survivable, and
    // the thing scenario 5 depends on.
    const withInterview = await buildDocument({ turns, questions })
    const saved = await api('PUT', `/api/v1/projects/${projectId}`, withInterview)
    if (saved.status >= 400) {
      return record('3. Jawab + simpan transcript', 'FAIL', `turn ${i + 1}: HTTP ${saved.status} ${saved.text.slice(0, 160)}`)
    }
  }
  record('3. Jawab + simpan transcript', 'PASS', `${turns.length} turn tersimpan`)
}

/**
 * Rebuilds the stored document with a given interview transcript, leaving other fields alone.
 *
 * `interview` and `brief` are **siblings at the top level** of `projectSchema` (contract.ts:181).
 * `brief` is `{ prd, mermaid }`; the transcript holds only `idea`/`turns`/`questions`/`revisions`.
 * Nesting one inside the other produces a document the schema rejects, which is how the first
 * version of this harness failed.
 */
async function buildDocument({ turns, questions, brief }) {
  const current = await api('GET', `/api/v1/projects/${projectId}`)
  const doc = current.json?.data?.project ?? current.json?.data

  // A 404 here means the row is gone, and continuing would validate the schema against a
  // document that never existed. Fail loudly instead.
  if (doc?.id === undefined) {
    throw new Error(`project ${projectId} tidak dapat dibaca ulang (HTTP ${current.status})`)
  }

  return {
    ...doc,
    id: doc.id,
    tables: doc.tables ?? [],
    screens: doc.screens ?? [],
    interview: { idea: IDEA, questions, turns, revisions: 0 },
    ...(brief === undefined ? {} : { brief }),
  }
}

// ── 4. Read back what was persisted ────────────────────────────────────────────
async function scenarioPersistedShape() {
  const res = await api('GET', `/api/v1/projects/${projectId}`)
  if (res.status >= 400) return record('4. Baca ulang dari DB', 'FAIL', `HTTP ${res.status}`)

  const p = res.json?.data?.project ?? res.json?.data
  const stored = p?.interview?.turns?.length ?? 0
  const ok = stored === turns.length && stored > 0
  record('4. Baca ulang dari DB', ok ? 'PASS' : 'FAIL', `turns di DB=${stored}, diharapkan=${turns.length}`)
  return p
}

// ── 5. "Refresh": drop in-memory state, rebuild from the DB only ───────────────
async function scenarioRefreshResume() {
  // Deliberately do NOT use the `turns` variable. Everything below comes from the database,
  // which is exactly what a page reload leaves the client with.
  const res = await api('GET', `/api/v1/projects/${projectId}`)
  const p = res.json?.data?.project ?? res.json?.data
  const resumedTurns = p?.interview?.turns ?? []
  const resumedQuestions = p?.interview?.questions ?? []

  if (resumedTurns.length === 0) {
    return record('5. Refresh mid-interview', 'FAIL', 'transcript hilang setelah reload')
  }

  // Continue the interview from the resumed state alone. The server is stateless, so a correct
  // answer here proves the transcript — not a server-side session — carried the context.
  const cont = await api('POST', '/api/v1/interview', {
    idea: p.interview.idea,
    turns: resumedTurns,
    revisions: 0,
  })
  if (cont.status >= 400) {
    return record('5. Refresh mid-interview', 'FAIL', `lanjutan gagal HTTP ${cont.status}`)
  }
  const mode = cont.json?.data?.mode
  record(
    '5. Refresh mid-interview',
    'PASS',
    `pulih ${resumedTurns.length} turn + ${resumedQuestions.length} pertanyaan, lanjut mode=${mode}`,
  )
  return { p, mode }
}

// ── 6. Finalise the PRD ────────────────────────────────────────────────────────
async function scenarioFinalize() {
  const res = await api('POST', '/api/v1/interview', {
    idea: IDEA,
    turns,
    finalize: true,
    revisions: 0,
  })
  if (res.status >= 400) {
    return record('6. Finalisasi PRD', 'FAIL', `HTTP ${res.status} ${res.text.slice(0, 200)}`)
  }
  const d = res.json?.data
  // The wire shape is `{ mode: 'final', prd, mermaid }`; the *client* is what pairs them into
  // the `{ prd, mermaid }` brief it stores (see `asBrief` in lib/api.ts). Reproduce that pairing
  // here rather than inventing a second shape.
  const brief = d?.mode === 'final' ? { prd: d.prd, mermaid: d.mermaid } : undefined
  const ok = brief !== undefined && brief.prd !== undefined && (brief.mermaid ?? '').length > 0
  record(
    '6. Finalisasi PRD',
    ok ? 'PASS' : 'FAIL',
    `mode=${d?.mode}, prd keys=${brief?.prd === undefined ? 0 : Object.keys(brief.prd).length}, mermaid=${(brief?.mermaid ?? '').length} chars`,
  )
  return brief
}

// ── 7. Persist the brief (the PRD) ─────────────────────────────────────────────
async function scenarioPersistBrief(brief) {
  if (brief === undefined) return record('7. Simpan PRD ke DB', 'BLOCKED', 'tidak ada brief dari langkah 6')

  const doc = await buildDocument({ turns, questions, brief })
  const saved = await api('PUT', `/api/v1/projects/${projectId}`, doc)
  if (saved.status >= 400) {
    return record('7. Simpan PRD ke DB', 'FAIL', `HTTP ${saved.status} ${saved.text.slice(0, 200)}`)
  }

  // Re-read from the database; a successful PUT alone does not prove the brief round-tripped.
  const back = await api('GET', `/api/v1/projects/${projectId}`)
  const p = back.json?.data?.project ?? back.json?.data
  const hasBrief = p?.brief !== undefined && p?.brief !== null
  const prdKeys = p?.brief?.prd === undefined ? 0 : Object.keys(p.brief.prd).length
  const mermaidLen = (p?.brief?.mermaid ?? '').length
  const ok = hasBrief && prdKeys > 0 && mermaidLen > 0
  record(
    '7. Simpan PRD ke DB',
    ok ? 'PASS' : 'FAIL',
    `brief di DB=${hasBrief}, prd keys=${prdKeys}, mermaid=${mermaidLen} chars`,
  )
  return p
}

// ── 8. PRD → schema, via the bridge (M-10) ────────────────────────────────────
/**
 * The bridge under test: `POST /generate` carrying the stored `brief` and the owning
 * `projectId`, exactly as `runGenerationFromBrief` in the editor sends it.
 *
 * What this scenario has to prove, and why each assertion exists:
 *
 *   1. A project with a brief and **no** schema gains tables and screens — the dead end the
 *      investigation found is closed.
 *   2. The result carries the **same** project id, so the schema does not land on a second row.
 *   3. The brief is still on that project afterwards, so generating did not erase the PRD.
 *   4. A reload still shows both, so the persistence is real and not in-memory.
 */
async function scenarioGenerateFromBrief(project) {
  if (project?.brief === undefined) {
    return record('8. PRD → tables/screens (bridge)', 'BLOCKED', 'tidak ada brief tersimpan')
  }

  const beforeTables = project?.tables?.length ?? 0
  const beforeScreens = project?.screens?.length ?? 0
  console.log(`    (state after finalise: tables=${beforeTables}, screens=${beforeScreens})`)

  // The editor sends the project's idea as the prompt, plus the brief and the owning id.
  const res = await api('POST', '/api/v1/generate', {
    prompt: project.prompt ?? IDEA,
    projectId,
    brief: project.brief,
    interview: project.interview,
  })
  if (res.status >= 400) {
    return record(
      '8. PRD → tables/screens (bridge)',
      'FAIL',
      `HTTP ${res.status} ${res.text.slice(0, 240)}`,
    )
  }

  const generated = res.json?.data?.project ?? res.json?.data
  const tables = generated?.tables?.length ?? 0
  const screens = generated?.screens?.length ?? 0
  const sameId = generated?.id === projectId
  const keptBrief = generated?.brief !== undefined && generated?.brief !== null

  record(
    '8. PRD → tables/screens (bridge)',
    (tables > 0 || screens > 0) && sameId && keptBrief ? 'PASS' : 'FAIL',
    `tables=${tables}, screens=${screens}, id=${generated?.id}, brief dipertahankan=${keptBrief}`,
  )

  // Persist exactly as the editor does — `upsertProject` on the same id — then reload.
  const saved = await api('PUT', `/api/v1/projects/${projectId}`, generated)
  const reopened = await api('GET', `/api/v1/projects/${projectId}`)
  const p = reopened.json?.data?.project ?? reopened.json?.data
  const stillThere =
    (p?.screens?.length ?? 0) === screens &&
    (p?.tables?.length ?? 0) === tables &&
    p?.brief !== undefined

  record(
    '8b. Skema + PRD bertahan di project yang sama setelah reload',
    saved.status < 400 && stillThere ? 'PASS' : 'FAIL',
    `PUT ${saved.status}, tabel=${p?.tables?.length ?? 0}, layar=${p?.screens?.length ?? 0}, brief=${p?.brief !== undefined}`,
  )

  return p
}

// ── 9. Non-regression: the plain-prompt path still works ──────────────────────
/**
 * `POST /generate` with no `brief` must still behave as it did before the bridge: a **new**
 * project, no brief, and a real schema. This is the one check that would catch the bridge
 * accidentally turning every generation into an upsert.
 */
async function scenarioPlainPromptStillWorks() {
  const res = await api('POST', '/api/v1/generate', {
    prompt: 'Sistem absensi karyawan: catat masuk dan pulang, rekap per bulan.',
  })
  if (res.status >= 400) {
    return record('9. Generate prompt biasa (non-regresi)', 'FAIL', `HTTP ${res.status}`)
  }

  const p = res.json?.data?.project ?? res.json?.data
  const newId = typeof p?.id === 'string' && p.id !== projectId
  const noBrief = p?.brief === undefined
  const hasSchema = (p?.tables?.length ?? 0) > 0 || (p?.screens?.length ?? 0) > 0

  record(
    '9. Generate prompt biasa (non-regresi)',
    newId && noBrief && hasSchema ? 'PASS' : 'FAIL',
    `id baru=${newId} (${p?.id}), brief kosong=${noBrief}, tabel=${p?.tables?.length ?? 0}, layar=${p?.screens?.length ?? 0}`,
  )
}

// ── 10. Non-regression: revising the PRD still works ──────────────────────────
/**
 * M-9's path, untouched by the bridge. A revision must return a project whose id is unchanged,
 * whose tables survive, and whose `brief` still exists — the three properties that were added
 * for it and that a careless change to `assembleProject` options would break.
 */
async function scenarioReviseStillWorks(project) {
  if (project === undefined) return record('10. Revisi PRD (non-regresi)', 'BLOCKED', 'tidak ada project')

  const res = await api('POST', '/api/v1/revise', {
    project,
    instruction: 'Tambahkan tabel pelanggan dan satu layar laporan.',
  })
  if (res.status >= 400) {
    return record('10. Revisi PRD (non-regresi)', 'FAIL', `HTTP ${res.status} ${res.text.slice(0, 200)}`)
  }

  const revised = res.json?.data?.project ?? res.json?.data
  const sameId = revised?.id === project.id
  const briefKept = revised?.brief !== undefined && revised?.brief !== null
  const schemaKept =
    (revised?.tables?.length ?? 0) > 0 || (revised?.screens?.length ?? 0) > 0

  record(
    '10. Revisi PRD (non-regresi)',
    sameId && briefKept && schemaKept ? 'PASS' : 'FAIL',
    `id tetap=${sameId}, brief=${briefKept}, tabel=${revised?.tables?.length ?? 0}, layar=${revised?.screens?.length ?? 0}`,
  )

  // Persist the revision so the project is left in a coherent state.
  await api('PUT', `/api/v1/projects/${projectId}`, revised)
}

// ── 11. Proof no paid call was made ─────────────────────────────────────────────
async function scenarioBillingProof() {
  const { readFileSync } = await import('node:fs')
  let log = ''
  try {
    log = readFileSync(FAKE_LOG, 'utf8')
  } catch {
    return record('11. Bukti tanpa panggilan berbayar', 'FAIL', 'log stack tidak terbaca')
  }
  const fakeCalls = (log.match(/\[fake-llm\] POST \/v1\/chat\/completions/g) ?? []).length
  const ok = fakeCalls >= 2
  record('11. Bukti tanpa panggilan berbayar', ok ? 'PASS' : 'FAIL', `${fakeCalls} panggilan dilayani fake provider`)
}

// ── main ───────────────────────────────────────────────────────────────────────
console.log('\n=== E2E fake-provider scenarios ===')
await scenarioCreate()
await scenarioInterviewStart()
await scenarioAnswerAndPersist()
await scenarioPersistedShape()
await scenarioRefreshResume()
const brief = await scenarioFinalize()
const project = await scenarioPersistBrief(brief)
const withSchema = await scenarioGenerateFromBrief(project)
await scenarioPlainPromptStillWorks()
await scenarioReviseStillWorks(withSchema)
await scenarioBillingProof()

mkdirSync('.e2e-fake', { recursive: true })
writeFileSync('.e2e-fake/results.json', JSON.stringify(results, null, 2))

const pass = results.filter((r) => r.status === 'PASS').length
const blocked = results.filter((r) => r.status === 'BLOCKED').length
const fail = results.filter((r) => r.status === 'FAIL').length
console.log(`\n=== ${pass} PASS, ${blocked} BLOCKED, ${fail} FAIL ===\n`)
process.exit(fail > 0 ? 1 : 0)
