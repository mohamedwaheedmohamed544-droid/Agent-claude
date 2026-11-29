-- 012: Executable skills (Blueprint §6.3) — versioned definitions with input/output schemas, a procedure,
-- validation rules and permission requirements; test-before-publish; execution history and quality metrics.
--
-- Additive only. Manual rollback:
--   DROP TABLE IF EXISTS skill_runs; DROP TABLE IF EXISTS skill_versions;
--   ALTER TABLE skills DROP COLUMN IF EXISTS executable, DROP COLUMN IF EXISTS published_version;

ALTER TABLE skills ADD COLUMN executable boolean NOT NULL DEFAULT false;
ALTER TABLE skills ADD COLUMN published_version int;

-- Immutable once published. workspace_id NULL = built-in (platform-tested) skill.
CREATE TABLE skill_versions (
  id            uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  workspace_id  uuid REFERENCES workspaces(id) ON DELETE CASCADE,
  skill_key     text NOT NULL,
  version       int NOT NULL,
  status        text NOT NULL DEFAULT 'draft' CHECK (status IN ('draft','published','superseded')),
  definition    jsonb NOT NULL,
  created_by    uuid REFERENCES users(id) ON DELETE SET NULL,
  created_at    timestamptz NOT NULL DEFAULT now(),
  published_by  uuid REFERENCES users(id) ON DELETE SET NULL,
  published_at  timestamptz
);
CREATE UNIQUE INDEX skill_versions_uniq ON skill_versions (COALESCE(workspace_id, '00000000-0000-0000-0000-000000000000'::uuid), skill_key, version);

-- Every execution (by an agent or a test) with its validation outcome.
CREATE TABLE skill_runs (
  id            uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  workspace_id  uuid NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
  skill_key     text NOT NULL,
  skill_version int NOT NULL,
  agent_slug    text,
  task_id       uuid REFERENCES tasks(id) ON DELETE SET NULL,
  step_id       uuid REFERENCES task_steps(id) ON DELETE SET NULL,
  is_test       boolean NOT NULL DEFAULT false,
  test_name     text,
  input         jsonb NOT NULL,
  output        jsonb,
  status        text NOT NULL CHECK (status IN ('succeeded','invalid','failed','blocked')),
  issues        jsonb NOT NULL DEFAULT '[]'::jsonb,
  duration_ms   int,
  created_by    uuid REFERENCES users(id) ON DELETE SET NULL,
  created_at    timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX skill_runs_ws_idx ON skill_runs(workspace_id, skill_key, created_at DESC);
