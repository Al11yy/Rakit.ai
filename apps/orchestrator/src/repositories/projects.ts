import { projectSchema, type ParsedProject } from '@rakit/schema'
import { conflict, databaseUnavailable, notFound } from '../errors'
import { deletePipeline } from './pipeline'

/**
 * Reads and writes for the platform `projects` table.
 *
 * Everything D1-specific lives here, so the routes stay a thin translation of HTTP into calls
 * and the queries are testable against a fake `D1Database` without an HTTP layer in the way.
 *
 * Storage layout, and why it is worth stating:
 *
 *   - Identity is a top-level column (`id`, `owner_id`, `name`, `slug`, `status`) because
 *     those are what a `WHERE` clause filters on.
 *   - The tree itself is one JSON blob in `document`, because it is only ever read and written
 *     whole. Normalising tables and screens into their own rows would buy nothing today —
 *     there is no query that reaches inside a project — and would cost a fan-out of inserts
 *     on every keystroke of a free edit.
 */

/**
 * The owner every project is written under.
 *
 * A placeholder, and named so it reads as one. There is no Auth: the moment there is, this
 * becomes the authenticated subject and every row written before then needs a migration to
 * assign an owner. Putting it in one named constant rather than inlining `'local-user'` into
 * five queries is what makes that migration a one-line change plus a backfill.
 */
export const PLACEHOLDER_OWNER = 'local-user'

/** The row shape as D1 returns it. */
interface ProjectRow {
  id: string
  name: string
  slug: string
  status: string
  document: string
  revision: number
  created_at: string
  updated_at: string
}

/**
 * Rebuild a stored project into the contract shape.
 *
 * The stored `document` is the project as the editor saw it, so this is a parse rather than an
 * assembly — but it is still a parse: a row written by an earlier version of the schema, or
 * edited by hand, must fail here rather than reach the preview. A malformed row is thrown, not
 * skipped, because silently omitting one project from a list is a data-loss bug that looks
 * like a UI glitch.
 */
function parseRow(row: ProjectRow): ParsedProject {
  let candidate: unknown
  try {
    candidate = JSON.parse(row.document)
  } catch {
    throw databaseUnavailable(
      `Proyek ${row.id} tersimpan dengan JSON yang tidak dapat dibaca.`,
    )
  }

  const result = projectSchema.safeParse(candidate)
  if (!result.success) {
    throw databaseUnavailable(
      `Proyek ${row.id} tersimpan dengan struktur yang tidak sesuai kontrak.`,
    )
  }
  return result.data
}

export interface ListOptions {
  limit?: number
  offset?: number
}

/**
 * All projects, newest first.
 *
 * `updated_at` is ISO-8601 text, so a lexicographic sort is chronological — which is why the
 * column is ISO text rather than a Unix integer. The tiebreaker on `id` keeps the order stable
 * between two rows written in the same millisecond, so paging cannot skip or repeat one.
 */
export async function listProjects(
  db: D1Database,
  options: ListOptions = {},
): Promise<ParsedProject[]> {
  const limit = Math.min(Math.max(options.limit ?? 50, 1), 100)
  const offset = Math.max(options.offset ?? 0, 0)

  const { results } = await db
    .prepare(
      `SELECT id, name, slug, status, document, revision, created_at, updated_at
         FROM projects
        WHERE owner_id = ?
        ORDER BY updated_at DESC, id ASC
        LIMIT ? OFFSET ?`,
    )
    .bind(PLACEHOLDER_OWNER, limit, offset)
    .all<ProjectRow>()

  /**
   * Stamped with the row's revision, exactly like `getProject`.
   *
   * A list without it would be the one read that leaves the client unable to send a
   * `baseRevision`: the editor's `loadProjects` fills its whole store from this call, and a
   * project that arrives here without a revision can never be saved under the guard — the
   * client would have nothing to assert, and every write it made would be unguarded. The
   * asymmetry was invisible while only the single-project read existed; it is not now.
   */
  return (results ?? []).map((row) => ({ ...parseRow(row), revision: row.revision }))
}

/**
 * A project together with the row's revision counter.
 *
 * The counter lives in a **column**, not in the document, so `getProject` — which parses the
 * document — cannot see it. A caller that needs to compare what the client last held against
 * what is stored needs both halves, and taking them in one read is what keeps the two from
 * coming out of step.
 */
export interface ProjectWithRevision {
  project: ParsedProject
  revision: number
}

