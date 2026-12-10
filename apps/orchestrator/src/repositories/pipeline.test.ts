import { describe, expect, it } from 'vitest'
import { fakeD1, type FakeD1 } from '../testing/fake-d1'
import {
  cancelRun,
  claimStep,
  deletePipeline,
  failStep,
  getActiveRun,
  getOrCreateActiveRun,
  getRun,
  getStep,
  invalidateFrom,
  listRuns,
  listSteps,
  releaseCall,
  reserveCall,
  saveStepArtifact,
  setRunStatus,
  supersedeRun,
  type RunKind,
} from './pipeline'

/**
 * These tests aim at the properties the design rests on, not at line coverage:
 *
 *   - the budget cap cannot be exceeded by two concurrent callers;
 *   - a stale result cannot overwrite a newer one;
 *   - a refresh mid-call does not wedge the project, and does not re-purchase what it already has;
 *   - two tabs produce one run, not two budgets;
 *   - cancelling stops the application, not the bill.
 */

const NOW = new Date('2026-12-03T00:00:00.000Z')
const LATER = (ms: number) => new Date(NOW.getTime() + ms)

const runInput = (over: Partial<Parameters<typeof getOrCreateActiveRun>[1]> = {}) => ({
  id: 'r-1',
  projectId: 'p-1',
  kind: 'interview' as RunKind,
  promptVersion: 'v1',
  budgetCap: 14,
  transcriptHash: 'hash-a',
  ...over,
})

const claimInput = (over: Partial<Parameters<typeof claimStep>[1]> = {}) => ({
  runId: 'r-1',
  stage: 'interview.prd-core',
  inputHash: 'in-1',
  promptVersion: 'v1',
  owner: 'req-a',
  now: NOW,
  ...over,
})

/* --------------------------------------------------------------------------------------
 * Runs: creation, reuse, supersede
 * ------------------------------------------------------------------------------------ */

describe('getOrCreateActiveRun', () => {
  it('creates a running run with the declared cap and baseline spend', async () => {
    const db = fakeD1()
    const run = await getOrCreateActiveRun(db, runInput({ budgetBaseline: 2 }))

    expect(run.status).toBe('running')
    expect(run.budgetCap).toBe(14)
    expect(run.budgetUsed).toBe(2)
    expect(run.transcriptHash).toBe('hash-a')
  })

  it('reuses an active run for the same transcript and prompt version', async () => {
    const db = fakeD1()
    const first = await getOrCreateActiveRun(db, runInput())
    await reserveCall(db, first.id)

    // A second press of "continue" must not mint a second 14-call budget.
    const second = await getOrCreateActiveRun(db, runInput())
    expect(second.id).toBe(first.id)
    expect(second.budgetUsed).toBe(1)
    expect(db.runRows).toHaveLength(1)
  })

  it('supersedes an active run whose transcript changed, and starts a fresh one', async () => {
    const db = fakeD1()
    const first = await getOrCreateActiveRun(db, runInput())
    await reserveCall(db, first.id)

    const second = await getOrCreateActiveRun(
      db,
      runInput({ id: 'r-2', transcriptHash: 'hash-b' }),
    )

    expect(second.id).toBe('r-2')
    expect(second.budgetUsed).toBe(0)
    expect(await getRun(db, 'r-1')).toMatchObject({ status: 'superseded' })
    // The old run is history, not garbage: its spend stays recorded.
    expect(db.runRows).toHaveLength(2)
  })

  it('supersedes when the prompt version changed, even with the same transcript', async () => {
    const db = fakeD1()
    await getOrCreateActiveRun(db, runInput())

    const second = await getOrCreateActiveRun(
      db,
      runInput({ id: 'r-2', promptVersion: 'v2' }),
    )

    expect(second.promptVersion).toBe('v2')
    expect(await getRun(db, 'r-1')).toMatchObject({ status: 'superseded' })
  })

  it('keeps interview and generation runs independent', async () => {
    const db = fakeD1()
    const interview = await getOrCreateActiveRun(db, runInput())
    const generation = await getOrCreateActiveRun(
      db,
      runInput({ id: 'r-g', kind: 'generation', budgetCap: 14 }),
    )

    expect(interview.id).not.toBe(generation.id)
    expect(await getActiveRun(db, 'p-1', 'interview')).toMatchObject({ id: 'r-1' })
    expect(await getActiveRun(db, 'p-1', 'generation')).toMatchObject({ id: 'r-g' })
  })

  it('does not reuse a paused run as if it were freshly started work', async () => {
    const db = fakeD1()
    const first = await getOrCreateActiveRun(db, runInput())
    await cancelRun(db, first.id)

    // Same input: the paused run is still the right budget, so it is reused rather than replaced.
    const second = await getOrCreateActiveRun(db, runInput())
    expect(second.id).toBe(first.id)
    expect(second.status).toBe('paused')
  })

  /**
   * The two-tab race. The fake enforces the partial unique index, so the loser of the insert
   * gets a UNIQUE failure and the repository's retry loop must return the winner's run — never
   * throw, and never create a second budget.
   */
  it('resolves a two-tab insert race to a single run', async () => {
    const db = fakeD1()
    const results = await Promise.all([
      getOrCreateActiveRun(db, runInput({ id: 'r-a' })),
      getOrCreateActiveRun(db, runInput({ id: 'r-b' })),
    ])

    expect(db.runRows).toHaveLength(1)
    expect(db.runRows[0]?.status).toBe('running')
    const ids = new Set(results.map((r) => r.id))
    expect(ids.size).toBe(1)
  })

  it('supersedes only an active run, leaving a finished one as history', async () => {
    const db = fakeD1()
    const first = await getOrCreateActiveRun(db, runInput())
    await setRunStatus(db, first.id, 'done')

    // Superseding a finished run must not rewrite it to `superseded`: it genuinely completed,
    // and a history that says otherwise is a lie about what the user's project went through.
    await supersedeRun(db, first.id)
    expect((await getRun(db, first.id))?.status).toBe('done')
  })

  it('reports no active run when every run is finished', async () => {
    const db = fakeD1()
    const run = await getOrCreateActiveRun(db, runInput())
    await setRunStatus(db, run.id, 'done')

    expect(await getActiveRun(db, 'p-1', 'interview')).toBeUndefined()
    // A finished run is still visible in the history.
    expect((await listRuns(db, 'p-1')).map((r) => r.status)).toEqual(['done'])
  })

  it('rejects an unknown run status rather than writing it', async () => {
    const db = fakeD1()
    const run = await getOrCreateActiveRun(db, runInput())

    await expect(
      setRunStatus(db, run.id, 'nonsense' as unknown as 'done'),
    ).rejects.toThrow(RangeError)
  })
})

