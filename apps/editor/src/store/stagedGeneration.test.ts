import { beforeEach, describe, expect, it, vi } from 'vitest'
import { SEED_PROJECTS } from '../lib/seed'

/**
 * The staged generation slice, against a fake transport.
 *
 * Every test here asserts the same *pair* the interview slice's tests assert: what was sent to
 * the server, and what the store holds afterwards. The failures this file exists to prevent are
 * the ones where those disagree — a screen batch that is re-paid for because the loop forgot it
 * completed, a lock released while a write was still possible, or a run reported successful on
 * an application that was never assembled.
 */

const startGenerationStages = vi.fn()
const advanceGenerationStage = vi.fn()
const upsertProject = vi.fn()
const createProject = vi.fn()
const listProjects = vi.fn()
const fetchPipelineStatus = vi.fn()

vi.mock('../lib/api', async () => {
  const actual = await vi.importActual<typeof import('../lib/api')>('../lib/api')
  return {
    ...actual,
    startGenerationStages: (...args: unknown[]) => startGenerationStages(...args),
    advanceGenerationStage: (...args: unknown[]) => advanceGenerationStage(...args),
    upsertProject: (...args: unknown[]) => upsertProject(...args),
    createProject: (...args: unknown[]) => createProject(...args),
    listProjects: (...args: unknown[]) => listProjects(...args),
    fetchPipelineStatus: (...args: unknown[]) => fetchPipelineStatus(...args),
  }
})

const { useBuilder } = await import('./useBuilder')
const { ApiError } = await import('../lib/api')

const PROJECT_ID = 'p-gen'

const usage = { inputTokens: 10, outputTokens: 20, durationMs: 100 }
const budget = (spent: number, remaining = 14 - spent) => ({
  spent,
  remaining,
  maxProviderCalls: 14,
  reserved: remaining,
})

const stage = (
  name: string,
  extra: Record<string, unknown> = {},
) => ({
  mode: 'stage' as const,
  stage: name,
  outcome: 'ok' as const,
  projectId: PROJECT_ID,
  usage,
  budget: budget(1),
  ...extra,
})

/** A project the editor's own schema accepts. */
const assembledProject = {
  ...SEED_PROJECTS[0],
  id: PROJECT_ID,
  tables: [],
  screens: [
    { id: 's-plan-01', name: 'Dasbor', blocks: [{ id: 'b-1', kind: 'navbar', title: 'Dasbor' }] },
    { id: 's-plan-02', name: 'Transaksi', blocks: [{ id: 'b-2', kind: 'hero', title: 'Transaksi' }] },
  ],
}

const final = (project = assembledProject, extra: Record<string, unknown> = {}) => ({
  mode: 'final' as const,
  stage: 'generate.assemble',
  outcome: 'ok' as const,
  projectId: PROJECT_ID,
  project,
  usage,
  budget: budget(4),
  ...extra,
})

/** The active project with a brief, so the brief path is available. */
const withBrief = () => {
  const base = SEED_PROJECTS[0]!
  useBuilder.setState({
    projects: [{ ...base, id: PROJECT_ID, brief: { prd: { summary: 'Aplikasi kasir.' } } as never }],
    activeId: PROJECT_ID,
  })
}

beforeEach(() => {
  startGenerationStages.mockReset()
  advanceGenerationStage.mockReset()
  upsertProject.mockReset()
  createProject.mockReset()
  listProjects.mockReset()
  fetchPipelineStatus.mockReset()
  fetchPipelineStatus.mockResolvedValue({ active: null, interview: null, generation: null, history: [] })
  upsertProject.mockImplementation(async (project: { id: string }) => project)
  createProject.mockImplementation(async (project: { id: string }) => project)

  useBuilder.setState({
    projects: SEED_PROJECTS,
    activeId: SEED_PROJECTS[0]!.id,
    stagedGeneration: {
      state: 'idle',
      projectId: undefined,
      stage: undefined,
      batch: undefined,
      missingScreens: [],
      degraded: false,
      budget: { spent: 0, remaining: 0, maxProviderCalls: 0, canSpendCall: false },
      stages: [],
      message: '',
      started: false,
    },
    toasts: [],
  })
})

