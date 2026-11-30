-- 022: Execution reliability (engineering hardening).
--
-- Approvals gain an explicit execution lifecycle:
--   pending → approved → executing (claimed) → executed
--                                   └→ failed   (ended without confirmed success; outcome may be unknown)
--   plus rejected / expired / superseded.
-- An approval is claimed (executing, claimed_at) before the external call and marked executed only after the tool
-- succeeded, so a crash mid-call is detectable instead of looking like a completed action. tool_executions gains an
-- 'unknown' outcome for calls that may or may not have reached the provider.
--
-- Uniqueness: at most one pending approval per step, and at most one live (approved/executing) approval per step and
-- exact parameters, so racing requests cannot create duplicate approvals for the same action.
--
-- task_steps.lease_owner records which runner is executing a step, so a runner that lost its lease cannot overwrite
-- the result of the runner that took over.
--
-- Safe for existing data: duplicate pending approvals (if any) are marked superseded before the unique index is built.
-- Manual rollback:
--   DROP INDEX IF EXISTS approvals_one_pending_per_step; DROP INDEX IF EXISTS approvals_one_live_per_action;
--   UPDATE approvals SET status='executed' WHERE status='executing'; UPDATE approvals SET status='expired' WHERE status='failed';
--   ALTER TABLE approvals DROP CONSTRAINT approvals_status_check;
--   ALTER TABLE approvals ADD CONSTRAINT approvals_status_check CHECK (status IN ('pending','approved','rejected','expired','executed','superseded'));
--   ALTER TABLE approvals DROP COLUMN IF EXISTS claimed_at, DROP COLUMN IF EXISTS attempts;
--   UPDATE tool_executions SET status='failed' WHERE status='unknown';
--   ALTER TABLE tool_executions DROP CONSTRAINT tool_executions_status_check;
--   ALTER TABLE tool_executions ADD CONSTRAINT tool_executions_status_check CHECK (status IN ('running','succeeded','failed','blocked','awaiting_approval'));
--   ALTER TABLE task_steps DROP COLUMN IF EXISTS lease_owner;

ALTER TABLE approvals DROP CONSTRAINT IF EXISTS approvals_status_check;
ALTER TABLE approvals ADD CONSTRAINT approvals_status_check
  CHECK (status IN ('pending','approved','executing','executed','failed','rejected','expired','superseded'));
ALTER TABLE approvals ADD COLUMN claimed_at timestamptz;
ALTER TABLE approvals ADD COLUMN attempts int NOT NULL DEFAULT 0;

-- Keep only the newest pending approval per step before enforcing uniqueness.
UPDATE approvals a SET status='superseded', decided_at=now()
  WHERE a.status='pending' AND a.step_id IS NOT NULL
    AND EXISTS (SELECT 1 FROM approvals b WHERE b.step_id=a.step_id AND b.status='pending' AND (b.created_at, b.id) > (a.created_at, a.id));
CREATE UNIQUE INDEX approvals_one_pending_per_step ON approvals(step_id) WHERE status='pending' AND step_id IS NOT NULL;
CREATE UNIQUE INDEX approvals_one_live_per_action ON approvals(step_id, params_hash) WHERE status IN ('approved','executing') AND step_id IS NOT NULL;

ALTER TABLE tool_executions DROP CONSTRAINT IF EXISTS tool_executions_status_check;
ALTER TABLE tool_executions ADD CONSTRAINT tool_executions_status_check
  CHECK (status IN ('running','succeeded','failed','unknown','blocked','awaiting_approval'));
CREATE INDEX tool_exec_running_idx ON tool_executions(approval_id) WHERE status='running';

ALTER TABLE task_steps ADD COLUMN lease_owner text;
