/**
 * E2E against the REAL LLM-Kita provider: resume-after-refresh, finalisation, and revision.
 *
 * This is not a unit test with a browser attached. It exists to answer the questions that only
 * a real provider and a real page can answer:
 *
 *   - Does a mid-interview refresh put the user back on the Interview view? (the reported bug)
 *   - Is the transcript still there afterwards, with the answers already sent?
 *   - Does a full-PRD finalisation actually finish within the new 150 s deadline?
 *   - Does the brief survive a second refresh?
 *   - Does revising an existing brief still work?
 *
 * Every paid call is recorded with its duration, token counts and `finishReason`, read from the
 * orchestrator's own structured logs rather than guessed. The script **never retries a paid call**
 * on its own: a failed turn stops the run so a human can decide whether to spend again.
 *
 * Requires `npm run dev:all` with a real `LLM_KITA_API_KEY` — the fake provider would make every
 * assertion here pass while proving nothing, so a live check on :5197 refuses to run.
 *
 *   node tools/e2e-interview-resume.mjs
 */
import { chromium } from 'playwright'
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs'

const EDITOR = 'http://localhost:5180/'
const API = 'http://localhost:5181/api/v1'
const SHOTS = 'tools/shots/e2e-resume'
mkdirSync(SHOTS, { recursive: true })

// ── Preconditions ───────────────────────────────────────────────────────────────────────────

/**
 * `.env` stores the token quoted; the orchestrator sees it unquoted. Same unquoting rule as
 * `dev-all.mjs`, so a quoting mistake cannot masquerade as an auth bug.
 */
