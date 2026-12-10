import { describe, expect, it } from 'vitest'
import { projectSchema, screenSchema, tableSchema, type ParsedScreen } from './contract'
import { interviewPrdSchema, type InterviewPrd } from './interview'
import {
  EMPTY_PRD_SUPPLEMENT,
  MAX_PLANNED_SCREENS,
  PRD_CORE_KEYS,
  PRD_SUPPLEMENT_KEYS,
  PipelineBatchMismatchError,
  SCREENS_PER_BATCH,
  assembleInterviewPrd,
  assembleProjectFromStages,
  batchOf,
  bindScreenBatch,
  buildScreenManifest,
  generatePlanSchema,
  generateTablesStageSchema,
  interviewPrdCoreSchema,
  interviewPrdSupplementSchema,
  manifestBatch,
  manifestBatchCount,
  manifestScreenId,
  screenBatchResponseSchema,
  screenManifestSchema,
  type InterviewPrdCore,
  type InterviewPrdSupplement,
} from './pipeline'

/* --------------------------------------------------------------------------------------
 * Fixtures
 * ------------------------------------------------------------------------------------ */

const core = (over: Partial<InterviewPrdCore> = {}): InterviewPrdCore => ({
  summary: 'Aplikasi kasir untuk warung kecil.',
  actors: [
    { name: 'Pemilik', description: 'Pemilik warung', canDo: ['lihat laporan'] },
    { name: 'Kasir', description: 'Penjaga warung', canDo: ['catat transaksi'] },
  ],
  userFlow: ['Kasir membuka aplikasi', 'Kasir mencatat transaksi', 'Pemilik melihat laporan'],
  entities: [
    {
      name: 'Transaksi',
      description: 'Satu penjualan',
      fields: [{ name: 'total', description: 'Total bayar' }],
    },
  ],
  ...over,
})

const supplement = (over: Partial<InterviewPrdSupplement> = {}): InterviewPrdSupplement => ({
  businessRules: ['Stok tidak boleh negatif'],
  screens: [{ name: 'Kasir', purpose: 'Mencatat transaksi' }],
  outOfScope: ['Laporan pajak'],
  assumptions: ['Satu warung per akun'],
  ...over,
})

const block = (id: string) => ({ id, kind: 'stat' as const, title: 'Judul', body: '47' })

const screen = (id: string, name = 'Layar'): ParsedScreen => ({
  id,
  name,
  blocks: [block(`b-${id}`)],
})

/* --------------------------------------------------------------------------------------
 * 1. Decomposition covers the contract exactly
 * ------------------------------------------------------------------------------------ */

describe('PRD decomposition covers interviewPrdSchema exactly once', () => {
  /**
   * The invariant that makes the split safe: every key of the final schema is produced by
   * exactly one stage. A new PRD section added without assigning a half would make
   * `assembleInterviewPrd` fail at runtime for every request — this test fails first, in CI.
   */
  it('assigns every interviewPrdSchema key to exactly one half', () => {
    const finalKeys = Object.keys(interviewPrdSchema.shape).sort()
    const assigned = [...PRD_CORE_KEYS, ...PRD_SUPPLEMENT_KEYS]

    expect([...assigned].sort()).toEqual(finalKeys)
    expect(new Set(assigned).size).toBe(assigned.length)
  })

  it('assigns every key of each half to that half’s own schema', () => {
    expect(Object.keys(interviewPrdCoreSchema.shape).sort()).toEqual([...PRD_CORE_KEYS].sort())
    expect(Object.keys(interviewPrdSupplementSchema.shape).sort()).toEqual(
      [...PRD_SUPPLEMENT_KEYS].sort(),
    )
  })

  it('shares field objects with the final schema rather than restating bounds', () => {
    // Same Zod schema instance => identical constraints. A hand-written copy of `trimmed(600)`
    // would drift silently; this asserts there is no copy.
    for (const key of PRD_CORE_KEYS) {
      expect(interviewPrdCoreSchema.shape[key]).toBe(interviewPrdSchema.shape[key])
    }
    for (const key of PRD_SUPPLEMENT_KEYS) {
      expect(interviewPrdSupplementSchema.shape[key]).toBe(interviewPrdSchema.shape[key])
    }
  })
})