/* --------------------------------------------------------------------------------------
 * Budget reservation
 * ------------------------------------------------------------------------------------ */

describe('reserveCall', () => {
  it('increments the counter and reports the new total', async () => {
    const db = fakeD1()
    const run = await getOrCreateActiveRun(db, runInput())

    expect(await reserveCall(db, run.id)).toEqual({ ok: true, used: 1, cap: 14 })
    expect(await reserveCall(db, run.id)).toEqual({ ok: true, used: 2, cap: 14 })
  })

  it('permits exactly budget_cap calls and refuses the next one', async () => {
    const db = fakeD1()
    const run = await getOrCreateActiveRun(db, runInput({ budgetCap: 3 }))

    for (let i = 0; i < 3; i += 1) {
      expect((await reserveCall(db, run.id)).ok).toBe(true)
    }
    const overflow = await reserveCall(db, run.id)
    expect(overflow).toEqual({ ok: false, reason: 'exhausted', used: 3, cap: 3, reserve: 0 })
  })

  it('holds calls back for stages that must still run', async () => {
    const db = fakeD1()
    const run = await getOrCreateActiveRun(db, runInput({ budgetCap: 3 }))

    expect((await reserveCall(db, run.id, 2)).ok).toBe(true)
    // 1 used + 1 more + 2 reserved = 4 > 3.
    const refused = await reserveCall(db, run.id, 2)
    expect(refused).toMatchObject({ ok: false, reason: 'exhausted', reserve: 2 })
    expect(db.runRows[0]?.budget_used).toBe(1)
  })

  /**
   * THE atomicity property. Ten callers reserve against a cap of four; exactly four must win.
   * A read-then-write implementation passes a sequential test and fails this one.
   */
  it('never lets concurrent callers exceed the cap', async () => {
    const db = fakeD1()
    const run = await getOrCreateActiveRun(db, runInput({ budgetCap: 4 }))

    const results = await Promise.all(
      Array.from({ length: 10 }, () => reserveCall(db, run.id)),
    )

    expect(results.filter((r) => r.ok)).toHaveLength(4)
    expect(results.filter((r) => !r.ok)).toHaveLength(6)
    expect(db.runRows[0]?.budget_used).toBe(4)
  })

  it('refuses a paused run and says so, rather than claiming it is out of budget', async () => {
    const db = fakeD1()
    const run = await getOrCreateActiveRun(db, runInput())
    await cancelRun(db, run.id)

    expect(await reserveCall(db, run.id)).toEqual({
      ok: false,
      reason: 'not-runnable',
      status: 'paused',
    })
  })

  it('refuses a finished run', async () => {
    const db = fakeD1()
    const run = await getOrCreateActiveRun(db, runInput())
    await setRunStatus(db, run.id, 'done')

    expect(await reserveCall(db, run.id)).toMatchObject({
      ok: false,
      reason: 'not-runnable',
      status: 'done',
    })
  })

  it('reports a missing run instead of throwing', async () => {
    const db = fakeD1()
    expect(await reserveCall(db, 'r-missing')).toEqual({
      ok: false,
      reason: 'not-runnable',
      status: 'missing',
    })
  })
})

