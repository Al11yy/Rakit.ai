import { beforeEach, describe, expect, it, vi } from 'vitest'
import { ApiError } from '../lib/api'
import { SEED_PROJECTS } from '../lib/seed'

/**
 * The store's own tests: the zero-project path, the guards that ride on it, and the one action
 * whose promise the UI awaits (`renameProject`).
 *
 * The zero-project case shipped broken once: `loadProjects` replaced the seed with `[]`,
 * `activeProject()` returned `undefined`, and six components read `.status` off it and blanked
 * the page. The seed hid the bug in local development, so nothing caught it until the editor
 * pointed at a real, empty D1.
 */

const listProjects = vi.fn()
const upsertProject = vi.fn()
const deleteProject = vi.fn()
const generateProject = vi.fn()

vi.mock('../lib/api', async () => {
  const actual = await vi.importActual<typeof import('../lib/api')>('../lib/api')
  return {
    ...actual,
    listProjects: (...args: unknown[]) => listProjects(...args),
    // Rename and delete are the two actions that must *await* the server before reporting
    // success, so they are mocked rather than exercised against a real fetch.
    upsertProject: (...args: unknown[]) => upsertProject(...args),
    deleteProject: (...args: unknown[]) => deleteProject(...args),
    // Mocked so the bridge tests can assert *what was sent* — the brief and the project id —
    // without a network. The existing zero-project tests never reach it.
    generateProject: (...args: unknown[]) => generateProject(...args),
  }
})

const { useBuilder } = await import('./useBuilder')

/**
 * The most recent toast. Spelled out rather than `toasts.at(-1)` because this app's `lib` is
 * ES2020, which predates `Array.prototype.at`.
 */
const latestToast = () => {
  const { toasts } = useBuilder.getState()
  return toasts[toasts.length - 1]
}

beforeEach(() => {
  listProjects.mockReset()
  upsertProject.mockReset()
  deleteProject.mockReset()
  generateProject.mockReset()
})

describe('loadProjects with an empty server', () => {
  it('replaces the seed with an empty list rather than keeping it', async () => {
    listProjects.mockResolvedValue([])

    await useBuilder.getState().loadProjects()

    // The seed must not survive an authoritative "you have none": showing it would invent
    // projects that do not exist in D1.
    expect(useBuilder.getState().projects).toEqual([])
    expect(useBuilder.getState().loaded).toBe(true)
    expect(useBuilder.getState().loading).toBe(false)
  })

  it('reports no active project instead of throwing', async () => {
    listProjects.mockResolvedValue([])
    await useBuilder.getState().loadProjects()

    // The whole bug in one assertion: this used to be `SEED_PROJECTS[0]`, and callers that
    // assumed a project was always present crashed. `undefined` is the contract now.
    expect(useBuilder.getState().activeProject()).toBeUndefined()
  })

  it('keeps the previous activeId so a transient empty response does not look like a choice', async () => {
    listProjects.mockResolvedValue([])
    const before = useBuilder.getState().activeId

    await useBuilder.getState().loadProjects()

    // The id is left alone on purpose; only the list is cleared. Restoring a project with the
    // same id later should reselect it rather than dumping the user somewhere else.
    expect(useBuilder.getState().activeId).toBe(before)
  })

  it('stays usable after selecting a view with no project loaded', async () => {
    listProjects.mockResolvedValue([])
    await useBuilder.getState().loadProjects()

    // Switching views is what the empty state allows (Skema), and it must not throw.
    expect(() => useBuilder.getState().setView('schema')).not.toThrow()
    expect(useBuilder.getState().view).toBe('schema')
  })
})

describe('actions with no active project', () => {
  beforeEach(async () => {
    listProjects.mockResolvedValue([])
    await useBuilder.getState().loadProjects()
  })

  it('runRevision is a no-op and never reaches the network', async () => {
    await useBuilder.getState().runRevision('ubah warna')

    // The action is callable from anywhere; with no project it must not post `undefined`.
    expect(useBuilder.getState().revision.state).toBe('idle')
  })

  it('runPublish is a no-op and never reaches the network', async () => {
    await useBuilder.getState().runPublish()

    expect(useBuilder.getState().publish.state).toBe('idle')
  })

  it('the save path does not leave `saving` raised forever', async () => {
    // `persistActive` guards before setting `saving: true`. If it set the flag first, this
    // would latch at `true` with no `finally` to clear it, and the UI would show a permanent
    // "menyimpan…" with nothing in flight.
    useBuilder.getState().updateBlock('b-does-not-exist', { title: 'x' })

    expect(useBuilder.getState().saving).toBe(false)
  })
})

