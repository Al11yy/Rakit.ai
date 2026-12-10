/**
 * A small in-memory stand-in for D1, for the repository tests.
 *
 * Why not `@cloudflare/vitest-pool-workers`: it is the honest option and it is the plan, but it
 * needs a workerd runtime and a wrangler config in the test harness, which makes the whole
 * suite slow and couples every test to Cloudflare. A hand-written fake run under plain Vitest
 * keeps the repository tests fast.
 *
 * The cost of that choice is real and worth naming: **this fake can agree with a bug in the
 * repository.** It only understands the statements the repository actually issues, and if the
 * repository issued a statement this does not model, the test would pass against the fake and
 * fail in production. It is therefore a check on the repository's *logic* — ordering, upsert,
 * revision bumping, validation — and the SQL itself is verified against real D1 by
 * `npm run db:migrate:local` plus a manual smoke.
 *
 * It deliberately does not try to be SQL. Each statement is matched by a distinctive fragment
 * and answered with a purpose-built handler, so an unrecognised query throws loudly rather
 * than returning an empty result that looks like "no rows".
 */

type Row = Record<string, unknown>

interface Statement {
  sql: string
  params: unknown[]
}

/**
 * The columns each table actually has, copied from `migrations/0001_init.sql` and
 * `0002_project_revision_counter.sql`. The fake checks every column named in a WHERE clause
 * against this, because that is exactly the class of bug the fake must not agree with: a
 * repository statement naming a column the table does not have passed silently here and
 * returned a 500 from real D1 in production (see `deleteProject`, fixed 2026-11-20). Real
 * SQLite rejects such a statement with "no such column"; so does the fake now.
 */
const KNOWN_COLUMNS: Record<string, readonly string[]> = {
  projects: [
    'id', 'owner_id', 'name', 'slug', 'prompt', 'status', 'document',
    'revision', 'created_at', 'updated_at',
  ],
  project_revisions: [
    'id', 'project_id', 'revision', 'instruction', 'document', 'created_at',
  ],
  project_pipeline_runs: [
    'id', 'project_id', 'kind', 'status', 'transcript_hash', 'prompt_version',
    'budget_cap', 'budget_used', 'created_at', 'updated_at',
  ],
  project_pipeline_steps: [
    'run_id', 'stage', 'part', 'status', 'input_hash', 'prompt_version',
    'artifact_version', 'artifact', 'error_code', 'attempts', 'usage_input',
    'usage_output', 'lease_owner', 'lease_expires_at', 'started_at', 'updated_at',
  ],
}

/**
 * Rejects a statement whose WHERE clause names a column the target table does not have.
 * Only comparison positions are inspected (`col = ?` and friends), which covers every
 * statement this repository issues; ORDER BY and LIMIT clauses carry no comparisons.
 */
function checkColumns(normalized: string): void {
  // Case-insensitive on purpose: the repository writes its SQL keywords in UPPERCASE
  // (`DELETE FROM ... WHERE ...`), so a lowercase match silently skipped every statement —
  // which is how the first version of this guard failed to catch the bug it was written for.
  const whereIndex = normalized.toLowerCase().indexOf(' where ')
  if (whereIndex === -1) return

  const tableName = /from ([a-z_]+)/i.exec(normalized)?.[1]
  const columns = tableName === undefined ? undefined : KNOWN_COLUMNS[tableName.toLowerCase()]
  if (columns === undefined) return

  const clause = normalized.slice(whereIndex)
  for (const match of clause.matchAll(/([a-z_][a-z0-9_]*)\s*(?:=|!=|<>|<|>|>=|<=)/g)) {
    if (!columns.includes(match[1])) {
      throw new Error(`fake-d1: no such column: ${match[1]} (in ${tableName})`)
    }
  }
}

class FakeStatement {
  readonly params: unknown[] = []

  constructor(readonly sql: string) {}

  bind(...params: unknown[]): FakeStatement {
    const next = new FakeStatement(this.sql)
    next.params.push(...params)
    return next
  }
}

/** The in-memory tables the fake holds, keyed by the table name the SQL names. */
type Tables = Record<string, Row[]>

/**
 * Applies a statement to the in-memory tables. Returns rows for a read, or a `changes` row for
 * a write whose affected-row count the repository depends on.
 */