describe('runStagedGeneration — brief path', () => {
  it('starts at tables, walks every stage once, and saves by update', async () => {
    withBrief()
    startGenerationStages.mockResolvedValue(stage('generate.tables', { budget: budget(1) }))
    advanceGenerationStage
      .mockResolvedValueOnce(stage('generate.screens', { batch: { index: 0, total: 1 }, budget: budget(2) }))
      .mockResolvedValueOnce(final())

    await useBuilder.getState().runStagedGeneration('')

    // No plan on the brief path: a human already approved a PRD, so re-planning would be paying
    // to overwrite it.
    expect(startGenerationStages.mock.calls[0]![0]).toMatchObject({
      projectId: PROJECT_ID,
      brief: expect.anything(),
    })
    expect(advanceGenerationStage).toHaveBeenCalledTimes(2)
    expect(advanceGenerationStage.mock.calls.map((c) => (c[1] as { retry?: boolean } | undefined)?.retry)).toEqual([
      undefined,
      undefined,
    ])

    const state = useBuilder.getState()
    expect(state.stagedGeneration.state).toBe('done')
    expect(state.stagedGeneration.stage).toBe('generate.assemble')
    // The project already existed, so the save must be an update — an insert would split the
    // brief and the schema across two rows.
    expect(upsertProject).toHaveBeenCalledTimes(1)
    expect(createProject).not.toHaveBeenCalled()
    expect(state.projects.find((p) => p.id === PROJECT_ID)?.screens).toHaveLength(2)
  })

  it('reports the batch it is on while screens are being built', async () => {
    withBrief()
    startGenerationStages.mockResolvedValue(stage('generate.tables'))

    let seen: string | undefined
    // The first advance returns the screens answer; the *second* runs once the loop has
    // processed it, so that is where the banner must already carry the batch — not only at
    // the end of the run.
    advanceGenerationStage.mockResolvedValueOnce(
      stage('generate.screens', { batch: { index: 1, total: 3 } }),
    )
    advanceGenerationStage.mockImplementationOnce(async () => {
      seen = useBuilder.getState().stagedGeneration.message
      return final()
    })

    await useBuilder.getState().runStagedGeneration('')

    expect(seen).toContain('batch 2 dari 3')
  })
})

describe('runStagedGeneration — prompt path', () => {
  it('starts at plan, adopts the minted project, and inserts a new row', async () => {
    useBuilder.setState({ projects: [] as never, activeId: '' })
    startGenerationStages.mockResolvedValue(stage('generate.plan', { projectId: 'p-minted' }))
    advanceGenerationStage
      .mockResolvedValueOnce(stage('generate.tables', { projectId: 'p-minted' }))
      .mockResolvedValueOnce(stage('generate.screens', { projectId: 'p-minted', batch: { index: 0, total: 1 } }))
      .mockResolvedValueOnce(
        final({ ...assembledProject, id: 'p-minted' }),
      )

    useBuilder.setState((s) => ({ stagedGeneration: { ...s.stagedGeneration, projectId: undefined } }))
    // `startGenerationStages` call below uses the prompt path because the active project has no
    // brief; ensure the active project is undefined so the branch is unambiguous.
    useBuilder.setState({ projects: [], activeId: 'p-gone' })

    await useBuilder.getState().runStagedGeneration('sistem kasir untuk warung kecil')

    expect(startGenerationStages.mock.calls[0]![0]).toEqual({
      prompt: 'sistem kasir untuk warung kecil',
    })
    // Every later call addresses the id the first answer minted, not the empty active id.
    expect(advanceGenerationStage.mock.calls.every((c) => c[0] === 'p-minted')).toBe(true)

    const state = useBuilder.getState()
    expect(state.stagedGeneration.state).toBe('done')
    expect(createProject).toHaveBeenCalledTimes(1)
    expect(upsertProject).not.toHaveBeenCalled()
    expect(state.activeId).toBe('p-minted')
  })

  it('refuses a description too short to derive a schema, without spending a call', async () => {
    await useBuilder.getState().runStagedGeneration('pendek')

    expect(startGenerationStages).not.toHaveBeenCalled()
    expect(useBuilder.getState().stagedGeneration.state).toBe('failed')
    expect(useBuilder.getState().stagedGeneration.message).toContain('terlalu pendek')
  })
})