describe('releaseCall', () => {
  it('gives back a reservation made before the provider was called', async () => {
    const db = fakeD1()
    const run = await getOrCreateActiveRun(db, runInput())
    await reserveCall(db, run.id)

    await releaseCall(db, run.id)
    expect(db.runRows[0]?.budget_used).toBe(0)
  })

  it('refuses to drive the counter negative', async () => {
    const db = fakeD1()
    const run = await getOrCreateActiveRun(db, runInput())

    await releaseCall(db, run.id)
    await releaseCall(db, run.id)
    expect(db.runRows[0]?.budget_used).toBe(0)
  })

  /**
   * Cancelling must NOT refund: the call had already been claimed, and the provider may have
   * billed for it. This is the assertion that pins that decision rather than leaving it unstated.
   */
  it('is not reachable from cancelRun — a cancelled call stays paid for', async () => {
    const db = fakeD1()
    const run = await getOrCreateActiveRun(db, runInput())
    await reserveCall(db, run.id)
    await reserveCall(db, run.id)

    await cancelRun(db, run.id)

    expect(db.runRows[0]?.budget_used).toBe(2)
  })
})

/* --------------------------------------------------------------------------------------
 * Steps: claim, cache, lease
 * ------------------------------------------------------------------------------------ */

describe('claimStep', () => {
  it('claims a fresh step as running with a lease and the first attempt', async () => {
    const db = fakeD1()
    await getOrCreateActiveRun(db, runInput())

    const result = await claimStep(db, claimInput())
    expect(result.ok).toBe(true)
    if (!result.ok) return

    expect(result.step.status).toBe('running')
    expect(result.step.attempts).toBe(1)
    expect(result.step.leaseOwner).toBe('req-a')
    expect(result.step.leaseExpiresAt).toBe(LATER(60_000).toISOString())
    expect(result.step.artifact).toBeUndefined()
  })

  it('refuses a step when the run is paused', async () => {
    const db = fakeD1()
    const run = await getOrCreateActiveRun(db, runInput())
    await cancelRun(db, run.id)

    expect(await claimStep(db, claimInput())).toEqual({
      ok: false,
      reason: 'not-runnable',
      status: 'paused',
    })
  })

  it('refuses a step for a missing run', async () => {
    const db = fakeD1()
    expect(await claimStep(db, claimInput({ runId: 'r-missing' }))).toMatchObject({
      ok: false,
      reason: 'not-runnable',
      status: 'missing',
    })
  })

  /**
   * The cache hit is what makes resume free. Same input, same prompt version, same artifact
   * version, artifact present — no provider call should be issued, and the repository must say
   * so rather than returning the artifact as if it had just been produced.
   */
  it('reports a cache hit for a completed step with identical input', async () => {
    const db = fakeD1()
    await getOrCreateActiveRun(db, runInput())
    await claimStep(db, claimInput())
    await saveStepArtifact(db, {
      runId: 'r-1',
      stage: 'interview.prd-core',
      owner: 'req-a',
      artifact: { summary: 'x' },
    })

    const again = await claimStep(db, claimInput({ owner: 'req-b' }))
    expect(again).toMatchObject({ ok: false, reason: 'cached' })
    if (again.ok || again.reason !== 'cached') return
    expect(again.step.artifact).toEqual({ summary: 'x' })
  })

  it('does not serve a cached artifact whose input changed', async () => {
    const db = fakeD1()
    await getOrCreateActiveRun(db, runInput())
    await claimStep(db, claimInput())
    await saveStepArtifact(db, {
      runId: 'r-1',
      stage: 'interview.prd-core',
      owner: 'req-a',
      artifact: { summary: 'lama' },
    })

    const stale = await claimStep(db, claimInput({ inputHash: 'in-2' }))
    expect(stale.ok).toBe(true)
    if (!stale.ok) return
    // The old artifact is cleared, not carried over: a `running` row with an artifact would let
    // a crash-and-resume serve old output as fresh.
    expect(stale.step.artifact).toBeUndefined()
    expect(stale.step.attempts).toBe(2)
  })

  it('does not serve a cached artifact whose prompt version changed', async () => {
    const db = fakeD1()
    await getOrCreateActiveRun(db, runInput())
    await claimStep(db, claimInput())
    await saveStepArtifact(db, {
      runId: 'r-1',
      stage: 'interview.prd-core',
      owner: 'req-a',
      artifact: { summary: 'lama' },
    })

    const stale = await claimStep(db, claimInput({ promptVersion: 'v2' }))
    expect(stale.ok).toBe(true)
  })

  it('does not serve a cached artifact whose artifact version changed', async () => {
    const db = fakeD1()
    await getOrCreateActiveRun(db, runInput())
    await claimStep(db, claimInput())
    await saveStepArtifact(db, {
      runId: 'r-1',
      stage: 'interview.prd-core',
      owner: 'req-a',
      artifact: { summary: 'lama' },
    })

    const stale = await claimStep(db, claimInput({ artifactVersion: 2 }))
    expect(stale.ok).toBe(true)
  })

  it('refuses a step another caller is actively holding', async () => {
    const db = fakeD1()
    await getOrCreateActiveRun(db, runInput())
    await claimStep(db, claimInput({ owner: 'req-a' }))

    const second = await claimStep(db, claimInput({ owner: 'req-b', now: LATER(1_000) }))
    expect(second).toMatchObject({ ok: false, reason: 'locked' })
    if (second.ok || second.reason !== 'locked') return
    expect(second.step.leaseOwner).toBe('req-a')
  })

  /** The same caller re-claiming its own step is a retry, not a conflict. */
  it('lets the lease holder claim its own step again', async () => {
    const db = fakeD1()
    await getOrCreateActiveRun(db, runInput())
    await claimStep(db, claimInput({ owner: 'req-a' }))

    const again = await claimStep(db, claimInput({ owner: 'req-a', now: LATER(1_000) }))
    expect(again.ok).toBe(true)
    if (!again.ok) return
    expect(again.step.attempts).toBe(2)
  })

  /**
   * The recovery case: a tab died mid-call. Once the lease has expired the step is claimable by
   * anyone, which is what stops a crashed tab from wedging the project permanently.
   */
  it('lets another caller take over a step whose lease expired', async () => {
    const db = fakeD1()
    await getOrCreateActiveRun(db, runInput())
    await claimStep(db, claimInput({ owner: 'req-a', leaseMs: 10_000 }))

    const taken = await claimStep(db, claimInput({ owner: 'req-b', now: LATER(10_001) }))
    expect(taken.ok).toBe(true)
    if (!taken.ok) return
    expect(taken.step.leaseOwner).toBe('req-b')
  })

  it('still refuses a takeover one millisecond before expiry', async () => {
    const db = fakeD1()
    await getOrCreateActiveRun(db, runInput())
    await claimStep(db, claimInput({ owner: 'req-a', leaseMs: 10_000 }))

    const early = await claimStep(db, claimInput({ owner: 'req-b', now: LATER(9_999) }))
    expect(early).toMatchObject({ ok: false, reason: 'locked' })
  })

  it('treats a running row with no lease timestamp as takeable', async () => {
    const db = fakeD1()
    await getOrCreateActiveRun(db, runInput())

    // A row left by an older build, or hand-edited: no expiry means it cannot be alive forever.
    db.stepRows.push({
      run_id: 'r-1',
      stage: 'interview.prd-core',
      part: 0,
      status: 'running',
      input_hash: 'in-1',
      prompt_version: 'v1',
      artifact_version: 1,
      artifact: null,
      error_code: null,
      attempts: 1,
      usage_input: 0,
      usage_output: 0,
      lease_owner: 'req-dead',
      lease_expires_at: null,
      started_at: NOW.toISOString(),
      updated_at: NOW.toISOString(),
    })

    const claimed = await claimStep(db, claimInput({ owner: 'req-b' }))
    expect(claimed.ok).toBe(true)
  })

  it('claims batches independently by part', async () => {
    const db = fakeD1()
    await getOrCreateActiveRun(db, runInput({ kind: 'generation' }))

    const zero = await claimStep(db, claimInput({ stage: 'generate.screens', part: 0 }))
    const one = await claimStep(db, claimInput({ stage: 'generate.screens', part: 1 }))

    expect(zero.ok).toBe(true)
    expect(one.ok).toBe(true)
    expect(db.stepRows).toHaveLength(2)
  })
})