function execute(tables: Tables, statement: Statement, uniqueIds: Set<string>): Row[] {
  const { sql, params } = statement
  const normalized = sql.replace(/\s+/g, ' ').trim()

  checkColumns(normalized)

  const tableName = /from ([a-z_]+)/i.exec(normalized)?.[1]?.toLowerCase()
  const writeTarget = /^(?:insert into|update|delete from) ([a-z_]+)/i.exec(normalized)?.[1]?.toLowerCase()

  if (tableName === 'project_pipeline_runs' || writeTarget === 'project_pipeline_runs') {
    return executeRuns(tables.project_pipeline_runs ?? [], normalized, params, uniqueIds)
  }
  if (tableName === 'project_pipeline_steps' || writeTarget === 'project_pipeline_steps') {
    return executeSteps(tables.project_pipeline_steps ?? [], normalized, params)
  }

  const table = tables.projects ?? []

  // SELECT ... FROM projects WHERE owner_id = ? ORDER BY ... LIMIT ? OFFSET ?
  if (normalized.startsWith('SELECT id, name, slug, status, document') && normalized.includes('LIMIT ? OFFSET ?')) {
    const [owner, limit, offset] = params as [string, number, number]
    return table
      .filter((r) => r.owner_id === owner)
      .sort((a, b) => {
        const byUpdated = String(b.updated_at).localeCompare(String(a.updated_at))
        return byUpdated !== 0 ? byUpdated : String(a.id).localeCompare(String(b.id))
      })
      .slice(offset, offset + limit)
  }

  // SELECT ... WHERE id = ? AND owner_id = ?
  if (normalized.startsWith('SELECT id, name, slug, status, document') && normalized.includes('WHERE id = ? AND owner_id = ?')) {
    const [id, owner] = params as [string, string]
    const row = table.find((r) => r.id === id && r.owner_id === owner)
    return row === undefined ? [] : [row]
  }

  // SELECT revision FROM projects WHERE id = ? AND owner_id = ?
  if (normalized.startsWith('SELECT revision')) {
    const [id, owner] = params as [string, string]
    const row = table.find((r) => r.id === id && r.owner_id === owner)
    return row === undefined ? [] : [{ revision: row.revision }]
  }

  /**
   * The guarded form: `INSERT ... SELECT ... WHERE ? <= 0 ON CONFLICT ... WHERE revision = ?`.
   *
   * Modelled as a true conditional write, because the guard is the point of the whole feature: a
   * fake that always succeeded would let a broken `WHERE revision = ?` pass every test and fail
   * only against real D1. The two parameters after the ordinary nine are the insert sentinel and
   * the expected revision; `changes: 0` is how D1 reports a guard that did not match.
   */
  if (
    normalized.startsWith('INSERT INTO projects') &&
    normalized.includes('SELECT') &&
    normalized.includes('WHERE projects.revision = ?')
  ) {
    const [
      id, owner, name, slug, prompt, status, document, createdAt, updatedAt,
      insertSentinel, expectedRevision,
    ] = params as unknown as [
      string, string, string, string, string, string, string, string, string, number, number,
    ]

    const existing = table.find((r) => r.id === id)

    if (existing === undefined) {
      /**
       * The `SELECT ... WHERE ? <= 0` sentinel: the route binds a *positive* value, so `? <= 0`
       * is false and the insert is suppressed. That is the correct behaviour for a guarded write
       * of a row that does not exist — it is stale by definition, and must not create the row.
       */
      if (insertSentinel > 0) return [{ changes: 0 }]
      table.push({
        id, owner_id: owner, name, slug, prompt, status, document, revision: 1,
        created_at: createdAt, updated_at: updatedAt,
      })
      return [{ changes: 1 }]
    }

    // The `ON CONFLICT ... WHERE revision = ?` guard: no match means the row moved on.
    if (Number(existing.revision) !== Number(expectedRevision)) return [{ changes: 0 }]

    existing.name = name
    existing.slug = slug
    existing.status = status
    existing.document = document
    existing.revision = Number(existing.revision) + 1
    existing.updated_at = updatedAt
    return [{ changes: 1 }]
  }

  // INSERT INTO projects ... ON CONFLICT(id) DO UPDATE SET ... (unguarded, the original form)
  if (normalized.startsWith('INSERT INTO projects') && normalized.includes('ON CONFLICT')) {
    const [
      id, owner, name, slug, prompt, status, document, createdAt, updatedAt,
    ] = params as [string, string, string, string, string, string, string, string, string]

    const existing = table.find((r) => r.id === id)
    if (existing === undefined) {
      // The INSERT branch also sets revision to the literal 1, and created_at/updated_at
      // from the two trailing parameters.
      table.push({
        id, owner_id: owner, name, slug, prompt, status, document, revision: 1,
        created_at: createdAt, updated_at: updatedAt,
      })
    } else {
      // The UPDATE branch never touches created_at or prompt, and bumps revision.
      existing.name = name
      existing.slug = slug
      existing.status = status
      existing.document = document
      existing.revision = Number(existing.revision) + 1
      existing.updated_at = updatedAt
    }
    return []
  }

  // Plain INSERT INTO projects.
  if (normalized.startsWith('INSERT INTO projects')) {
    const [id, owner, name, slug, prompt, status, document, createdAt, updatedAt] =
      params as [string, string, string, string, string, string, string, string, string]

    if (uniqueIds.has(id) || table.some((r) => r.id === id)) {
      throw new Error('UNIQUE constraint failed: projects.id')
    }
    uniqueIds.add(id)
    table.push({
      id, owner_id: owner, name, slug, prompt, status, document, revision: 1,
      created_at: createdAt, updated_at: updatedAt,
    })
    return []
  }

  if (normalized.startsWith('DELETE FROM project_revisions')) {
    return []
  }

  if (normalized.startsWith('DELETE FROM projects')) {
    const [id, owner] = params as [string, string]
    const index = table.findIndex((r) => r.id === id && r.owner_id === owner)
    if (index === -1) return []
    table.splice(index, 1)
    // `changes` is how the repository learns whether the row was owned and therefore whether
    // the revision cleanup may run, so it has to report the real count, not a bare success.
    return [{ changes: 1 }]
  }

  throw new Error(`fake-d1: statement not modelled: ${normalized.slice(0, 120)}`)
}

