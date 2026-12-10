import { beforeEach, describe, expect, it, vi } from 'vitest'
import { INTERVIEW_LIMITS, SKIPPED_ANSWER, checkInterviewInput, type InterviewBrief } from '../lib/contract'

/**
 * The interview slice of the store, against a fake transport.
 *
 * The store's job here is bookkeeping the server's budget and transcript must agree on, so every
 * test asserts the *pair*: what was sent, and what state holds afterwards. The failures this file
 * exists to prevent are the ones where those two disagree — a transcript the user believes is one
 * round shorter than the server priced it, or a budget that lets the UI offer a call the server
 * will refuse.
 */

const interviewTurn = vi.fn()
const advanceInterviewStage = vi.fn()
const upsertProject = vi.fn()
const patchInterview = vi.fn()
const listProjects = vi.fn()
const createProject = vi.fn()
const fetchPipelineStatus = vi.fn()

vi.mock('../lib/api', async () => {
  const actual = await vi.importActual<typeof import('../lib/api')>('../lib/api')
  return {
    ...actual,
    interviewTurn: (...args: unknown[]) => interviewTurn(...args),
    advanceInterviewStage: (...args: unknown[]) => advanceInterviewStage(...args),
    upsertProject: (...args: unknown[]) => upsertProject(...args),
    patchInterview: (...args: unknown[]) => patchInterview(...args),
    listProjects: (...args: unknown[]) => listProjects(...args),
    createProject: (...args: unknown[]) => createProject(...args),
    fetchPipelineStatus: (...args: unknown[]) => fetchPipelineStatus(...args),
  }
})

const { useBuilder } = await import('./useBuilder')
const { ApiError } = await import('../lib/api')

const IDEA = 'sistem kasir untuk warung kecil'

/** The project the server names on the first round, adopted and resent by the store. */
const PROJECT_ID = 'p-test-session'

/**
 * A questions-mode answer, with the budget the server would report.
 *
 * `projectId` is part of the answer because the server mints one on the first round and reports
 * it here; the store adopts it and sends it on every later round so the transcript, the budget and
 * the pipeline walk all stay on one row.
 */
const questionsReply = (questions: string[], spent: number) => ({
  mode: 'questions' as const,
  questions,
  projectId: PROJECT_ID,
  usage: { inputTokens: 10, outputTokens: 20, durationMs: 100 },
  budget: {
    spent,
    remaining: INTERVIEW_LIMITS.maxProviderCalls - spent,
    maxProviderCalls: INTERVIEW_LIMITS.maxProviderCalls,
  },
})

const brief = (): InterviewBrief => ({
  prd: {
    summary: 'Aplikasi kasir untuk warung kecil.',
    actors: [{ name: 'Kasir', description: 'Penjaga warung', canDo: ['catat transaksi'] }],
    userFlow: ['Kasir membuka aplikasi'],
    entities: [],
    businessRules: [],
    screens: [],
    outOfScope: [],
    assumptions: [],
  },
  mermaid: 'flowchart TD\n  A[Mulai] --> B[Selesai]',
})

const finalReply = (spent: number) => ({
  mode: 'final' as const,
  prd: brief(),
  mermaid: brief().mermaid,
  usage: { inputTokens: 30, outputTokens: 40, durationMs: 200 },
  budget: {
    spent,
    remaining: INTERVIEW_LIMITS.maxProviderCalls - spent,
    maxProviderCalls: INTERVIEW_LIMITS.maxProviderCalls,
  },
})

/**
 * One finalisation stage's answer, in the shape the staged endpoint returns.
 *
 * Separate from `finalReply` because the two are not interchangeable: a stage answer carries no
 * PRD at all. A fixture that returned a brief from a stage would make the loop's termination
 * untestable — it would look finished at the first stage no matter what the loop did.
 */
const stageReply = (
  /**
   * A plain `string | null`: `advanceInterviewStage` is a bare `vi.fn()` here, so nothing narrows
   * this, and one test deliberately returns a name the parser would have discarded.
   */
  stage: string | null,
  spent: number,
  options: { outcome?: 'ok' | 'cached' | 'failed'; degraded?: boolean; diagramSkipped?: boolean } = {},
) => ({
  mode: 'stage' as const,
  stage,
  outcome: options.outcome ?? 'ok',
  degraded: options.degraded ?? false,
  ...(options.diagramSkipped === true ? { diagramSkipped: true } : {}),
  projectId: PROJECT_ID,
  usage: { inputTokens: 20, outputTokens: 10, durationMs: 120 },
  budget: {
    spent,
    remaining: INTERVIEW_LIMITS.maxProviderCalls - spent,
    maxProviderCalls: INTERVIEW_LIMITS.maxProviderCalls,
  },
})

/**
 * A real in-memory `localStorage`, installed on `globalThis` for the whole file.
 *
 * Node exposes `localStorage` as a stub that throws unless `--localstorage-file` is passed, and
 * the store's reader swallows that error — which is correct for production but would make every
 * persistence assertion here pass vacuously. A working double is what lets a test prove the
 * value was actually written.
 */
function memoryStorage(): Storage {
  const map = new Map<string, string>()
  return {
    get length() {
      return map.size
    },
    clear: () => map.clear(),
    getItem: (k: string) => map.get(k) ?? null,
    key: (i: number) => [...map.keys()][i] ?? null,
    removeItem: (k: string) => void map.delete(k),
    setItem: (k: string, v: string) => void map.set(k, String(v)),
  }
}

beforeEach(() => {
  interviewTurn.mockReset()
  advanceInterviewStage.mockReset()
  upsertProject.mockReset()
  patchInterview.mockReset()
  listProjects.mockReset()
  createProject.mockReset()
  /**
   * Default: no run for any project. A test that cares about the pipeline's own record installs
   * one; every other test gets the pre-existing behaviour of "the transcript is all we know",
   * which is exactly what the store did before this read existed. Left unset it would return
   * `undefined`, and `syncPipelineStatus` would await a non-promise.
   */
  fetchPipelineStatus.mockReset()
  fetchPipelineStatus.mockResolvedValue({ active: null, interview: null, generation: null, history: [] })
  upsertProject.mockResolvedValue({ id: 'p-1', name: 'x', brief: undefined })
  useBuilder.getState().resetInterview()
  /**
   * `view` and `activeId` are part of the same singleton store, and `resetInterview` deliberately
   * leaves them alone because they are not interview state. A test that set a view would
   * otherwise leave it for the next one — which is exactly how a "defaults to builder" assertion
   * fails for a reason that has nothing to do with the code under test.
   */
  useBuilder.setState({ view: 'builder', activeId: 'p-1' })
  // A fresh store per test: a leaked preference would make a later test pass for the wrong reason.
  Object.defineProperty(globalThis, 'localStorage', {
    value: memoryStorage(),
    configurable: true,
    writable: true,
  })
})

/**
 * Start a transcript and land its first question round.
 *
 * `startInterview` deliberately sends nothing — it only opens a transcript — so the first turn is
 * a `submitAnswers` with an empty round: no questions to answer yet, which is exactly what asks
 * the server for them. Two calls, in the order the UI makes them.
 */
async function startedWithQuestions(questions = ['Siapa yang memakai?', 'Data apa yang dicatat?']) {
  interviewTurn.mockResolvedValueOnce(questionsReply(questions, 1))
  useBuilder.getState().startInterview(IDEA)
  await useBuilder.getState().submitAnswers([])
  return useBuilder.getState().interview
}

describe('startInterview', () => {
  it('refuses an idea below the contract minimum without calling the API', () => {
    useBuilder.getState().startInterview('kasir')

    expect(useBuilder.getState().interview.phase).toBe('failed')
    expect(useBuilder.getState().interview.error).toContain('pendek')
    expect(interviewTurn).not.toHaveBeenCalled()
  })

  it('starts with a fresh budget and an empty transcript', () => {
    useBuilder.getState().startInterview(IDEA)

    const { interview } = useBuilder.getState()
    expect(interview.idea).toBe(IDEA)
    expect(interview.turns).toEqual([])
    expect(interview.revisions).toBe(0)
    expect(interview.budget).toEqual({
      spent: 0,
      remaining: INTERVIEW_LIMITS.maxProviderCalls,
      maxProviderCalls: INTERVIEW_LIMITS.maxProviderCalls,
      failedCalls: 0,
    })
    expect(interview.failedCalls).toBe(0)
    expect(interview.canSpendCall).toBe(true)
  })

  /**
   * A second interview must not inherit the first one's spend. Without the reset, a user who
   * finished one transcript and started another would be refused a call they had not used.
   */
  it('discards a previous transcript rather than inheriting its budget', async () => {
    await startedWithQuestions()
    expect(useBuilder.getState().interview.budget.spent).toBe(1)

    useBuilder.getState().startInterview('aplikasi lain untuk toko kelontong')

    const { interview } = useBuilder.getState()
    expect(interview.turns).toEqual([])
    expect(interview.budget.spent).toBe(0)
    expect(interview.questions).toEqual([])
  })
})

/**
 * Drafts are the one piece of interview state the UI writes directly, so they get their own
 * checks: a keystroke must never touch `turns` (which the server prices) and must never be sent.
 */
describe('setDraft', () => {
  it('records a keystroke without touching the transcript', async () => {
    const before = await startedWithQuestions()
    expect(before.turns).toEqual([])

    useBuilder.getState().setDraft(0, 'Resepsionis')

    const { interview } = useBuilder.getState()
    expect(interview.drafts[0]).toBe('Resepsionis')
    // The whole point: a half-typed answer is not a turn, so it cannot be priced.
    expect(interview.turns).toEqual([])
    expect(interviewTurn).toHaveBeenCalledTimes(1)
  })

  it('keeps each index separate and preserves the others', async () => {
    await startedWithQuestions()

    useBuilder.getState().setDraft(0, 'pertama')
    useBuilder.getState().setDraft(1, 'kedua')

    expect(useBuilder.getState().interview.drafts).toEqual({ 0: 'pertama', 1: 'kedua' })
  })

  /**
   * A submitted round clears `drafts`, and the next round's inputs must start empty. If the object
   * were shared rather than spread, a stale index would reappear as a pre-filled answer.
   */
  it('clears drafts when a round is submitted', async () => {
    await startedWithQuestions()
    useBuilder.getState().setDraft(0, 'jawaban')

    interviewTurn.mockResolvedValueOnce(questionsReply(['Pertanyaan berikutnya?'], 2))
    await useBuilder.getState().submitAnswers(['jawaban'])

    expect(useBuilder.getState().interview.drafts).toEqual({})
  })

  it('does not leak drafts between transcripts', async () => {
    await startedWithQuestions()
    useBuilder.getState().setDraft(0, 'dari wawancara lama')

    useBuilder.getState().startInterview('aplikasi lain untuk toko kelontong')

    expect(useBuilder.getState().interview.drafts).toEqual({})
  })
})

