-- 014: Event triggers for workflows (Blueprint §6.2 "schedules and triggers", §6.4 webhooks).
--
-- Additive only. Manual rollback:
--   DROP TABLE IF EXISTS workflow_triggers;

CREATE TABLE workflow_triggers (
  id            uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  workspace_id  uuid NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
  workflow_id   uuid NOT NULL REFERENCES workflows(id) ON DELETE CASCADE,
  name          text NOT NULL,
  kind          text NOT NULL DEFAULT 'webhook' CHECK (kind IN ('webhook')),
  secret_hash   text NOT NULL,                 -- SHA-256 of the secret; the secret is shown once and never stored
  created_by    uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,  -- runs execute as this person
  enabled       boolean NOT NULL DEFAULT true,
  fire_count    int NOT NULL DEFAULT 0,
  last_fired_at timestamptz,
  last_task_id  uuid REFERENCES tasks(id) ON DELETE SET NULL,
  last_error    text,
  created_at    timestamptz NOT NULL DEFAULT now(),
  revoked_at    timestamptz
);
CREATE INDEX workflow_triggers_wf_idx ON workflow_triggers(workspace_id, workflow_id);