/* --------------------------------------------------------------------------------------
 * Conditional writes
 * ------------------------------------------------------------------------------------ */

describe('saveStepArtifact', () => {
  it('stores the artifact and closes the lease', async () => {
    const db = fakeD1()
    await getOrCreateActiveRun(db, runInput())
    await claimStep(db, claimInput())

    const saved = await saveStepArtifact(db, {
      runId: 'r-1',
      stage: 'interview.prd-core',
      owner: 'req-a',
      artifact: { summary: 'halo' },
      usage: { inputTokens: 120, outputTokens: 340 },
    })

    expect(saved).toEqual({ ok: true })
    const step = await getStep(db, 'r-1', 'interview.prd-core')
    expect(step?.status).toBe('done')
    expect(step?.artifact).toEqual({ summary: 'halo' })
    expect(step?.usageInput).toBe(120)
    expect(step?.leaseOwner).toBeUndefined()
  })

  /**
   * The late-result case, and the reason the write is conditional. A response that arrives after
   * another caller took the step over must be discarded, not written.
   */
  it('refuses an artifact from a caller whose lease was taken over', async () => {
    const db = fakeD1()
    await getOrCreateActiveRun(db, runInput())
    await claimStep(db, claimInput({ owner: 'req-a', leaseMs: 1_000 }))
    await claimStep(db, claimInput({ owner: 'req-b', now: LATER(2_000) }))

    const late = await saveStepArtifact(db, {
      runId: 'r-1',
      stage: 'interview.prd-core',
      owner: 'req-a',
      artifact: { summary: 'terlambat' },
    })

    expect(late).toEqual({ ok: false, reason: 'lease-lost' })
    const step = await getStep(db, 'r-1', 'interview.prd-core')
    expect(step?.status).toBe('running')
    expect(step?.artifact).toBeUndefined()
  })

  /** The cancellation case: a 504 landing after the user pressed stop lands on the floor. */
  it('refuses an artifact for a step the user cancelled', async () => {
    const db = fakeD1()
    const run = await getOrCreateActiveRun(db, runInput())
    await claimStep(db, claimInput())
    await cancelRun(db, run.id)

    const late = await saveStepArtifact(db, {
      runId: 'r-1',
      stage: 'interview.prd-core',
      owner: 'req-a',
      artifact: { summary: 'dibatalkan' },
    })

    expect(late).toEqual({ ok: false, reason: 'lease-lost' })
    expect((await getStep(db, 'r-1', 'interview.prd-core'))?.status).toBe('cancelled')
  })

  it('refuses an artifact with no claim at all', async () => {
    const db = fakeD1()
    await getOrCreateActiveRun(db, runInput())

    const saved = await saveStepArtifact(db, {
      runId: 'r-1',
      stage: 'interview.prd-core',
      owner: 'req-a',
      artifact: { summary: 'x' },
    })
    expect(saved).toEqual({ ok: false, reason: 'lease-lost' })
    expect(db.stepRows).toHaveLength(0)
  })

  it('does not let one caller overwrite another caller’s completed artifact', async () => {
    const db = fakeD1()
    await getOrCreateActiveRun(db, runInput())
    await claimStep(db, claimInput({ owner: 'req-a' }))
    await saveStepArtifact(db, {
      runId: 'r-1',
      stage: 'interview.prd-core',
      owner: 'req-a',
      artifact: { summary: 'milik-a' },
    })

    const overwrite = await saveStepArtifact(db, {
      runId: 'r-1',
      stage: 'interview.prd-core',
      owner: 'req-b',
      artifact: { summary: 'milik-b' },
    })

    expect(overwrite).toEqual({ ok: false, reason: 'lease-lost' })
    expect((await getStep(db, 'r-1', 'interview.prd-core'))?.artifact).toEqual({
      summary: 'milik-a',
    })
  })

  it('round-trips an artifact through JSON, as D1 stores it', async () => {
    const db = fakeD1()
    await getOrCreateActiveRun(db, runInput())
    await claimStep(db, claimInput())

    const artifact = { summary: 'x', nested: { list: [1, 2, 3] }, ok: true }
    await saveStepArtifact(db, {
      runId: 'r-1',
      stage: 'interview.prd-core',
      owner: 'req-a',
      artifact,
    })

    expect((await getStep(db, 'r-1', 'interview.prd-core'))?.artifact).toEqual(artifact)
  })

  it('treats an unreadable artifact as absent rather than throwing', async () => {
    const db = fakeD1()
    await getOrCreateActiveRun(db, runInput())
    await claimStep(db, claimInput())
    await saveStepArtifact(db, {
      runId: 'r-1',
      stage: 'interview.prd-core',
      owner: 'req-a',
      artifact: { summary: 'x' },
    })

    // Simulate a row corrupted outside this code path.
    const row = db.stepRows[0]
    if (row !== undefined) row.artifact = '{bukan json'

    expect((await getStep(db, 'r-1', 'interview.prd-core'))?.artifact).toBeUndefined()
  })
})

