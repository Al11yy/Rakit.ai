import { beforeEach, describe, expect, it, vi } from 'vitest'
import { advanceGenerationStage, startGenerationStages } from './api'
import { SEED_PROJECTS } from './seed'

/**
 * The staged generation client, against a stubbed `fetch`.
 *
 * The parser is the part worth pinning. A staged generation answers in two shapes — `stage`
 * answers that carry progress but no project, and one `final` answer that carries the assembled
 * project — and the store's loop stops or continues on the difference. A parser that read one
 * as the other would either loop on a finished run or hand the preview a half-built tree.
 */

const fetchMock = vi.fn()

beforeEach(() => {
  fetchMock.mockReset()
  vi.stubGlobal('fetch', fetchMock)
})

const jsonResponse = (status: number, body: unknown) =>
  new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } })

const ok = (data: unknown) => jsonResponse(200, { data, error: null })

/** The generation pool: 14 calls, kept apart from the interview's 14. */
const budget = { spent: 3, remaining: 11, maxProviderCalls: 14, reserved: 4 }
const usage = { inputTokens: 1, outputTokens: 0, durationMs: 3 }
const projectId = 'p-session'

/** A project the editor's own schema accepts; reused so the final-stage tests share a fixture. */
const validProject = {
  ...SEED_PROJECTS[0],
  tables: [],
  screens: [
    { id: 's-plan-01', name: 'Dasbor', blocks: [{ id: 'b-1', kind: 'navbar', title: 'Dasbor' }] },
  ],
}

describe('startGenerationStages', () => {
  it('posts the description to the staged endpoint, and nothing it was not given', async () => {
    fetchMock.mockResolvedValue(
      ok({ mode: 'stage', stage: 'generate.plan', outcome: 'ok', projectId, usage, budget }),
    )

    await startGenerationStages({ prompt: 'Aplikasi booking bengkel' })

    const [url, init] = fetchMock.mock.calls[0] as [string, RequestInit]
    expect(url).toContain('/api/v1/generate/stages')
    expect(init.method).toBe('POST')
    // No `brief`, `interview` or `projectId` key: each is sent only when present, so the server
    // can tell a prompt-driven generation from a brief-driven one by what the body carries.
    expect(JSON.parse(init.body as string)).toEqual({ prompt: 'Aplikasi booking bengkel' })
  })

  it('forwards the brief, the transcript and the project id when a PRD drives the call', async () => {
    fetchMock.mockResolvedValue(
      ok({ mode: 'stage', stage: 'generate.tables', outcome: 'ok', projectId, usage, budget }),
    )

    await startGenerationStages({
      prompt: '',
      projectId,
      brief: { prd: { summary: 's' } } as never,
      interview: { idea: 'i', turns: [] } as never,
    })

    expect(JSON.parse((fetchMock.mock.calls[0] as [string, RequestInit])[1].body as string)).toEqual(
      expect.objectContaining({
        projectId,
        brief: { prd: { summary: 's' } },
        interview: { idea: 'i', turns: [] },
      }),
    )
  })

  it('reports the stage and the project id the server minted', async () => {
    fetchMock.mockResolvedValue(
      ok({ mode: 'stage', stage: 'generate.plan', outcome: 'ok', projectId: 'p-new', usage, budget }),
    )

    const result = await startGenerationStages({ prompt: 'Aplikasi booking bengkel' })

    expect(result.mode).toBe('stage')
    expect(result.stage).toBe('generate.plan')
    expect(result.projectId).toBe('p-new')
    expect(result.budget).toEqual(budget)
  })
})