describe('submitAnswers', () => {
  it('sends the idea, the round and the revision count', async () => {
    await startedWithQuestions()
    interviewTurn.mockResolvedValueOnce(questionsReply(['Q3?'], 2))

    await useBuilder.getState().submitAnswers(['', ''])

    const sent = interviewTurn.mock.calls[1][0]
    expect(sent.idea).toBe(IDEA)
    expect(sent.finalize).toBe(false)
    expect(sent.revisions).toBe(0)
    expect(sent.turns).toEqual([
      { question: 'Siapa yang memakai?', answer: SKIPPED_ANSWER },
      { question: 'Data apa yang dicatat?', answer: SKIPPED_ANSWER },
    ])
  })

  it('asks for the first round with an empty transcript', async () => {
    useBuilder.getState().startInterview(IDEA)
    interviewTurn.mockResolvedValueOnce(questionsReply(['Siapa?'], 1))

    await useBuilder.getState().submitAnswers([])

    const sent = interviewTurn.mock.calls[0][0]
    expect(sent.idea).toBe(IDEA)
    expect(sent.turns).toEqual([])
    expect(sent.finalize).toBe(false)
  })

  it('sends a blank answer as the skipped sentinel, not an empty string', async () => {
    await startedWithQuestions()
    interviewTurn.mockResolvedValueOnce(questionsReply(['Q3?'], 2))

    await useBuilder.getState().submitAnswers(['', '   '])

    for (const turn of useBuilder.getState().interview.turns) {
      expect(turn.answer).toBe(SKIPPED_ANSWER)
    }
  })

  it('trims an answer and keeps its text when one is given', async () => {
    await startedWithQuestions(['Siapa?'])
    interviewTurn.mockResolvedValueOnce(questionsReply(['Q3?'], 2))

    await useBuilder.getState().submitAnswers(['   Kasir  '])

    expect(useBuilder.getState().interview.turns[0].answer).toBe('Kasir')
  })

  it('mirrors the returned questions, understood note and budget', async () => {
    interviewTurn.mockResolvedValueOnce({
      ...questionsReply(['Siapa yang memakai?'], 1),
      understood: 'Kasir mencatat penjualan.',
    })
    useBuilder.getState().startInterview(IDEA)
    await useBuilder.getState().submitAnswers([])

    const { interview } = useBuilder.getState()
    expect(interview.phase).toBe('questions')
    expect(interview.questions).toEqual(['Siapa yang memakai?'])
    expect(interview.understood).toBe('Kasir mencatat penjualan.')
    expect(interview.budget.spent).toBe(1)
    expect(interview.canSpendCall).toBe(true)
  })

  /**
   * The Wave 2 checkpoint: a failed round leaves `turns` exactly as it was.
   *
   * The retry re-sends the same answers, so the transcript the server prices is the one the user
   * believes they are continuing. Recording the round on failure would make the retry look like a
   * sixth answer to a five-question transcript.
   */
  it('rolls the transcript back to exactly its previous length on failure', async () => {
    const before = await startedWithQuestions()
    const turnsBefore = before.turns.length
    const questionsBefore = before.questions

    interviewTurn.mockRejectedValueOnce(new ApiError('LLM_TIMEOUT', 'Server terlalu lama.', 504))
    await useBuilder.getState().submitAnswers(['a', 'b'])

    const { interview } = useBuilder.getState()
    expect(interview.turns).toHaveLength(turnsBefore)
    expect(interview.turns).toEqual(before.turns)
    // The round is still on screen, so the user can correct and resend it rather than retype.
    expect(interview.questions).toEqual(questionsBefore)
  })

  /**
   * The budget mirrors the last server response rather than a local tally, so a failed round
   * cannot move it in either direction.
   *
   * The mock is a timeout deliberately: that failure *did* reach the provider, which is what
   * makes "the budget must not be credited back" a real assertion rather than a vacuous one.
   * The client cannot tell a refused round from a timed-out one, so it does the only safe thing
   * and leaves `spent` for the server's next answer to correct.
   */
  it('leaves the budget on the server count when a round times out', async () => {
    const before = await startedWithQuestions()
    const spentBefore = before.budget.spent

    interviewTurn.mockRejectedValueOnce(new ApiError('LLM_TIMEOUT', 'Server terlalu lama.', 504))
    await useBuilder.getState().submitAnswers(['a', 'b'])

    expect(useBuilder.getState().interview.budget.spent).toBe(spentBefore)
    expect(useBuilder.getState().interview.canSpendCall).toBe(true)
  })

  it('records the failure with a message and leaves the transcript readable', async () => {
    await startedWithQuestions()
    // Answer the first round so there is a real transcript to preserve.
    interviewTurn.mockResolvedValueOnce(questionsReply(['Q3?'], 2))
    await useBuilder.getState().submitAnswers(['a', 'b'])

    interviewTurn.mockRejectedValueOnce(new ApiError('LLM_TIMEOUT', 'Server terlalu lama.', 504))
    await useBuilder.getState().submitAnswers(['a', 'b'])

    const { interview } = useBuilder.getState()
    expect(interview.phase).toBe('failed')
    expect(interview.state).toBe('failed')
    expect(interview.error).toBe('Server terlalu lama.')
    // A failed interview is not an emptied one: the answers already given are still there.
    expect(interview.idea).toBe(IDEA)
    expect(interview.turns).toHaveLength(2)
  })

  it('surfaces a transport failure without inventing a server message', async () => {
    await startedWithQuestions()

    interviewTurn.mockRejectedValueOnce(new Error('fetch failed'))
    await useBuilder.getState().submitAnswers(['a', 'b'])

    const { interview } = useBuilder.getState()
    expect(interview.phase).toBe('failed')
    expect(interview.error).toContain('koneksi')
  })

  /**
   * A refusal is a *successful* call whose answer is unusable, so it takes its own phase and —
   * crucially — mirrors the budget the API attached to the error. The provider was charged.
   */
  it('records a refusal with its own phase and mirrors the attached budget', async () => {
    await startedWithQuestions()

    interviewTurn.mockRejectedValueOnce(
      new ApiError('LLM_REFUSED', 'Tidak bisa membantu itu.', 200, {
        budget: { spent: 2, remaining: 4, maxProviderCalls: 6 },
      }),
    )
    await useBuilder.getState().submitAnswers(['a', 'b'])

    const { interview } = useBuilder.getState()
    expect(interview.phase).toBe('refused')
    expect(interview.error).toBe('Tidak bisa membantu itu.')
    expect(interview.budget.spent).toBe(2)
    expect(interview.canSpendCall).toBe(true)
  })

  it('sets canSpendCall false when a refusal exhausts the budget', async () => {
    await startedWithQuestions()

    interviewTurn.mockRejectedValueOnce(
      new ApiError('LLM_REFUSED', 'Tidak bisa.', 200, {
        budget: { spent: 6, remaining: 0, maxProviderCalls: 6 },
      }),
    )
    await useBuilder.getState().submitAnswers(['a', 'b'])

    expect(useBuilder.getState().interview.canSpendCall).toBe(false)
  })

  /**
   * The Wave 2 checkpoint: at the turn cap the next call carries `finalize: true`.
   *
   * The transcript may hold at most `maxTurns` question turns, so the call that would be the sixth
   * round has to be the finalisation instead — the server refuses another question round.
   */
  it('sends finalize: true once the transcript is at the question cap', async () => {
    /**
     * Built explicitly, because the arithmetic is the point: the opening call answers nothing, so
     * it fills no turns and still costs one. Reaching a full transcript of `maxTurns` turns
     * therefore takes one opening round of two questions plus three of one — five calls, five
     * turns, and the sixth call is the finalisation. That is exactly `maxProviderCalls`, which is
     * why a session that uses all five question rounds has no headroom left for a revision.
     */
    useBuilder.getState().startInterview(IDEA)

    interviewTurn.mockResolvedValueOnce(questionsReply(['Q1?', 'Q2?'], 1))
    await useBuilder.getState().submitAnswers([])

    for (let spent = 2; spent <= 5; spent++) {
      interviewTurn.mockResolvedValueOnce(questionsReply([`Q${spent + 1}?`], spent))
      await useBuilder.getState().submitAnswers(['a'])
    }

    const { interview } = useBuilder.getState()
    expect(interview.turns).toHaveLength(INTERVIEW_LIMITS.maxTurns)
    expect(interview.budget.spent).toBe(5)
    // One call left, so the guard must not be what forces the finalisation — the cap is.
    expect(interview.canSpendCall).toBe(true)

    interviewTurn.mockResolvedValueOnce(finalReply(INTERVIEW_LIMITS.maxProviderCalls))
    await useBuilder.getState().submitAnswers(['a'])

    const lastCall = interviewTurn.mock.calls[interviewTurn.mock.calls.length - 1][0]
    expect(lastCall.finalize).toBe(true)
  })
})

describe('finalizeInterview', () => {
  it('is allowed before the cap', async () => {
    await startedWithQuestions()
    // One answered round, so the transcript is well under the cap — finalising here is the whole
    // point: a user satisfied after one round should not have to answer four more.
    interviewTurn.mockResolvedValueOnce(questionsReply(['Q3?'], 2))
    await useBuilder.getState().submitAnswers(['a', 'b'])

    interviewTurn.mockResolvedValueOnce(finalReply(3))
    await useBuilder.getState().finalizeInterview()

    const sent = interviewTurn.mock.calls[2][0]
    expect(sent.finalize).toBe(true)
    expect(sent.turns).toHaveLength(2)
    expect(sent.turns.length).toBeLessThan(INTERVIEW_LIMITS.maxTurns)
  })

  it('stores the brief and the diagram', async () => {
    await startedWithQuestions()
    interviewTurn.mockResolvedValueOnce(finalReply(2))

    await useBuilder.getState().finalizeInterview()

    const { interview } = useBuilder.getState()
    expect(interview.phase).toBe('final')
    expect(interview.brief?.prd.summary).toContain('kasir')
    expect(interview.mermaid).toContain('flowchart TD')
    // Finalising is not a revision, so the revision count must not move.
    expect(interview.revisions).toBe(0)
  })

  it('does nothing without an idea', async () => {
    await useBuilder.getState().finalizeInterview()
    expect(interviewTurn).not.toHaveBeenCalled()
  })
})

describe('reviseBrief', () => {
  async function withBrief() {
    upsertProject.mockResolvedValue({ id: 'p-1', name: 'x' })
    await startedWithQuestions()
    interviewTurn.mockResolvedValueOnce(finalReply(2))
    await useBuilder.getState().finalizeInterview()
    interviewTurn.mockClear()
    return useBuilder.getState().interview
  }

  it('sends the projection and the instruction, never the brief object', async () => {
    await withBrief()
    interviewTurn.mockResolvedValueOnce({ ...finalReply(3), prd: brief() })

    await useBuilder.getState().reviseBrief('tambah kolom alergi')

    const sent = interviewTurn.mock.calls[0][0]
    expect(sent.instruction).toBe('tambah kolom alergi')
    expect(typeof sent.brief).toBe('string')
    expect(sent.brief).toContain('Ringkasan')
    expect(sent.brief).not.toContain('{')
  })

  /**
   * The defect this feature was revised for: a revision declaring `finalize: true` consumed the
   * single finalisation slot the old counter had, so the second revision was impossible.
   */
  it('never declares finalize on a revision', async () => {
    await withBrief()
    interviewTurn.mockResolvedValue({ ...finalReply(3), prd: brief() })

    await useBuilder.getState().reviseBrief('ubah judul')
    await useBuilder.getState().reviseBrief('tambah kolom')

    for (const call of interviewTurn.mock.calls) {
      expect(call[0].finalize).toBe(false)
    }
  })

  /**
   * The Wave 2 checkpoint: two successive revisions both issue a request, the second declaring
   * `revisions: 1`.
   */
  it('issues both successive revisions, the second declaring revisions: 1', async () => {
    await withBrief()
    interviewTurn.mockResolvedValue({ ...finalReply(3), prd: brief() })

    await useBuilder.getState().reviseBrief('ubah judul')
    await useBuilder.getState().reviseBrief('tambah kolom')

    expect(interviewTurn).toHaveBeenCalledTimes(2)
    expect(interviewTurn.mock.calls[0][0].revisions).toBe(0)
    expect(interviewTurn.mock.calls[1][0].revisions).toBe(1)
    expect(useBuilder.getState().interview.revisions).toBe(2)
  })

  it('keeps the brief and updates the diagram when a revision returns one', async () => {
    await withBrief()
    const revised = { ...brief(), mermaid: 'flowchart TD\n  A[Baru] --> B[Selesai]' }
    interviewTurn.mockResolvedValueOnce({ ...finalReply(3), prd: revised, mermaid: revised.mermaid })

    await useBuilder.getState().reviseBrief('ubah diagram')

    expect(useBuilder.getState().interview.mermaid).toContain('Baru')
  })

  it('does nothing when there is no brief yet', async () => {
    useBuilder.getState().startInterview(IDEA)
    await useBuilder.getState().reviseBrief('apa saja')
    expect(interviewTurn).not.toHaveBeenCalled()
  })
})

describe('canSpendCall', () => {
  /**
   * The Wave 2 checkpoint: with `remaining: 0` mirrored from the server, neither action calls the
   * API.
   *
   * The budget is the server's, and this is what makes the client obey it — a local count would
   * be a second source of truth, which is the shape of the defect that produced the rewrite.
   */
  it('blocks submitAnswers and reviseBrief when the server reports no remaining calls', async () => {
    // Land a brief first, so `reviseBrief` has something to revise and is not skipped for that
    // unrelated reason — otherwise this test would pass without exercising the budget guard.
    await startedWithQuestions()
    interviewTurn.mockResolvedValueOnce({
      ...finalReply(INTERVIEW_LIMITS.maxProviderCalls),
      budget: { spent: INTERVIEW_LIMITS.maxProviderCalls, remaining: 0, maxProviderCalls: INTERVIEW_LIMITS.maxProviderCalls },
    })
    await useBuilder.getState().finalizeInterview()

    expect(useBuilder.getState().interview.canSpendCall).toBe(false)
    expect(useBuilder.getState().interview.brief).toBeDefined()

    interviewTurn.mockClear()
    await useBuilder.getState().submitAnswers(['a'])
    await useBuilder.getState().reviseBrief('ubah')

    expect(interviewTurn).not.toHaveBeenCalled()
  })

  it('blocks finalizeInterview as well', async () => {
    await startedWithQuestions()
    useBuilder.getState().applyInterviewResult({
      mode: 'questions',
      questions: ['Q?'],
      projectId: 'p-test',
      usage: { inputTokens: 0, outputTokens: 0, durationMs: 0 },
      budget: { spent: 6, remaining: 0, maxProviderCalls: 6 },
    })

    interviewTurn.mockClear()
    await useBuilder.getState().finalizeInterview()

    expect(interviewTurn).not.toHaveBeenCalled()
  })

  it('derives canSpendCall from the mirrored budget, not from a local counter', () => {
    useBuilder.getState().applyInterviewResult({
      mode: 'questions',
      questions: ['Q?'],
      projectId: 'p-test',
      usage: { inputTokens: 0, outputTokens: 0, durationMs: 0 },
      budget: { spent: 1, remaining: 2, maxProviderCalls: 6 },
    })

    expect(useBuilder.getState().interview.canSpendCall).toBe(true)
  })
})