describe('renameProject', () => {
  /**
   * Rename is the one editor action whose promise the UI awaits before closing the editor, so
   * the contract worth pinning is "`true` only once the server has the new name". A `true` that
   * arrives before the write lands is exactly the F5 bug: the name looks saved, the reload
   * disagrees.
   */

  const stored = SEED_PROJECTS[0]

  const startFromSeed = async () => {
    listProjects.mockResolvedValue([stored])
    await useBuilder.getState().loadProjects()
  }

  it('resolves true and keeps the name the server returned', async () => {
    await startFromSeed()
    upsertProject.mockImplementation(async (project: { name: string }) => project)

    const ok = await useBuilder.getState().renameProject('  Kasir Klinik Baru  ')

    expect(ok).toBe(true)
    // Trimmed, and the value that came back from the server — not the draft the user typed.
    expect(upsertProject).toHaveBeenCalledWith(expect.objectContaining({ name: 'Kasir Klinik Baru' }))
    expect(useBuilder.getState().activeProject()?.name).toBe('Kasir Klinik Baru')
  })

  it('sends the whole project, so a concurrent block edit is not clobbered', async () => {
    await startFromSeed()
    upsertProject.mockImplementation(async (project: unknown) => project)

    useBuilder.getState().updateBlock(stored.screens[0].blocks[0].id, { title: 'Judul Baru' })
    await useBuilder.getState().renameProject('Nama Lain')

    // `PUT` replaces the row wholesale, so a name-only payload would erase the edit above.
    const calls = upsertProject.mock.calls
    const sent = calls[calls.length - 1]?.[0] as { screens: { blocks: { title?: string }[] }[] }
    expect(sent.screens[0].blocks[0].title).toBe('Judul Baru')
  })

  it('reverts the name and resolves false when the write fails', async () => {
    await startFromSeed()
    const before = useBuilder.getState().activeProject()?.name
    upsertProject.mockRejectedValue(new Error('offline'))

    const ok = await useBuilder.getState().renameProject('Tidak Tersimpan')

    expect(ok).toBe(false)
    // Leaving the unsaved name on screen would be a claim the next reload contradicts.
    expect(useBuilder.getState().activeProject()?.name).toBe(before)
    expect(latestToast()?.title).toBe('Gagal mengganti nama')
  })

  it('rejects an empty name without a round trip', async () => {
    await startFromSeed()

    const ok = await useBuilder.getState().renameProject('   ')

    expect(ok).toBe(false)
    // `false` keeps the top bar's editor open instead of closing as if it had saved.
    expect(upsertProject).not.toHaveBeenCalled()
  })

  it('is a no-op with no active project', async () => {
    listProjects.mockResolvedValue([])
    await useBuilder.getState().loadProjects()

    expect(await useBuilder.getState().renameProject('Apa Saja')).toBe(false)
    expect(upsertProject).not.toHaveBeenCalled()
  })
})

