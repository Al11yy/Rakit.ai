-- Staged AI pipeline: one run per project operation, one row per paid step.
--
-- Why these tables exist rather than more keys on `projects.document`:
--
--   1. A step needs its own status, attempt count and lease. The editor rewrites the whole
--      project document on every keystroke, so anything stored inside it is at risk of being
--      overwritten by a save that knows nothing about the pipeline.
--   2. Every step is a separate write. Putting them in one blob would mean rewriting the
--      document (and bumping its revision) once per provider call.
--   3. A run's budget counter has to be incremented *atomically* against a cap. That is a
--      single UPDATE on a row, not a read-modify-write of a JSON document.
--
-- Both tables are additive. Nothing here touches `projects` or `project_revisions`: there is no
-- ALTER, no backfill and no DELETE, so every row written before this migration is untouched and
-- a rollback is "drop these two tables".
--
-- Ownership is deliberately *not* duplicated. A run belongs to a project, and the project is
-- the row that carries `owner_id`; adding a second owner column would create two answers to
-- "who may read this" that can disagree. Access control stays a join, which is what it will be
-- once Auth exists.

CREATE TABLE IF NOT EXISTS project_pipeline_runs (
  -- `r-<uuid>` from `runId()` in src/ids.ts. Same shape rule as a project id.
  id TEXT PRIMARY KEY,

  -- Not a foreign key: D1 enforces those only with `PRAGMA foreign_keys = ON`, so an FK
  -- declaration here would be a comment that sometimes lies. The repository deletes steps
  -- explicitly, exactly as `deleteProject` does for `project_revisions`.
  project_id TEXT NOT NULL,

  -- Two pools, never one. `interview` bounds a transcript (questions, finalisation stages,
  -- revisions); `generation` bounds building one app (plan, tables, screen batches, repairs).
  -- Merging them is how a user who finishes a long interview cannot afford to build anything.
  kind TEXT NOT NULL CHECK (kind IN ('interview', 'generation')),

  -- `running`  — a step may be claimed and paid for.
  -- `paused`   — the user pressed stop. No new step may be claimed; `budget_used` already-paid
  --               calls stay counted because the provider may still charge for them.
  -- `done`     — the operation finished and its artifact was written to the project.
  -- `failed`   — unrecoverable; the transcript and every completed step are still on disk.
  -- `superseded` — a newer run of the same kind replaced this one. Kept as history rather than
  --               deleted, so a support question ("why did my PRD vanish?") has an answer.
  status TEXT NOT NULL CHECK (
    status IN ('running', 'paused', 'done', 'failed', 'superseded')
  ),

  -- Identity of the input this run prices. Two tabs editing different transcripts must not
  -- share a budget, so a run that no longer matches the transcript is superseded rather than
  -- reused. Nullable: a generation run is identified by the brief it was started from, which
  -- the caller hashes, but an interview started before the transcript exists has nothing yet.
  transcript_hash TEXT,

  -- Bumped whenever the prompt for any stage changes. Cached step artifacts are only reusable
  -- when their `prompt_version` matches, so editing a prompt invalidates the cache instead of
  -- silently serving old model output.
  prompt_version TEXT NOT NULL,

  -- The cap is stored per run, not read from a constant at query time: a run that began under
  -- a 14-call allowance must finish under 14 even if the product later changes the number.
  budget_cap INTEGER NOT NULL CHECK (budget_cap > 0),
  budget_used INTEGER NOT NULL DEFAULT 0 CHECK (budget_used >= 0),

  -- ISO-8601 UTC, lexicographically sortable — the same convention as `projects.created_at`.
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

-- At most ONE active run per project per kind, enforced by the database rather than by a
-- read-then-insert in the application. A partial unique index is what makes two tabs pressing
-- "continue" at the same instant produce one run instead of two budgets that each spend 14.
CREATE UNIQUE INDEX IF NOT EXISTS idx_pipeline_run_active
  ON project_pipeline_runs (project_id, kind)
  WHERE status IN ('running', 'paused');

CREATE INDEX IF NOT EXISTS idx_pipeline_run_project
  ON project_pipeline_runs (project_id, kind, created_at DESC);

CREATE TABLE IF NOT EXISTS project_pipeline_steps (
  run_id TEXT NOT NULL,

  -- The stage id from the pipeline contract, e.g. `interview.prd-core`, `generate.screens`.
  stage TEXT NOT NULL,

  -- Which batch of that stage, 0-based. Only screen batches use anything but 0.
  part INTEGER NOT NULL DEFAULT 0,

  -- `done`    — the artifact below was produced, validated and stored.
  -- `running` — a caller holds the lease and is waiting on the provider.
  -- `failed`  — the provider or the contract refused; retryable.
  -- `refused` — the model explicitly refused this stage. Not retryable as-is.
  -- `cancelled` — the user stopped it. The provider may still have been charged; see
  --             `budget_used`, which is deliberately NOT refunded.
  status TEXT NOT NULL CHECK (
    status IN ('running', 'done', 'failed', 'refused', 'cancelled')
  ),

  -- Hash of everything that feeds this stage: the transcript or brief, the artifacts it reads
  -- and the stage's own parameters. A `done` row with a different hash is stale output, not a
  -- cache hit — that is the whole mechanism behind "revising the PRD invalidates the schema".
  input_hash TEXT NOT NULL,

  prompt_version TEXT NOT NULL,

  -- Bumped when the *shape* of this stage's artifact changes, so an artifact stored by an older
  -- build is regenerated rather than parsed against a schema it predates.
  artifact_version INTEGER NOT NULL DEFAULT 1,

  -- The stage's validated output as JSON text. Null until `done`.
  artifact TEXT,

  -- Stable UPPER_SNAKE code from the failure, for grouping in a log without parsing prose.
  error_code TEXT,

  -- How many times this step has been claimed. 1 on the first attempt. Proves a retry happened
  -- even after the artifact was overwritten.
  attempts INTEGER NOT NULL DEFAULT 0,

  -- Per-attempt token usage, diagnostic only: the *budget* is `budget_used` on the run, because
  -- that is the number the cap is enforced against. Reset when a step is claimed again.
  usage_input INTEGER NOT NULL DEFAULT 0,
  usage_output INTEGER NOT NULL DEFAULT 0,

  -- Lease. `lease_owner` is the request id of the caller that claimed the step; a write is only
  -- accepted while it still matches, which is what makes a late 504 result land on the floor
  -- instead of overwriting a newer artifact. `lease_expires_at` is an ISO timestamp: once it is
  -- past, any caller may take the step over, so a tab that died mid-call cannot wedge a project
  -- forever.
  lease_owner TEXT,
  lease_expires_at TEXT,

  started_at TEXT,
  updated_at TEXT NOT NULL,

  PRIMARY KEY (run_id, stage, part)
);

CREATE INDEX IF NOT EXISTS idx_pipeline_step_run
  ON project_pipeline_steps (run_id, stage, part);