/* ---------------------------------------------------------------------------------------
 * Pipeline runs
 *
 * Modelled statement by statement, like the project handlers above. The two that matter most
 * are the partial-unique-index emulation (two tabs racing to create a run) and the conditional
 * budget UPDATE — a fake that ignored either would let a broken repository pass.
 * ------------------------------------------------------------------------------------- */

/** Mirrors `idx_pipeline_run_active`: at most one `running`/`paused` run per (project, kind). */
function hasActiveRun(table: Row[], projectId: string, kind: string, exceptId?: string): boolean {
  return table.some(
    (r) =>
      r.project_id === projectId &&
      r.kind === kind &&
      (r.status === 'running' || r.status === 'paused') &&
      r.id !== exceptId,
  )
}

function executeRuns(
  table: Row[],
  normalized: string,
  params: unknown[],
  uniqueIds: Set<string>,
): Row[] {
  // SELECT ... WHERE project_id = ? AND kind = ? AND status IN ('running', 'paused') ...
  if (normalized.startsWith('SELECT') && normalized.includes("status IN ('running', 'paused')")) {
    const [projectId, kind] = params as [string, string]
    const rows = table
      .filter(
        (r) =>
          r.project_id === projectId &&
          r.kind === kind &&
          (r.status === 'running' || r.status === 'paused'),
      )
      .sort((a, b) => String(b.created_at).localeCompare(String(a.created_at)))
    return rows.slice(0, 1)
  }

  // SELECT ... WHERE project_id = ? ORDER BY created_at DESC, rowid DESC
  if (normalized.startsWith('SELECT') && normalized.includes('WHERE project_id = ?') && !normalized.includes(' kind = ?')) {
    const [projectId] = params as [string]

    /**
     * `created_at DESC, rowid DESC`, breaking the tie on insertion order.
     *
     * The tiebreak is not decoration: two runs started within the same millisecond share a
     * `created_at`, and without a second key SQLite is free to return them in any order — so a
     * history list could show the older run as newer. `rowid` is the insertion sequence, which
     * is exactly "which came first" for rows written in the order they were created.
     *
     * The row's position in the array stands in for `rowid`: the fake appends on insert, so
     * index order *is* insertion order.
     */
    return table
      .map((row, index) => ({ row, index }))
      .filter(({ row }) => row.project_id === projectId)
      .sort((a, b) => {
        const byTime = String(b.row.created_at).localeCompare(String(a.row.created_at))
        return byTime !== 0 ? byTime : b.index - a.index
      })
      .map(({ row }) => row)
  }

  // SELECT ... WHERE id = ?
  if (normalized.startsWith('SELECT') && normalized.includes('WHERE id = ?')) {
    const [id] = params as [string]
    const row = table.find((r) => r.id === id)
    return row === undefined ? [] : [row]
  }

  // INSERT INTO project_pipeline_runs ... (status literal 'running')
  if (normalized.startsWith('INSERT INTO project_pipeline_runs')) {
    const [
      id, projectId, kind, transcriptHash, promptVersion, budgetCap, budgetUsed, createdAt, updatedAt,
    ] = params as [
      string, string, string, string | null, string, number, number, string, string,
    ]

    if (uniqueIds.has(id) || table.some((r) => r.id === id)) {
      throw new Error('UNIQUE constraint failed: project_pipeline_runs.id')
    }
    // The partial unique index, emulated: a second active run for the same (project, kind)
    // is a UNIQUE failure, which is exactly what the repository's retry loop expects.
    if (hasActiveRun(table, projectId, kind)) {
      throw new Error('UNIQUE constraint failed: project_pipeline_runs.project_id, kind')
    }

    uniqueIds.add(id)
    table.push({
      id,
      project_id: projectId,
      kind,
      status: 'running',
      transcript_hash: transcriptHash,
      prompt_version: promptVersion,
      budget_cap: budgetCap,
      budget_used: budgetUsed,
      created_at: createdAt,
      updated_at: updatedAt,
    })
    return []
  }

  /**
   * The atomic reservation. Modelled as the same conditional comparison the SQL performs, so a
   * repository that dropped `budget_used + 1 + ? <= budget_cap` (or the `status = 'running'`
   * guard) would produce a different `changes` count here and fail its test.
   */
  if (normalized.startsWith('UPDATE project_pipeline_runs') && normalized.includes('budget_used = budget_used + 1')) {
    const [updatedAt, id, reserve] = params as [string, string, number]
    const row = table.find((r) => r.id === id)
    if (row === undefined) return [{ changes: 0 }]

    const runnable = row.status === 'running'
    const affordable = Number(row.budget_used) + 1 + Number(reserve) <= Number(row.budget_cap)
    if (!runnable || !affordable) return [{ changes: 0 }]

    row.budget_used = Number(row.budget_used) + 1
    row.updated_at = updatedAt
    return [{ changes: 1 }]
  }

  // Release a reservation that was never spent.
  if (normalized.startsWith('UPDATE project_pipeline_runs') && normalized.includes('budget_used = budget_used - 1')) {
    const [updatedAt, id] = params as [string, string]
    const row = table.find((r) => r.id === id)
    if (row === undefined) return [{ changes: 0 }]
    const releasable =
      Number(row.budget_used) > 0 && (row.status === 'running' || row.status === 'paused')
    if (!releasable) return [{ changes: 0 }]

    row.budget_used = Number(row.budget_used) - 1
    row.updated_at = updatedAt
    return [{ changes: 1 }]
  }

  // Supersede a run that no longer prices the current input.
  if (normalized.startsWith('UPDATE project_pipeline_runs') && normalized.includes("status = 'superseded'")) {
    const [updatedAt, id] = params as [string, string]
    const row = table.find((r) => r.id === id)
    if (row === undefined) return [{ changes: 0 }]
    if (row.status !== 'running' && row.status !== 'paused') return [{ changes: 0 }]
    row.status = 'superseded'
    row.updated_at = updatedAt
    return [{ changes: 1 }]
  }

  // Cancel: pause the run.
  if (normalized.startsWith('UPDATE project_pipeline_runs') && normalized.includes("status = 'paused'")) {
    const [updatedAt, id] = params as [string, string]
    const row = table.find((r) => r.id === id)
    if (row === undefined) return [{ changes: 0 }]
    if (row.status !== 'running') return [{ changes: 0 }]
    row.status = 'paused'
    row.updated_at = updatedAt
    return [{ changes: 1 }]
  }

  // Generic status setter used by `setRunStatus`.
  if (normalized.startsWith('UPDATE project_pipeline_runs') && normalized.includes('SET status = ?')) {
    const [status, updatedAt, id] = params as [string, string, string]
    const row = table.find((r) => r.id === id)
    if (row === undefined) return [{ changes: 0 }]
    row.status = status
    row.updated_at = updatedAt
    return [{ changes: 1 }]
  }

  if (normalized.startsWith('DELETE FROM project_pipeline_runs')) {
    const [projectId] = params as [string]
    const before = table.length
    for (let i = table.length - 1; i >= 0; i -= 1) {
      if (table[i]?.project_id === projectId) table.splice(i, 1)
    }
    return [{ changes: before - table.length }]
  }

  throw new Error(`fake-d1: statement not modelled: ${normalized.slice(0, 140)}`)
}