describe('deleteProject', () => {
  /**
   * The order is the contract: the row leaves the rail only after D1 says it is gone. The
   * failures that matter are the ones where those two disagree, so each test below checks the
   * *pair* — what the server was asked, and what the rail shows afterwards.
   */

  const [first, second, third] = SEED_PROJECTS

  const startWith = async (projects: typeof SEED_PROJECTS) => {
    listProjects.mockResolvedValue(projects)
    await useBuilder.getState().loadProjects()
  }

  const railIds = () => useBuilder.getState().projects.map((p) => p.id)

  it('removes the row and resolves true once the server has it gone', async () => {
    await startWith([first, second])
    deleteProject.mockResolvedValue(undefined)

    const ok = await useBuilder.getState().deleteProject(second.id)

    expect(ok).toBe(true)
    expect(deleteProject).toHaveBeenCalledWith(second.id)
    expect(railIds()).toEqual([first.id])
    expect(latestToast()?.title).toBe('Proyek dihapus')
  })

  it('keeps the row when the delete fails, so the rail never claims a removal that did not happen', async () => {
    await startWith([first, second])
    const before = railIds()
    deleteProject.mockRejectedValue(new Error('offline'))

    const ok = await useBuilder.getState().deleteProject(second.id)

    expect(ok).toBe(false)
    // The row is still there — a reload would have brought it back, which reads as data
    // resurrecting itself.
    expect(railIds()).toEqual(before)
    expect(latestToast()?.title).toBe('Gagal menghapus proyek')
  })

  it('moves the selection to the neighbour that took the deleted row\'s place', async () => {
    await startWith([first, second, third])
    useBuilder.getState().setActive(second.id)
    deleteProject.mockResolvedValue(undefined)

    await useBuilder.getState().deleteProject(second.id)

    // Third slid into second's slot, so third is "where I was" — not the newest (first).
    expect(useBuilder.getState().activeId).toBe(third.id)
  })

  it('falls back to the last remaining project when the last row is deleted', async () => {
    await startWith([first, second])
    useBuilder.getState().setActive(second.id)
    deleteProject.mockResolvedValue(undefined)

    await useBuilder.getState().deleteProject(second.id)

    expect(useBuilder.getState().activeId).toBe(first.id)
  })

  it('leaves the empty state reachable when the only project is deleted', async () => {
    await startWith([first])
    deleteProject.mockResolvedValue(undefined)

    await useBuilder.getState().deleteProject(first.id)

    expect(railIds()).toEqual([])
    // `App` keys the empty state off exactly this being `undefined`.
    expect(useBuilder.getState().activeProject()).toBeUndefined()
  })

  it('deleting an inactive project moves neither the selection nor the open inspector', async () => {
    await startWith([first, second])
    useBuilder.getState().setActive(second.id)
    useBuilder.getState().selectBlock('b-apa-saja')
    useBuilder.getState().toggleInspect(true)
    deleteProject.mockResolvedValue(undefined)

    await useBuilder.getState().deleteProject(first.id)

    // Deleting someone else's project must not close what the user is working in.
    expect(useBuilder.getState().activeId).toBe(second.id)
    expect(useBuilder.getState().selectedBlockId).toBe('b-apa-saja')
    expect(useBuilder.getState().inspectOpen).toBe(true)
  })

  it('clears block selection and the inspector when the active project is the one deleted', async () => {
    await startWith([first, second])
    useBuilder.getState().setActive(first.id)
    useBuilder.getState().selectBlock('b-apa-saja')
    useBuilder.getState().toggleInspect(true)
    deleteProject.mockResolvedValue(undefined)

    await useBuilder.getState().deleteProject(first.id)

    // A surviving block id would select whatever shares that id in the next project.
    expect(useBuilder.getState().selectedBlockId).toBeNull()
    expect(useBuilder.getState().inspectOpen).toBe(false)
  })
})

/**
 * `runGenerationFromBrief` — the PRD → schema bridge (M-10).
 *
 * The property that matters is not "a schema appears" but "the schema appears on the *same
 * project* as the PRD". A generation that minted a second row would pass a naive test and still
 * leave the user with a PRD on one project and its screens on another.
 */