describe('failStep', () => {
  it('marks a step failed and records the error code', async () => {
    const db = fakeD1()
    await getOrCreateActiveRun(db, runInput())
    await claimStep(db, claimInput())

    const failed = await failStep(db, {
      runId: 'r-1',
      stage: 'interview.prd-core',
      owner: 'req-a',
      errorCode: 'LLM_UNAVAILABLE',
    })

    expect(failed).toEqual({ ok: true })
    const step = await getStep(db, 'r-1', 'interview.prd-core')
    expect(step?.status).toBe('failed')
    expect(step?.errorCode).toBe('LLM_UNAVAILABLE')
    expect(step?.leaseOwner).toBeUndefined()
  })

  it('records a refusal distinctly from a failure', async () => {
    const db = fakeD1()
    await getOrCreateActiveRun(db, runInput())
    await claimStep(db, claimInput())

    await failStep(db, {
      runId: 'r-1',
      stage: 'interview.prd-core',
      owner: 'req-a',
      status: 'refused',
      errorCode: 'LLM_REFUSED',
    })

    expect((await getStep(db, 'r-1', 'interview.prd-core'))?.status).toBe('refused')
  })

  it('refuses a failure report from a caller that lost the lease', async () => {
    const db = fakeD1()
    await getOrCreateActiveRun(db, runInput())
    await claimStep(db, claimInput({ owner: 'req-a', leaseMs: 1_000 }))
    await claimStep(db, claimInput({ owner: 'req-b', now: LATER(2_000) }))

    const late = await failStep(db, {
      runId: 'r-1',
      stage: 'interview.prd-core',
      owner: 'req-a',
      errorCode: 'LLM_TIMEOUT',
    })

    expect(late).toEqual({ ok: false, reason: 'lease-lost' })
    expect((await getStep(db, 'r-1', 'interview.prd-core'))?.status).toBe('running')
  })
})