export async function getProjectWithRevision(
  db: D1Database,
  id: string,
): Promise<ProjectWithRevision> {
  const row = await db
    .prepare(
      `SELECT id, name, slug, status, document, revision, created_at, updated_at
         FROM projects
        WHERE id = ? AND owner_id = ?`,
    )
    .bind(id, PLACEHOLDER_OWNER)
    .first<ProjectRow>()

  if (row === null) throw notFound('Proyek')
  return { project: { ...parseRow(row), revision: row.revision }, revision: row.revision }
}

export async function getProject(db: D1Database, id: string): Promise<ParsedProject> {
  const row = await db
    .prepare(
      `SELECT id, name, slug, status, document, revision, created_at, updated_at
         FROM projects
        WHERE id = ? AND owner_id = ?`,
    )
    .bind(id, PLACEHOLDER_OWNER)
    .first<ProjectRow>()

  if (row === null) throw notFound('Proyek')

  /**
   * The revision is stamped onto every project this server reads, so a client that saves can
   * send it straight back as `baseRevision` without a second request to learn it. It lives in a
   * column, not in the document, so this is the read that puts the two together.
   */
  return { ...parseRow(row), revision: row.revision }
}

/**
 * Insert a project.
 *
 * `INSERT`, not `INSERT OR REPLACE`, and the difference is the point: a duplicate id is an
 * error the caller should see, not a silent overwrite. Generating twice is meant to produce two
 * projects, and a replace would make the first one vanish with no signal.
 *
 * The id is the one the server minted during generation, so the client never has to reconcile
 * a temporary id with a permanent one — the row it saves is the row it already holds.
 */
export async function createProject(
  db: D1Database,
  project: ParsedProject,
): Promise<ParsedProject> {
  const at = new Date().toISOString()

  try {
    await db
      .prepare(
        `INSERT INTO projects
           (id, owner_id, name, slug, prompt, status, document, revision, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, 1, ?, ?)`,
      )
      .bind(
        project.id,
        PLACEHOLDER_OWNER,
        project.name,
        project.slug,
        // The originating prompt is not part of the tree the editor holds. Stored as the slug
        // rather than left null so the column is never a surprise in a query; a real prompt
        // column arrives when generation starts passing one through.
        project.slug,
        project.status,
        JSON.stringify(project),
        at,
        at,
      )
      .run()
  } catch (error) {
    const message = error instanceof Error ? error.message : ''
    if (message.includes('UNIQUE') || message.includes('PRIMARY KEY')) {
      throw conflict('PROJECT_EXISTS', `Proyek ${project.id} sudah ada.`)
    }
    throw error
  }

  return getProject(db, project.id)
}

/**
 * Update a project in place, bumping its revision.
 *
 * An upsert because the client does not track whether a row exists — a project can come from
 * the seed data, which was never saved, and the first edit of it must create the row rather
 * than fail. `ON CONFLICT` does that in one statement, so there is no read-then-write window
 * for a concurrent request to slip through.
 *
 * The returned project is re-read rather than echoed, so the caller gets the server's
 * `revision` and `updated_at` rather than the values it guessed.
 */
export interface UpsertOptions {
  /**
   * The revision the caller believes it is replacing, or absent to write unconditionally.
   *
   * **Absent is not "skip the check" by accident** — it is the contract for every caller that has
   * no revision to state: the pipeline writing its own result, a seed, a first save of a project
   * the client never read. A client that holds a project and wants to detect a lost update sends
   * the revision it holds, and gets `PROJECT_STALE` instead of silently overwriting.
   */
  expectedRevision?: number
}

/**
 * The revision a write produced, and whether it was refused for being stale.
 *
 * `stale` is a return value rather than a throwable only for the caller that wants to report it
 * as a 409 *with* the current revision in `details`; `upsertProject` itself throws.
 */