describe('runGenerationFromBrief', () => {
  const brief = {
    prd: {
      summary: 'Kasir untuk klinik kecil.',
      actors: [{ name: 'Petugas', description: 'Mencatat kunjungan', canDo: [] }],
      userFlow: ['Pasien datang', 'Petugas mencatat'],
      entities: [],
      businessRules: [],
      screens: [],
      outOfScope: [],
      assumptions: [],
    },
    mermaid: 'flowchart TD\nA[Buka] --> B[Bayar]',
  }

  const withBrief = () => {
    const project = { ...SEED_PROJECTS[0], brief, tables: [], screens: [], tablesCount: 0, screensCount: 0 }
    useBuilder.setState({ projects: [project], activeId: project.id })
    return project
  }

  /** The row `runGenerationFromBrief` writes back, with a schema attached. */
  const generated = (id: string) => ({
    ...SEED_PROJECTS[0],
    id,
    brief,
    tables: [{ name: 'pasien', rows: 0, columns: [{ name: 'id', type: 'INTEGER' as const }] }],
    screens: [
      { id: 's-kasir', name: 'Kasir', blocks: [{ id: 'b-nav', kind: 'navbar' as const, title: 'Kasir' }] },
    ],
    tablesCount: 1,
    screensCount: 1,
  })

  beforeEach(() => {
    useBuilder.setState({ projects: [...SEED_PROJECTS], activeId: SEED_PROJECTS[0].id })
  })

  it('warns and calls nothing when the project has no brief', async () => {
    const project = { ...SEED_PROJECTS[0], brief: undefined }
    useBuilder.setState({ projects: [project], activeId: project.id })

    await useBuilder.getState().runGenerationFromBrief()

    expect(upsertProject).not.toHaveBeenCalled()
    expect(generateProject).not.toHaveBeenCalled()
    expect(latestToast().title).toBe('Belum ada PRD')
  })

  it('sends the brief so the provider is driven by the PRD', async () => {
    const project = withBrief()
    generateProject.mockResolvedValue({ project: generated(project.id), usage: {} })

    await useBuilder.getState().runGenerationFromBrief()

    expect(generateProject).toHaveBeenCalledTimes(1)
    const options = generateProject.mock.calls[0]?.[2] as {
      projectId?: string
      brief?: unknown
    }
    expect(options.projectId).toBe(project.id)
    expect(options.brief).toEqual(brief)
  })

  it('sends the interview idea as the prompt, not the project name', async () => {
    const project = withBrief()
    const idea = 'Sistem kasir untuk klinik gigi, catat pasien dan pembayaran.'
    useBuilder.setState({
      projects: [{ ...project, prompt: '', interview: { idea, turns: [], questions: [], revisions: 0, failedCalls: 0 } }],
    })
    generateProject.mockResolvedValue({ project: generated(project.id), usage: {} })

    await useBuilder.getState().runGenerationFromBrief()

    // The server echoes this back as `prompt`. A project name like "Proyek tanpa judul" would
    // be written over the idea that actually produced the brief.
    expect(generateProject.mock.calls[0]?.[0]).toBe(idea)
  })

  it('saves with upsertProject, not createProject, so no second row appears', async () => {
    const project = withBrief()
    generateProject.mockResolvedValue({ project: generated(project.id), usage: {} })
    upsertProject.mockImplementation(async (p: { id: string }) => generated(p.id))

    const before = useBuilder.getState().projects.length
    await useBuilder.getState().runGenerationFromBrief()

    // The defect this closes: a create would leave the brief on one project and the schema on
    // another. One row, and it is the one that already existed.
    expect(useBuilder.getState().projects).toHaveLength(before)
    expect(upsertProject).toHaveBeenCalledTimes(1)
    expect((upsertProject.mock.calls[0]?.[0] as { id: string }).id).toBe(project.id)
  })

  it('leaves the generated schema and the brief on the same project', async () => {
    const project = withBrief()
    generateProject.mockResolvedValue({ project: generated(project.id), usage: {} })
    upsertProject.mockImplementation(async (p: { id: string }) => generated(p.id))

    await useBuilder.getState().runGenerationFromBrief()

    const saved = useBuilder.getState().projects.find((p) => p.id === project.id)
    expect(saved?.tablesCount).toBe(1)
    expect(saved?.screensCount).toBe(1)
    // Both halves on one row — the whole point of the bridge.
    expect(saved?.brief).toEqual(brief)
  })

  it('reaches the done state so the buttons come back', async () => {
    const project = withBrief()
    generateProject.mockResolvedValue({ project: generated(project.id), usage: {} })
    upsertProject.mockImplementation(async (p: { id: string }) => generated(p.id))

    await useBuilder.getState().runGenerationFromBrief()

    expect(useBuilder.getState().generation.state).toBe('done')
    expect(latestToast().tone).toBe('ok')
  })

  it('reports a failure as a toast and leaves the project untouched', async () => {
    const project = withBrief()
    generateProject.mockResolvedValue({ project: generated(project.id), usage: {} })
    upsertProject.mockRejectedValue(new Error('jaringan putus'))

    await useBuilder.getState().runGenerationFromBrief()

    expect(useBuilder.getState().generation.state).toBe('failed')
    expect(latestToast().tone).toBe('danger')
    const after = useBuilder.getState().projects.find((p) => p.id === project.id)
    // The brief the user spent provider calls producing is still there.
    expect(after?.brief).toEqual(brief)
    expect(after?.screensCount).toBe(0)
  })

  /**
   * The prompt-source chain, which produced the reported failure.
   *
   * A project can hold a complete PRD while `prompt` is empty — the interview keeps the idea on
   * the transcript, and nothing guarantees the project row has one. The chain used to end at
   * `current.name`, so "Cukur Rapi" (ten characters) was sent as if it were a description of the
   * application, and the server refused the call for a too-short description. A name is a
   * heading, not a description; it must never stand in for one.
   *
   * These assert the *source*, not the transport: the server-side suite covers the case where an
   * empty prompt reaches it with a brief attached.
   */
  describe('prompt source', () => {
    /** A brief-bearing project with nothing else to fall back on but its name. */
    const bareProject = () =>
      useBuilder.setState({
        projects: [{ ...withBrief(), name: 'Cukur Rapi', prompt: '', interview: undefined }],
        activeId: SEED_PROJECTS[0].id,
      })

    const sentPrompt = () => generateProject.mock.calls[0]?.[0]

    it('never sends the project name, even when nothing else is available', async () => {
      bareProject()
      generateProject.mockResolvedValue({ project: generated(SEED_PROJECTS[0].id), usage: {} })

      await useBuilder.getState().runGenerationFromBrief()

      expect(sentPrompt()).not.toBe('Cukur Rapi')
    })

    it('falls back to the PRD summary when idea and prompt are both absent', async () => {
      bareProject()
      generateProject.mockResolvedValue({ project: generated(SEED_PROJECTS[0].id), usage: {} })

      await useBuilder.getState().runGenerationFromBrief()

      // Real prose describing the application, unlike a name.
      expect(sentPrompt()).toBe(brief.prd.summary)
    })

    it('sends an empty string rather than a name when the brief has no summary either', async () => {
      useBuilder.setState({
        projects: [
          {
            ...withBrief(),
            name: 'Cukur Rapi',
            prompt: '',
            interview: undefined,
            brief: { ...brief, prd: { ...brief.prd, summary: '' } },
          },
        ],
        activeId: SEED_PROJECTS[0].id,
      })
      generateProject.mockResolvedValue({ project: generated(SEED_PROJECTS[0].id), usage: {} })

      await useBuilder.getState().runGenerationFromBrief()

      // The server accepts this because the brief is present; a name would have been a lie
      // dressed as an idea.
      expect(sentPrompt()).toBe('')
    })

    it('prefers the interview idea over the prompt box', async () => {
      const idea = 'Sistem antrean barbershop untuk kasir dan kapster.'
      useBuilder.setState({
        projects: [
          {
            ...withBrief(),
            prompt: 'teks yang diketik di kotak prompt',
            interview: { idea, turns: [], questions: [], revisions: 0, failedCalls: 0 },
          },
        ],
        activeId: SEED_PROJECTS[0].id,
      })
      generateProject.mockResolvedValue({ project: generated(SEED_PROJECTS[0].id), usage: {} })

      await useBuilder.getState().runGenerationFromBrief()

      expect(sentPrompt()).toBe(idea)
    })
  })

  /**
   * The failure message must reach the preview.
   *
   * `generation.message` was left empty on failure, so `FailedState` fell back to a hardcoded
   * "Deskripsi terlalu pendek" sentence for *every* kind of failure — a provider timeout was
   * reported as a bad prompt. Carrying the server's words is what makes the screen truthful.
   */
  it('carries the server message into generation.message so the preview is accurate', async () => {
    withBrief()
    generateProject.mockRejectedValue(new ApiError('LLM_UNAVAILABLE', 'Penyedia AI mengembalikan status 504.', 502))

    await useBuilder.getState().runGenerationFromBrief()

    expect(useBuilder.getState().generation.state).toBe('failed')
    expect(useBuilder.getState().generation.message).toBe('Penyedia AI mengembalikan status 504.')
  })

  /**
   * The plain-prompt path, which shares the same failure contract.
   *
   * Kept in its own block because it is a different action: no brief, no PRD, the typed prompt
   * *is* the input. It existed without a failure test until now — `runGeneration` used
   * `window.setTimeout` while the brief path used `globalThis`, so the store could not be driven
   * under Node at all.
   */
  describe('runGeneration without a brief', () => {
    beforeEach(() => {
      useBuilder.setState({ projects: [...SEED_PROJECTS], activeId: SEED_PROJECTS[0].id })
    })

    it('carries the failure message into generation.message', async () => {
      generateProject.mockRejectedValue(
        new ApiError('LLM_TIMEOUT', 'Penyedia AI tidak merespons dalam 60000 ms.', 504),
      )

      await useBuilder.getState().runGeneration('sistem kasir untuk klinik')

      expect(useBuilder.getState().generation.state).toBe('failed')
      expect(useBuilder.getState().generation.message).toBe(
        'Penyedia AI tidak merespons dalam 60000 ms.',
      )
    })

    it('sends the typed prompt as-is, with no brief attached', async () => {
      const prompt = 'sistem kasir untuk klinik gigi'
      generateProject.mockResolvedValue({ project: generated(SEED_PROJECTS[0].id), usage: {} })

      await useBuilder.getState().runGeneration(prompt)

      expect(generateProject.mock.calls[0]?.[0]).toBe(prompt)
      // The regression guard: the brief-less call carries no options at all, so no brief can
      // reach the server through this path.
      expect(generateProject.mock.calls[0]?.[2]).toBeUndefined()
    })

    it('still refuses a too-short prompt before spending a call', async () => {
      await useBuilder.getState().runGeneration('kl')

      expect(generateProject).not.toHaveBeenCalled()
      expect(useBuilder.getState().generation.state).toBe('failed')
      expect(useBuilder.getState().generation.message).toBe(
        'Deskripsi terlalu pendek untuk menurunkan skema.',
      )
    })
  })
})