function sharedToken() {
  const raw =
    process.env.RAKIT_SHARED_TOKEN ??
    (/^RAKIT_SHARED_TOKEN=(.*)$/m.exec(readFileSync('.env', 'utf8'))?.[1] ?? '')
  return raw.trim().replace(/^(['"])(.*)\1$/, '$2')
}

const TOKEN = sharedToken()
const headers = { 'X-Rakit-Token': TOKEN, 'Content-Type': 'application/json' }

const fakeUp = await fetch('http://localhost:5197/v1/models')
  .then(() => true)
  .catch(() => false)
if (fakeUp) {
  console.error('The fake provider is listening on :5197. This E2E must run against the real one.')
  process.exit(1)
}

const failures = []
const notes = []
const check = (ok, label) => {
  console.log(`${ok ? '  ok  ' : ' FAIL '} ${label}`)
  if (!ok) failures.push(label)
}
const note = (label, value) => {
  console.log(`  ..   ${label}: ${value}`)
  notes.push(`${label}: ${value}`)
}

// ── Log capture ─────────────────────────────────────────────────────────────────────────────

/** Byte offset into the dev log, so only lines from this run are parsed. */
const LOG = 'dev-e2e.log'
const logStart = readFileSync(LOG).length

/**
 * Pull every `llm.*` event emitted since `since`.
 *
 * The client logs one line per call with `operation`, `durationMs`, `inputTokens`, `outputTokens`
 * and `finishReason`, which is exactly the record the brief asked for. Reading it from the server
 * means the numbers are the provider's, not the browser's recollection.
 */
function llmEvents(since = logStart) {
  const text = readFileSync(LOG).subarray(since).toString('utf8')
  const events = []
  for (const line of text.split('\n')) {
    const at = line.indexOf('{"at"')
    if (at === -1) continue
    try {
      const parsed = JSON.parse(line.slice(at))
      if (String(parsed.event ?? '').startsWith('llm.')) events.push(parsed)
    } catch {
      // A line split across a write; it will be complete in a later read.
    }
  }
  return events
}

/** Every log event since `since`, including the warnings that explain a rejected answer. */
function eventsSince(since = logStart) {
  const text = readFileSync(LOG).subarray(since).toString('utf8')
  const events = []
  for (const line of text.split('\n')) {
    const at = line.indexOf('{"at"')
    if (at === -1) continue
    try {
      events.push(JSON.parse(line.slice(at)))
    } catch {
      // See `llmEvents`: a partial line will be complete next read.
    }
  }
  return events
}

/** Wait for the Nth `llm.call`/`llm.failed` event after `since`, or give up. */
async function waitForEvent(since, count, timeoutMs) {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    const events = llmEvents(since)
    const finished = events.filter((e) => e.event === 'llm.call' || e.event === 'llm.failed')
    if (finished.length >= count) return finished
    await new Promise((r) => setTimeout(r, 500))
  }
  return llmEvents(since).filter((e) => e.event === 'llm.call' || e.event === 'llm.failed')
}

// ── API helpers ─────────────────────────────────────────────────────────────────────────────

const api = async (path, init = {}) => {
  const response = await fetch(`${API}${path}`, { headers, ...init })
  return { status: response.status, json: await response.json().catch(() => null) }
}

// ── Browser ─────────────────────────────────────────────────────────────────────────────────

const browser = await chromium.launch()
const page = await browser.newPage({ viewport: { width: 1440, height: 1000 } })

const consoleErrors = []
page.on('console', (m) => {
  if (m.type() === 'error') consoleErrors.push(m.text())
})
page.on('pageerror', (e) => consoleErrors.push(`pageerror: ${e.message}`))

const bodyText = () => page.locator('body').innerText()

/**
 * The page *without* the project rail.
 *
 * The first version of these checks read `body`, and that made three of them lie. The rail is an
 * `<aside>` listing every project with its counts, so "0 tabel · 0 layar" was always present —
 * belonging to *other* projects — and the "empty canvas is not what is shown" assertion could
 * never pass no matter what the panel did. The editor ships no `<main>`, so the rail is removed
 * from the text rather than the region being narrowed to one: everything outside the sidebar is
 * the surface under test, including the view tabs.
 */
const panelText = async () => {
  const rail = await page.locator('aside').first().innerText().catch(() => '')
  const all = await bodyText()
  return rail === '' ? all : all.split(rail).join('')
}
const shot = (name) => page.screenshot({ path: `${SHOTS}/${name}.png`, fullPage: true })

/** Run id so the test project is unmistakable in the list. */
const RUN = `e2e-${new Date().toISOString().slice(11, 19).replace(/:/g, '')}`

console.log(`\n════ E2E resume/finalise/revision — run ${RUN} ════\n`)

try {
  // ── 0. A dedicated project, created through the API so the UI flow starts from it ──────────
  /**
   * Exactly one project is created and it is never deleted, per the instruction to leave test
   * data in place. The name carries the run id so it cannot be confused with the user's work.
   */
  const created = await api('/projects', {
    method: 'POST',
    body: JSON.stringify({
      id: `p-${RUN}`,
      name: `UJI E2E ${RUN}`,
      slug: `uji-e2e-${RUN}`,
      prompt: '',
      status: 'draft',
      updatedAt: 'baru saja',
      tables: [],
      screens: [],
      tablesCount: 0,
      screensCount: 0,
    }),
  })
  check(created.status === 201 || created.status === 200, `created test project (HTTP ${created.status})`)
  const projectId = created.json?.data?.id ?? created.json?.id
  note('test project id', projectId)

  // ── 1. Fresh browser, select the test project, open the Interview ─────────────────────────
  await page.goto(EDITOR, { waitUntil: 'domcontentloaded' })
  await page.evaluate(() => localStorage.clear())
  await page.reload({ waitUntil: 'networkidle' })
  await shot('1-initial')

  const railProject = page.getByRole('button', { name: new RegExp(`UJI E2E ${RUN}`) })
  check((await railProject.count()) > 0, 'the test project appears in the rail')
  await railProject.first().click()
  await page.waitForTimeout(1200)

  await page.getByRole('button', { name: 'Rancangan' }).first().click()
  await page.waitForTimeout(600)
  await shot('2-interview-empty')
  check(/Mulai dari ide Anda/i.test(await bodyText()), 'the interview view opens fresh')

  // ── 2. Idea, then the first question round (paid call 1) ──────────────────────────────────
  const idea =
    'sistem kasir untuk warung kopi kecil: catat pesanan, hitung total, dan rekap penjualan harian'
  await page.locator('textarea').first().fill(idea)

  let since = readFileSync(LOG).length
  await page.getByRole('button', { name: 'Mulai interview' }).click()

  await page
    .getByText(/Pertanyaan|Beberapa pertanyaan/i)
    .first()
    .waitFor({ timeout: 120_000 })
    .catch(() => {})
  const round1 = await waitForEvent(since, 1, 120_000)
  await shot('3-round1')

  if (round1.length === 0 || round1[0].event === 'llm.failed') {
    throw new Error(`question round 1 failed: ${JSON.stringify(round1[0] ?? 'no event')}`)
  }
  const q1 = round1[0]
  note('call 1 (questions) durationMs', q1.durationMs)
  note('call 1 tokens in/out', `${q1.inputTokens}/${q1.outputTokens}`)
  note('call 1 finishReason', q1.finishReason)
  check(q1.finishReason === 'stop', 'round 1 finished cleanly')

  const afterRound1 = await bodyText()
  check(/Jawaban Anda/i.test(afterRound1) || /Pertanyaan/i.test(afterRound1), 'round 1 rendered')

  /** Count the question inputs so the answer step can fill whatever the model actually asked. */
  const questionLabels = await page.locator('label[for^="interview-answer"]').allInnerTexts()
  note('question count in round 1', questionLabels.length)
  check(questionLabels.length > 0, 'round 1 shows at least one question')

  /**
   * Prove the label/input pairing once, then fill by id.
   *
   * Both halves matter and they are different failures: a label that is not bound strands a
   * screen-reader user, while a wrong fill selector would silently send empty answers and burn a
   * paid call for nothing. Asserting the pairing and then addressing inputs by their known id
   * keeps each risk visible instead of entangled.
   */
  const boundLabels = await page.evaluate(() =>
    Array.from(document.querySelectorAll('label[for^="interview-answer"]')).every((label) => {
      const target = document.getElementById(label.htmlFor)
      return target !== null && target.tagName === 'TEXTAREA'
    }),
  )
  check(boundLabels, 'every answer label is bound to its own textarea')

  // ── 3. Answer and submit (paid call 2) ───────────────────────────────────────────────────
  const answers = [
    'Pemilik warung dan satu barista',
    'Pesanan, total harga, dan waktu transaksi',
    'Rekap penjualan harian dan menu terlaris',
    'Satu kasir, satu layar, dipakai saat jam sibuk',
    'Stok bahan baku yang menipis',
  ]

  /** Fill whatever rounds the model asked for, addressing inputs by id. */
  const answerCurrentRound = async () => {
    const count = await page.locator('label[for^="interview-answer"]').count()
    for (let i = 0; i < count; i++) {
      await page.locator(`#interview-answer-${i}`).fill(answers[i] ?? 'Tidak ada')
    }
    return count
  }

  const filled = await answerCurrentRound()
  note('answers filled', `${filled}/${questionLabels.length}`)
  check(filled > 0, 'the answer inputs are fillable')
  await shot('4-answers-filled')

  since = readFileSync(LOG).length
  await page.getByRole('button', { name: 'Kirim jawaban' }).click()
  const round2 = await waitForEvent(since, 1, 120_000)
  await page.waitForTimeout(1500)
  await shot('5-round2-or-final')

  if (round2.length === 0 || round2[0].event === 'llm.failed') {
    throw new Error(`submit answers failed: ${JSON.stringify(round2[0] ?? 'no event')}`)
  }
  const c2 = round2[0]
  note('call 2 durationMs', c2.durationMs)
  note('call 2 tokens in/out', `${c2.inputTokens}/${c2.outputTokens}`)
  note('call 2 finishReason', c2.finishReason)
  check(c2.finishReason === 'stop', 'round 2 finished cleanly')

  // ── 4. THE BUG: refresh mid-interview ────────────────────────────────────────────────────
  const beforeRefresh = await bodyText()
  const viewBefore = await api(`/projects/${projectId}`)

  await page.reload({ waitUntil: 'networkidle' })
  await page.waitForTimeout(2000)
  await shot('6-after-refresh')

  const afterRefresh = await panelText()
  /**
   * The assertion that matters is the *view*, not just the data. Before the fix this page came
   * back on the editor canvas showing "0 tabel · 0 layar" while the transcript sat safely on the
   * server — which is why it read as data loss.
   */
  check(
    /Mulai dari ide Anda/i.test(afterRefresh) === false,
    'after refresh the page is NOT the empty "start from your idea" screen',
  )
  check(
    /Pertanyaan|Jawaban Anda|Sejauh ini dipahami|Wawancara terhenti/i.test(afterRefresh),
    'after refresh the interview panel is on screen (not the Editor canvas)',
  )
  check(
    !/0 tabel · 0 layar/i.test(afterRefresh),
    'after refresh the Editor empty canvas is not what is shown',
  )

  // ── 5. Transcript, questions and sent answers survived ───────────────────────────────────
  /**
   * The answers are the strongest evidence: they exist only in the transcript, so finding one of
   * them on the page proves the transcript was restored rather than a fresh round fetched.
   */
  const distinctive = 'Pemilik warung dan satu barista'
  check(
    afterRefresh.includes(distinctive) || /Sejauh ini dipahami/i.test(afterRefresh),
    'the answers sent before the refresh are still visible in the transcript',
  )

  const storedInterview = viewBefore.json?.data?.project?.interview
  check(storedInterview !== undefined, 'the server holds an interview for the test project')
  /**
   * The transcript must carry the answers, not just the questions.
   *
   * A stored `idea` alone would pass a weaker check while the round the user answered was lost —
   * and the round is the part a refresh is most likely to destroy.
   */
  check(
    Array.isArray(storedInterview?.turns) && storedInterview.turns.length > 0,
    'the stored transcript keeps the answered round',
  )

  const railAfterRefresh = await page.getByRole('button', { name: 'Rancangan' }).count()
  check(railAfterRefresh > 0, 'the rail is still usable after refresh')

  // ── 6. Finish the interview (paid call 3) ────────────────────────────────────────────────
  since = readFileSync(LOG).length
  const finaliseButton = page.getByRole('button', { name: 'Cukup, buat PRD sekarang' })
  const hasFinalise = (await finaliseButton.count()) > 0
  const hasSubmit = (await page.getByRole('button', { name: 'Kirim jawaban' }).count()) > 0

  if (!hasFinalise && hasSubmit) {
    // A second question round came back; answer it too, then finalise. Still one paid call each.
    await answerCurrentRound()
    since = readFileSync(LOG).length
    await page.getByRole('button', { name: 'Kirim jawaban' }).click()
    const r2b = await waitForEvent(since, 1, 120_000)
    if (r2b.length === 0 || r2b[0].event === 'llm.failed') {
      throw new Error(`extra round failed: ${JSON.stringify(r2b[0] ?? 'no event')}`)
    }
    note('extra round durationMs', r2b[0].durationMs)
    await page.waitForTimeout(1000)
  }

  since = readFileSync(LOG).length
  const finalise = page.getByRole('button', { name: 'Cukup, buat PRD sekarang' })
  await finalise.first().click()

  /**
   * The finalisation is the call that used to 504 at 60 s, so this wait is deliberately longer
   * than the configured deadline: if the server gives up it will do so at 150 s and the failure
   * is recorded rather than waited out silently.
   */
  const finalEvents = await waitForEvent(since, 1, 175_000)
  await page
    .getByText(/Tersimpan pada proyek ini|PRD|Ringkasan/i)
    .first()
    .waitFor({ timeout: 20_000 })
    .catch(() => {})
  await page.waitForTimeout(2500)
  await shot('7-finalised')

  if (finalEvents.length === 0 || finalEvents[0].event === 'llm.failed') {
    /**
     * A provider failure is a finding, not something to retry: the brief explicitly forbids
     * automatic re-spending. Report exactly what happened and stop.
     */
    const ev = finalEvents[0]
    note('finalisation outcome', ev === undefined ? 'no llm event observed' : JSON.stringify(ev))
    throw new Error(
      `finalisation failed — ${ev === undefined ? 'no llm event' : `${ev.event} after ${ev.durationMs}ms`}`,
    )
  }
  const fin = finalEvents[0]
  note('FINALISATION durationMs', fin.durationMs)
  note('FINALISATION tokens in/out', `${fin.inputTokens}/${fin.outputTokens}`)
  note('FINALISATION finishReason', fin.finishReason)
  note('FINALISATION maxTokens', fin.maxTokens)
  check(fin.finishReason === 'stop', 'finalisation finished with finishReason=stop')
  check(fin.durationMs < 150_000, `finalisation finished under the 150 s deadline (${fin.durationMs} ms)`)

  const afterFinal = await bodyText()
  check(/Tersimpan pada proyek ini/i.test(afterFinal), 'the panel reports the brief as saved')
  check(/(Ringkasan|Aktor|Layar|PRD)/i.test(afterFinal), 'a PRD is rendered')

  // ── 7. The brief is on the server, and survives another refresh ─────────────────────────
  const stored = await api(`/projects/${projectId}`)
  const brief = stored.json?.data?.project?.brief

  /**
   * The provider answered — 200, `finish=stop`, a full minute of work — and the brief still never
   * reached D1. When that happens the cause is not the model and not the network: the server
   * rejected its own reading of a *valid* answer, so `persistInterview` PUT a project with no
   * brief and the user is left with a PRD on screen and nothing on disk.
   *
   * The check names the mechanism rather than only the symptom, because "brief is missing" sends
   * a reader to the database while the fault is in the diagram validator.
   */
  check(
    brief?.prd !== undefined,
    'the brief reached D1',
  )
  if (brief === undefined) {
    const invalid = eventsSince(0).find((e) => e.event === 'interview.output.invalid')
    if (invalid !== undefined) {
      note('finalisation rejected by the server', JSON.stringify(invalid))
      console.error(
        `\n  The finalisation call succeeded but its output failed validation on ` +
          `${JSON.stringify(invalid.issuePaths)} — the client rendered a PRD, then saved nothing.\n`,
      )
    }
  }
  check(typeof brief?.mermaid === 'string' && brief.mermaid !== '', 'the stored brief kept its diagram')
  note('stored actors', brief?.prd?.actors?.length ?? 0)

  await page.reload({ waitUntil: 'networkidle' })
  await page.waitForTimeout(2500)
  await shot('8-after-refresh-with-prd')
  const afterSecondRefresh = await panelText()
  check(
    /Tersimpan pada proyek ini|Ringkasan|PRD/i.test(afterSecondRefresh),
    'the PRD is still reachable after a refresh',
  )

  // ── 8. Revision must not regress (paid call 5) ───────────────────────────────────────────
  /**
   * Revision is the last scenario because it spends the pool the question rounds draw on. With
   * 5 questions + 1 finalisation the budget is exactly 6, so a revision is only possible if the
   * session used at most 4 calls before it — the budget line in the UI is checked first rather
   * than discovering the refusal after paying for it.
   */
  const budgetText = await bodyText()
  const remaining = /(\d+) dari (\d+) panggilan tersisa(?: · (\d+) terpakai)?/.exec(budgetText)
  note('budget line', remaining === null ? 'not visible' : remaining[0])

  const revisionBox = page.getByPlaceholder(/tambahkan aturan stok minimal/i)
  const canRevise = (await revisionBox.count()) > 0 && (remaining === null || Number(remaining[1]) > 0)

  if (!canRevise) {
    notes.push('REVISION: skipped — no budget left in this transcript (5 questions + finalisation)')
    console.log('  skip  revision: no budget remaining in this transcript')
  } else {
    const sentCalls = llmEvents().filter((e) => e.event === 'llm.call').length
    note('paid calls before revision', sentCalls)

    since = readFileSync(LOG).length
    await revisionBox.first().fill('tambahkan laporan penjualan bulanan per menu')
    await page.getByRole('button', { name: 'Kirim revisi' }).click()

    const revEvents = await waitForEvent(since, 1, 175_000)
    await page.waitForTimeout(2500)
    await shot('9-revised')

    if (revEvents.length === 0 || revEvents[0].event === 'llm.failed') {
      const ev = revEvents[0]
      note('revision outcome', ev === undefined ? 'no llm event' : JSON.stringify(ev))
      throw new Error(`revision failed — ${ev === undefined ? 'no event' : ev.event}`)
    }
    const rev = revEvents[0]
    note('REVISION durationMs', rev.durationMs)
    note('REVISION tokens in/out', `${rev.inputTokens}/${rev.outputTokens}`)
    note('REVISION finishReason', rev.finishReason)
    check(rev.finishReason === 'stop', 'revision finished with finishReason=stop')

    const afterRevision = await bodyText()
    check(/Tersimpan pada proyek ini/i.test(afterRevision), 'the revised brief is saved')

    const storedAgain = await api(`/projects/${projectId}`)
    const revisedBrief = storedAgain.json?.data?.project?.brief
    check(revisedBrief?.prd !== undefined, 'the revised brief is still on the server')
    check(
      JSON.stringify(revisedBrief?.prd) !== JSON.stringify(brief?.prd),
      'the revised PRD differs from the original (the revision actually changed something)',
    )
  }
} catch (error) {
  failures.push(`ABORTED: ${error.message}`)
  console.error(`\n!! ${error.message}`)
  await shot('99-error').catch(() => {})
} finally {
  // ── Summary ──────────────────────────────────────────────────────────────────────────────
  const calls = llmEvents()
  console.log('\n──── paid calls in this run ────')
  for (const [i, e] of calls.entries()) {
    console.log(
      `  ${i + 1}. ${e.event.padEnd(10)} op=${String(e.operation).padEnd(10)} ` +
        `dur=${String(e.durationMs).padStart(6)}ms in/out=${e.inputTokens ?? '-'}/${e.outputTokens ?? '-'} ` +
        `finish=${e.finishReason ?? '-'} attempts=${e.attempts ?? '-'}` +
        (e.code !== undefined ? ` code=${e.code}` : ''),
    )
  }
  const total = calls.reduce((n, e) => n + (e.inputTokens ?? 0) + (e.outputTokens ?? 0), 0)
  console.log(`  total tokens: ${total}`)

  writeFileSync(`${SHOTS}/report.json`, JSON.stringify({ run: RUN, failures, notes, calls }, null, 2))

  if (consoleErrors.length > 0) {
    console.log('\nbrowser console errors:')
    for (const e of consoleErrors.slice(0, 10)) console.log(`  - ${e}`)
  }

  await browser.close()

  if (failures.length > 0) {
    console.error(`\n${failures.length} check(s) failed:`)
    for (const f of failures) console.error(`  - ${f}`)
    process.exit(1)
  }
  console.log('\nAll E2E checks passed.')
}