describe('persistInterview', () => {
  it('attaches the brief to the active project and saves it', async () => {
    listProjects.mockResolvedValue([
      { id: 'p-1', name: 'Kasir', slug: 'kasir', prompt: '', tables: [], screens: [], tablesCount: 0, screensCount: 0, status: 'draft', updatedAt: 'baru saja' },
    ])
    await useBuilder.getState().loadProjects()
    patchInterview.mockImplementation(async (id: string, body: Record<string, unknown>) => ({
      id,
      name: 'Kasir',
      slug: 'kasir',
      prompt: '',
      tables: [],
      screens: [],
      status: 'draft',
      updatedAt: 'baru saja',
      revision: 2,
      /**
       * Faithful to the endpoint, not generous: the PATCH stores `interview` and `brief` and
       * nothing else. A mock that echoed the whole body would have hidden the bug where a brief
       * was sent on this call and silently dropped by the server.
       */
      ...(body.interview === undefined ? {} : { interview: body.interview }),
      ...(body.brief === undefined ? {} : { brief: body.brief }),
    }))

    // Drive the public path rather than poking state: the brief has to be *in* the interview for
    // the save to carry it, and only a real finalisation puts it there.
    await startedWithQuestions()
    interviewTurn.mockResolvedValueOnce(finalReply(2))
    await useBuilder.getState().finalizeInterview()

    const savedArg = patchInterview.mock.calls[patchInterview.mock.calls.length - 1][1]
    expect(savedArg.brief).toBeDefined()
    expect(useBuilder.getState().interview.unsavedNotice).toBeNull()
  })

  /**
   * The reason the save became a PATCH.
   *
   * A transcript saved from a tab that has been open across a generation still holds the
   * `screens` it had when the tab loaded. Under `PUT` that whole document went back, writing the
   * pre-generation screens over the generated ones — the user's PRD silently un-generating. The
   * save must therefore carry the fields the interview owns and nothing else, whatever the
   * in-memory project happens to hold.
   */
  it('sends only what the interview owns, so a stale tab cannot clobber screens', async () => {
    patchInterview.mockImplementation(async (id: string, body: Record<string, unknown>) => ({
      id, name: 'Kasir', slug: 'kasir', prompt: '', tables: [], screens: [],
      status: 'draft', updatedAt: 'baru saja', revision: 2, ...body,
    }))

    await startedWithQuestions(['Q?'])
    // The tab is holding a pre-generation document, as a long-open tab would.
    useBuilder.setState({
      projects: [
        {
          id: 'p-1', name: 'Kasir', slug: 'kasir', prompt: '',
          tables: [], screens: [{ id: 's-lama', name: 'Lama', blocks: [] }],
          status: 'draft', updatedAt: 'baru saja', revision: 1,
        } as never,
      ],
      activeProjectId: 'p-1',
    } as never)

    await useBuilder.getState().persistInterview()

    const body = patchInterview.mock.calls[patchInterview.mock.calls.length - 1]![1] as Record<string, unknown>
    expect(body).toHaveProperty('interview')
    expect(body).not.toHaveProperty('screens')
    expect(body).not.toHaveProperty('tables')
    expect(body).not.toHaveProperty('name')
  })

  /**
   * The brief must be *stored*, not merely sent. Asserting on the request body alone passes while
   * the server drops the field — which is exactly what happened when the save moved from `PUT` to
   * `PATCH`: the editor kept sending `brief`, the handler kept replacing only `interview`, and
   * every finalisation silently threw its PRD away. So this reads the store back, which is what
   * the user sees after a reload.
   */
  it('keeps the brief the save returned, not just the one it sent', async () => {
    const row = {
      id: 'p-1', name: 'Kasir', slug: 'kasir', prompt: '', tables: [], screens: [],
      tablesCount: 0, screensCount: 0, status: 'draft' as const, updatedAt: 'baru saja',
      revision: 1,
    }
    listProjects.mockResolvedValue([row])
    await useBuilder.getState().loadProjects()
    patchInterview.mockImplementation(async (id: string, body: Record<string, unknown>) => ({
      ...row,
      id,
      revision: 2,
      ...(body.interview === undefined ? {} : { interview: body.interview }),
      ...(body.brief === undefined ? {} : { brief: body.brief }),
    }))

    await startedWithQuestions()
    interviewTurn.mockResolvedValueOnce(finalReply(2))
    await useBuilder.getState().finalizeInterview()

    expect(patchInterview.mock.calls.some((c) => c[1]?.brief !== undefined)).toBe(true)
    // The value the server accepted is the value the editor now holds.
    expect(useBuilder.getState().activeProject()?.brief).toBeDefined()
  })

  /**
   * A save failure must not discard the brief: it is real content the user paid calls for, and
   * losing it because D1 was unreachable would spend the budget twice.
   */
  it('keeps the brief in memory and records a notice when the save fails', async () => {
    listProjects.mockResolvedValue([
      { id: 'p-1', name: 'Kasir', slug: 'kasir', prompt: '', tables: [], screens: [], tablesCount: 0, screensCount: 0, status: 'draft', updatedAt: 'baru saja' },
    ])
    await useBuilder.getState().loadProjects()

    await startedWithQuestions()
    interviewTurn.mockResolvedValueOnce(finalReply(2))
    /**
     * Every write fails, not just the first. A finalisation writes twice by design — once
     * fire-and-forget from `applyInterviewResult`, then again awaited before the first stage so
     * the stage runner reads this round's transcript. A single-shot rejection would let the
     * second write succeed and legitimately clear `unsavedNotice`, which is the correct outcome
     * for a save that eventually landed; this test is about D1 being unreachable throughout.
     */
    patchInterview.mockRejectedValue(new ApiError('SAVE_FAILED', 'D1 tidak dapat dijangkau.', 500))

    await useBuilder.getState().finalizeInterview()

    const { interview } = useBuilder.getState()
    expect(interview.brief).toBeDefined()
    expect(interview.unsavedNotice).toContain('D1')
    expect(interview.phase).toBe('final')
  })

  it('reports a notice rather than throwing when there is no project to save onto', async () => {
    listProjects.mockResolvedValue([])
    await useBuilder.getState().loadProjects()

    await useBuilder.getState().persistInterview()

    expect(useBuilder.getState().interview.unsavedNotice).toBeTruthy()
  })
})

describe('repeated and concurrent calls', () => {
  /**
   * A double-press must not buy two provider calls.
   *
   * The guard is `state === 'running'`, so the second call returns before it can build a request.
   * Without it, two clicks on "Kirim" would send the same round twice — spending two calls and
   * leaving the transcript with duplicated answers.
   */
  it('ignores a second submitAnswers while one is in flight', async () => {
    await startedWithQuestions()
    interviewTurn.mockClear()

    let resolve: (v: unknown) => void = () => {}
    interviewTurn.mockReturnValueOnce(new Promise((r) => { resolve = r as (v: unknown) => void }))

    const first = useBuilder.getState().submitAnswers(['a', 'b'])
    const second = useBuilder.getState().submitAnswers(['a', 'b'])

    expect(interviewTurn).toHaveBeenCalledTimes(1)

    resolve(questionsReply(['Q?'], 2))
    await first
    await second

    // The in-flight call still lands, and the ignored duplicate left no trace.
    expect(useBuilder.getState().interview.phase).toBe('questions')
    expect(useBuilder.getState().interview.budget.spent).toBe(2)
  })

  it('leaves state consistent when the same failed round is retried successfully', async () => {
    const before = await startedWithQuestions()

    interviewTurn.mockRejectedValueOnce(new ApiError('LLM_TIMEOUT', 'Terlalu lama.', 504))
    await useBuilder.getState().submitAnswers(['a', 'b'])
    expect(useBuilder.getState().interview.turns).toEqual(before.turns)

    interviewTurn.mockResolvedValueOnce(questionsReply(['Q berikutnya?'], 2))
    await useBuilder.getState().submitAnswers(['a', 'b'])

    const { interview } = useBuilder.getState()
    expect(interview.phase).toBe('questions')
    expect(interview.turns).toHaveLength(before.turns.length + 2)
    expect(interview.budget.spent).toBe(2)
    expect(interview.error).toBeNull()
  })

  it('clears a stale error when a retry succeeds', async () => {
    await startedWithQuestions()
    interviewTurn.mockRejectedValueOnce(new ApiError('LLM_TIMEOUT', 'Terlalu lama.', 504))
    await useBuilder.getState().submitAnswers(['a', 'b'])
    expect(useBuilder.getState().interview.error).toBeTruthy()

    interviewTurn.mockResolvedValueOnce(questionsReply(['Q?'], 2))
    await useBuilder.getState().submitAnswers(['a', 'b'])

    expect(useBuilder.getState().interview.error).toBeNull()
  })
})

/**
 * The seam this file used to miss.
 *
 * Every test above mocks `interviewTurn`, so no test ever ran the *real* contract validator over
 * what the store sends. That is how a round which filled the transcript was announced as
 * `finalize: false` and shipped: the mock happily accepted a payload the server refuses with
 * `INTERVIEW_INCOMPLETE`. These tests close that seam by running `checkInterviewInput` — the same
 * pure function the route and the service call — over the actual request bodies.
 */
describe('every request the store sends satisfies the real contract', () => {
  /**
   * Replays one full session and validates each request as it goes.
   *
   * `maxQuestionsPerRound` questions per round is the worst case the prompt permits, and it is
   * the case that broke: one round of five fills the transcript outright.
   */
  it('stays valid when each round returns the maximum number of questions', async () => {
    const perRound = INTERVIEW_LIMITS.maxQuestionsPerRound
    useBuilder.getState().startInterview(IDEA)

    // The opening call asks for questions; the server answers with a full round of five.
    interviewTurn.mockResolvedValueOnce(questionsReply(Array.from({ length: perRound }, (_, i) => `Q${i}?`), 1))
    await useBuilder.getState().submitAnswers([])

    // The user answers all five. The transcript is now exactly at the cap, so this call must be
    // the finalisation — and it must carry the answers, not drop them.
    interviewTurn.mockResolvedValueOnce(finalReply(2))
    await useBuilder.getState().submitAnswers(Array.from({ length: perRound }, () => 'a'))

    expect(interviewTurn).toHaveBeenCalledTimes(2)
    for (const [request] of interviewTurn.mock.calls) {
      const verdict = checkInterviewInput({
        idea: request.idea,
        turns: request.turns,
        finalize: request.finalize,
        revisions: request.revisions ?? 0,
        isRevision: false,
      })
      expect(verdict.ok, JSON.stringify(verdict)).toBe(true)
    }

    const last = interviewTurn.mock.calls[1][0]
    expect(last.finalize).toBe(true)
    expect(last.turns).toHaveLength(perRound)
    expect(useBuilder.getState().interview.phase).toBe('final')
  })

  it('refuses a round that would overflow, without spending a call', async () => {
    useBuilder.getState().startInterview(IDEA)

    // Opening call: an empty transcript asks for the first round, which returns one question.
    interviewTurn.mockResolvedValueOnce(questionsReply(['Q1?'], 1))
    await useBuilder.getState().submitAnswers([])

    // Answering it leaves ONE turn, and the server then offers a full round of five.
    interviewTurn.mockResolvedValueOnce(
      questionsReply(['R1?', 'R2?', 'R3?', 'R4?', 'R5?'], 2),
    )
    await useBuilder.getState().submitAnswers(['a'])
    expect(useBuilder.getState().interview.turns).toHaveLength(1)

    // One turn plus five more is six, past `maxTurns`. The prompt permits five questions in a
    // round and never tells the model how many turns are already spent, so this is reachable.
    // The guard must catch it locally: sending it would buy a provider call and a guaranteed
    // `INTERVIEW_TOO_LONG`.
    const spentBefore = useBuilder.getState().interview.budget.spent
    await useBuilder.getState().submitAnswers(['a', 'b', 'c', 'd', 'e'])

    const { interview } = useBuilder.getState()
    expect(interview.turns).toHaveLength(1)
    expect(interview.error).toBeTruthy()
    // The refused round never reached the provider, so the budget did not move.
    expect(interview.budget.spent).toBe(spentBefore)
    expect(interviewTurn).toHaveBeenCalledTimes(2)
    // Every request actually sent still satisfies the contract.
    for (const [request] of interviewTurn.mock.calls) {
      const verdict = checkInterviewInput({
        idea: request.idea,
        turns: request.turns,
        finalize: request.finalize,
        revisions: request.revisions ?? 0,
        isRevision: false,
      })
      expect(verdict.ok, JSON.stringify(verdict)).toBe(true)
    }
  })
})

/**
 * Persistence: the interview must survive a reload, and must not bleed across projects.
 *
 * These drive the real store rather than `applyInterviewResult` directly, because the defect this
 * feature exists to prevent is a *missing write* — and a test that calls the writer by hand cannot
 * see a write that the store forgot to make.
 */
describe('persistence and restore', () => {
  const projectRow = (over: Record<string, unknown> = {}) => ({
    id: 'p-1',
    name: 'Kasir',
    slug: 'kasir',
    prompt: '',
    tables: [],
    screens: [],
    tablesCount: 0,
    screensCount: 0,
    status: 'draft' as const,
    updatedAt: 'baru saja',
    ...over,
  })

  it('writes the transcript after every successful round, not only at the end', async () => {
    listProjects.mockResolvedValue([projectRow()])
    await useBuilder.getState().loadProjects()
    patchInterview.mockImplementation(async (id: string, body: Record<string, unknown>) => ({
      id,
      name: 'Kasir',
      slug: 'kasir',
      prompt: '',
      tables: [],
      screens: [],
      status: 'draft',
      updatedAt: 'baru saja',
      revision: 2,
      /**
       * Faithful to the endpoint, not generous: the PATCH stores `interview` and `brief` and
       * nothing else. A mock that echoed the whole body would have hidden the bug where a brief
       * was sent on this call and silently dropped by the server.
       */
      ...(body.interview === undefined ? {} : { interview: body.interview }),
      ...(body.brief === undefined ? {} : { brief: body.brief }),
    }))

    await startedWithQuestions()

    /**
     * Two writes now, and the order is the point.
     *
     * The first is the pre-call net: the project had no transcript, so one was written *before*
     * the provider was asked, carrying the idea but no round yet. The second is the successful
     * round that produced the questions. Asserting on the last write — not `calls[0]` — is what
     * keeps this test about "the round is stored" rather than about how many writes precede it.
     */
    expect(patchInterview).toHaveBeenCalled()
    const saved = patchInterview.mock.calls[patchInterview.mock.calls.length - 1][1]
    expect(saved.interview).toBeDefined()
    expect(saved.interview.turns).toHaveLength(0)
    expect(saved.interview.questions).toEqual(['Siapa yang memakai?', 'Data apa yang dicatat?'])

    // And the pre-call write really did happen first, with the idea but no round.
    const first = patchInterview.mock.calls[0][1]
    expect(first.interview).toBeDefined()
    expect(first.interview.idea).toBe(IDEA)
    expect(first.interview.questions).toEqual([])
  })

  it('stores the answers and clears the pending round once finalised', async () => {
    listProjects.mockResolvedValue([projectRow()])
    await useBuilder.getState().loadProjects()
    patchInterview.mockImplementation(async (id: string, body: Record<string, unknown>) => ({
      id,
      name: 'Kasir',
      slug: 'kasir',
      prompt: '',
      tables: [],
      screens: [],
      status: 'draft',
      updatedAt: 'baru saja',
      revision: 2,
      /**
       * Faithful to the endpoint, not generous: the PATCH stores `interview` and `brief` and
       * nothing else. A mock that echoed the whole body would have hidden the bug where a brief
       * was sent on this call and silently dropped by the server.
       */
      ...(body.interview === undefined ? {} : { interview: body.interview }),
      ...(body.brief === undefined ? {} : { brief: body.brief }),
    }))

    await startedWithQuestions()
    interviewTurn.mockResolvedValueOnce(finalReply(2))
    await useBuilder.getState().submitAnswers(['pemilik', 'transaksi'])

    const saved = patchInterview.mock.calls[patchInterview.mock.calls.length - 1][1]
    // The transcript survives — it is what renders the Q&A beside the PRD after a reload.
    expect(saved.interview.turns).toHaveLength(2)
    // But the unanswered round is gone: there is nothing left to answer.
    expect(saved.interview.questions).toEqual([])
    expect(saved.brief).toBeDefined()
  })

  it('restores a stored transcript, with the budget recomputed rather than trusted', async () => {
    const stored = {
      idea: IDEA,
      turns: [
        { question: 'Siapa?', answer: 'pemilik' },
        { question: 'Data?', answer: 'transaksi' },
      ],
      questions: ['Berapa cabang?'],
      understood: 'kasir warung',
      revisions: 1,
    }
    listProjects.mockResolvedValue([projectRow({ interview: stored })])
    await useBuilder.getState().loadProjects()

    const { interview } = useBuilder.getState()
    expect(interview.idea).toBe(IDEA)
    expect(interview.turns).toHaveLength(2)
    expect(interview.questions).toEqual(['Berapa cabang?'])
    expect(interview.phase).toBe('questions')
    // 2 turns + 1 revision, no brief stored, so no finalisation yet.
    expect(interview.budget.spent).toBe(3)
    expect(interview.canSpendCall).toBe(true)
  })

  it('leaves the panel alone when the target project stores no interview', async () => {
    listProjects.mockResolvedValue([
      projectRow({ id: 'p-1', interview: { idea: IDEA, turns: [], questions: ['Q?'], revisions: 0 } }),
      projectRow({ id: 'p-2', slug: 'lain' }),
    ])
    await useBuilder.getState().loadProjects()
    useBuilder.getState().setActive('p-1')
    expect(useBuilder.getState().interview.questions).toEqual(['Q?'])

    // p-2 has nothing stored, so the in-progress transcript must not be wiped.
    useBuilder.getState().setActive('p-2')
    expect(useBuilder.getState().interview.questions).toEqual(['Q?'])
  })

  it('starts a clean transcript for a brand-new project', async () => {
    listProjects.mockResolvedValue([projectRow()])
    await useBuilder.getState().loadProjects()
    await startedWithQuestions()
    expect(useBuilder.getState().interview.questions).toHaveLength(2)

    createProject.mockResolvedValue(projectRow({ id: 'p-9', slug: 'baru' }))
    await useBuilder.getState().createBlankProject()

    const { interview, view } = useBuilder.getState()
    expect(interview.questions).toEqual([])
    expect(interview.turns).toEqual([])
    expect(interview.idea).toBe('')
    // A blank project has nothing to build, so it lands where content can be made.
    expect(view).toBe('interview')
  })
})