/* --------------------------------------------------------------------------------------
 * Cancellation
 * ------------------------------------------------------------------------------------ */

describe('cancelRun', () => {
  it('pauses the run and marks every running step cancelled', async () => {
    const db = fakeD1()
    const run = await getOrCreateActiveRun(db, runInput({ kind: 'generation' }))
    await claimStep(db, claimInput({ stage: 'generate.screens', part: 0 }))
    await claimStep(db, claimInput({ stage: 'generate.screens', part: 1 }))

    await cancelRun(db, run.id)

    expect((await getRun(db, run.id))?.status).toBe('paused')
    expect((await listSteps(db, run.id)).every((s) => s.status === 'cancelled')).toBe(true)
  })

  it('leaves finished steps alone', async () => {
    const db = fakeD1()
    const run = await getOrCreateActiveRun(db, runInput())
    await claimStep(db, claimInput({ stage: 'interview.prd-core' }))
    await saveStepArtifact(db, {
      runId: run.id,
      stage: 'interview.prd-core',
      owner: 'req-a',
      artifact: { summary: 'selesai' },
    })
    await claimStep(db, claimInput({ stage: 'interview.prd-supplement' }))

    await cancelRun(db, run.id)

    expect((await getStep(db, run.id, 'interview.prd-core'))?.status).toBe('done')
    expect((await getStep(db, run.id, 'interview.prd-supplement'))?.status).toBe('cancelled')
  })

  it('is idempotent', async () => {
    const db = fakeD1()
    const run = await getOrCreateActiveRun(db, runInput())

    await cancelRun(db, run.id)
    await cancelRun(db, run.id)
    expect((await getRun(db, run.id))?.status).toBe('paused')
  })

  it('does not cancel a run that already finished', async () => {
    const db = fakeD1()
    const run = await getOrCreateActiveRun(db, runInput())
    await setRunStatus(db, run.id, 'done')

    await cancelRun(db, run.id)
    expect((await getRun(db, run.id))?.status).toBe('done')
  })
})