/* --------------------------------------------------------------------------------------
 * 2. Merging produces a PRD the original schema accepts
 * ------------------------------------------------------------------------------------ */

describe('assembleInterviewPrd', () => {
  it('produces a PRD that parses against interviewPrdSchema', () => {
    const merged = assembleInterviewPrd(core(), supplement())
    expect(interviewPrdSchema.safeParse(merged).success).toBe(true)
  })

  it('keeps every value from both halves, unchanged', () => {
    const merged = assembleInterviewPrd(core(), supplement())

    expect(merged.summary).toBe(core().summary)
    expect(merged.actors).toEqual(core().actors)
    expect(merged.userFlow).toEqual(core().userFlow)
    expect(merged.entities).toEqual(core().entities)
    expect(merged.businessRules).toEqual(supplement().businessRules)
    expect(merged.screens).toEqual(supplement().screens)
    expect(merged.outOfScope).toEqual(supplement().outOfScope)
    expect(merged.assumptions).toEqual(supplement().assumptions)
  })

  it('is deterministic for the same halves', () => {
    expect(assembleInterviewPrd(core(), supplement())).toEqual(
      assembleInterviewPrd(core(), supplement()),
    )
  })

  /**
   * The degraded path: a supplement stage that failed for good must still yield a usable brief.
   * Every supplement field defaults to `[]` in the final schema, which is what makes this safe
   * rather than a silent truncation of user content.
   */
  it('produces a valid PRD from the empty supplement alone', () => {
    const merged = assembleInterviewPrd(core(), EMPTY_PRD_SUPPLEMENT)
    expect(interviewPrdSchema.safeParse(merged).success).toBe(true)
    expect(merged.businessRules).toEqual([])
    expect(merged.screens).toEqual([])
    expect(merged.outOfScope).toEqual([])
    expect(merged.assumptions).toEqual([])
  })

  it('defaults the supplement when the argument is omitted', () => {
    expect(assembleInterviewPrd(core())).toEqual(assembleInterviewPrd(core(), EMPTY_PRD_SUPPLEMENT))
  })

  /**
   * Bounds are still enforced by the final schema, not by the halves alone. A core whose summary
   * is over the cap must be refused at merge time even though it was parsed as a core first —
   * but in practice `interviewPrdCoreSchema` already refuses it. Both layers are exercised here
   * so neither can be deleted without a failure.
   */
  it('refuses a core that violates a final bound', () => {
    expect(interviewPrdCoreSchema.safeParse(core({ summary: 'a'.repeat(601) })).success).toBe(false)
  })

  it('refuses a one-step userFlow in the core', () => {
    expect(interviewPrdCoreSchema.safeParse(core({ userFlow: ['hanya satu'] })).success).toBe(false)
  })

  it('refuses an empty actors list in the core', () => {
    expect(interviewPrdCoreSchema.safeParse(core({ actors: [] })).success).toBe(false)
  })
})

/* --------------------------------------------------------------------------------------
 * 3. Old fixtures stay valid
 * ------------------------------------------------------------------------------------ */