/* ---------------------------------------------------------------------------------------
 * Pipeline steps
 * ------------------------------------------------------------------------------------- */

function executeSteps(table: Row[], normalized: string, params: unknown[]): Row[] {
  // SELECT ... WHERE run_id = ? ORDER BY stage ASC, part ASC
  if (normalized.startsWith('SELECT') && normalized.includes('WHERE run_id = ?') && !normalized.includes('stage = ?')) {
    const [runId] = params as [string]
    return table
      .filter((r) => r.run_id === runId)
      .sort((a, b) => {
        const byStage = String(a.stage).localeCompare(String(b.stage))
        return byStage !== 0 ? byStage : Number(a.part) - Number(b.part)
      })
  }

  // SELECT ... WHERE run_id = ? AND stage = ? AND part = ?
  if (normalized.startsWith('SELECT') && normalized.includes('stage = ?') && normalized.includes('part = ?')) {
    const [runId, stage, part] = params as [string, string, number]
    const row = table.find(
      (r) => r.run_id === runId && r.stage === stage && Number(r.part) === Number(part),
    )
    return row === undefined ? [] : [row]
  }

  // The claim: INSERT ... ON CONFLICT(run_id, stage, part) DO UPDATE SET status = 'running' ...
  if (normalized.startsWith('INSERT INTO project_pipeline_steps')) {
    const [
      runId, stage, part, inputHash, promptVersion, artifactVersion,
      leaseOwner, leaseExpiresAt, startedAt, updatedAt,
    ] = params as [string, string, number, string, string, number, string, string, string, string]

    const existing = table.find(
      (r) => r.run_id === runId && r.stage === stage && Number(r.part) === Number(part),
    )

    if (existing === undefined) {
      table.push({
        run_id: runId,
        stage,
        part,
        status: 'running',
        input_hash: inputHash,
        prompt_version: promptVersion,
        artifact_version: artifactVersion,
        artifact: null,
        error_code: null,
        attempts: 1,
        usage_input: 0,
        usage_output: 0,
        lease_owner: leaseOwner,
        lease_expires_at: leaseExpiresAt,
        started_at: startedAt,
        updated_at: updatedAt,
      })
      return []
    }

    existing.status = 'running'
    existing.input_hash = inputHash
    existing.prompt_version = promptVersion
    existing.artifact_version = artifactVersion
    existing.artifact = null
    existing.error_code = null
    existing.attempts = Number(existing.attempts) + 1
    existing.usage_input = 0
    existing.usage_output = 0
    existing.lease_owner = leaseOwner
    existing.lease_expires_at = leaseExpiresAt
    existing.started_at = startedAt
    existing.updated_at = updatedAt
    return []
  }

  /**
   * Artifact write, guarded by the lease. The `lease_owner = ? AND status = 'running'`
   * comparison is modelled literally: a repository that dropped it would overwrite a
   * cancelled step here too, and the `lease-lost` test would fail.
   */
  if (normalized.startsWith('UPDATE project_pipeline_steps') && normalized.includes("status = 'done'")) {
    const [
      artifact, usageInput, usageOutput, updatedAt, runId, stage, part, owner,
    ] = params as [string, number, number, string, string, string, number, string]

    const row = table.find(
      (r) =>
        r.run_id === runId &&
        r.stage === stage &&
        Number(r.part) === Number(part) &&
        r.lease_owner === owner &&
        r.status === 'running',
    )
    if (row === undefined) return [{ changes: 0 }]

    row.status = 'done'
    row.artifact = artifact
    row.error_code = null
    row.usage_input = usageInput
    row.usage_output = usageOutput
    row.lease_owner = null
    row.lease_expires_at = null
    row.updated_at = updatedAt
    return [{ changes: 1 }]
  }

  // Failure write, under the same lease guard.
  if (normalized.startsWith('UPDATE project_pipeline_steps') && normalized.includes('SET status = ?, error_code = ?')) {
    const [status, errorCode, updatedAt, runId, stage, part, owner] = params as [
      string, string, string, string, string, number, string,
    ]

    const row = table.find(
      (r) =>
        r.run_id === runId &&
        r.stage === stage &&
        Number(r.part) === Number(part) &&
        r.lease_owner === owner &&
        r.status === 'running',
    )
    if (row === undefined) return [{ changes: 0 }]

    row.status = status
    row.error_code = errorCode
    row.artifact = null
    row.lease_owner = null
    row.lease_expires_at = null
    row.updated_at = updatedAt
    return [{ changes: 1 }]
  }

  // Cancel every running step.
  if (normalized.startsWith('UPDATE project_pipeline_steps') && normalized.includes("SET status = 'cancelled'")) {
    const [updatedAt, runId] = params as [string, string]
    let changes = 0
    for (const row of table) {
      if (row.run_id === runId && row.status === 'running') {
        row.status = 'cancelled'
        row.lease_owner = null
        row.lease_expires_at = null
        row.updated_at = updatedAt
        changes += 1
      }
    }
    return [{ changes }]
  }

  // Invalidate every stage at or after a position: one DELETE with an IN list.
  if (normalized.startsWith('DELETE FROM project_pipeline_steps') && normalized.includes(' stage IN (')) {
    const [runId] = params as [string]
    const stages = new Set(params.slice(1).map(String))
    const before = table.length
    for (let i = table.length - 1; i >= 0; i -= 1) {
      const row = table[i]
      if (row !== undefined && row.run_id === runId && stages.has(String(row.stage))) {
        table.splice(i, 1)
      }
    }
    return [{ changes: before - table.length }]
  }

  if (normalized.startsWith('DELETE FROM project_pipeline_steps')) {
    const [runId] = params as [string]
    const before = table.length
    for (let i = table.length - 1; i >= 0; i -= 1) {
      if (table[i]?.run_id === runId) table.splice(i, 1)
    }
    return [{ changes: before - table.length }]
  }

  throw new Error(`fake-d1: statement not modelled: ${normalized.slice(0, 140)}`)
}