/* --------------------------------------------------------------------------------------
 * Resume
 * ------------------------------------------------------------------------------------ */

describe('resume after interruption', () => {
  it('reports completed steps as cached and leaves the rest claimable', async () => {
    const db = fakeD1()
    const run = await getOrCreateActiveRun(db, runInput())

    await claimStep(db, claimInput({ stage: 'interview.prd-core' }))
    await saveStepArtifact(db, {
      runId: run.id,
      stage: 'interview.prd-core',
      owner: 'req-a',
      artifact: { summary: 'inti' },
    })
    // A second stage was in flight when the tab died.
    await claimStep(db, claimInput({ stage: 'interview.prd-supplement', leaseMs: 1_000 }))

    // Resume: a new request id, after the old lease expired.
    const core = await claimStep(
      db,
      claimInput({ stage: 'interview.prd-core', owner: 'req-b', now: LATER(2_000) }),
    )
    const supplement = await claimStep(
      db,
      claimInput({ stage: 'interview.prd-supplement', owner: 'req-b', now: LATER(2_000) }),
    )

    expect(core).toMatchObject({ ok: false, reason: 'cached' })
    expect(supplement.ok).toBe(true)
    if (!supplement.ok) return
    expect(supplement.step.attempts).toBe(2)
  })

  it('resumes a paused run once it is set back to running', async () => {
    const db = fakeD1()
    const run = await getOrCreateActiveRun(db, runInput())
    await claimStep(db, claimInput())
    await cancelRun(db, run.id)

    await setRunStatus(db, run.id, 'running')

    const reclaimed = await claimStep(db, claimInput({ owner: 'req-b', now: LATER(100_000) }))
    expect(reclaimed.ok).toBe(true)
  })
})

/* --------------------------------------------------------------------------------------
 * Invalidation
 * ------------------------------------------------------------------------------------ */

describe('invalidateFrom', () => {
  const order = ['plan', 'tables', 'screens', 'assemble'] as const

  const seedSteps = async (db: FakeD1) => {
    await getOrCreateActiveRun(db, runInput({ kind: 'generation' }))
    for (const stage of order) {
      await claimStep(db, claimInput({ stage, owner: 'req-a' }))
      await saveStepArtifact(db, {
        runId: 'r-1',
        stage,
        owner: 'req-a',
        artifact: { stage },
      })
    }
  }

  it('deletes the named stage and everything after it', async () => {
    const db = fakeD1()
    await seedSteps(db)

    const removed = await invalidateFrom(db, 'r-1', 'tables', order)

    expect(removed).toBe(3)
    const remaining = (await listSteps(db, 'r-1')).map((s) => s.stage)
    expect(remaining).toEqual(['plan'])
  })

  it('keeps everything when the last stage is invalidated alone', async () => {
    const db = fakeD1()
    await seedSteps(db)

    await invalidateFrom(db, 'r-1', 'assemble', order)
    /**
     * Compared as a set, not a sequence: `listSteps` orders alphabetically (it does not know
     * the pipeline sequence), so asserting an order here would be asserting a coincidence of
     * these four stage names rather than the invalidation rule.
     */
    expect((await listSteps(db, 'r-1')).map((s) => s.stage).sort()).toEqual([
      'plan',
      'screens',
      'tables',
    ])
  })

  it('removes every stage when the first one is invalidated', async () => {
    const db = fakeD1()
    await seedSteps(db)

    await invalidateFrom(db, 'r-1', 'plan', order)
    expect(await listSteps(db, 'r-1')).toEqual([])
  })

  it('refuses an unknown stage rather than deleting nothing quietly', async () => {
    const db = fakeD1()
    await seedSteps(db)

    await expect(invalidateFrom(db, 'r-1', 'bogus', order)).rejects.toThrow(RangeError)
  })

  it('does not touch another run’s steps', async () => {
    const db = fakeD1()
    await seedSteps(db)
    await getOrCreateActiveRun(db, runInput({ id: 'r-2', kind: 'interview' }))
    await claimStep(db, claimInput({ runId: 'r-2', stage: 'tables', owner: 'req-a' }))
    await saveStepArtifact(db, {
      runId: 'r-2',
      stage: 'tables',
      owner: 'req-a',
      artifact: { stage: 'tables' },
    })

    await invalidateFrom(db, 'r-1', 'plan', order)

    expect(await listSteps(db, 'r-1')).toEqual([])
    expect((await listSteps(db, 'r-2')).map((s) => s.stage)).toEqual(['tables'])
  })
})