describe('failure and resume', () => {
  it('stops on a rejected stage, releases the lock, and keeps what succeeded', async () => {
    withBrief()
    startGenerationStages.mockResolvedValue(stage('generate.tables'))
    advanceGenerationStage.mockResolvedValueOnce(
      stage('generate.screens', { batch: { index: 0, total: 3 }, missingScreens: ['s-plan-01'] }),
    )
    advanceGenerationStage.mockRejectedValueOnce(new ApiError('LLM_TIMEOUT', 'Model tidak menjawab.', 504))

    await useBuilder.getState().runStagedGeneration('')

    const state = useBuilder.getState()
    expect(state.stagedGeneration.state).toBe('failed')
    expect(state.stagedGeneration.message).toBe('Model tidak menjawab.')
    // `started` stays true: a reload must know a run began, so it offers to resume rather than
    // to start over.
    expect(state.stagedGeneration.started).toBe(true)
    expect(state.stagedGeneration.missingScreens).toEqual(['s-plan-01'])
  })

  it('surfaces a 422 issue list so the failure names the offending field', async () => {
    withBrief()
    startGenerationStages.mockRejectedValue(
      new ApiError('INVALID_SCHEMA', 'Struktur tidak sesuai kontrak.', 422, [
        { path: 'screens.0.blocks.1.kind', message: 'tidak dikenal' },
      ]),
    )

    await useBuilder.getState().runStagedGeneration('')

    expect(useBuilder.getState().stagedGeneration.issues).toEqual([
      { path: 'screens.0.blocks.1.kind', message: 'tidak dikenal' },
    ])
  })

  it('resumes with `retry` and the requested batch, so completed screens are not re-paid', async () => {
    withBrief()
    useBuilder.setState((s) => ({
      stagedGeneration: {
        ...s.stagedGeneration,
        state: 'failed',
        projectId: PROJECT_ID,
        started: true,
      },
    }))
    advanceGenerationStage.mockResolvedValue(final())

    await useBuilder.getState().resumeStagedGeneration()

    expect(advanceGenerationStage.mock.calls[0]).toEqual([PROJECT_ID, { retry: true }])
  })

  it('forwards a batch to a screens retry', async () => {
    withBrief()
    useBuilder.setState((s) => ({
      stagedGeneration: { ...s.stagedGeneration, state: 'failed', projectId: PROJECT_ID, started: true },
    }))
    advanceGenerationStage.mockResolvedValue(final())

    await useBuilder.getState().resumeStagedGeneration({ batch: 2 })

    expect(advanceGenerationStage.mock.calls[0]).toEqual([PROJECT_ID, { retry: true, batch: 2 }])
  })

  it('resume is a no-op while the run is still going, or without a project', async () => {
    await useBuilder.getState().resumeStagedGeneration()
    expect(advanceGenerationStage).not.toHaveBeenCalled()

    useBuilder.setState((s) => ({
      stagedGeneration: { ...s.stagedGeneration, state: 'running', projectId: PROJECT_ID },
    }))
    await useBuilder.getState().resumeStagedGeneration()
    expect(advanceGenerationStage).not.toHaveBeenCalled()
  })

  it('stops rather than looping when the same stage answers twice', async () => {
    withBrief()
    startGenerationStages.mockResolvedValue(stage('generate.tables'))
    // Every advance answers `generate.tables` again — a stuck run.
    advanceGenerationStage.mockResolvedValue(stage('generate.tables'))

    await useBuilder.getState().runStagedGeneration('')

    expect(useBuilder.getState().stagedGeneration.state).toBe('failed')
    expect(useBuilder.getState().stagedGeneration.message).toContain('tahap yang sama')
  })

  it('stops when the generation pool is spent', async () => {
    withBrief()
    startGenerationStages.mockResolvedValue(stage('generate.tables', { budget: budget(14, 0) }))
    advanceGenerationStage.mockResolvedValue(stage('generate.screens'))

    await useBuilder.getState().runStagedGeneration('')

    expect(useBuilder.getState().stagedGeneration.state).toBe('failed')
    expect(useBuilder.getState().stagedGeneration.message).toContain('Kuota')
    expect(advanceGenerationStage).not.toHaveBeenCalled()
  })

  it('does not call an unreadable budget an exhausted one', async () => {
    withBrief()
    // Every number zero is the parser's "no budget in the answer" shape, not a spent pool.
    startGenerationStages.mockResolvedValue(
      stage('generate.tables', { budget: { spent: 0, remaining: 0, maxProviderCalls: 0 } }),
    )
    advanceGenerationStage.mockResolvedValue(stage('generate.screens'))

    await useBuilder.getState().runStagedGeneration('')

    expect(useBuilder.getState().stagedGeneration.state).toBe('failed')
    // The three words that send the user to wait for an allowance that was never the problem
    // must not appear; the server's silence about the pool is what is reported.
    expect(useBuilder.getState().stagedGeneration.message).not.toContain('habis')
  })

  it('marks the run as stopped without discarding its progress', async () => {
    withBrief()
    useBuilder.setState((s) => ({
      stagedGeneration: {
        ...s.stagedGeneration,
        state: 'running',
        projectId: PROJECT_ID,
        started: true,
        missingScreens: ['s-plan-03'],
      },
    }))

    useBuilder.getState().stopStagedGeneration()

    const state = useBuilder.getState().stagedGeneration
    expect(state.state).toBe('failed')
    expect(state.started).toBe(true)
    expect(state.missingScreens).toEqual(['s-plan-03'])
  })
})

