import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { startStage, stage, type StageOutcome } from './stage-log'

/**
 * The timing and logging contract.
 *
 * These tests use a controlled clock rather than `vi.useFakeTimers()` where possible, because
 * what is being asserted is "the number reported equals the time the clock advanced" — a claim a
 * manual clock proves exactly and a real one only approximates.
 */

/** Capture the JSON lines `logger` writes, without touching the real stdout stream. */
function captureLogs(): { lines: Array<Record<string, unknown>>; restore: () => void } {
  const lines: Array<Record<string, unknown>> = []

  const info = vi.spyOn(console, 'log').mockImplementation((line: unknown) => {
    lines.push(JSON.parse(String(line)) as Record<string, unknown>)
  })
  const warn = vi.spyOn(console, 'warn').mockImplementation((line: unknown) => {
    lines.push(JSON.parse(String(line)) as Record<string, unknown>)
  })
  const error = vi.spyOn(console, 'error').mockImplementation((line: unknown) => {
    lines.push(JSON.parse(String(line)) as Record<string, unknown>)
  })

  return {
    lines,
    restore: () => {
      info.mockRestore()
      warn.mockRestore()
      error.mockRestore()
    },
  }
}

describe('startStage', () => {
  let logs: ReturnType<typeof captureLogs>

  beforeEach(() => {
    logs = captureLogs()
  })

  afterEach(() => {
    logs.restore()
  })

  it('reports the elapsed time from the injected clock', () => {
    let now = 1_000
    const timer = startStage({ stage: 'interview.prd-core' }, () => now)

    now += 4_321
    timer.finish('ok')

    expect(logs.lines).toHaveLength(1)
    expect(logs.lines[0]?.durationMs).toBe(4_321)
  })

  it('never reports a negative duration, even if the clock steps backwards', () => {
    // A monotonic clock is the normal case; a VM suspending and resuming is the real one. A
    // negative duration would be a nonsense figure in a latency chart, not a useful warning.
    let now = 5_000
    const timer = startStage({ stage: 'generate.plan' }, () => now)

    now -= 2_000
    timer.finish('ok')

    expect(logs.lines[0]?.durationMs).toBe(0)
  })

  it('carries the context fields it was given and omits the ones it was not', () => {
    const timer = startStage(
      { stage: 'generate.screens', part: 2, runId: 'r-1', requestId: 'req-1', billable: true },
      () => 0,
    )
    timer.finish('ok')

    expect(logs.lines[0]).toMatchObject({
      event: 'pipeline.stage',
      stage: 'generate.screens',
      part: 2,
      runId: 'r-1',
      requestId: 'req-1',
      outcome: 'ok',
      billable: true,
    })
  })

  it('omits `part` and `billable` when the caller did not state them', () => {
    const timer = startStage({ stage: 'interview.assemble' }, () => 0)
    timer.finish('ok')

    expect(logs.lines[0]).not.toHaveProperty('part')
    expect(logs.lines[0]).not.toHaveProperty('billable')
  })

  /**
   * One line per stage, enforced rather than hoped for. Two lines for one stage would double
   * every count in a log query, making "how many calls did this run make" unanswerable.
   */
  it('reports at most once, even if finished twice', () => {
    const timer = startStage({ stage: 'interview.prd-core' }, () => 0)

    timer.finish('ok')
    timer.finish('failed')

    expect(logs.lines).toHaveLength(1)
    expect(logs.lines[0]?.outcome).toBe('ok')
  })

  it('merges extra fields into the line', () => {
    const timer = startStage({ stage: 'generate.tables' }, () => 0)
    timer.finish('failed', { errorCode: 'LLM_UNAVAILABLE', attempts: 2 })

    expect(logs.lines[0]).toMatchObject({ errorCode: 'LLM_UNAVAILABLE', attempts: 2 })
  })

  it('logs failures and timeouts at warn, and successes at info', () => {
    const warn = vi.spyOn(console, 'warn')
    const info = vi.spyOn(console, 'log')

    startStage({ stage: 'a' }, () => 0).finish('ok')
    expect(info).toHaveBeenCalledTimes(1)
    expect(warn).not.toHaveBeenCalled()

    info.mockClear()
    for (const outcome of ['failed', 'refused', 'timeout', 'aborted'] as StageOutcome[]) {
      startStage({ stage: 'b' }, () => 0).finish(outcome)
    }
    expect(warn).toHaveBeenCalledTimes(4)
    expect(info).not.toHaveBeenCalled()

    warn.mockRestore()
    info.mockRestore()
  })

  it('does not log `cached` or `locked` as warnings — neither is a problem', () => {
    const warn = vi.spyOn(console, 'warn')

    startStage({ stage: 'a' }, () => 0).finish('cached')
    startStage({ stage: 'b' }, () => 0).finish('locked')

    expect(warn).not.toHaveBeenCalled()
    warn.mockRestore()
  })
})

