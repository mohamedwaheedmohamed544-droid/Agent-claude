-- 019: Data export and deletion (Product Master V1.1 §5, §10). A workspace owner can schedule deletion of the whole
-- workspace with a grace period; during it all agent work is stopped (emergency stop) and the owner can cancel.
-- After the grace period the cron tick deletes the workspace (all workspace tables cascade) and its request logs.
-- Retention settings live in workspaces.settings.retention.
--
-- Additive only. Manual rollback:
--   ALTER TABLE workspaces DROP COLUMN IF EXISTS deletion_scheduled_for, DROP COLUMN IF EXISTS deletion_requested_by,
--     DROP COLUMN IF EXISTS deletion_prior_emergency_stop;

ALTER TABLE workspaces ADD COLUMN deletion_scheduled_for timestamptz;
ALTER TABLE workspaces ADD COLUMN deletion_requested_by uuid REFERENCES users(id) ON DELETE SET NULL;
-- The emergency-stop value before deletion was scheduled, restored if the owner cancels.
ALTER TABLE workspaces ADD COLUMN deletion_prior_emergency_stop boolean;
CREATE INDEX workspaces_deletion_idx ON workspaces(deletion_scheduled_for) WHERE deletion_scheduled_for IS NOT NULL;