describe('a degraded run', () => {
  it('still assembles, and says which screens are missing', async () => {
    withBrief()
    startGenerationStages.mockResolvedValue(stage('generate.tables'))
    advanceGenerationStage.mockResolvedValueOnce(stage('generate.screens', { batch: { index: 0, total: 2 } }))
    advanceGenerationStage.mockResolvedValueOnce(
      final(assembledProject, { degraded: true, missingScreens: ['s-plan-03', 's-plan-04'] }),
    )

    await useBuilder.getState().runStagedGeneration('')

    const state = useBuilder.getState()
    expect(state.stagedGeneration.state).toBe('done')
    expect(state.stagedGeneration.degraded).toBe(true)
    expect(state.stagedGeneration.missingScreens).toEqual(['s-plan-03', 's-plan-04'])
    // The toast is a warning, not a success: the app exists but is incomplete.
    expect(state.toasts[state.toasts.length - 1]?.tone).toBe('warn')
  })
})

describe('the editing lock', () => {
  it('blocks an autosave while the run is going, and says why', async () => {
    // The run must name the *active* project: the lock is per-project, not global. The row has
    // to be in the list too — `activeProject()` falls back to `projects[0]` on a stale id.
    useBuilder.setState((s) => ({
      projects: [{ ...SEED_PROJECTS[0]!, id: PROJECT_ID, tables: [], screens: [] }],
      activeId: PROJECT_ID,
      stagedGeneration: { ...s.stagedGeneration, state: 'running', projectId: PROJECT_ID },
    }))

    useBuilder.getState().updateBlock('b-1', { title: 'x' })
    // `updateBlock` schedules `persistActive` without awaiting it; let it run.
    await Promise.resolve()

    expect(upsertProject).not.toHaveBeenCalled()
    expect(useBuilder.getState().saveError).toContain('dikunci')
  })

it('saves again once the run has settled', async () => {
    useBuilder.setState((s) => ({
      stagedGeneration: { ...s.stagedGeneration, state: 'done', projectId: PROJECT_ID },
    }))

    useBuilder.getState().updateBlock('b-1', { title: 'x' })
    await Promise.resolve()

    expect(upsertProject).toHaveBeenCalledTimes(1)
    expect(useBuilder.getState().saveError).toBeNull()
  })

it('does not lock a project the run is not for', async () => {
  useBuilder.setState((s) => ({
    projects: [{ ...SEED_PROJECTS[0]!, id: 'p-other', tables: [], screens: [] }],
    activeId: 'p-other',
    stagedGeneration: { ...s.stagedGeneration, state: 'running', projectId: 'p-different' },
  }))

  useBuilder.getState().updateBlock('b-1', { title: 'x' })
  await Promise.resolve()

  // A run for `p-different` must not lock `p-other`. The lock belongs to the project the
  // slice names, not to whichever project is currently active.
  expect(upsertProject).toHaveBeenCalledTimes(1)
  expect(useBuilder.getState().saveError).toBeNull()
})
})

