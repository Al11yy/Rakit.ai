import { readFileSync, readdirSync } from 'node:fs'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'

/**
 * Structural checks on the SQL files themselves.
 *
 * These are not a substitute for applying the migrations to real D1 — `npm run db:migrate:local`
 * does that, and the fake cannot model DDL. What they catch is the class of mistake that is
 * invisible until a deployment: a migration that alters an existing table, a destructive
 * statement, or a filename that sorts out of order. Those are exactly the changes that are
 * expensive to discover *after* they have run against production data.
 *
 * The rule this file enforces is the one stated in the P0-2 brief: a migration may add, but may
 * not modify what is already stored.
 */

const MIGRATIONS_DIR = join(import.meta.dirname, '..', 'migrations')

const migrationFiles = (): string[] => readdirSync(MIGRATIONS_DIR).filter((f) => f.endsWith('.sql')).sort()

const read = (file: string): string => readFileSync(join(MIGRATIONS_DIR, file), 'utf8')

/** SQL with `--` comments stripped, so prose about a keyword is not mistaken for the keyword. */
const statements = (sql: string): string =>
  sql
    .split('\n')
    .map((line) => {
      // A `--` inside a string literal would be truncated here, but no migration in this repo
      // contains one; the simplification keeps the check readable.
      const index = line.indexOf('--')
      return index === -1 ? line : line.slice(0, index)
    })
    .join('\n')

describe('migration files', () => {
  it('are numbered contiguously from 0001', () => {
    const files = migrationFiles()
    expect(files.length).toBeGreaterThanOrEqual(3)

    const numbers = files.map((file) => Number.parseInt(file.slice(0, 4), 10))
    expect(numbers).toEqual(Array.from({ length: numbers.length }, (_, i) => i + 1))
  })

  it('sort in the order they should be applied', () => {
    // Four-digit prefixes are what make a lexicographic sort correct; a three-digit prefix would
    // put `999_` after `1000_`.
    for (const file of migrationFiles()) {
      expect(file).toMatch(/^\d{4}_[a-z0-9_]+\.sql$/)
    }
  })
})

describe('0003_pipeline.sql', () => {
  const sql = read('0003_pipeline.sql')
  const body = statements(sql)

  it('creates both pipeline tables and nothing else', () => {
    const created = [...body.matchAll(/CREATE TABLE IF NOT EXISTS ([a-z_]+)/g)].map((m) => m[1])
    expect(created).toEqual(['project_pipeline_runs', 'project_pipeline_steps'])
  })

  /**
   * The compatibility guarantee: nothing in this migration touches `projects` or
   * `project_revisions`. An `ALTER` here would rewrite rows the editor already holds; a
   * `DELETE` or `UPDATE` would destroy data in the name of adding a feature.
   */
  it('does not alter, update or delete existing tables', () => {
    expect(body).not.toMatch(/\bALTER\s+TABLE\b/i)
    expect(body).not.toMatch(/\bUPDATE\s+[a-z_]+/i)
    expect(body).not.toMatch(/\bDELETE\s+FROM\b/i)
    expect(body).not.toMatch(/\bDROP\s+(TABLE|INDEX)\b/i)
    expect(body).not.toMatch(/\bTRUNCATE\b/i)
  })

  it('never mentions the existing tables at all', () => {
    expect(body).not.toMatch(/\bFROM\s+projects\b/i)
    expect(body).not.toMatch(/\bINTO\s+projects\b/i)
    expect(body).not.toMatch(/project_revisions/i)
  })

  it('is idempotent, so a re-run does not fail', () => {
    // Every CREATE in this file is guarded. An unguarded one would make `migrations apply` fail
    // on a database that had already seen it — e.g. after a rolled-back deployment.
    const creates = [...body.matchAll(/CREATE\s+(?:UNIQUE\s+)?(TABLE|INDEX)\s+(IF NOT EXISTS )?/gi)]
    expect(creates.length).toBeGreaterThan(0)
    for (const match of creates) {
      expect(match[2], `unguarded CREATE ${match[1]}`).toBeDefined()
    }
  })

  it('declares a primary key on both tables', () => {
    expect(body).toMatch(/CREATE TABLE IF NOT EXISTS project_pipeline_runs[\s\S]*?id TEXT PRIMARY KEY/)
    expect(body).toMatch(
      /CREATE TABLE IF NOT EXISTS project_pipeline_steps[\s\S]*?PRIMARY KEY \(run_id, stage, part\)/,
    )
  })

  /**
   * The partial unique index is what makes "two tabs press continue" produce one run rather than
   * two budgets. Without the `WHERE`, a finished run would block the next one forever.
   */
  it('enforces at most one active run per project and kind', () => {
    expect(body).toMatch(
      /CREATE UNIQUE INDEX IF NOT EXISTS idx_pipeline_run_active[\s\S]*?WHERE status IN \('running', 'paused'\)/,
    )
  })

  it('constrains both status columns with a CHECK', () => {
    expect(body).toMatch(/status TEXT NOT NULL CHECK \(\s*status IN \([^)]*'running'[^)]*'paused'[^)]*\)/)
    expect(body).toMatch(/CHECK \(\s*status IN \('running', 'done', 'failed', 'refused', 'cancelled'\)/)

    // Every state the repository can read back is named in the CHECK — a state written by code
    // but refused by SQL would surface as a 500 at runtime instead of a compile-time surprise.
    for (const status of ['running', 'paused', 'done', 'failed', 'superseded']) {
      expect(body).toContain(`'${status}'`)
    }
    for (const status of ['refused', 'cancelled']) {
      expect(body).toContain(`'${status}'`)
    }
  })

  it('constrains the budget so a cap of zero or negative is impossible', () => {
    expect(body).toMatch(/budget_cap INTEGER NOT NULL CHECK \(budget_cap > 0\)/)
    expect(body).toMatch(/budget_used INTEGER NOT NULL DEFAULT 0 CHECK \(budget_used >= 0\)/)
  })

  it('carries every column the repository reads', () => {
    /**
     * Kept as a literal list rather than derived from the repository, deliberately: this test is
     * meant to fail when one side changes without the other, and deriving the list from the code
     * would make it agree with any change to the code.
     */
    const runColumns = [
      'id', 'project_id', 'kind', 'status', 'transcript_hash', 'prompt_version',
      'budget_cap', 'budget_used', 'created_at', 'updated_at',
    ]
    const stepColumns = [
      'run_id', 'stage', 'part', 'status', 'input_hash', 'prompt_version',
      'artifact_version', 'artifact', 'error_code', 'attempts', 'usage_input',
      'usage_output', 'lease_owner', 'lease_expires_at', 'started_at', 'updated_at',
    ]

    for (const column of runColumns) expect(body).toMatch(new RegExp(`\\b${column}\\b`))
    for (const column of stepColumns) expect(body).toMatch(new RegExp(`\\b${column}\\b`))
  })
})

describe('0001 and 0002 are untouched by this feature', () => {
  it('still define the project tables they always did', () => {
    const init = statements(read('0001_init.sql'))
    expect(init).toMatch(/CREATE TABLE IF NOT EXISTS projects/)
    expect(init).toMatch(/CREATE TABLE IF NOT EXISTS project_revisions/)
    expect(init).not.toMatch(/project_pipeline/i)
  })

  it('0002 still only adds the revision counter', () => {
    const counter = statements(read('0002_project_revision_counter.sql'))
    expect(counter).toMatch(/ALTER TABLE projects ADD COLUMN revision/)
    expect(counter).not.toMatch(/project_pipeline/i)
  })
})