describe('restoring an unfinished interview', () => {
  it('returns an idea-only transcript to the idea form, not to a finished-looking panel', async () => {
    listProjects.mockResolvedValue([
      {
        id: 'p-1', name: 'Kasir', slug: 'kasir', prompt: '', tables: [], screens: [],
        tablesCount: 0, screensCount: 0, status: 'draft', updatedAt: 'baru saja',
        // Started, then the first question round failed or was never asked.
        interview: { idea: IDEA, turns: [], questions: [], revisions: 0 },
      },
    ])
    await useBuilder.getState().loadProjects()

    const { interview } = useBuilder.getState()
    // `final` here would render the PRD panel with no brief; `idle` is the state that offers the
    // form, which is the only thing the user can actually do next.
    expect(interview.phase).toBe('idle')
    expect(interview.idea).toBe(IDEA)
    expect(interview.budget.spent).toBe(0)
  })

  it('restores a finished interview as final, with the brief and its mermaid', async () => {
    listProjects.mockResolvedValue([
      {
        id: 'p-1', name: 'Kasir', slug: 'kasir', prompt: '', tables: [], screens: [],
        tablesCount: 0, screensCount: 0, status: 'draft', updatedAt: 'baru saja',
        brief: brief(),
        interview: {
          idea: IDEA,
          turns: [{ question: 'Siapa?', answer: 'pemilik' }],
          questions: [],
          revisions: 0,
        },
      },
    ])
    await useBuilder.getState().loadProjects()

    const { interview } = useBuilder.getState()
    expect(interview.phase).toBe('final')
    expect(interview.brief).toBeDefined()
    expect(interview.mermaid).toBe(brief().mermaid)
    // 1 turn + the finalisation the stored brief proves.
    expect(interview.budget.spent).toBe(2)
  })
})

/**
 * The session's project id has to survive the round trip through storage.
 *
 * The staged finalisation addresses the project **by id in the request path**
 * (`POST /projects/:id/interview/stages`), so the id is not decoration — it is the only handle
 * `resumeFinalization` has. Before the transcript carried it, a reload restored the transcript,
 * the questions and the brief from the project row and still left `projectId` undefined, because
 * the row was the one place a fresh session read and it had never stored the field. The result
 * was a panel that showed work it could not continue.
 *
 * Both halves are asserted here: the write side (`persistInterview` puts it on the row) and the
 * restore side (`restoreInterview` adopts it). A test of only one would pass with the bug intact.
 */
describe('the project id survives storage', () => {
  it('writes the session project id onto the stored transcript', async () => {
    await startedWithQuestions(['Q?'])
    patchInterview.mockImplementation(async (id: string, body: Record<string, unknown>) => ({
      id,
      name: 'Kasir',
      slug: 'kasir',
      prompt: '',
      tables: [],
      screens: [],
      status: 'draft',
      updatedAt: 'baru saja',
      revision: 2,
      /**
       * Faithful to the endpoint, not generous: the PATCH stores `interview` and `brief` and
       * nothing else. A mock that echoed the whole body would have hidden the bug where a brief
       * was sent on this call and silently dropped by the server.
       */
      ...(body.interview === undefined ? {} : { interview: body.interview }),
      ...(body.brief === undefined ? {} : { brief: body.brief }),
    }))

    await useBuilder.getState().persistInterview()

    const calls = patchInterview.mock.calls
    const written = calls[calls.length - 1]?.[1] as {
      interview?: { projectId?: string }
    }
    expect(written.interview?.projectId).toBe(PROJECT_ID)
  })

  it('does not invent an id when the server never named one', async () => {
    /**
     * A transcript is stored before the first round ever answers, so `projectId` is legitimately
     * absent. Writing an empty string or a placeholder would put a value in the path that the
     * server cannot resolve, turning "no session yet" into a 404 the user cannot act on.
     */
    useBuilder.getState().startInterview(IDEA)
    patchInterview.mockImplementation(async (id: string, body: Record<string, unknown>) => ({
      id,
      name: 'Kasir',
      slug: 'kasir',
      prompt: '',
      tables: [],
      screens: [],
      status: 'draft',
      updatedAt: 'baru saja',
      revision: 2,
      /**
       * Faithful to the endpoint, not generous: the PATCH stores `interview` and `brief` and
       * nothing else. A mock that echoed the whole body would have hidden the bug where a brief
       * was sent on this call and silently dropped by the server.
       */
      ...(body.interview === undefined ? {} : { interview: body.interview }),
      ...(body.brief === undefined ? {} : { brief: body.brief }),
    }))

    await useBuilder.getState().persistInterview()

    const calls = patchInterview.mock.calls
    const written = calls[calls.length - 1]?.[1] as {
      interview?: Record<string, unknown>
    }
    expect(written.interview).toBeDefined()
    expect('projectId' in (written.interview ?? {})).toBe(false)
  })

  it('restores the id from the row, so a resumed finalisation knows where to go', async () => {
    listProjects.mockResolvedValue([
      storedRow({
        interview: {
          idea: IDEA,
          turns: [{ question: 'Siapa?', answer: 'pemilik' }],
          questions: [],
          revisions: 0,
          projectId: PROJECT_ID,
        },
      }),
    ])

    await useBuilder.getState().loadProjects()

    expect(useBuilder.getState().interview.projectId).toBe(PROJECT_ID)
  })

  it('falls back to the row being opened for a transcript stored before the field existed', async () => {
    listProjects.mockResolvedValue([
      storedRow({
        interview: {
          idea: IDEA,
          turns: [{ question: 'Siapa?', answer: 'pemilik' }],
          questions: [],
          revisions: 0,
        },
      }),
    ])

    await useBuilder.getState().loadProjects()

    /**
     * An older row has no stored id, and it is still *this* project's transcript — the row it was
     * read from. Falling back to that id keeps "Lanjutkan penyusunan" working for a session that
     * started before the field existed, which is the whole population of in-flight sessions at
     * deploy time.
     */
    expect(useBuilder.getState().interview.projectId).toBe('p-1')
  })

  it('resumes a stored finalisation after a reload, using the restored id', async () => {
    /**
     * The end-to-end shape of the bug: a refresh mid-finalisation. The row says a finalisation was
     * under way and names the project; the resume action must use that id in the path.
     */
    listProjects.mockResolvedValue([
      storedRow({
        interview: {
          idea: IDEA,
          turns: [{ question: 'Siapa?', answer: 'pemilik' }],
          questions: [],
          revisions: 0,
          projectId: PROJECT_ID,
        },
      }),
    ])
    await useBuilder.getState().loadProjects()
    useBuilder.setState((s) => ({ interview: { ...s.interview, finalizing: true } }))

    advanceInterviewStage.mockResolvedValue({
      mode: 'final',
      prd: brief().prd,
      mermaid: brief().mermaid,
      usage: { inputTokens: 1, outputTokens: 1, durationMs: 1 },
      budget: questionsReply([], 2).budget,
    })

    await useBuilder.getState().resumeFinalization()

    expect(advanceInterviewStage.mock.calls[0]?.[0]).toBe(PROJECT_ID)
  })
})

/**
 * Answers must survive a failed request.
 *
 * The failure this guards is not an edge case: an interview finalisation asks the provider for a
 * PRD, which is many times larger than a question round, so a timeout is the *likely* outcome
 * there rather than an unusual one. Before this suite existed, `submitAnswers` cleared `drafts`
 * optimistically and its catch restored only `turns` and `questions` — so a timeout silently
 * deleted every answer the user had just typed, and the view re-rendered empty boxes.
 */
describe('draft preservation across failures', () => {
  const TIMEOUT = () =>
    new ApiError('LLM_TIMEOUT', 'Penyedia AI tidak merespons dalam 60000 ms.', 504)
  const OFFLINE = () => new Error('fetch failed')

  const FIVE = ['Satu?', 'Dua?', 'Tiga?', 'Empat?', 'Lima?']
  const typed = ['jawaban satu', 'jawaban dua', 'jawaban tiga', 'jawaban empat', 'jawaban lima']

  /** Start an interview and type the whole five-answer round. */
  async function typedRound() {
    await startedWithQuestions(FIVE)
    typed.forEach((answer, i) => useBuilder.getState().setDraft(i, answer))
  }

  it('keeps every typed answer after a timeout on submit', async () => {
    await typedRound()
    interviewTurn.mockRejectedValueOnce(TIMEOUT())

    await useBuilder.getState().submitAnswers(typed)

    expect(useBuilder.getState().interview.drafts).toEqual({ ...typed })
  })

  it('keeps the answers AND the questions on a network failure', async () => {
    await typedRound()
    interviewTurn.mockRejectedValueOnce(OFFLINE())

    await useBuilder.getState().submitAnswers(typed)

    const { interview } = useBuilder.getState()
    expect(interview.drafts).toEqual({ ...typed })
    expect(interview.questions).toEqual(FIVE)
  })

  it('does not record the failed round in the transcript', async () => {
    await typedRound()
    interviewTurn.mockRejectedValueOnce(TIMEOUT())

    await useBuilder.getState().submitAnswers(typed)

    // The retry re-sends these answers, so the transcript the server prices must not already
    // contain them.
    expect(useBuilder.getState().interview.turns).toEqual([])
  })

  it('retries with exactly the answers that failed', async () => {
    await typedRound()
    interviewTurn.mockRejectedValueOnce(TIMEOUT())
    await useBuilder.getState().submitAnswers(typed)

    interviewTurn.mockResolvedValueOnce({
      ...questionsReply(['Pertanyaan lanjutan?'], 2),
      understood: 'Laundry kiloan dan satuan.',
    })
    // The retry reads what survived, which is the point: no retyping.
    const survived = useBuilder.getState().interview
    await useBuilder
      .getState()
      .submitAnswers(FIVE.map((_, i) => survived.drafts[i] ?? ''))

    const retried = interviewTurn.mock.calls[1][0] as {
      turns: { question: string; answer: string }[]
    }
    expect(retried.turns).toEqual(FIVE.map((question, i) => ({ question, answer: typed[i] })))
  })

  it('distinguishes the failed request from a finished interview', async () => {
    await typedRound()
    interviewTurn.mockRejectedValueOnce(TIMEOUT())

    await useBuilder.getState().submitAnswers(typed)

    const { interview } = useBuilder.getState()
    // A failure: `state` is failed and an error is set, but no brief exists and the round is
    // still open — so this cannot be confused with a completed interview.
    expect(interview.state).toBe('failed')
    expect(interview.error).not.toBeNull()
    expect(interview.phase).toBe('failed')
    expect(interview.brief).toBeUndefined()
    expect(interview.questions).toEqual(FIVE)
  })
})

/**
 * Finalising after a failure must use the answers that are on screen.
 *
 * A failure rolls `turns` back to the last recorded round, which for a five-question first round
 * is nothing at all. `before.turns` is therefore empty at that moment — so a finalisation built
 * from it would ask for a PRD from an empty transcript while the user's five answers sat unread
 * in the boxes in front of them.
 */
