-- 010: Workflow Studio — saved, versioned multi-agent workflows with human review steps.
--
-- Additive only (the step-kind check is widened, never narrowed). Manual rollback:
--   ALTER TABLE scheduled_tasks DROP COLUMN IF EXISTS workflow_id, DROP COLUMN IF EXISTS workflow_inputs;
--   ALTER TABLE tasks DROP COLUMN IF EXISTS workflow_id, DROP COLUMN IF EXISTS workflow_version;
--   DROP TABLE IF EXISTS workflow_versions; DROP TABLE IF EXISTS workflows;
--   (task_steps kind check: only after removing 'review' rows)

CREATE TABLE workflows (
  id              uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  workspace_id    uuid NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
  name            text NOT NULL,
  description     text NOT NULL DEFAULT '',
  status          text NOT NULL DEFAULT 'draft' CHECK (status IN ('draft','published','archived')),
  template_key    text,
  current_version int NOT NULL DEFAULT 1,
  created_by      uuid REFERENCES users(id) ON DELETE SET NULL,
  created_at      timestamptz NOT NULL DEFAULT now(),
  updated_at      timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX workflows_ws_idx ON workflows(workspace_id, status, updated_at DESC);

-- Every saved change is a new immutable version; runs record the exact version they executed.
CREATE TABLE workflow_versions (
  workflow_id  uuid NOT NULL REFERENCES workflows(id) ON DELETE CASCADE,
  version      int NOT NULL,
  definition   jsonb NOT NULL,
  change_note  text,
  created_by   uuid REFERENCES users(id) ON DELETE SET NULL,
  created_at   timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (workflow_id, version)
);

ALTER TABLE tasks ADD COLUMN workflow_id uuid REFERENCES workflows(id) ON DELETE SET NULL;
ALTER TABLE tasks ADD COLUMN workflow_version int;
CREATE INDEX tasks_workflow_idx ON tasks(workflow_id, created_at DESC) WHERE workflow_id IS NOT NULL;

-- Human review checkpoints are a step kind of their own.
ALTER TABLE task_steps DROP CONSTRAINT IF EXISTS task_steps_kind_check;
ALTER TABLE task_steps ADD CONSTRAINT task_steps_kind_check CHECK (kind IN ('agent','meeting','review'));

-- A schedule can run a workflow (with fixed inputs) instead of a free-text instruction.
ALTER TABLE scheduled_tasks ADD COLUMN workflow_id uuid REFERENCES workflows(id) ON DELETE CASCADE;
ALTER TABLE scheduled_tasks ADD COLUMN workflow_inputs jsonb NOT NULL DEFAULT '{}'::jsonb;