/**
 * The preview's screen selection.
 *
 * Every screen past the first was generated, stored, and unreachable, because `Preview` indexed
 * `screens[0]`. These tests pin the three properties that make the fix hold: the selection moves,
 * an id that no longer names a screen still shows something, and the selection does not leak
 * across a project switch or a regeneration that reassigns screen ids.
 *
 * `activeScreen()` resolves and `activeScreenId` stores, deliberately. Storing an index instead
 * would survive a regeneration by silently pointing at whatever screen now occupies that slot.
 */
describe('screen selection', () => {
  /** A project whose screens are known by name, so an assertion names what it expects. */
  const withScreens = () => ({
    ...SEED_PROJECTS[0],
    screens: [
      { id: 's-one', name: 'Satu', blocks: [] },
      { id: 's-two', name: 'Dua', blocks: [] },
      { id: 's-three', name: 'Tiga', blocks: [] },
    ],
    screensCount: 3,
  })

  const load = (overrides: Partial<ReturnType<typeof withScreens>> = {}) => {
    const project = { ...withScreens(), ...overrides }
    useBuilder.setState({ projects: [project], activeId: project.id, activeScreenId: null })
    return project
  }

  describe('the starting point', () => {
    it('opens on the first screen when nothing has been chosen', () => {
      load()

      expect(useBuilder.getState().activeScreen()?.id).toBe('s-one')
    })

    it('reports no screen at all for a project that has none', () => {
      load({ screens: [], screensCount: 0 })

      // Not `screens[0]` on an empty array: an empty project must be distinguishable from a
      // project whose first screen simply has no id, which is why this returns `undefined`.
      expect(useBuilder.getState().activeScreen()).toBeUndefined()
    })

    it('reports no screen when there is no project', () => {
      useBuilder.setState({ projects: [], activeId: undefined, activeScreenId: null })

      expect(useBuilder.getState().activeScreen()).toBeUndefined()
    })
  })

  describe('setActiveScreen', () => {
    it('moves the preview to the chosen screen', () => {
      load()

      useBuilder.getState().setActiveScreen('s-three')

      expect(useBuilder.getState().activeScreenId).toBe('s-three')
      expect(useBuilder.getState().activeScreen()?.name).toBe('Tiga')
    })

    it('can move back to the first screen, which is not the same as clearing the choice', () => {
      load()
      useBuilder.getState().setActiveScreen('s-two')

      useBuilder.getState().setActiveScreen('s-one')

      expect(useBuilder.getState().activeScreenId).toBe('s-one')
      expect(useBuilder.getState().activeScreen()?.name).toBe('Satu')
    })

    it('clears the block selection, because block ids are only unique within a screen', () => {
      load()
      useBuilder.getState().selectBlock('b-shared')

      useBuilder.getState().setActiveScreen('s-two')

      // The same id can name a different block on the screen being entered, so keeping it would
      // open the inspector on a block the user never picked.
      expect(useBuilder.getState().selectedBlockId).toBeNull()
    })

    it('leaves the inspector open flag alone, unlike a project switch', () => {
      load()
      useBuilder.setState({ inspectOpen: true })

      useBuilder.getState().setActiveScreen('s-two')

      // Toggling screens inside the editor is not a change of context: the panel stays open,
      // with nothing selected in it.
      expect(useBuilder.getState().inspectOpen).toBe(true)
      expect(useBuilder.getState().selectedBlockId).toBeNull()
    })
  })

  describe('fallback when the stored id names no screen', () => {
    it('falls back to the first screen rather than showing nothing', () => {
      load()
      useBuilder.getState().setActiveScreen('s-two')

      // A screen deleted by a revision, or an id from a project that is no longer open.
      useBuilder.setState({ activeScreenId: 's-does-not-exist' })

      expect(useBuilder.getState().activeScreen()?.id).toBe('s-one')
    })

    it('keeps the stale id in state rather than rewriting it', () => {
      load()
      useBuilder.setState({ activeScreenId: 's-does-not-exist' })

      useBuilder.getState().activeScreen()

      // Resolution is a read. Rewriting on read would make `activeScreen()` a mutation, and a
      // component calling it during render would then set state during render.
      expect(useBuilder.getState().activeScreenId).toBe('s-does-not-exist')
    })

    it('falls back again after the screens change underneath a valid id', () => {
      load()
      useBuilder.getState().setActiveScreen('s-three')

      useBuilder.setState({
        projects: [{ ...withScreens(), screens: [{ id: 's-new', name: 'Baru', blocks: [] }] }],
      })

      expect(useBuilder.getState().activeScreen()?.id).toBe('s-new')
    })
  })

  describe('reset on project change', () => {
    it('clears the choice when another project is selected', () => {
      load()
      useBuilder.getState().setActiveScreen('s-three')

      useBuilder.getState().setActive('p-other')

      // The screen belongs to the project being left. Clearing means the next project opens on
      // its first screen, the only one guaranteed to exist there.
      expect(useBuilder.getState().activeScreenId).toBeNull()
    })

    it('opens the other project on its own first screen', () => {
      load()
      useBuilder.getState().setActiveScreen('s-three')
      const other = {
        ...withScreens(),
        id: 'p-other',
        screens: [{ id: 's-other', name: 'Lain', blocks: [] }],
      }
      useBuilder.setState({ projects: [withScreens(), other], activeId: other.id })

      useBuilder.getState().setActive('p-other')

      expect(useBuilder.getState().activeScreen()?.id).toBe('s-other')
    })
  })

  describe('reset after a generation', () => {
    /**
     * Both generation paths assign fresh screen ids, so a selection made before a run cannot
     * survive one. `runGeneration` creates a new project; `runGenerationFromBrief` rewrites the
     * existing row in place — the second is the one where a stale id could otherwise linger,
     * because the project id does not change.
     */
    const brief = {
      prd: {
        summary: 'Kasir untuk klinik kecil.',
        actors: [{ name: 'Petugas', description: 'Mencatat kunjungan', canDo: [] }],
        userFlow: ['Pasien datang', 'Petugas mencatat'],
        entities: [],
        businessRules: [],
        screens: [],
        outOfScope: [],
        assumptions: [],
      },
      mermaid: 'flowchart TD\nA[Buka] --> B[Bayar]',
    }

    const regenerated = (id: string) => ({
      ...SEED_PROJECTS[0],
      id,
      brief,
      tables: [],
      screens: [{ id: 's-fresh', name: 'Baru', blocks: [] }],
      screensCount: 1,
    })

    it('clears the choice when the brief path rewrites the same project', async () => {
      const project = { ...withScreens(), brief }
      useBuilder.setState({ projects: [project], activeId: project.id, activeScreenId: null })
      useBuilder.getState().setActiveScreen('s-three')

      generateProject.mockResolvedValue({ project: regenerated(project.id), usage: {} })
      upsertProject.mockImplementation(async (p: { id: string }) => regenerated(p.id))

      await useBuilder.getState().runGenerationFromBrief()

      // The row kept its id but its screens were replaced; keeping `s-three` would only ever
      // resolve through the fallback.
      expect(useBuilder.getState().activeScreenId).toBeNull()
      expect(useBuilder.getState().activeScreen()?.id).toBe('s-fresh')
    })

    it('clears the choice when a prompt creates a new project', async () => {
      load()
      useBuilder.getState().setActiveScreen('s-three')

      generateProject.mockResolvedValue({ project: regenerated('p-from-prompt'), usage: {} })
      // `runGeneration` posts the new row through `createProject`, which is not mocked in this
      // suite; stubbing `fetch` keeps the test off the network while still exercising the real
      // request/validation path.
      const fetchStub = vi.fn(async () =>
        new Response(JSON.stringify({ data: { project: regenerated('p-from-prompt') }, error: null }), {
          status: 201,
          headers: { 'content-type': 'application/json' },
        }),
      )
      vi.stubGlobal('fetch', fetchStub)

      try {
        await useBuilder.getState().runGeneration('sistem kasir untuk klinik gigi')
      } finally {
        vi.unstubAllGlobals()
      }

      expect(useBuilder.getState().activeId).toBe('p-from-prompt')
      expect(useBuilder.getState().activeScreenId).toBeNull()
      expect(useBuilder.getState().activeScreen()?.id).toBe('s-fresh')
    })
  })
})