describe('finalizeInterview after a failed submit', () => {
  const FIVE = ['Satu?', 'Dua?', 'Tiga?', 'Empat?', 'Lima?']
  const typed = ['satu', 'dua', 'tiga', 'empat', 'lima']

  async function failedRound() {
    await startedWithQuestions(FIVE)
    typed.forEach((answer, i) => useBuilder.getState().setDraft(i, answer))
    interviewTurn.mockRejectedValueOnce(
      new ApiError('LLM_TIMEOUT', 'Penyedia AI tidak merespons.', 504),
    )
    await useBuilder.getState().submitAnswers(typed)
    expect(useBuilder.getState().interview.turns).toEqual([])
  }

  it('sends the answers the user typed, not an empty transcript', async () => {
    await failedRound()

    interviewTurn.mockResolvedValueOnce(finalReply(2))
    await useBuilder.getState().finalizeInterview()

    const sent = interviewTurn.mock.calls[1][0] as {
      turns: { question: string; answer: string }[]
      finalize: boolean
    }
    expect(sent.finalize).toBe(true)
    expect(sent.turns).toEqual(FIVE.map((question, i) => ({ question, answer: typed[i] })))
  })

  it('encodes a blank box as the sentinel, not an empty string', async () => {
    await startedWithQuestions(FIVE)
    useBuilder.getState().setDraft(0, 'hanya satu yang diisi')
    interviewTurn.mockRejectedValueOnce(
      new ApiError('LLM_TIMEOUT', 'Penyedia AI tidak merespons.', 504),
    )
    await useBuilder.getState().submitAnswers(['hanya satu yang diisi', '', '', '', ''])

    interviewTurn.mockResolvedValueOnce(finalReply(2))
    await useBuilder.getState().finalizeInterview()

    const sent = interviewTurn.mock.calls[1][0] as { turns: { answer: string }[] }
    expect(sent.turns[0]?.answer).toBe('hanya satu yang diisi')
    expect(sent.turns.slice(1).map((t) => t.answer)).toEqual(Array(4).fill(SKIPPED_ANSWER))
  })

  it('does not invent a round the user never typed in', async () => {
    await startedWithQuestions(FIVE)

    interviewTurn.mockResolvedValueOnce(finalReply(2))
    await useBuilder.getState().finalizeInterview()

    // Five fresh questions on screen, none touched: the request must be for an empty transcript,
    // not for five skipped answers describing a round that never happened.
    const sent = interviewTurn.mock.calls[1][0] as { turns: unknown[] }
    expect(sent.turns).toEqual([])
  })

  it('still lets the user escape by finalising when the round cannot fit', async () => {
    // Fill the transcript to the cap so the pending round has no room.
    await startedWithQuestions(FIVE)
    for (let i = 0; i < INTERVIEW_LIMITS.maxTurns; i += 1) {
      interviewTurn.mockResolvedValueOnce(questionsReply(['Lanjut?'], i + 2))
      await useBuilder.getState().submitAnswers(['a'])
    }
    expect(useBuilder.getState().interview.turns).toHaveLength(INTERVIEW_LIMITS.maxTurns)

    interviewTurn.mockResolvedValueOnce(finalReply(INTERVIEW_LIMITS.maxProviderCalls))
    await useBuilder.getState().finalizeInterview()

    // The blocking state must not be a dead end: the button the error message points at has to
    // work, sending the transcript that does fit.
    const sent = interviewTurn.mock.calls[interviewTurn.mock.calls.length - 1][0] as {
      finalize: boolean
      turns: unknown[]
    }
    expect(sent.finalize).toBe(true)
    expect(sent.turns).toHaveLength(INTERVIEW_LIMITS.maxTurns)
  })
})

/**
 * A failed revision must not destroy a finished PRD.
 *
 * `failurePatch` sets `phase: 'failed'`, which is correct for a question round — but a finished
 * brief has no `questions`, and the view shows a brief only under `phase: 'final'`. Reporting a
 * failed revision that way made a complete, still-valid PRD vanish over a request that changed
 * nothing on the server.
 */
describe('reviseBrief failure', () => {
  it('keeps the brief and the final phase on a timeout', async () => {
    await startedWithQuestions()
    interviewTurn.mockResolvedValueOnce(finalReply(2))
    await useBuilder.getState().finalizeInterview()
    const briefBefore = useBuilder.getState().interview.brief

    interviewTurn.mockRejectedValueOnce(
      new ApiError('LLM_TIMEOUT', 'Penyedia AI tidak merespons.', 504),
    )
    await useBuilder.getState().reviseBrief('tambahkan laporan harian')

    const { interview } = useBuilder.getState()
    expect(interview.phase).toBe('final')
    expect(interview.brief).toEqual(briefBefore)
    // Still reported as a failed request, so the user knows the revision did not apply.
    expect(interview.state).toBe('failed')
    expect(interview.error).not.toBeNull()
  })

  it('allows a second revision after the first failed', async () => {
    await startedWithQuestions()
    interviewTurn.mockResolvedValueOnce(finalReply(2))
    await useBuilder.getState().finalizeInterview()

    interviewTurn.mockRejectedValueOnce(
      new ApiError('LLM_TIMEOUT', 'Penyedia AI tidak merespons.', 504),
    )
    await useBuilder.getState().reviseBrief('gagal')

    interviewTurn.mockResolvedValueOnce(finalReply(3))
    await useBuilder.getState().reviseBrief('coba lagi')

    expect(useBuilder.getState().interview.revisions).toBe(1)
    expect(useBuilder.getState().interview.state).toBe('done')
  })
})

/**
 * Resuming after a refresh, which is the bug these tests exist for.
 *
 * The reported symptom was an in-progress interview that "disappeared" on refresh: the app came
 * back on the editor canvas showing "0 tabel · 0 layar". The transcript was never lost — it was
 * stored on the project and `restoreInterview` restored it correctly — but `view` lived only in
 * memory and defaulted to `'builder'`, so nothing displayed it. These tests pin both halves: the
 * data survives, and the UI lands where the data can be seen.
 */
const storedRow = (over: Record<string, unknown> = {}) => ({
  id: 'p-1',
  name: 'Kasir',
  slug: 'kasir',
  prompt: '',
  tables: [],
  screens: [],
  tablesCount: 0,
  screensCount: 0,
  status: 'draft' as const,
  updatedAt: 'baru saja',
  ...over,
})

const finishedTranscript = {
  idea: IDEA,
  turns: [{ question: 'Siapa?', answer: 'pemilik' }],
  questions: [],
  revisions: 0,
}

describe('refreshing mid-interview', () => {
  it('returns to the interview view when a round is still pending', async () => {
    listProjects.mockResolvedValue([
      storedRow({
        interview: { idea: IDEA, turns: [], questions: ['Siapa yang memakai?'], revisions: 0 },
      }),
    ])

    await useBuilder.getState().loadProjects()

    // No stored view, so the *data* decides: a pending round is work the user cannot find
    // otherwise, and it must not require knowing to click "Rancangan" in the rail.
    expect(useBuilder.getState().view).toBe('interview')
    expect(useBuilder.getState().interview.phase).toBe('questions')
  })

  it('respects an explicitly chosen view even when a round is pending', async () => {
    listProjects.mockResolvedValue([
      storedRow({ interview: { idea: IDEA, turns: [], questions: ['Siapa?'], revisions: 0 } }),
    ])
    useBuilder.getState().setView('builder')

    await useBuilder.getState().loadProjects()

    // A stored preference is the user's own choice and outranks the automatic resume.
    expect(useBuilder.getState().view).toBe('builder')
  })

  it('persists the chosen view so the next load can restore it', () => {
    useBuilder.getState().setView('schema')

    expect(globalThis.localStorage.getItem('rakit.view')).toBe('schema')
  })

  it('does not force the interview for a finished one, which is reachable from the project', async () => {
    listProjects.mockResolvedValue([
      storedRow({ brief: brief(), interview: finishedTranscript }),
    ])

    await useBuilder.getState().loadProjects()

    // The PRD is stored on the project, so landing on the editor loses no live session.
    expect(useBuilder.getState().view).toBe('builder')
  })
})

describe('reopening a project that has an interview', () => {
  it('restores the transcript when the project is selected again', async () => {
    listProjects.mockResolvedValue([
      storedRow({ id: 'p-1', interview: { idea: IDEA, turns: [], questions: ['Q?'], revisions: 0 } }),
      storedRow({ id: 'p-2', slug: 'lain' }),
    ])
    await useBuilder.getState().loadProjects()

    useBuilder.getState().setActive('p-2')
    useBuilder.getState().setActive('p-1')

    // The round came back with the project, and no provider call was needed to do it.
    expect(useBuilder.getState().interview.questions).toEqual(['Q?'])
    expect(interviewTurn).not.toHaveBeenCalled()
  })

  it('keeps the current view when a project is selected', async () => {
    listProjects.mockResolvedValue([
      storedRow({ id: 'p-1' }),
      storedRow({ id: 'p-2', slug: 'lain' }),
    ])
    await useBuilder.getState().loadProjects()
    useBuilder.getState().setView('interview')

    useBuilder.getState().setActive('p-2')

    /**
     * Selecting a project used to force `'builder'`, which is how a user resuming an interview
     * ended up staring at an empty canvas. The rail selects a project, not a view.
     */
    expect(useBuilder.getState().view).toBe('interview')
    expect(useBuilder.getState().activeId).toBe('p-2')
  })

  it('remembers the active project across a reload', async () => {
    listProjects.mockResolvedValue([
      storedRow({ id: 'p-1' }),
      storedRow({ id: 'p-2', slug: 'lain' }),
    ])
    await useBuilder.getState().loadProjects()
    useBuilder.getState().setActive('p-2')

    // A second load stands in for a refresh: the persisted id is what makes a new session land
    // on the same project. `loadProjects` keeps the in-session id first, which is the same value.
    await useBuilder.getState().loadProjects()

    expect(useBuilder.getState().activeId).toBe('p-2')
    expect(globalThis.localStorage.getItem('rakit.activeId')).toBe('p-2')
  })

  it('falls back to the first project when the stored one no longer exists', async () => {
    useBuilder.getState().setActive('p-hilang')
    listProjects.mockResolvedValue([storedRow({ id: 'p-1' })])

    await useBuilder.getState().loadProjects()

    // A project deleted in another tab must not leave the editor pointing at nothing.
    expect(useBuilder.getState().activeId).toBe('p-1')
  })

  it('ignores a stored view it does not recognise', async () => {
    globalThis.localStorage.setItem('rakit.view', 'bukan-view')
    listProjects.mockResolvedValue([storedRow()])

    await useBuilder.getState().loadProjects()

    expect(useBuilder.getState().view).toBe('builder')
  })
})

describe('answers survive a failed request', () => {
  it('keeps the typed answers in drafts when the request times out', async () => {
    await startedWithQuestions()
    useBuilder.getState().setDraft(0, 'pemilik')
    useBuilder.getState().setDraft(1, 'transaksi')

    interviewTurn.mockRejectedValueOnce(
      new ApiError('LLM_TIMEOUT', 'Penyedia AI tidak merespons dalam 60000 ms.', 504),
    )
    await useBuilder.getState().submitAnswers(['pemilik', 'transaksi'])

    const { interview } = useBuilder.getState()
    expect(interview.state).toBe('failed')
    // The round is still on screen, so the answers are still in boxes the user can resubmit.
    expect(interview.questions).toHaveLength(2)
    expect(interview.drafts).toEqual({ 0: 'pemilik', 1: 'transaksi' })
    // Nothing was spent, because nothing came back.
    expect(interview.budget.spent).toBe(1)
  })

  it('retries after a timeout without losing the answers', async () => {
    await startedWithQuestions()
    interviewTurn.mockRejectedValueOnce(
      new ApiError('LLM_TIMEOUT', 'Penyedia AI tidak merespons.', 504),
    )
    await useBuilder.getState().submitAnswers(['pemilik', 'transaksi'])

    interviewTurn.mockResolvedValueOnce(finalReply(3))
    await useBuilder.getState().submitAnswers(['pemilik', 'transaksi'])

    const { interview } = useBuilder.getState()
    expect(interview.state).toBe('done')
    // Both answers are in the transcript exactly once — a retry must not duplicate the round.
    expect(interview.turns).toEqual([
      { question: 'Siapa yang memakai?', answer: 'pemilik' },
      { question: 'Data apa yang dicatat?', answer: 'transaksi' },
    ])
    // And the typed drafts are cleared, because the round they belonged to is answered.
    expect(interview.drafts).toEqual({})
  })

  it('does not leave a duplicated round when a submit is retried after a 504', async () => {
    await startedWithQuestions()
    interviewTurn.mockRejectedValueOnce(
      new ApiError('LLM_TIMEOUT', 'Penyedia AI tidak merespons.', 504),
    )
    await useBuilder.getState().submitAnswers(['a', 'b'])
    const afterFailure = useBuilder.getState().interview.turns.length

    interviewTurn.mockResolvedValueOnce(finalReply(3))
    await useBuilder.getState().submitAnswers(['a', 'b'])

    // One round added by the successful call, not two.
    expect(useBuilder.getState().interview.turns).toHaveLength(afterFailure + 2)
  })
})

/**
 * The local draft net, which covers the window the project row cannot.
 *
 * A stored transcript only ever lands after a *successful* round, so the text a user is typing —
 * and the round they just sent whose call has not returned — exists nowhere but memory. These
 * tests simulate the refresh that loses it by rebuilding the store from `localStorage` alone,
 * which is exactly what a reload does.
 */