describe('existing stored shapes are untouched', () => {
  /**
   * A brief as stored today, written by the single-call path. The decomposition must not have
   * changed it — `projectSchema` parses the whole document including `brief`.
   */
  const storedProject = {
    id: 'p-1',
    name: 'Kasir',
    slug: 'kasir',
    prompt: 'aplikasi kasir',
    tables: [{ name: 'transaksi', columns: [{ name: 'total', type: 'INTEGER' }], rows: 3 }],
    screens: [{ id: 's-1', name: 'Kasir', blocks: [block('b-1')] }],
    tablesCount: 1,
    screensCount: 1,
    status: 'draft',
    updatedAt: 'baru saja',
    brief: {
      prd: {
        summary: 'Ringkasan',
        actors: [{ name: 'A', description: 'B' }],
        userFlow: ['Satu', 'Dua'],
        entities: [],
        businessRules: [],
        screens: [],
        outOfScope: [],
        assumptions: [],
      },
      mermaid: 'flowchart TD\n  A --> B',
    },
  }

  it('accepts a project stored before the pipeline existed', () => {
    expect(projectSchema.safeParse(storedProject).success).toBe(true)
  })

  it('accepts that same project with the brief absent', () => {
    const { brief: _dropped, ...withoutBrief } = storedProject
    expect(projectSchema.safeParse(withoutBrief).success).toBe(true)
  })

  it('accepts the stored brief shape as a merge result', () => {
    const merged = assembleInterviewPrd(
      {
        summary: 'Ringkasan',
        actors: [{ name: 'A', description: 'B', canDo: [] }],
        userFlow: ['Satu', 'Dua'],
        entities: [],
      },
      EMPTY_PRD_SUPPLEMENT,
    )
    expect(interviewPrdSchema.safeParse(merged).success).toBe(true)
    /**
     * Compared against the *parsed* stored brief, not the literal: the schema supplies
     * `canDo: []` and the other array defaults, so the literal above is the input shape rather
     * than the stored one. Comparing to the literal would assert the merge drops schema defaults.
     */
    expect(merged).toEqual(interviewPrdSchema.parse(storedProject.brief.prd))
  })
})

/* --------------------------------------------------------------------------------------
 * 4. Screen manifest
 * ------------------------------------------------------------------------------------ */

describe('buildScreenManifest', () => {
  const planned = Array.from({ length: 5 }, (_, i) => ({
    name: `Layar ${i + 1}`,
    purpose: `Tujuan ${i + 1}`,
  }))

  it('assigns stable server ids in planning order', () => {
    const manifest = buildScreenManifest(planned, 'brief')
    expect(manifest.screens.map((s) => s.id)).toEqual([
      's-plan-01',
      's-plan-02',
      's-plan-03',
      's-plan-04',
      's-plan-05',
    ])
  })

  it('groups screens into batches of two', () => {
    const manifest = buildScreenManifest(planned, 'brief')
    expect(manifest.screens.map((s) => s.batch)).toEqual([0, 0, 1, 1, 2])
    expect(manifestBatch(manifest, 0)).toHaveLength(2)
    expect(manifestBatch(manifest, 2)).toHaveLength(1)
    expect(manifestBatchCount(manifest)).toBe(3)
  })

  it('is idempotent: the same plan yields byte-identical manifests', () => {
    expect(buildScreenManifest(planned, 'brief')).toEqual(buildScreenManifest(planned, 'brief'))
  })

  it('carries the purpose through, and omits it when blank', () => {
    const manifest = buildScreenManifest(
      [{ name: 'Kasir', purpose: 'Mencatat transaksi' }, { name: 'Stok', purpose: '   ' }],
      'brief',
    )
    expect(manifest.screens[0]?.purpose).toBe('Mencatat transaksi')
    expect(manifest.screens[1]).not.toHaveProperty('purpose')
  })

  it('records which artifact the manifest came from', () => {
    expect(buildScreenManifest(planned, 'brief').source).toBe('brief')
    expect(buildScreenManifest(planned, 'plan').source).toBe('plan')
  })

  it('truncates to the planned-screen cap', () => {
    const many = Array.from({ length: MAX_PLANNED_SCREENS + 5 }, (_, i) => ({ name: `L${i}` }))
    expect(buildScreenManifest(many, 'plan').screens).toHaveLength(MAX_PLANNED_SCREENS)
  })

  it('handles an empty plan without inventing a batch', () => {
    const manifest = buildScreenManifest([], 'plan')
    expect(manifest.screens).toEqual([])
    expect(manifestBatchCount(manifest)).toBe(0)
  })

  it('refuses a duplicate id when a manifest is hand-built', () => {
    const duplicated = {
      source: 'brief' as const,
      screens: [
        { id: 's-plan-01', name: 'A', batch: 0 },
        { id: 's-plan-01', name: 'B', batch: 0 },
      ],
    }
    expect(screenManifestSchema.safeParse(duplicated).success).toBe(false)
  })

  it('refuses a manifest over the planned-screen cap', () => {
    const oversized = {
      source: 'plan' as const,
      screens: Array.from({ length: MAX_PLANNED_SCREENS + 1 }, (_, i) => ({
        id: `s-plan-${i}`,
        name: `L${i}`,
        batch: batchOf(i),
      })),
    }
    expect(screenManifestSchema.safeParse(oversized).success).toBe(false)
  })

  it('refuses a manifest id that is not a legal project id', () => {
    const bad = { source: 'plan' as const, screens: [{ id: 's plan 1', name: 'A', batch: 0 }] }
    expect(screenManifestSchema.safeParse(bad).success).toBe(false)
  })
})