describe('stage', () => {
  let logs: ReturnType<typeof captureLogs>

  beforeEach(() => {
    logs = captureLogs()
  })

  afterEach(() => {
    logs.restore()
  })

  it('returns the work’s value and records a success', async () => {
    const value = await stage({ stage: 'interview.prd-core' }, async () => 'artifact')

    expect(value).toBe('artifact')
    expect(logs.lines[0]).toMatchObject({ stage: 'interview.prd-core', outcome: 'ok' })
  })

  /**
   * The `finally` matters most here: the slowest stages are the ones that failed, and a stage
   * that throws without logging would be missing from exactly the data an operator needs.
   */
  it('logs before re-throwing a failure, and re-throws the original error', async () => {
    const boom = new Error('provider mati')

    await expect(
      stage({ stage: 'generate.tables' }, async () => {
        throw boom
      }),
    ).rejects.toBe(boom)

    expect(logs.lines).toHaveLength(1)
    expect(logs.lines[0]).toMatchObject({ outcome: 'failed', errorName: 'Error' })
  })

  it('uses the caller’s classifier to name the outcome', async () => {
    /**
     * `name` is set explicitly because a subclass that does not set it still reports `"Error"` —
     * `class Foo extends Error {}` leaves `new Foo().name === 'Error'`. The `LlmError` hierarchy
     * in this codebase does set it (`LlmTimeoutError`, `LlmMalformedError`, …), which is what
     * makes `errorName` useful in a log. Asserted here so the dependency is stated rather than
     * assumed.
     */
    class Timeoutish extends Error {
      override name = 'Timeoutish'
    }
    class Refusedish extends Error {
      override name = 'Refusedish'
    }

    await expect(
      stage(
        { stage: 'a' },
        async () => {
          throw new Timeoutish('lambat')
        },
        {
          classify: (error) =>
            error instanceof Timeoutish ? 'timeout' : error instanceof Refusedish ? 'refused' : 'failed',
        },
      ),
    ).rejects.toThrow(Timeoutish)

    expect(logs.lines[0]).toMatchObject({ outcome: 'timeout', errorName: 'Timeoutish' })
  })

  /**
   * The log carries the error's *name*, not its message. A provider message can echo a request
   * body or a hostname, both of which `conventions.md` keeps out of logs.
   */
  it('never puts the error message in the log line', async () => {
    await expect(
      stage({ stage: 'a' }, async () => {
        throw new Error('api_key=sk-rahasia-sekali')
      }),
    ).rejects.toThrow(/sk-rahasia/)

    const line = JSON.stringify(logs.lines[0])
    expect(line).not.toContain('sk-rahasia')
    expect(logs.lines[0]?.errorName).toBe('Error')
  })

  it('timestamps a scripted delay to roughly its real length', async () => {
    // Real timers here on purpose: the assertion is that the *plumbing* measures wall time, and
    // a manual clock could not observe the `await` at all.
    const value = await stage({ stage: 'c' }, async () => {
      await new Promise((resolve) => setTimeout(resolve, 30))
      return 'done'
    })

    expect(value).toBe('done')
    const duration = Number(logs.lines[0]?.durationMs)
    expect(duration).toBeGreaterThanOrEqual(20)
    expect(duration).toBeLessThan(2_000)
  })
})