describe('syncGenerationStatus', () => {
  it('reconstructs a started run from the server record after a reload', async () => {
    fetchPipelineStatus.mockResolvedValue({
      active: null,
      interview: null,
      generation: {
        runId: 'r-1',
        projectId: PROJECT_ID,
        kind: 'generation',
        status: 'paused',
        budget: { used: 5, reserved: 2, cap: 14, remaining: 9 },
        stages: [
          { stage: 'generate.plan', part: 0, status: 'done', attempts: 1, hasArtifact: true },
          { stage: 'generate.screens', part: 0, status: 'failed', attempts: 2, hasArtifact: false },
        ],
        counts: { done: 1, failed: 1, cancelled: 0, pending: 2, running: 0 },
      },
      history: [],
    })
    useBuilder.setState({ activeId: PROJECT_ID })

    await useBuilder.getState().syncGenerationStatus(PROJECT_ID)

    const state = useBuilder.getState().stagedGeneration
    expect(state.started).toBe(true)
    expect(state.budget.spent).toBe(5)
    expect(state.budget.reserved).toBe(2)
    expect(state.stages.map((s) => s.status)).toEqual(['done', 'failed'])
    // The failure is named by its stage, so the resume button can say what will be re-run.
    expect(state.stage).toBe('generate.screens')
  })

  it('ignores a status answer for a project the user has left', async () => {
    fetchPipelineStatus.mockResolvedValue({
      active: null,
      interview: null,
      generation: {
        runId: 'r-1',
        projectId: 'p-other',
        kind: 'generation',
        status: 'running',
        budget: { used: 1, cap: 14, remaining: 13 },
        stages: [],
        counts: { done: 0, failed: 0, cancelled: 0, pending: 0, running: 0 },
      },
      history: [],
    })
    useBuilder.setState({ activeId: 'p-different' })

    await useBuilder.getState().syncGenerationStatus('p-other')

    expect(useBuilder.getState().stagedGeneration.started).toBe(false)
  })

  it('is silent when the status read fails, so a good local state is not discarded', async () => {
    fetchPipelineStatus.mockRejectedValue(new Error('offline'))
    useBuilder.setState((s) => ({
      stagedGeneration: { ...s.stagedGeneration, state: 'failed', message: 'tetap' },
    }))

    await expect(useBuilder.getState().syncGenerationStatus(PROJECT_ID)).resolves.toBeUndefined()
    expect(useBuilder.getState().stagedGeneration.message).toBe('tetap')
  })
})