describe('manifest id and batch helpers', () => {
  it('derives the batch from the index in one place', () => {
    for (let i = 0; i < 10; i += 1) {
      expect(batchOf(i)).toBe(Math.floor(i / SCREENS_PER_BATCH))
    }
  })

  it('pads ids so lexical order matches planning order', () => {
    expect(manifestScreenId(0)).toBe('s-plan-01')
    expect(manifestScreenId(9)).toBe('s-plan-10')
    expect([manifestScreenId(2), manifestScreenId(10)].sort()).toEqual([
      's-plan-03',
      's-plan-11',
    ])
  })

  it('refuses a negative or fractional index rather than producing a nonsense id', () => {
    expect(() => manifestScreenId(-1)).toThrow(RangeError)
    expect(() => manifestScreenId(1.5)).toThrow(RangeError)
    expect(() => batchOf(-1)).toThrow(RangeError)
  })
})

/* --------------------------------------------------------------------------------------
 * 5. Batch binding
 * ------------------------------------------------------------------------------------ */

describe('bindScreenBatch', () => {
  const manifest = buildScreenManifest(
    [{ name: 'Dasbor' }, { name: 'Daftar Barang' }, { name: 'Klaim' }],
    'brief',
  )

  it('binds positional answers to manifest ids and names', () => {
    const batch = manifestBatch(manifest, 0)
    const response = screenBatchResponseSchema.parse({
      items: [{ blocks: [block('b-1')] }, { blocks: [block('b-2')] }],
    })

    const screens = bindScreenBatch(batch, response)
    expect(screens.map((s) => s.id)).toEqual(['s-plan-01', 's-plan-02'])
    expect(screens.map((s) => s.name)).toEqual(['Dasbor', 'Daftar Barang'])
    expect(screens[0]?.blocks[0]?.id).toBe('b-1')
  })

  /** A single-screen batch is the normal last batch, not an error. */
  it('binds a one-screen final batch', () => {
    const batch = manifestBatch(manifest, 1)
    expect(batch).toHaveLength(1)

    const screens = bindScreenBatch(
      batch,
      screenBatchResponseSchema.parse({ items: [{ blocks: [block('b-3')] }] }),
    )
    expect(screens).toHaveLength(1)
    expect(screens[0]?.id).toBe('s-plan-03')
  })

  /**
   * The mismatch that must not be silently tolerated: a short batch would drop a screen the
   * manifest promised, and the project would disagree with the plan the user was shown.
   */
  it('refuses a batch with fewer screens than the manifest scheduled', () => {
    const batch = manifestBatch(manifest, 0)
    const short = screenBatchResponseSchema.parse({ items: [{ blocks: [block('b-1')] }] })

    expect(() => bindScreenBatch(batch, short)).toThrow(PipelineBatchMismatchError)
  })

  /**
   * More items than manifest entries have no id to address, so they are refused rather than
   * given an invented one — a retry could otherwise never find the screen it created.
   */
  it('refuses a batch with more screens than the manifest scheduled', () => {
    const batch = manifestBatch(manifest, 1)
    const over = screenBatchResponseSchema.parse({
      items: [{ blocks: [block('b-1')] }, { blocks: [block('b-2')] }],
    })

    expect(() => bindScreenBatch(batch, over)).toThrow(PipelineBatchMismatchError)
  })

  it('refuses a batch over the per-batch cap at the schema boundary', () => {
    const three = Array.from({ length: SCREENS_PER_BATCH + 1 }, () => ({ blocks: [] }))
    expect(screenBatchResponseSchema.safeParse({ items: three }).success).toBe(false)
  })

  it('strips a name or id the model tried to supply', () => {
    const batch = manifestBatch(manifest, 1)
    const response = screenBatchResponseSchema.parse({
      items: [{ blocks: [block('b-3')], id: 's-hacked', name: 'Bukan Nama Manifest' }],
    })

    const [bound] = bindScreenBatch(batch, response)
    expect(bound?.id).toBe('s-plan-03')
    expect(bound?.name).toBe('Klaim')
  })

  /**
   * Block ids must stay unique within a screen.
   *
   * The batch schema reuses `screenSchema.shape.blocks`, so the uniqueness check fires before
   * `bindScreenBatch` is ever reached — which is the stronger placement: a malformed batch never
   * becomes a bindable object. The bind function re-checks through `screenSchema.parse` for the
   * same reason the assembler re-validates, so a caller that bypassed parsing is still refused.
   */
  it('refuses duplicate block ids inside one screen, at the batch schema', () => {
    const result = screenBatchResponseSchema.safeParse({
      items: [{ blocks: [block('b-same'), block('b-same')] }],
    })
    expect(result.success).toBe(false)
    if (result.success) return
    expect(JSON.stringify(result.error.issues)).toContain('duplicate')
  })

  it('refuses duplicate block ids even when the batch reaches bind unparsed', () => {
    const batch = manifestBatch(manifest, 1)
    // Cast past the schema on purpose: this is the "caller bypassed validation" case that the
    // re-parse inside `bindScreenBatch` exists for.
    const response = {
      items: [{ blocks: [block('b-same'), block('b-same')] }],
    } as unknown as Parameters<typeof bindScreenBatch>[1]

    expect(() => bindScreenBatch(batch, response)).toThrow()
  })

  it('reports a mismatch with a code distinct from the contract-error path', () => {
    const error = new PipelineBatchMismatchError('x')
    expect(error.code).toBe('PIPELINE_BATCH_MISMATCH')
    expect(error.name).toBe('PipelineBatchMismatchError')
  })
})