export async function upsertProject(
  db: D1Database,
  project: ParsedProject,
  options: UpsertOptions = {},
): Promise<ParsedProject> {
  const at = new Date().toISOString()

  /**
   * The revision guard is **in the SQL**, not a read followed by a write. A read-then-write would
   * leave a window between the two in which a second tab could commit, and the guard would then
   * approve a write over a document it never saw — which is the exact lost update `baseRevision`
   * exists to prevent. `WHERE revision = ?` makes the comparison and the write one statement.
   *
   * On an absent row the `INSERT` branch is taken, and a caller that sent `baseRevision` for a
   * row that does not exist is stale by definition: it is holding a project the server does not
   * have.
   */
  const guarded = options.expectedRevision !== undefined

  const statement = guarded
    ? `INSERT INTO projects
         (id, owner_id, name, slug, prompt, status, document, revision, created_at, updated_at)
       SELECT ?, ?, ?, ?, ?, ?, ?, 1, ?, ?
        WHERE ? <= 0
       ON CONFLICT(id) DO UPDATE SET
         name       = excluded.name,
         slug       = excluded.slug,
         status     = excluded.status,
         document   = excluded.document,
         revision   = projects.revision + 1,
         updated_at = excluded.updated_at
       WHERE projects.revision = ?`
    : `INSERT INTO projects
         (id, owner_id, name, slug, prompt, status, document, revision, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, 1, ?, ?)
       ON CONFLICT(id) DO UPDATE SET
         name       = excluded.name,
         slug       = excluded.slug,
         status     = excluded.status,
         document   = excluded.document,
         revision   = projects.revision + 1,
         updated_at = excluded.updated_at`

  /**
   * Stripped here rather than in each caller: a project read back from `getProject` carries the
   * `revision` stamp, and an internal caller (the pipeline) passes it straight through. Storing
   * it would put a second, stale copy of the counter inside the document, which `parseRow` would
   * then read back — so the document never holds it, by construction.
   */
  const { revision: _ignored, ...stored } = project

  const bound = [
    stored.id,
    PLACEHOLDER_OWNER,
    stored.name,
    stored.slug,
    stored.slug,
    stored.status,
    JSON.stringify(stored),
    at,
    at,
  ]

  const result = guarded
    ? await db
        .prepare(statement)
        /**
         * The `SELECT ... WHERE ? <= 0` sentinel is bound to `1`, so `? <= 0` is **false** and the
         * INSERT half produces no row. A guarded write never creates a row: a caller asserting a
         * revision for a row the server does not have is holding a project that no longer exists,
         * and the correct answer is `PROJECT_STALE`, not a resurrection.
         */
        .bind(...bound, 1, options.expectedRevision)
        .run()
    : await db.prepare(statement).bind(...bound).run()

  /**
   * Zero rows changed means the guard refused: either the row exists at a different revision, or
   * the `baseRevision` was sent for a row that does not exist at all. Both are the same verdict —
   * the caller's copy is out of date — so both raise the same code.
   */
  if (guarded && (result.meta?.changes ?? 0) === 0) {
    const current = await currentRevision(db, project.id)
    throw conflict(
      'PROJECT_STALE',
      current === null
        ? 'Proyek ini belum tersimpan di server, jadi revisi yang Anda pegang tidak berlaku.'
        : 'Proyek ini sudah berubah sejak Anda memuatnya. Muat ulang lalu terapkan perubahan Anda lagi.',
      { baseRevision: options.expectedRevision ?? null, currentRevision: current },
    )
  }

  return getProject(db, project.id)
}

/**
 * The current revision number, or null when the row does not exist.
 *
 * Exposed because a client that wants to detect a lost update needs to compare against
 * something, and the revision is that something.
 */
export async function currentRevision(db: D1Database, id: string): Promise<number | null> {
  const row = await db
    .prepare('SELECT revision FROM projects WHERE id = ? AND owner_id = ?')
    .bind(id, PLACEHOLDER_OWNER)
    .first<{ revision: number }>()

  return row?.revision ?? null
}

/**
 * Delete a project and its revisions.
 *
 * Revisions are removed explicitly even though the schema cascades, because D1 does not enforce
 * foreign keys unless `PRAGMA foreign_keys = ON` is set per connection — and a cascade that
 * only sometimes fires is worse than one that never does, since it leaves orphans on the path
 * nobody tested.
 *
 * Ownership is checked against `projects`, the only table that has an `owner_id` column (see
 * `0001_init.sql`). `project_revisions` is keyed by `project_id` alone, so filtering it by
 * `owner_id` was a bug: SQLite rejects the unknown column and every delete returned 500. The
 * ownership guard belongs in the first statement, and the revision delete is safe only because
 * reaching it proves the project belongs to this owner.
 */
export async function deleteProject(db: D1Database, id: string): Promise<void> {
  // Removing the owned `projects` row is what actually authorizes the revision cleanup, so it
  // runs first and its result decides whether the second delete is allowed to touch anything.
  const owned = await db
    .prepare('DELETE FROM projects WHERE id = ? AND owner_id = ?')
    .bind(id, PLACEHOLDER_OWNER)
    .run()

  if ((owned.meta?.changes ?? 0) === 0) return

  await db.prepare('DELETE FROM project_revisions WHERE project_id = ?').bind(id).run()

  /**
   * The pipeline goes with the project, for the same reason the revisions do.
   *
   * Reached only after the ownership delete reported a change, so an id belonging to someone
   * else cannot clear another account's pipeline. A failure here leaves orphan pipeline rows
   * rather than resurrecting the project — the project is already gone, and a retry of the
   * delete is a no-op — which is the safe direction for this cleanup to fail in.
   */
  await deletePipeline(db, id)
}