describe('advanceGenerationStage', () => {
  it('addresses the project by path and sends an empty body by default', async () => {
    fetchMock.mockResolvedValue(
      ok({ mode: 'stage', stage: 'generate.tables', outcome: 'ok', projectId, usage, budget }),
    )

    await advanceGenerationStage(projectId)

    const [url, init] = fetchMock.mock.calls[0] as [string, RequestInit]
    expect(url).toContain(`/api/v1/projects/${projectId}/generate/stages`)
    expect(init.method).toBe('POST')
    // No `retry` key at all, for the same reason the interview client omits it: presence is not
    // consent, and a retry re-spends a call the user has to agree to first.
    expect(JSON.parse(init.body as string)).toEqual({})
  })

  it('sends `retry: true` and the batch only when the caller names them', async () => {
    fetchMock.mockResolvedValue(
      ok({ mode: 'stage', stage: 'generate.screens', outcome: 'ok', projectId, usage, budget }),
    )

    await advanceGenerationStage(projectId, { retry: true, batch: 2 })

    const [, init] = fetchMock.mock.calls[0] as [string, RequestInit]
    expect(JSON.parse(init.body as string)).toEqual({ retry: true, batch: 2 })
  })

  it('escapes the project id in the URL', async () => {
    fetchMock.mockResolvedValue(
      ok({ mode: 'stage', stage: 'generate.tables', outcome: 'ok', projectId, usage, budget }),
    )

    await advanceGenerationStage('p/a b')

    const [url] = fetchMock.mock.calls[0] as [string, RequestInit]
    expect(url).toContain('/api/v1/projects/p%2Fa%20b/generate/stages')
  })

  it('reads a screens stage as progress, with the batch it is on', async () => {
    fetchMock.mockResolvedValue(
      ok({
        mode: 'stage',
        stage: 'generate.screens',
        outcome: 'ok',
        batch: { index: 1, total: 3 },
        projectId,
        usage,
        budget,
      }),
    )

    const result = await advanceGenerationStage(projectId)

    if (result.mode !== 'stage') throw new Error('expected a stage result')
    expect(result.stage).toBe('generate.screens')
    expect(result.batch).toEqual({ index: 1, total: 3 })
    expect(result.outcome).toBe('ok')
  })

  it('reports `stage: null` as such rather than inventing a name', async () => {
    fetchMock.mockResolvedValue(
      ok({ mode: 'stage', stage: null, outcome: 'ok', projectId, usage, budget }),
    )

    const result = await advanceGenerationStage(projectId)

    expect(result.stage).toBeNull()
  })

  it('ignores a stage name this build does not recognise', async () => {
    fetchMock.mockResolvedValue(
      ok({ mode: 'stage', stage: 'generate.something-new', outcome: 'ok', projectId, usage, budget }),
    )

    const result = await advanceGenerationStage(projectId)

    // `null`, not the raw identifier: the progress line would otherwise print it verbatim.
    expect(result.stage).toBeNull()
  })

  it('drops a non-string entry from `missingScreens` rather than rendering undefined', async () => {
    fetchMock.mockResolvedValue(
      ok({
        mode: 'stage',
        stage: 'generate.screens',
        outcome: 'ok',
        missingScreens: ['s-plan-05', 7, null],
        projectId,
        usage,
        budget,
      }),
    )

    const result = await advanceGenerationStage(projectId)

    expect(result.missingScreens).toEqual(['s-plan-05'])
  })

  it('keeps a `failed` outcome rather than reading it as progress', async () => {
    fetchMock.mockResolvedValue(
      ok({ mode: 'stage', stage: 'generate.tables', outcome: 'failed', projectId, usage, budget }),
    )

    const result = await advanceGenerationStage(projectId)

    // The loop's guard stops on it; treating it as a stage that ran would ask for the next one
    // against an unfinished prerequisite.
    expect(result.outcome).toBe('failed')
  })

  it('accepts the assembled project on the final stage, validated by the editor schema', async () => {
    fetchMock.mockResolvedValue(
      ok({
        mode: 'final',
        stage: 'generate.assemble',
        outcome: 'ok',
        projectId,
        project: validProject,
        usage,
        budget,
      }),
    )

    const result = await advanceGenerationStage(projectId)

    expect(result.mode).toBe('final')
    expect(result.project?.id).toBe(validProject.id)
    // Re-validated, so unknown keys are stripped and defaults applied exactly as `/generate`'s
    // answer is — the preview renders one shape and this is where that shape is enforced.
    expect(result.project?.screens[0]?.id).toBe('s-plan-01')
  })

  it('rejects a final answer whose project fails the editor schema', async () => {
    fetchMock.mockResolvedValue(
      ok({
        mode: 'final',
        stage: 'generate.assemble',
        outcome: 'ok',
        project: { name: 'x' },
        projectId,
        usage,
        budget,
      }),
    )

    await expect(advanceGenerationStage(projectId)).rejects.toMatchObject({
      name: 'ApiError',
      code: 'UNRENDERABLE_PAYLOAD',
    })
  })

  it('rejects a final answer that carries no project', async () => {
    fetchMock.mockResolvedValue(
      ok({ mode: 'final', stage: 'generate.assemble', outcome: 'ok', projectId, usage, budget }),
    )

    // A final answer without a project is a protocol mismatch, not an empty application.
    await expect(advanceGenerationStage(projectId)).rejects.toMatchObject({
      code: 'UNRENDERABLE_PAYLOAD',
    })
  })

  it('rejects an unknown mode instead of guessing', async () => {
    fetchMock.mockResolvedValue(ok({ mode: 'something', projectId, usage, budget }))

    await expect(advanceGenerationStage(projectId)).rejects.toMatchObject({
      code: 'UNRENDERABLE_PAYLOAD',
    })
  })

  it('surfaces a refusal as LLM_REFUSED', async () => {
    fetchMock.mockResolvedValue(ok({ refusal: { reason: 'Tidak bisa dibuat.' } }))

    await expect(advanceGenerationStage(projectId)).rejects.toMatchObject({
      name: 'ApiError',
      code: 'LLM_REFUSED',
      message: 'Tidak bisa dibuat.',
    })
  })

  it('surfaces a server error envelope as an ApiError with the server code', async () => {
    fetchMock.mockResolvedValue(
      jsonResponse(504, {
        data: null,
        error: { code: 'LLM_TIMEOUT', message: 'Model tidak menjawab.', details: undefined },
      }),
    )

    await expect(advanceGenerationStage(projectId)).rejects.toMatchObject({
      name: 'ApiError',
      code: 'LLM_TIMEOUT',
    })
  })

  it('reports a budget-less stage with no allowance rather than a fresh one', async () => {
    fetchMock.mockResolvedValue(
      ok({ mode: 'stage', stage: 'generate.plan', outcome: 'ok', projectId, usage }),
    )

    const result = await advanceGenerationStage(projectId)

    // Zero, not the cap: claiming an allowance on an unreadable answer would offer a retry the
    // server would refuse.
    expect(result.budget).toEqual({ spent: 0, remaining: 0, maxProviderCalls: 0 })
  })
})