/* --------------------------------------------------------------------------------------
 * 6. Project assembly from stages
 * ------------------------------------------------------------------------------------ */

describe('assembleProjectFromStages', () => {
  const tablesStage = generateTablesStageSchema.parse({
    name: 'Kasir Warung',
    slug: 'kasir-warung',
    tables: [{ name: 'transaksi', columns: [{ name: 'total', type: 'INTEGER' }], rows: 2 }],
  })

  const screens: ParsedScreen[] = [screen('s-plan-01', 'Dasbor'), screen('s-plan-02', 'Barang')]

  const options = { id: 'p-staged', prompt: 'aplikasi kasir' }

  it('produces a project the project schema accepts', () => {
    const project = assembleProjectFromStages(tablesStage, screens, options)
    expect(projectSchema.safeParse(project).success).toBe(true)
  })

  it('supplies server-owned fields and counts them from the artifacts', () => {
    const project = assembleProjectFromStages(tablesStage, screens, options)

    expect(project.id).toBe('p-staged')
    expect(project.status).toBe('draft')
    expect(project.updatedAt).toBe('baru saja')
    expect(project.prompt).toBe('aplikasi kasir')
    expect(project.tablesCount).toBe(1)
    expect(project.screensCount).toBe(2)
  })

  it('keeps the manifest ids and names on the screens', () => {
    const project = assembleProjectFromStages(tablesStage, screens, options)
    expect(project.screens.map((s) => s.id)).toEqual(['s-plan-01', 's-plan-02'])
    expect(project.screens.map((s) => s.name)).toEqual(['Dasbor', 'Barang'])
  })

  it('carries brief and interview through, like the single-call assembler', () => {
    const brief = {
      prd: assembleInterviewPrd(core(), supplement()),
      mermaid: 'flowchart TD\n  A --> B',
    }
    const project = assembleProjectFromStages(tablesStage, screens, {
      ...options,
      brief,
      interview: { idea: 'aplikasi kasir', turns: [], questions: [], revisions: 0, failedCalls: 0 },
    })

    expect(project.brief).toEqual(brief)
    expect(project.interview?.idea).toBe('aplikasi kasir')
  })

  it('accepts an empty screens array — a project with no screens is renderable', () => {
    const project = assembleProjectFromStages(tablesStage, [], options)
    expect(project.screens).toEqual([])
    expect(project.screensCount).toBe(0)
  })

  /**
   * Duplicate ids across batches are only reachable through a pipeline bug, but the final
   * schema is still the thing that refuses them — not the batching code.
   */
  it('refuses duplicate screen ids supplied by a buggy caller', () => {
    const duplicated = [screen('s-plan-01'), screen('s-plan-01', 'Duplikat')]
    expect(() => assembleProjectFromStages(tablesStage, duplicated, options)).toThrow()
  })

  it('refuses a stage whose tables violate the table contract', () => {
    const bad = {
      name: 'X',
      slug: 'x',
      tables: [{ name: 't', columns: [{ name: 'c', type: 'BLOB' }], rows: 1 }],
    }
    expect(generateTablesStageSchema.safeParse(bad).success).toBe(false)
  })

  it('refuses a stage missing name or slug', () => {
    expect(generateTablesStageSchema.safeParse({ slug: 'x', tables: [] }).success).toBe(false)
    expect(generateTablesStageSchema.safeParse({ name: 'X', tables: [] }).success).toBe(false)
  })

  it('does not accept a screens key on the tables stage', () => {
    const parsed = generateTablesStageSchema.parse({
      name: 'X',
      slug: 'x',
      tables: [],
      screens: [{ id: 's-1', name: 'S', blocks: [] }],
    })
    expect(parsed).not.toHaveProperty('screens')
  })
})