/* ---------------------------------------------------------------------------------------
 * The revision the store holds.
 *
 * The guard on the server is only as good as the counter the client asserts. These pin the
 * half that lives here: that the store keeps the revision the server returned, so a second
 * save is not refused by the first, and that a `409` surfaces instead of quietly succeeding.
 * ------------------------------------------------------------------------------------- */

describe('the revision the store holds', () => {
  const stamped = (revision: number) => ({ ...SEED_PROJECTS[0]!, revision })

  it('adopts the revision the server returned, so the next save is not stale', async () => {
    listProjects.mockResolvedValue([stamped(1)])
    await useBuilder.getState().loadProjects()

    // The server bumps on every write; the store must follow it.
    upsertProject.mockImplementation(async (p: Record<string, unknown>) => ({ ...p, revision: 2 }))

    const block = useBuilder.getState().activeProject()!.screens[0]!.blocks[0]!.id
    useBuilder.getState().updateBlock(block, { title: 'Judul' })
    await vi.waitFor(() => expect(useBuilder.getState().saving).toBe(false))

    expect(useBuilder.getState().activeProject()?.revision).toBe(2)
  })

  it('reports a stale write instead of treating it as saved', async () => {
    listProjects.mockResolvedValue([stamped(1)])
    await useBuilder.getState().loadProjects()

    /**
     * What the server does when the row moved on: the write is refused and nothing is stored.
     * The editor must not claim the edit landed — a `saving: false` with no `saveError` would
     * leave the block on screen as if D1 had it, and the reload would contradict it.
     */
    upsertProject.mockRejectedValue(
      new ApiError('PROJECT_STALE', 'Proyek ini sudah berubah sejak Anda memuatnya.', 409),
    )

    const block = useBuilder.getState().activeProject()!.screens[0]!.blocks[0]!.id
    useBuilder.getState().updateBlock(block, { title: 'Basi' })
    await vi.waitFor(() => expect(useBuilder.getState().saving).toBe(false))

    expect(useBuilder.getState().saveError).toContain('sudah berubah')
  })

  it('keeps the store on the old revision when a write is refused', async () => {
    listProjects.mockResolvedValue([stamped(1)])
    await useBuilder.getState().loadProjects()

    upsertProject.mockRejectedValue(new ApiError('PROJECT_STALE', 'Basi.', 409))

    const block = useBuilder.getState().activeProject()!.screens[0]!.blocks[0]!.id
    useBuilder.getState().updateBlock(block, { title: 'Basi' })
    await vi.waitFor(() => expect(useBuilder.getState().saveError).not.toBeNull())

    /**
     * A refusal must not invent progress: the store still holds revision 1, which is what it
     * actually has, so the next save asserts the same (still-stale) revision and is refused
     * again rather than being silently upgraded into an unguarded write.
     */
    expect(useBuilder.getState().activeProject()?.revision).toBe(1)
  })
})