describe('answers survive a reload mid-round', () => {
  const projectRow = (over: Record<string, unknown> = {}) => ({
    id: 'p-1',
    name: 'Kasir',
    slug: 'kasir',
    prompt: '',
    tables: [],
    screens: [],
    tablesCount: 0,
    screensCount: 0,
    status: 'draft' as const,
    updatedAt: 'baru saja',
    ...over,
  })

  /**
   * What a reload does: in-memory state is gone, `localStorage` is not.
   *
   * `resetInterview` is the closest thing the store has to dropping a transcript, but it now
   * also clears the draft — deliberately, for the "start over" button. The draft is therefore
   * captured and put back, which is what keeps this a faithful model of a reload rather than a
   * reset.
   */
  function reloadFrom(storedInterview?: unknown) {
    const savedDraft = globalThis.localStorage.getItem('rakit.interviewDraft')
    useBuilder.getState().resetInterview()
    if (savedDraft !== null) globalThis.localStorage.setItem('rakit.interviewDraft', savedDraft)

    listProjects.mockResolvedValue([
      projectRow(storedInterview === undefined ? {} : { interview: storedInterview }),
    ])
    return useBuilder.getState().loadProjects()
  }

  it('keeps typed drafts across a reload, for a round that is on screen', async () => {
    listProjects.mockResolvedValue([projectRow()])
    await useBuilder.getState().loadProjects()
    patchInterview.mockImplementation(async (id: string, body: Record<string, unknown>) => ({
      id,
      name: 'Kasir',
      slug: 'kasir',
      prompt: '',
      tables: [],
      screens: [],
      status: 'draft',
      updatedAt: 'baru saja',
      revision: 2,
      /**
       * Faithful to the endpoint, not generous: the PATCH stores `interview` and `brief` and
       * nothing else. A mock that echoed the whole body would have hidden the bug where a brief
       * was sent on this call and silently dropped by the server.
       */
      ...(body.interview === undefined ? {} : { interview: body.interview }),
      ...(body.brief === undefined ? {} : { brief: body.brief }),
    }))
    await startedWithQuestions()

    useBuilder.getState().setDraft(0, 'satu resepsionis')
    useBuilder.getState().setDraft(1, 'pembayaran per kunjungan')

    // The round reached the project row on success, but the *typed answers* did not: `drafts` is
    // dropped from what is stored. Only the local draft can bring them back.
    await reloadFrom({
      idea: IDEA,
      turns: [],
      questions: ['Siapa yang memakai?', 'Data apa yang dicatat?'],
      revisions: 0,
    })

    const { interview } = useBuilder.getState()
    expect(interview.questions).toHaveLength(2)
    expect(interview.drafts).toEqual({ 0: 'satu resepsionis', 1: 'pembayaran per kunjungan' })
  })

  /**
   * The case that motivated the change: a first round that failed left the project with nothing
   * stored, so the idea itself was gone after a refresh.
   */
  it('keeps the idea and the sent answers when the first call failed and the page reloads', async () => {
    listProjects.mockResolvedValue([projectRow()])
    await useBuilder.getState().loadProjects()
    patchInterview.mockImplementation(async (id: string, body: Record<string, unknown>) => ({
      id,
      name: 'Kasir',
      slug: 'kasir',
      prompt: '',
      tables: [],
      screens: [],
      status: 'draft',
      updatedAt: 'baru saja',
      revision: 2,
      /**
       * Faithful to the endpoint, not generous: the PATCH stores `interview` and `brief` and
       * nothing else. A mock that echoed the whole body would have hidden the bug where a brief
       * was sent on this call and silently dropped by the server.
       */
      ...(body.interview === undefined ? {} : { interview: body.interview }),
      ...(body.brief === undefined ? {} : { brief: body.brief }),
    }))
    useBuilder.getState().startInterview(IDEA)
    useBuilder.getState().setDraft(0, 'jawaban yang sudah diketik')

    interviewTurn.mockRejectedValueOnce(
      new ApiError('LLM_UNAVAILABLE', 'Penyedia AI mengembalikan status 504.', 504),
    )
    await useBuilder.getState().submitAnswers(['jawaban yang sudah diketik'])

    expect(useBuilder.getState().interview.state).toBe('failed')

    /**
     * `persistInterview` was called before the provider call, so the project row does hold the
     * idea even though no round ever succeeded. Asserted on what was written, because a write
     * that never happened is precisely the defect.
     */
    const written = patchInterview.mock.calls.map((call) => call[1].interview).filter(Boolean)
    expect(written.some((t: { idea?: string }) => t.idea === IDEA)).toBe(true)

    await reloadFrom({ idea: IDEA, turns: [], questions: [], revisions: 0 })

    const { interview } = useBuilder.getState()
    expect(interview.idea).toBe(IDEA)
    // The typed answer came back from the local draft, not from the project row.
    expect(interview.drafts).toEqual({ 0: 'jawaban yang sudah diketik' })
  })

  it('does not pour one project’s draft into another project’s boxes', async () => {
    listProjects.mockResolvedValue([
      projectRow({ id: 'p-1' }),
      projectRow({ id: 'p-2', slug: 'lain' }),
    ])
    await useBuilder.getState().loadProjects()
    patchInterview.mockImplementation(async (id: string, body: Record<string, unknown>) => ({
      id,
      name: 'Kasir',
      slug: 'kasir',
      prompt: '',
      tables: [],
      screens: [],
      status: 'draft',
      updatedAt: 'baru saja',
      revision: 2,
      /**
       * Faithful to the endpoint, not generous: the PATCH stores `interview` and `brief` and
       * nothing else. A mock that echoed the whole body would have hidden the bug where a brief
       * was sent on this call and silently dropped by the server.
       */
      ...(body.interview === undefined ? {} : { interview: body.interview }),
      ...(body.brief === undefined ? {} : { brief: body.brief }),
    }))
    await startedWithQuestions()
    useBuilder.getState().setDraft(0, 'milik proyek satu')

    // Switch to a project with its own stored round and no draft of its own.
    useBuilder.getState().setActive('p-2')

    expect(useBuilder.getState().interview.drafts).toEqual({})
  })

  it('clears the draft once the round succeeds, so it cannot resurrect old answers', async () => {
    listProjects.mockResolvedValue([projectRow()])
    await useBuilder.getState().loadProjects()
    patchInterview.mockImplementation(async (id: string, body: Record<string, unknown>) => ({
      id,
      name: 'Kasir',
      slug: 'kasir',
      prompt: '',
      tables: [],
      screens: [],
      status: 'draft',
      updatedAt: 'baru saja',
      revision: 2,
      /**
       * Faithful to the endpoint, not generous: the PATCH stores `interview` and `brief` and
       * nothing else. A mock that echoed the whole body would have hidden the bug where a brief
       * was sent on this call and silently dropped by the server.
       */
      ...(body.interview === undefined ? {} : { interview: body.interview }),
      ...(body.brief === undefined ? {} : { brief: body.brief }),
    }))
    await startedWithQuestions()

    useBuilder.getState().setDraft(0, 'pemilik')
    useBuilder.getState().setDraft(1, 'transaksi')
    interviewTurn.mockResolvedValueOnce(finalReply(3))
    await useBuilder.getState().submitAnswers(['pemilik', 'transaksi'])

    expect(globalThis.localStorage.getItem('rakit.interviewDraft')).toBeNull()
  })
})

describe('a finished interview is not recreated', () => {
  it('restores the brief instead of asking the provider again', async () => {
    listProjects.mockResolvedValue([
      storedRow({ brief: brief(), interview: finishedTranscript }),
    ])

    await useBuilder.getState().loadProjects()

    const { interview } = useBuilder.getState()
    expect(interview.phase).toBe('final')
    expect(interview.brief).toBeDefined()
    // The whole point: reopening a finished interview costs nothing.
    expect(interviewTurn).not.toHaveBeenCalled()
  })

  it('reports a finished interview as final, so no re-finalisation is offered', async () => {
    listProjects.mockResolvedValue([
      storedRow({ brief: brief(), interview: finishedTranscript }),
    ])
    await useBuilder.getState().loadProjects()

    // `phase: 'final'` is what the panel keys on to show the PRD and the revision box rather
    // than the answer form — a second finalisation would produce a different PRD from the same
    // answers, which is a bug wearing a feature's clothes.
    const { interview } = useBuilder.getState()
    expect(interview.phase).toBe('final')
    expect(interview.brief).toBeDefined()
  })
})

/* ---------------------------------------------------------------------------------------
 * The staged finalisation loop
 *
 * The server builds a PRD in four requests — `prd-core`, `prd-supplement`, `diagram`, then a free
 * `assemble`. These tests are about the client half of that contract, because its failure modes
 * are silent: a loop that stops after one stage, or one that treats a failed stage as progress,
 * both leave the panel without a PRD and without an error for the user to act on.
 * ------------------------------------------------------------------------------------- */

/**
 * Start a transcript and leave it ready to finalise: one question round answered.
 *
 * Built on the same two calls the UI makes so the transcript, the project id and the budget are
 * whatever the store really produces rather than a hand-built state object.
 */
async function readyToFinalize() {
  /**
   * One answered round: the transcript, the project id and a spent-1 budget, all as the store
   * really produces them.
   */
  await startedWithQuestions(['Siapa yang memakai?'])

  /**
   * Flip to `running` by hand, which is what `finalizeInterview` sets before it calls the loop.
   * It matters: `runFinalizationStages` re-reads state at the top of every iteration and returns
   * immediately unless it is `running`, so a helper that left the settled `done` from the question
   * round would make every test here pass with zero stage calls — green, and testing nothing.
   */
  useBuilder.setState((s) => ({
    interview: { ...s.interview, state: 'running', finalizing: true, error: null },
  }))
  return useBuilder.getState().interview
}

describe('runFinalizationStages — one request per stage, in order', () => {
  it('walks the four stages and ends with the assembled brief', async () => {
    const interview = await readyToFinalize()
    expect(interview.projectId).toBe(PROJECT_ID)

    /**
     * Three stage answers and then a `final` from `assemble`. The loop must treat the first three
     * as progress and stop on the fourth; a run that stopped at the first answer would leave the
     * brief undefined, and one that ignored `final` would exhaust `maxSteps`.
     */
    advanceInterviewStage
      .mockResolvedValueOnce(stageReply('interview.prd-supplement', 3))
      .mockResolvedValueOnce(stageReply('interview.diagram', 4))
      .mockResolvedValueOnce(stageReply('interview.assemble', 4))
      .mockResolvedValueOnce(finalReply(4))

    await useBuilder.getState().runFinalizationStages(PROJECT_ID)

    const stages = advanceInterviewStage.mock.calls.map(
      (call) => (call[1] as { retry?: boolean } | undefined)?.retry,
    )
    // Four distinct requests, each a separate call — not one call doing the whole finalisation.
    expect(advanceInterviewStage).toHaveBeenCalledTimes(4)
    // None of them is a retry: this is a healthy run, and a retry is only ever a user's choice.
    expect(stages).toEqual([undefined, undefined, undefined, undefined])

    const final = useBuilder.getState().interview
    expect(final.phase).toBe('final')
    expect(final.brief).toBeDefined()
    expect(final.finalizing).toBe(false)
  })

  it('addresses every stage request to the same project', async () => {
    await readyToFinalize()
    advanceInterviewStage
      .mockResolvedValueOnce(stageReply('interview.prd-supplement', 3))
      .mockResolvedValueOnce(stageReply('interview.diagram', 4))
      .mockResolvedValueOnce(stageReply('interview.assemble', 4))
      .mockResolvedValueOnce(finalReply(4))

    await useBuilder.getState().runFinalizationStages(PROJECT_ID)

    /**
     * One project for the whole run is the property the budget rests on: the run row holds the
     * spend, so a second id would be a second run with a fresh pool — the exact defect the
     * `projectId` field was added to close.
     */
    const ids = advanceInterviewStage.mock.calls.map((call) => call[0])
    expect(new Set(ids)).toEqual(new Set([PROJECT_ID]))
  })

  /**
   * A stage answer is progress, never a result.
   *
   * This is a regression test with a specific history: reading a stage answer as `done` stopped
   * the loop after the first of four stages, so a paid call produced no brief, no error, and a
   * panel still showing the question round.
   */
  it('does not settle the run on a stage answer', async () => {
    await readyToFinalize()
    advanceInterviewStage
      .mockResolvedValueOnce(stageReply('interview.prd-supplement', 3))
      .mockResolvedValueOnce(stageReply('interview.diagram', 4))
      .mockResolvedValueOnce(stageReply('interview.assemble', 4))
      .mockResolvedValueOnce(finalReply(4))

    await useBuilder.getState().runFinalizationStages(PROJECT_ID)

    /**
     * The load-bearing assertion is the call count: the defect this pins stopped the loop after
     * the first stage answer, so a single call is the failure signature. `phase: 'final'` alone
     * would not catch it — a settled `done` also leaves the phase name unchanged.
     */
    expect(advanceInterviewStage.mock.calls.length).toBeGreaterThan(1)
    expect(useBuilder.getState().interview.phase).toBe('final')
  })

  it('stops on a failed stage instead of asking for the next one', async () => {
    await readyToFinalize()
    /**
     * The route throws for a failed stage rather than answering 200, so this rejection is the
     * realistic shape of a timeout; the 200-with-`failed` shape is covered by the next test.
     *
     * A real `ApiError` and not a duck-typed `Error`: `failurePatch` branches on
     * `instanceof ApiError`, so a look-alike would fall through to the generic branch and pass
     * against behaviour the real client never takes.
     */
    advanceInterviewStage.mockRejectedValueOnce(
      new ApiError('LLM_TIMEOUT', 'Model tidak menjawab dalam batas waktu.', 504),
    )

    await useBuilder.getState().runFinalizationStages(PROJECT_ID)

    const after = useBuilder.getState().interview
    expect(after.phase).not.toBe('final')
    expect(after.state).toBe('failed')
    expect(after.error).toContain('batas waktu')
    // One request, not four: a failed stage is not retried by the loop.
    expect(advanceInterviewStage).toHaveBeenCalledTimes(1)
  })

  it('stops on a `failed` outcome arriving as a 200, so neither shape reads as progress', async () => {
    await readyToFinalize()
    advanceInterviewStage.mockResolvedValueOnce(stageReply('interview.prd-core', 3, { outcome: 'failed' }))

    await useBuilder.getState().runFinalizationStages(PROJECT_ID)

    const after = useBuilder.getState().interview
    expect(after.phase).not.toBe('final')
    expect(after.state).toBe('failed')
    /**
     * `finalizing` stays `true`: the run is half-done, and that flag is what makes the resume
     * screen appear instead of a dead end. It is deliberately *not* cleared on failure.
     */
    expect(after.finalizing).toBe(true)
    expect(advanceInterviewStage).toHaveBeenCalledTimes(1)
  })

  /**
   * The diagram is optional by contract, so its failure is the one stage the loop walks past.
   *
   * This is the counterpart to the two stop-on-failure tests above: the same `outcome: 'failed'`
   * that halts the run for `prd-core` must *not* halt it for `interview.diagram`. The PRD is
   * complete without a diagram — `interviewBriefSchema` permits a brief with no mermaid — so
   * stopping here would strand a finished document over an optional illustration and leave the
   * user one paid assemble call short of what they already paid for.
   */
  it('walks past a failed diagram and still assembles the PRD', async () => {
    await readyToFinalize()
    advanceInterviewStage
      .mockResolvedValueOnce(stageReply('interview.prd-supplement', 3))
      .mockResolvedValueOnce(stageReply('interview.diagram', 4, { outcome: 'failed' }))
      .mockResolvedValueOnce(stageReply('interview.assemble', 4))
      .mockResolvedValueOnce({ ...finalReply(4), mermaid: undefined, diagramSkipped: true })

    await useBuilder.getState().runFinalizationStages(PROJECT_ID)

    /**
     * Four calls: the failed diagram is not retried by the loop, and the stage after it is. A
     * loop that stopped at the diagram would make three, in the same way the stop-on-failure
     * tests make one.
     */
    expect(advanceInterviewStage).toHaveBeenCalledTimes(4)
    const stages = advanceInterviewStage.mock.calls.map((call) => (call[1] as { retry?: boolean } | undefined)?.retry)
    // Walking past a failure is not a retry: only the user's own resume may pay for one.
    expect(stages).toEqual([undefined, undefined, undefined, undefined])

    const after = useBuilder.getState().interview
    expect(after.phase).toBe('final')
    expect(after.brief).toBeDefined()
    // The brief is the complete document, minus the optional section — not a failed panel.
    expect(after.mermaid).toBeUndefined()
    expect(after.diagramSkipped).toBe(true)
    expect(after.state).toBe('done')
    expect(after.finalizing).toBe(false)

    /**
     * The successful stages are kept: the assemble call was reached, and the budget grew by the
     * diagram's paid attempt rather than being rolled back with the failure.
     */
    expect(after.budget.spent).toBe(4)
    expect(after.canSpendCall).toBe(true)

    /**
     * And the PRD reached the project row, which is what makes it survive a refresh. Asserted on
     * the write rather than only on state: a brief held in memory but never saved is the defect
     * `persistInterview` exists to prevent.
     */
    const written = patchInterview.mock.calls.map(
      (call) => (call[1] as { brief?: InterviewBrief }).brief,
    )
    expect(written.some((b) => b?.prd.summary.includes('kasir'))).toBe(true)
  })

  it('never asks for a stage it cannot pay for', async () => {
    await readyToFinalize()
    useBuilder.getState().applyInterviewResult({
      mode: 'stage',
      stage: 'interview.prd-core',
      outcome: 'ok',
      degraded: false,
      projectId: PROJECT_ID,
      usage: { inputTokens: 0, outputTokens: 0, durationMs: 0 },
      budget: {
        spent: INTERVIEW_LIMITS.maxProviderCalls,
        remaining: 0,
        maxProviderCalls: INTERVIEW_LIMITS.maxProviderCalls,
      },
    })

    await useBuilder.getState().runFinalizationStages(PROJECT_ID)

    expect(advanceInterviewStage).not.toHaveBeenCalled()
    expect(useBuilder.getState().interview.state).toBe('failed')
  })

  /**
   * A `cached` answer repeating a stage name must not loop. The guard is the stuck-run check, not
   * the `maxSteps` bound: the same stage named twice is no progress, and the loop reports it
   * rather than asking a third time — which is what keeps a repeating server from spending the
   * budget on identical answers.
   */
  it('stops a run that reports the same stage twice, rather than spending on repeats', async () => {
    await readyToFinalize()
    advanceInterviewStage.mockResolvedValue(
      stageReply('interview.prd-core', 3, { outcome: 'cached' }),
    )

    await useBuilder.getState().runFinalizationStages(PROJECT_ID)

    /**
     * Two calls, not the whole budget. The second identical answer is a stuck run — the same stage
     * named twice is no progress — and the loop reports it instead of asking a third time.
     */
    expect(advanceInterviewStage).toHaveBeenCalledTimes(2)

    const after = useBuilder.getState().interview
    expect(after.phase).not.toBe('final')
    expect(after.state).toBe('failed')
    expect(after.error).toContain('tahap yang sama')
  })
})