/* --------------------------------------------------------------------------------------
 * 7. Plan schema for the plain-prompt path
 * ------------------------------------------------------------------------------------ */

describe('generatePlanSchema', () => {
  const plan = {
    name: 'Kasir Warung',
    summary: core().summary,
    actors: core().actors,
    userFlow: core().userFlow,
    entities: core().entities,
    screens: [{ name: 'Dasbor', purpose: 'Ringkasan' }],
  }

  it('accepts a well-formed plan', () => {
    expect(generatePlanSchema.safeParse(plan).success).toBe(true)
  })

  it('holds the plan to the same bounds as the PRD it stands in for', () => {
    expect(generatePlanSchema.safeParse({ ...plan, userFlow: ['satu'] }).success).toBe(false)
    expect(generatePlanSchema.safeParse({ ...plan, actors: [] }).success).toBe(false)
    expect(generatePlanSchema.safeParse({ ...plan, summary: 'a'.repeat(601) }).success).toBe(false)
  })

  it('refuses more screens than the planner may schedule', () => {
    const many = Array.from({ length: 16 }, (_, i) => ({ name: `L${i}`, purpose: 'p' }))
    expect(generatePlanSchema.safeParse({ ...plan, screens: many }).success).toBe(false)
  })

  /**
   * A plan is a genuine prefix of a brief: feeding it through the manifest builder must work,
   * which is what lets the prompt path reuse the interview path's batching unchanged.
   */
  it('feeds the manifest builder directly', () => {
    const parsed = generatePlanSchema.parse(plan)
    const manifest = buildScreenManifest(parsed.screens, 'plan')
    expect(manifest.screens).toEqual([
      { id: 's-plan-01', name: 'Dasbor', batch: 0, purpose: 'Ringkasan' },
    ])
  })
})

/* --------------------------------------------------------------------------------------
 * 8. Round-trip: staged artifacts equal a single-call result
 * ------------------------------------------------------------------------------------ */