/* --------------------------------------------------------------------------------------
 * Deletion
 * ------------------------------------------------------------------------------------ */

describe('deletePipeline', () => {
  it('removes every run and step for the project, and nothing else', async () => {
    const db = fakeD1()
    await getOrCreateActiveRun(db, runInput())
    await claimStep(db, claimInput())
    await getOrCreateActiveRun(db, runInput({ id: 'r-keep', projectId: 'p-2' }))
    await claimStep(db, claimInput({ runId: 'r-keep' }))

    await deletePipeline(db, 'p-1')

    expect(db.runRows.map((r) => r.id)).toEqual(['r-keep'])
    expect(db.stepRows.every((s) => s.run_id === 'r-keep')).toBe(true)
  })

  it('is a no-op for a project with no pipeline', async () => {
    const db = fakeD1()
    await expect(deletePipeline(db, 'p-none')).resolves.toBeUndefined()
  })
})

/* --------------------------------------------------------------------------------------
 * Read shapes
 * ------------------------------------------------------------------------------------ */

describe('reads', () => {
  it('lists steps ordered by stage then part', async () => {
    const db = fakeD1()
    await getOrCreateActiveRun(db, runInput({ kind: 'generation' }))
    await claimStep(db, claimInput({ stage: 'generate.screens', part: 1 }))
    await claimStep(db, claimInput({ stage: 'generate.screens', part: 0 }))
    await claimStep(db, claimInput({ stage: 'generate.assemble' }))

    expect((await listSteps(db, 'r-1')).map((s) => `${s.stage}#${s.part}`)).toEqual([
      'generate.assemble#0',
      'generate.screens#0',
      'generate.screens#1',
    ])
  })

  it('lists runs newest first, including superseded ones', async () => {
    const db = fakeD1()
    await getOrCreateActiveRun(db, runInput())
    await getOrCreateActiveRun(db, runInput({ id: 'r-2', transcriptHash: 'hash-b' }))

    const statuses = (await listRuns(db, 'p-1')).map((r) => r.status)
    expect(statuses).toContain('superseded')
    expect(statuses).toContain('running')
  })

  it('returns undefined for a step that was never claimed', async () => {
    const db = fakeD1()
    await getOrCreateActiveRun(db, runInput())
    expect(await getStep(db, 'r-1', 'interview.diagram')).toBeUndefined()
  })

  it('rejects a stored step whose status this build does not know', async () => {
    const db = fakeD1()
    await getOrCreateActiveRun(db, runInput())
    db.stepRows.push({
      run_id: 'r-1',
      stage: 'interview.prd-core',
      part: 0,
      status: 'teleported',
      input_hash: 'x',
      prompt_version: 'v1',
      artifact_version: 1,
      artifact: null,
      error_code: null,
      attempts: 1,
      usage_input: 0,
      usage_output: 0,
      lease_owner: null,
      lease_expires_at: null,
      started_at: null,
      updated_at: NOW.toISOString(),
    })

    await expect(listSteps(db, 'r-1')).rejects.toThrow(/unknown status/)
  })
})

/* --------------------------------------------------------------------------------------
 * Explicit non-claims
 * ------------------------------------------------------------------------------------ */

describe('what cancellation does not promise', () => {
  /**
   * Pinned as a test so a future change has to delete an assertion rather than merely forget
   * the decision. There is no provider-cancellation call anywhere in this module, and the
   * budget is not refunded on cancel.
   */
  it('keeps the reservation after a cancel, because the provider may still bill for it', async () => {
    const db = fakeD1()
    const run = await getOrCreateActiveRun(db, runInput())
    await reserveCall(db, run.id)

    await cancelRun(db, run.id)

    expect((await getRun(db, run.id))?.budgetUsed).toBe(1)
  })
})