describe('resumeFinalization', () => {
  it('sends `retry: true`, because a resume is the user consenting to pay again', async () => {
    await readyToFinalize()
    useBuilder.getState().applyInterviewResult({
      mode: 'stage',
      stage: 'interview.prd-core',
      outcome: 'ok',
      degraded: false,
      projectId: PROJECT_ID,
      usage: { inputTokens: 0, outputTokens: 0, durationMs: 0 },
      budget: {
        spent: 2,
        remaining: INTERVIEW_LIMITS.maxProviderCalls - 2,
        maxProviderCalls: INTERVIEW_LIMITS.maxProviderCalls,
      },
    })
    /**
     * A resume starts from a *stopped* run. `resumeFinalization` returns immediately when the
     * state is already `running`, so a test that left it there would assert against a call that
     * never happened — the flag would still read `undefined` and prove nothing.
     */
    useBuilder.setState((s) => ({ interview: { ...s.interview, state: 'failed' } }))
    advanceInterviewStage
      .mockResolvedValueOnce(stageReply('interview.prd-supplement', 3))
      .mockResolvedValueOnce(stageReply('interview.diagram', 4))
      .mockResolvedValueOnce(stageReply('interview.assemble', 4))
      .mockResolvedValueOnce(finalReply(4))

    await useBuilder.getState().resumeFinalization()

    /**
     * Every call carries the flag, not only the first. A resume can fail again and be resumed
     * again, and a call that dropped the flag after the first attempt would hit
     * `409 PIPELINE_STAGE_FAILED` on the second — a new failure reported for a charge the user
     * had already approved.
     */
    for (const call of advanceInterviewStage.mock.calls) {
      expect((call[1] as { retry?: boolean }).retry).toBe(true)
    }
    expect(useBuilder.getState().interview.phase).toBe('final')
  })

  it('does nothing when there is no project to resume', async () => {
    useBuilder.getState().resetInterview()
    await useBuilder.getState().resumeFinalization()

    expect(advanceInterviewStage).not.toHaveBeenCalled()
  })

  it('keeps the budget the server reported, rather than adding to it', async () => {
    await readyToFinalize()
    useBuilder.setState((s) => ({ interview: { ...s.interview, state: 'failed' } }))
    advanceInterviewStage
      .mockResolvedValueOnce(stageReply('interview.prd-supplement', 3))
      .mockResolvedValueOnce(stageReply('interview.diagram', 4))
      .mockResolvedValueOnce(stageReply('interview.assemble', 4))
      .mockResolvedValueOnce(finalReply(4))

    await useBuilder.getState().resumeFinalization()

    const { budget } = useBuilder.getState().interview
    expect(budget.spent).toBe(4)
    /**
     * Not reset to zero on resume, and not clamped to the local count either: the server's figure
     * is authoritative because it counted the attempts this client cannot see. A reset here is
     * what would let a session spend its cap twice.
     */
    expect(budget.maxProviderCalls).toBe(INTERVIEW_LIMITS.maxProviderCalls)
  })
})

/**
 * The pipeline's own record, read for free, is what a reload was missing.
 *
 * The transcript on the project row says what the user answered. It cannot say what the
 * finalisation did next, because a stage writes its artifact to the pipeline's step row and not
 * back onto the transcript. So before this read existed, a reload in the middle of a
 * finalisation came back as "a transcript and no brief" — indistinguishable from an interview
 * that was never finalised, which is why the panel offered a fresh question round instead of
 * resuming work already paid for.
 */