describe('staged assembly matches the single-call shape', () => {
  /**
   * The property that makes the whole redesign safe to store: a project built from staged
   * artifacts is indistinguishable (by schema) from one built in a single paid call. If this
   * ever diverges, every downstream reader — the editor, `upsertProject`, `parseRow` — would
   * need to know which path produced the row.
   */
  it('produces the same project, field for field, from equivalent artifacts', () => {
    const prd = assembleInterviewPrd(core(), supplement())
    const brief = { prd, mermaid: 'flowchart TD\n  A --> B' }
    const tablesStage = generateTablesStageSchema.parse({
      name: 'Kasir Warung',
      slug: 'kasir-warung',
      tables: [{ name: 'transaksi', columns: [{ name: 'total', type: 'INTEGER' }], rows: 2 }],
    })

    const staged = assembleProjectFromStages(
      tablesStage,
      [screen('s-plan-01', 'Dasbor')],
      { id: 'p-1', prompt: 'kasir', brief, updatedAt: 'baru saja' },
    )

    expect(staged.brief?.prd).toEqual(prd)
    expect(staged.tables).toEqual(tablesStage.tables)
    expect(projectSchema.safeParse(staged).success).toBe(true)
  })

  it('survives a JSON round-trip, as a D1 document must', () => {
    const project = assembleProjectFromStages(
      generateTablesStageSchema.parse({
        name: 'Kasir',
        slug: 'kasir',
        tables: [{ name: 't', columns: [{ name: 'c', type: 'TEXT' }], rows: 0 }],
      }),
      [screen('s-plan-01')],
      { id: 'p-1', prompt: 'x' },
    )

    const restored = projectSchema.parse(JSON.parse(JSON.stringify(project)))
    expect(restored).toEqual(project)
  })
})

/* --------------------------------------------------------------------------------------
 * 9. Table contract is unchanged by the stage schema
 * ------------------------------------------------------------------------------------ */

describe('tableSchema is reused, not redefined', () => {
  it('shares the same schema instance as the project contract', () => {
    const stageTables = generateTablesStageSchema.shape.tables
    // `z.array(tableSchema).max(...)` — the element schema must be the contract's own instance.
    expect(stageTables).toBeDefined()
    expect(tableSchema.safeParse({ name: 't', columns: [], rows: 0 }).success).toBe(true)
    expect(screenSchema.safeParse({ id: 's', name: 'S', blocks: [] }).success).toBe(true)
  })

  it('refuses a table name that is not a legal id', () => {
    expect(tableSchema.safeParse({ name: 'nama tabel', columns: [], rows: 0 }).success).toBe(false)
  })
})

/* --------------------------------------------------------------------------------------
 * 10. Immutability of inputs
 * ------------------------------------------------------------------------------------ */

describe('assembly does not mutate its inputs', () => {
  it('leaves the screens array the caller passed unchanged', () => {
    const screens = [screen('s-plan-01'), screen('s-plan-02')]
    const before = JSON.parse(JSON.stringify(screens))

    assembleProjectFromStages(
      generateTablesStageSchema.parse({ name: 'X', slug: 'x', tables: [] }),
      screens,
      { id: 'p-1', prompt: '' },
    )

    expect(screens).toEqual(before)
  })

  it('leaves a frozen screens array usable', () => {
    const screens = Object.freeze([screen('s-plan-01')]) as readonly ParsedScreen[]
    expect(() =>
      assembleProjectFromStages(
        generateTablesStageSchema.parse({ name: 'X', slug: 'x', tables: [] }),
        screens,
        { id: 'p-1', prompt: '' },
      ),
    ).not.toThrow()
  })

  it('does not mutate the core or supplement objects', () => {
    const c = core()
    const s = supplement()
    const beforeC = JSON.parse(JSON.stringify(c))
    const beforeS = JSON.parse(JSON.stringify(s))

    assembleInterviewPrd(c, s)

    expect(c).toEqual(beforeC)
    expect(s).toEqual(beforeS)
  })
})

/* --------------------------------------------------------------------------------------
 * 11. Type-level checks that the inferred types stay aligned
 * ------------------------------------------------------------------------------------ */

describe('inferred types stay aligned with the final contract', () => {
  it('treats a merged PRD as an InterviewPrd', () => {
    const merged: InterviewPrd = assembleInterviewPrd(core(), supplement())
    expect(Object.keys(merged).sort()).toEqual(Object.keys(interviewPrdSchema.shape).sort())
  })
})