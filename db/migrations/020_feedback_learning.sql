-- 020: Learning stage 1 (Product Master V1.1 §8.1, §8.3): feedback on task results and agent steps, corrections
-- that become agent lessons through the memory approval flow, and a history of central-learning consent decisions.
-- Nothing is sent outside the workspace: the consent record only captures the decision and its scope.
--
-- Additive only. Manual rollback:
--   DROP TABLE IF EXISTS learning_consents; DROP TABLE IF EXISTS output_feedback;

CREATE TABLE output_feedback (
  id          uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  workspace_id uuid NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
  task_id     uuid NOT NULL REFERENCES tasks(id) ON DELETE CASCADE,
  step_id     uuid REFERENCES task_steps(id) ON DELETE CASCADE,
  agent_slug  text,
  rating      smallint NOT NULL CHECK (rating IN (-1, 1)),
  comment     text CHECK (length(comment) <= 2000),
  correction  text CHECK (length(correction) <= 4000),
  memory_id   uuid REFERENCES memory_items(id) ON DELETE SET NULL,
  created_by  uuid REFERENCES users(id) ON DELETE SET NULL,
  created_at  timestamptz NOT NULL DEFAULT now(),
  updated_at  timestamptz NOT NULL DEFAULT now()
);
-- One feedback per person per task result (step_id NULL) or per step.
CREATE UNIQUE INDEX output_feedback_once ON output_feedback(task_id, COALESCE(step_id, '00000000-0000-0000-0000-000000000000'::uuid), created_by);
CREATE INDEX output_feedback_agent_idx ON output_feedback(workspace_id, agent_slug, created_at DESC);

CREATE TABLE learning_consents (
  id           uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  workspace_id uuid NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
  action       text NOT NULL CHECK (action IN ('granted', 'withdrawn')),
  scopes       text[] NOT NULL DEFAULT '{}',
  decided_by   uuid REFERENCES users(id) ON DELETE SET NULL,
  created_at   timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX learning_consents_ws_idx ON learning_consents(workspace_id, created_at DESC);