describe('syncPipelineStatus — the run survives a reload', () => {
  /**
   * Local to this block, like every other `projectRow` in the file: the fixtures are `const`s
   * inside the `describe` that uses them, which keeps a change to one block's shape from
   * silently rewriting another's expectations.
   */
  const projectRow = (over: Record<string, unknown> = {}) => ({
    id: PROJECT_ID,
    name: 'Kasir',
    slug: 'kasir',
    prompt: '',
    tables: [],
    screens: [],
    tablesCount: 0,
    screensCount: 0,
    status: 'draft' as const,
    updatedAt: 'baru saja',
    ...over,
  })

  const storedTranscript = {
    idea: IDEA,
    turns: [
      { question: 'Siapa?', answer: 'pemilik' },
      { question: 'Data?', answer: 'transaksi' },
    ],
    questions: [],
    understood: 'kasir warung',
    revisions: 0,
    projectId: PROJECT_ID,
  }

  /**
   * A run as the server reports it after two paid stages stored their artifacts and the third
   * failed: `used` counts three calls (questions, core, supplement), and two remain reserved for
   * the diagram and the assembly it leads to.
   *
   * `status: 'running'` and not `'failed'`, and the distinction is the whole point of the field.
   * A **stage** failing is recorded on its own step row; the **run** is only ever closed by the
   * runner finishing (`done`) or by a newer run replacing it (`superseded`) — `cancelRun` pauses,
   * it does not cancel the run. So the shape a client can actually receive for "core and
   * supplement succeeded, the diagram blew up, assemble never ran" is a `running` run carrying a
   * `failed` stage. A fixture asserting `status: 'failed'` was testing a state no code path
   * writes, which is how a green test can still cover nothing.
   *
   * That also keeps the two failures distinguishable, which the UI depends on: `counts.failed`
   * and the per-stage `status` say a *stage* failed, while a run-level `failed` or `done` would
   * say the whole run did. Reading the resume screen off the stage rows is what lets "Lanjutkan
   * penyusunan" name the one stage to retry instead of restarting the finalisation.
   */
  const runStatus = (over: Record<string, unknown> = {}) => ({
    runId: 'r-1',
    projectId: PROJECT_ID,
    kind: 'interview' as const,
    status: 'running' as const,
    budget: { used: 3, reserved: 2, cap: INTERVIEW_LIMITS.maxProviderCalls, remaining: 11 },
    stages: [
      { stage: 'interview.questions', part: 0, status: 'done', attempts: 1, hasArtifact: true },
      { stage: 'interview.prd-core', part: 0, status: 'done', attempts: 1, hasArtifact: true },
      { stage: 'interview.prd-supplement', part: 0, status: 'done', attempts: 1, hasArtifact: true },
      { stage: 'interview.diagram', part: 0, status: 'failed', attempts: 1, hasArtifact: false },
      { stage: 'interview.assemble', part: 0, status: 'pending', attempts: 0, hasArtifact: false },
    ],
    counts: { done: 3, failed: 1, cancelled: 0, pending: 1, running: 0 },
    ...over,
  })

  const statusFor = (run: ReturnType<typeof runStatus> | null) => ({
    active: run,
    interview: run,
    generation: null,
    history: [],
  })

  it('turns the resume screen on after a refresh mid-finalisation', async () => {
    listProjects.mockResolvedValue([projectRow({ interview: storedTranscript })])
    fetchPipelineStatus.mockResolvedValue(statusFor(runStatus()))

    await useBuilder.getState().loadProjects()
    // The status read is fire-and-forget; let it land.
    await vi.waitFor(() => {
      expect(useBuilder.getState().interview.finalizing).toBe(true)
    })

    const { interview } = useBuilder.getState()
    expect(interview.finalizing).toBe(true)
    // And there is still no brief, which is what makes the resume screen the right render.
    expect(interview.brief).toBeUndefined()
  })

  it('does not offer to resume a question round that was never finalised', async () => {
    /**
     * The failure this pins: a question round also writes a step row with an artifact, so
     * "any artifact exists" would read a finished question round as an unfinished PRD. Pressing
     * resume from there walks straight to `assemble` and produces a PRD from a transcript the
     * user had not yet said they were done with — spending a call to skip their interview.
     */
    listProjects.mockResolvedValue([
      projectRow({
        interview: { ...storedTranscript, questions: ['Berapa cabang?'], projectId: PROJECT_ID },
      }),
    ])
    fetchPipelineStatus.mockResolvedValue(
      statusFor(
        runStatus({
          status: 'running',
          budget: { used: 1, reserved: 3, cap: INTERVIEW_LIMITS.maxProviderCalls, remaining: 13 },
          stages: [
            { stage: 'interview.questions', part: 0, status: 'done', attempts: 1, hasArtifact: true },
            { stage: 'interview.prd-core', part: 0, status: 'pending', attempts: 0, hasArtifact: false },
            { stage: 'interview.prd-supplement', part: 0, status: 'pending', attempts: 0, hasArtifact: false },
            { stage: 'interview.diagram', part: 0, status: 'pending', attempts: 0, hasArtifact: false },
            { stage: 'interview.assemble', part: 0, status: 'pending', attempts: 0, hasArtifact: false },
          ],
        }),
      ),
    )

    await useBuilder.getState().loadProjects()
    await vi.waitFor(() => {
      expect(useBuilder.getState().interview.budget.spent).toBe(1)
    })

    expect(useBuilder.getState().interview.finalizing).toBe(false)
  })

  it('adopts the run budget, which counts stages the transcript cannot see', async () => {
    /**
     * The local re-derivation prices spend as `turns + revisions + finalized + failedCalls`.
     * Two answered turns would say 2; the server says 3, because the core stage's reservation is
     * real money the transcript has no record of. Trusting the smaller number hands the user a
     * call they already paid for.
     */
    listProjects.mockResolvedValue([projectRow({ interview: storedTranscript })])
    fetchPipelineStatus.mockResolvedValue(statusFor(runStatus()))

    await useBuilder.getState().loadProjects()
    await vi.waitFor(() => {
      expect(useBuilder.getState().interview.budget.spent).toBe(3)
    })

    const { budget } = useBuilder.getState().interview
    expect(budget.spent).toBe(3)
    expect(budget.remaining).toBe(11)
    // The reserve is carried, not folded into `remaining`: the two answer different questions.
    expect(budget.reserved).toBe(2)
    expect(budget.maxProviderCalls).toBe(INTERVIEW_LIMITS.maxProviderCalls)
  })

  it('leaves the panel alone when the status read fails', async () => {
    listProjects.mockResolvedValue([projectRow({ interview: storedTranscript })])
    fetchPipelineStatus.mockRejectedValue(new Error('offline'))

    await useBuilder.getState().loadProjects()

    /**
     * The transcript restored from the project row is real and already on screen. This read is
     * extra information; failing it is a reason to show less, never a reason to show an error or
     * discard a transcript that is sitting safely in memory.
     */
    const { interview } = useBuilder.getState()
    expect(interview.idea).toBe(IDEA)
    expect(interview.turns).toHaveLength(2)
    expect(interview.finalizing).toBe(false)
    expect(interview.error).toBeNull()
  })

  it('ignores a superseded run, whose budget belongs to an older transcript', async () => {
    /**
     * The repository retires a run when the idea or prompt version changes. Its spend is real
     * but it is not *this* interview's: adopting its figures would show a resume screen for a
     * run the server already refuses to advance.
     */
    listProjects.mockResolvedValue([projectRow({ interview: storedTranscript })])
    fetchPipelineStatus.mockResolvedValue(statusFor(runStatus({ status: 'superseded' })))

    await useBuilder.getState().loadProjects()
    await Promise.resolve()

    const { interview } = useBuilder.getState()
    expect(interview.finalizing).toBe(false)
    expect(interview.budget.spent).toBe(2)
  })

  it('drops a status answer that arrives after the user switched projects', async () => {
    /**
     * `interview` is the *active* project's panel, not a per-project map, and this read crosses
     * an await. A slow answer for A that lands after B was opened would write A's budget and A's
     * resume flag onto B's panel — showing a finalisation B never started, priced with calls the
     * user cannot account for. The answer must be discarded, not applied.
     */
    listProjects.mockResolvedValue([
      projectRow({ id: 'p-1', interview: storedTranscript }),
      projectRow({ id: 'p-2', name: 'Laundry', slug: 'laundry' }),
    ])

    let release: (value: unknown) => void = () => {}
    fetchPipelineStatus.mockReturnValue(
      new Promise((resolve) => {
        release = resolve
      }),
    )

    await useBuilder.getState().loadProjects()
    // The user moves on before the slow status answer for p-1 arrives.
    useBuilder.setState({ activeId: 'p-2' })
    release(statusFor(runStatus({ projectId: 'p-1' })))
    await Promise.resolve()
    await Promise.resolve()

    const { interview } = useBuilder.getState()
    expect(useBuilder.getState().activeId).toBe('p-2')
    // Not p-1's reserve, and not p-1's "resume the PRD" flag, on a project that has neither.
    expect(interview.finalizing).toBe(false)
    expect(interview.budget.reserved).toBeUndefined()
  })

  it('does not revive a finished interview as if it were resumable', async () => {
    // A brief exists, so there is nothing to resume no matter what the run says.
    const finished = {
      ...storedTranscript,
      brief: brief(),
    }
    listProjects.mockResolvedValue([projectRow({ interview: finished, brief: brief() })])
    fetchPipelineStatus.mockResolvedValue(statusFor(runStatus({ status: 'done' })))

    await useBuilder.getState().loadProjects()
    await Promise.resolve()

    expect(useBuilder.getState().interview.finalizing).toBe(false)
  })

  /**
   * A stage failure leaves the run open; a *closed* run is not resumable even with artifacts.
   *
   * This is the distinction the two status vocabularies exist for. The stage rows above keep
   * `status: 'done'` on core and supplement and `'failed'` on the diagram — a failure that
   * stopped the walk — while the run itself is still `running`, and that pairing is what makes
   * "resume from the diagram" the right offer. A run the server has *closed* (`done`) with the
   * same paid artifacts is not offering anything: the walk is over, so a resume button would
   * throw the user at a run the server refuses to advance.
   *
   * Without this, `unfinished` could be dropped to `true` and every existing test would still
   * pass — the brief-present test above short-circuits earlier, so nothing pinned the gate.
   */
  it('does not offer a resume for a run the server has already closed', async () => {
    listProjects.mockResolvedValue([projectRow({ interview: storedTranscript })])
    fetchPipelineStatus.mockResolvedValue(
      statusFor(
        runStatus({
          status: 'done',
          // Same paid artifacts as the resumable case: only the run status differs.
          stages: [
            { stage: 'interview.questions', part: 0, status: 'done', attempts: 1, hasArtifact: true },
            { stage: 'interview.prd-core', part: 0, status: 'done', attempts: 1, hasArtifact: true },
            { stage: 'interview.prd-supplement', part: 0, status: 'done', attempts: 1, hasArtifact: true },
            { stage: 'interview.diagram', part: 0, status: 'failed', attempts: 1, hasArtifact: false },
            { stage: 'interview.assemble', part: 0, status: 'pending', attempts: 0, hasArtifact: false },
          ],
        }),
      ),
    )

    await useBuilder.getState().loadProjects()
    await Promise.resolve()
    await Promise.resolve()

    expect(useBuilder.getState().interview.finalizing).toBe(false)
    // The stage rows still arrive, so the panel can explain why no PRD exists. Not being
    // resumable is not the same as having nothing to say.
    expect(useBuilder.getState().interview.stages).toHaveLength(5)
  })

  it('does offer a resume when the same artifacts sit on an open run', async () => {
    // The control for the test above: identical stages, `running` instead of `done`.
    listProjects.mockResolvedValue([projectRow({ interview: storedTranscript })])
    fetchPipelineStatus.mockResolvedValue(statusFor(runStatus({ status: 'running' })))

    await useBuilder.getState().loadProjects()
    await vi.waitFor(() => {
      expect(useBuilder.getState().interview.finalizing).toBe(true)
    })
  })

  /**
   * The same project, two reads in flight, older answer last.
   *
   * The `activeId` guard cannot help here — both reads are for the project the user is looking
   * at. What makes this worth a test is that the failure is invisible without one: applying the
   * stale answer produces a perfectly well-formed panel that is merely *behind* the server, so
   * nothing throws and nothing looks broken. The panel would show the diagram still pending and
   * an older budget after the server had already moved past it.
   */
  it('drops an older status answer when a newer read for the same project is in flight', async () => {
    listProjects.mockResolvedValue([projectRow({ interview: storedTranscript })])

    const pending: ((value: unknown) => void)[] = []
    fetchPipelineStatus.mockImplementation(
      () =>
        new Promise((resolve) => {
          pending.push(resolve)
        }),
    )

    await useBuilder.getState().loadProjects()
    /**
     * `loadProjects` already issued one read of its own, so the two below are the second and
     * third. Tracked by index relative to that baseline rather than hard-coded, so this test
     * keeps describing "the next two reads" if the restore path ever adds another.
     */
    const baseline = pending.length

    // Two reads for p-1, both awaiting an answer.
    const first = useBuilder.getState().syncPipelineStatus(PROJECT_ID)
    const second = useBuilder.getState().syncPipelineStatus(PROJECT_ID)
    expect(pending).toHaveLength(baseline + 2)

    // The newer read answers first, and it is the accurate one.
    const fresh = runStatus({
      budget: { used: 4, reserved: 1, cap: INTERVIEW_LIMITS.maxProviderCalls, remaining: 10 },
      stages: [
        { stage: 'interview.questions', part: 0, status: 'done', attempts: 1, hasArtifact: true },
        { stage: 'interview.prd-core', part: 0, status: 'done', attempts: 1, hasArtifact: true },
        { stage: 'interview.prd-supplement', part: 0, status: 'done', attempts: 1, hasArtifact: true },
        { stage: 'interview.diagram', part: 0, status: 'done', attempts: 1, hasArtifact: true },
        { stage: 'interview.assemble', part: 0, status: 'running', attempts: 1, hasArtifact: false },
      ],
    })
    pending[baseline + 1]!(statusFor(fresh))
    await second

    // Then the stale one lands, describing an earlier moment.
    pending[baseline]!(statusFor(runStatus()))
    await first

    const { interview } = useBuilder.getState()
    // The newer figure survives; the older one did not overwrite it.
    expect(interview.budget.spent).toBe(4)
    expect(interview.budget.reserved).toBe(1)
    const diagram = interview.stages.find((stage) => stage.stage === 'interview.diagram')
    expect(diagram?.status).toBe('done')
  })

  it('still applies a read when it is the only one for that project', async () => {
    // The sequencing guard must not be so eager that it drops a normal single read.
    listProjects.mockResolvedValue([projectRow({ interview: storedTranscript })])
    fetchPipelineStatus.mockResolvedValue(statusFor(runStatus()))

    await useBuilder.getState().loadProjects()
    await vi.waitFor(() => {
      expect(useBuilder.getState().interview.stages).toHaveLength(5)
    })

    expect(useBuilder.getState().interview.budget.spent).toBe(3)
  })

  /**
   * The stage names a refreshed panel needs, from the endpoint that actually has them.
   *
   * Before this, a reload restored `error: null` — the message belonged to a call *this* client
   * made, and a reloaded page made none — so the panel could only say "PRD belum selesai" and
   * had no way to name the stage that stopped it. The run's own rows survive the reload, which
   * is why the answer has to be read back rather than remembered.
   */
  it('carries each stage and its status over from the server, for the resume screen', async () => {
    listProjects.mockResolvedValue([projectRow({ interview: storedTranscript })])
    fetchPipelineStatus.mockResolvedValue(statusFor(runStatus()))

    await useBuilder.getState().loadProjects()
    await vi.waitFor(() => {
      expect(useBuilder.getState().interview.stages).toHaveLength(5)
    })

    const { stages } = useBuilder.getState().interview
    // Server order preserved: the pipeline walks these in sequence, and a sorted list would
    // misrepresent where the run actually stopped.
    expect(stages.map((stage) => stage.stage)).toEqual([
      'interview.questions',
      'interview.prd-core',
      'interview.prd-supplement',
      'interview.diagram',
      'interview.assemble',
    ])

    const byStage = (name: string) => stages.find((stage) => stage.stage === name)
    // Done, failed and pending all survive, which is what makes "how far it got" sayable.
    expect(byStage('interview.prd-core')?.status).toBe('done')
    expect(byStage('interview.prd-core')?.blocked).toBe(false)
    expect(byStage('interview.diagram')?.status).toBe('failed')
    expect(byStage('interview.diagram')?.blocked).toBe(true)
    expect(byStage('interview.assemble')?.status).toBe('pending')
    expect(byStage('interview.assemble')?.blocked).toBe(false)

    // The label is the user-facing name, not the pipeline identifier.
    expect(byStage('interview.diagram')?.label).toBe('Diagram alur')
    /**
     * The question round is not finalisation work, so it is the row most likely to fall back to
     * its raw identifier — and it is the *first* row of the resume list. Pinned here because the
     * label map gained it last, and a missing entry is invisible to every other assertion.
     */
    expect(byStage('interview.questions')?.label).toBe('Wawancara')
  })

  it('treats a refused stage as blocked, since its output was unusable', async () => {
    // `refused` is a stage-level outcome with no run-level equivalent: the server rejected the
    // stage's output rather than the provider failing. It still explains a missing PRD, and the
    // user acts on it the same way, so it must reach the panel as a failure.
    listProjects.mockResolvedValue([projectRow({ interview: storedTranscript })])
    fetchPipelineStatus.mockResolvedValue(
      statusFor(
        runStatus({
          stages: [
            { stage: 'interview.questions', part: 0, status: 'done', attempts: 1, hasArtifact: true },
            { stage: 'interview.prd-core', part: 0, status: 'refused', attempts: 1, hasArtifact: false },
            { stage: 'interview.prd-supplement', part: 0, status: 'pending', attempts: 0, hasArtifact: false },
            { stage: 'interview.diagram', part: 0, status: 'pending', attempts: 0, hasArtifact: false },
            { stage: 'interview.assemble', part: 0, status: 'pending', attempts: 0, hasArtifact: false },
          ],
        }),
      ),
    )

    await useBuilder.getState().loadProjects()
    await vi.waitFor(() => {
      expect(useBuilder.getState().interview.stages).toHaveLength(5)
    })

    const core = useBuilder.getState().interview.stages.find(
      (stage) => stage.stage === 'interview.prd-core',
    )
    expect(core?.status).toBe('refused')
    expect(core?.blocked).toBe(true)
  })

  it('reports no stages when the server has no run for this interview', async () => {
    /**
     * `[]` rather than a fabricated list: a project that never reached the pipeline has no
     * stages, and inventing five `pending` rows would render a progress list for work that was
     * never started. The panel branches on the empty list instead.
     */
    listProjects.mockResolvedValue([projectRow({ interview: storedTranscript })])
    fetchPipelineStatus.mockResolvedValue(statusFor(null))

    await useBuilder.getState().loadProjects()
    await Promise.resolve()

    expect(useBuilder.getState().interview.stages).toEqual([])
  })
})

describe('the budget is one pool for the whole session', () => {
  it('accumulates across question rounds and every finalisation stage', async () => {
    await startedWithQuestions(['Siapa?'])
    // Each answer round is one paid call, and the server's running total comes back with it.
    for (let spent = 2; spent <= 3; spent += 1) {
      interviewTurn.mockResolvedValueOnce(questionsReply(['Lanjut?'], spent))
      await useBuilder.getState().submitAnswers(['Kasir.'])
    }

    expect(useBuilder.getState().interview.budget.spent).toBe(3)
    /**
     * The ceiling never moves with the spend. A budget that grew as it was used would read as
     * healthy right up until the server refused the next call.
     */
    expect(useBuilder.getState().interview.budget.maxProviderCalls).toBe(
      INTERVIEW_LIMITS.maxProviderCalls,
    )
  })

  it('sends the same project id on every round, which is what keeps one budget', async () => {
    await startedWithQuestions(['Siapa?'])
    interviewTurn.mockResolvedValueOnce(questionsReply(['Lanjut?'], 2))
    await useBuilder.getState().submitAnswers(['Kasir.'])

    const bodies = interviewTurn.mock.calls.map((call) => call[0] as { projectId?: string })
    /**
     * The first round legitimately omits the id — the server mints the project and reports it.
     * Every round after that must carry it, or the server mints another project and another
     * budget with it.
     */
    expect(bodies[0]?.projectId).toBeUndefined()
    expect(bodies[bodies.length - 1]?.projectId).toBe(PROJECT_ID)
  })
})
