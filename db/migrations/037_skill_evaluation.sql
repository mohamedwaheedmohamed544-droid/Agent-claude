-- 037: Nexus Skills Intelligence Platform, phase 7: Skills Intelligence and Evaluation (docs/NSIP_ARCHITECTURE.md §9).
--
-- * skill_step_usage: per agent step and skill — offered in the step's index, loaded by the agent, run (executable),
--   whether the step succeeded, and the customer's rating of the step (if any). Drives selection accuracy and
--   feedback-based quality. Workspace-scoped (customer data); aggregated only for the owner.
-- * skill_evaluations: quality evidence per run or step — 'outcome' (validation result), 'user' (customer rating of
--   the step), 'judge' (model evaluation against the skill's evaluation criteria; test runs only).
-- * skill_runs.quality_score: deterministic quality of a run (1 first-try success, 0.7 after a retry, 0.3 invalid
--   output, 0 failed on quality); NULL when the run says nothing about the skill (blocked, cancelled, provider outage).
-- * skill_analysis_runs: when performance analysis last ran (rate limit and audit).
--
-- Manual rollback:
--   DROP TABLE IF EXISTS skill_analysis_runs, skill_evaluations, skill_step_usage;
--   ALTER TABLE skill_runs DROP COLUMN IF EXISTS quality_score;

CREATE TABLE skill_step_usage (
  id            uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  workspace_id  uuid NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
  task_id       uuid REFERENCES tasks(id) ON DELETE SET NULL,
  step_id       uuid REFERENCES task_steps(id) ON DELETE CASCADE,
  agent_slug    text NOT NULL,
  skill_key     text NOT NULL,
  offered       boolean NOT NULL DEFAULT false,
  loaded        boolean NOT NULL DEFAULT false,
  ran           boolean NOT NULL DEFAULT false,
  step_succeeded boolean,
  feedback      smallint CHECK (feedback IN (-1, 1)),
  created_at    timestamptz NOT NULL DEFAULT now(),
  updated_at    timestamptz NOT NULL DEFAULT now(),
  UNIQUE (step_id, skill_key)
);
CREATE INDEX skill_step_usage_ws_idx ON skill_step_usage(workspace_id, created_at DESC);
CREATE INDEX skill_step_usage_skill_idx ON skill_step_usage(skill_key, created_at DESC);

CREATE TABLE skill_evaluations (
  id            uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  workspace_id  uuid REFERENCES workspaces(id) ON DELETE CASCADE,
  skill_key     text NOT NULL,
  skill_version int,
  run_id        uuid REFERENCES skill_runs(id) ON DELETE SET NULL,
  step_id       uuid REFERENCES task_steps(id) ON DELETE CASCADE,
  evaluator     text NOT NULL CHECK (evaluator IN ('outcome','user','judge')),
  score         real NOT NULL CHECK (score BETWEEN 0 AND 1),
  detail        jsonb NOT NULL DEFAULT '{}'::jsonb,
  created_at    timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX skill_evaluations_skill_idx ON skill_evaluations(skill_key, evaluator, created_at DESC);
CREATE INDEX skill_evaluations_ws_idx ON skill_evaluations(workspace_id);
CREATE UNIQUE INDEX skill_evaluations_user_once ON skill_evaluations(step_id, skill_key) WHERE evaluator = 'user';

ALTER TABLE skill_runs ADD COLUMN quality_score real CHECK (quality_score BETWEEN 0 AND 1);
-- Backfill from existing outcomes.
UPDATE skill_runs SET quality_score = CASE
  WHEN status = 'succeeded' AND attempts <= 1 THEN 1.0
  WHEN status = 'succeeded' THEN 0.7
  WHEN status = 'invalid' AND error_kind IS DISTINCT FROM 'invalid_input' THEN 0.3
  WHEN status = 'failed' AND error_kind = 'invalid_model_output' THEN 0.0
  ELSE NULL END
 WHERE NOT is_test;

CREATE TABLE skill_analysis_runs (
  id          bigserial PRIMARY KEY,
  ran_at      timestamptz NOT NULL DEFAULT now(),
  skills      int NOT NULL,
  recommendations int NOT NULL
);
