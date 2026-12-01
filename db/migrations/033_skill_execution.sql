-- 033: Nexus Skills Intelligence Platform, phase 4: execution engine (docs/NSIP_ARCHITECTURE.md §6).
--
-- skill_runs gains per-run telemetry (tokens, actual cost, model, tier, attempts, failure kind) and plan grouping
-- (multi-skill runs share a plan_id; plan_step is the step's id inside the plan). Two new outcomes:
--   skipped   — a plan step whose prerequisite step did not succeed
--   cancelled — the task was cancelled or the plan's deadline passed before the step started
--
-- Manual rollback:
--   DELETE FROM skill_runs WHERE status IN ('skipped','cancelled');
--   ALTER TABLE skill_runs DROP CONSTRAINT skill_runs_status_check;
--   ALTER TABLE skill_runs ADD CONSTRAINT skill_runs_status_check CHECK (status IN ('succeeded','invalid','failed','blocked'));
--   DROP INDEX IF EXISTS skill_runs_step_idx; DROP INDEX IF EXISTS skill_runs_plan_idx;
--   ALTER TABLE skill_runs DROP COLUMN IF EXISTS input_tokens, DROP COLUMN IF EXISTS output_tokens, DROP COLUMN IF EXISTS cost_usd,
--     DROP COLUMN IF EXISTS model, DROP COLUMN IF EXISTS tier, DROP COLUMN IF EXISTS attempts, DROP COLUMN IF EXISTS error_kind,
--     DROP COLUMN IF EXISTS plan_id, DROP COLUMN IF EXISTS plan_step;

ALTER TABLE skill_runs
  ADD COLUMN input_tokens  int NOT NULL DEFAULT 0,
  ADD COLUMN output_tokens int NOT NULL DEFAULT 0,
  ADD COLUMN cost_usd      numeric(12,6) NOT NULL DEFAULT 0,
  ADD COLUMN model         text,
  ADD COLUMN tier          text,
  ADD COLUMN attempts      int NOT NULL DEFAULT 1,
  ADD COLUMN error_kind    text,
  ADD COLUMN plan_id       uuid,
  ADD COLUMN plan_step     text;

ALTER TABLE skill_runs DROP CONSTRAINT skill_runs_status_check;
ALTER TABLE skill_runs ADD CONSTRAINT skill_runs_status_check CHECK (status IN ('succeeded','invalid','failed','blocked','skipped','cancelled'));

CREATE INDEX skill_runs_step_idx ON skill_runs(step_id) WHERE step_id IS NOT NULL;
CREATE INDEX skill_runs_plan_idx ON skill_runs(plan_id) WHERE plan_id IS NOT NULL;