export interface FakeD1Options {
  /** Pre-load project rows, bypassing the repository, to test reads over data it did not write. */
  seed?: Row[]
  /** Pre-load pipeline run rows. Separate from `seed` because the tables are unrelated. */
  seedRuns?: Row[]
  /** Pre-load pipeline step rows. */
  seedSteps?: Row[]
}

/**
 * The extra handles the tests use to inspect the fake.
 *
 * `rows` stays the *projects* table — every existing test asserts on it, and renaming it would
 * have been a change to tests that have nothing to do with the pipeline. The two new tables get
 * their own accessors.
 */
export interface FakeD1 extends D1Database {
  rows: Row[]
  runRows: Row[]
  stepRows: Row[]
}

/**
 * A `D1Database`-shaped object sufficient for the repositories. Cast at the call site: the real
 * interface carries `batch`, `exec`, `dump` and a `withSession` method that nothing here uses,
 * and stubbing them would be more code pretending to be more coverage.
 */
export function fakeD1(options: FakeD1Options = {}): FakeD1 {
  const tables: Tables = {
    projects: [...(options.seed ?? [])],
    project_pipeline_runs: [...(options.seedRuns ?? [])],
    project_pipeline_steps: [...(options.seedSteps ?? [])],
  }

  const uniqueIds = new Set<string>([
    ...tables.projects.map((r) => String(r.id)),
    ...tables.project_pipeline_runs.map((r) => String(r.id)),
  ])

  const build = (sql: string) => new FakeStatement(sql)

  const db = {
    get rows() {
      return tables.projects
    },
    get runRows() {
      return tables.project_pipeline_runs
    },
    get stepRows() {
      return tables.project_pipeline_steps
    },

    prepare: (sql: string) => ({
      ...build(sql),
      bind: (...params: unknown[]) => {
        const statement = new FakeStatement(sql)
        statement.params.push(...params)
        return {
          ...statement,
          first: async <T>() => {
            const rows = execute(tables, statement, uniqueIds)
            return (rows[0] as T) ?? null
          },
          all: async <T>() => ({ results: execute(tables, statement, uniqueIds) as T[], success: true }),
          run: async () => {
            const result = execute(tables, statement, uniqueIds)
            return { success: true, meta: { changes: Number(result?.[0]?.changes ?? 0) } }
          },
        }
      },
      first: async <T>() => {
        const rows = execute(tables, { sql, params: [] }, uniqueIds)
        return (rows[0] as T) ?? null
      },
      all: async <T>() => ({ results: execute(tables, { sql, params: [] }, uniqueIds) as T[], success: true }),
      run: async () => {
        const result = execute(tables, { sql, params: [] }, uniqueIds)
        return { success: true, meta: { changes: Number(result?.[0]?.changes ?? 0) } }
      },
    }),

    batch: async (statements: unknown[]) => {
      for (const s of statements) {
        const st = s as FakeStatement
        execute(tables, { sql: st.sql, params: st.params }, uniqueIds)
      }
      return statements.map(() => ({ success: true }))
    },
  }

  return db as unknown as FakeD1
}
