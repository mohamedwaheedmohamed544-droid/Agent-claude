-- 023: Observability (engineering hardening).
-- API request logs carry the request's correlation id (also returned in the x-request-id header and in 500 responses),
-- so a user-reported error can be matched to its log line. Additive and nullable: existing rows are unaffected.
-- Manual rollback:
--   DROP INDEX IF EXISTS api_logs_request_id_idx; ALTER TABLE api_request_logs DROP COLUMN IF EXISTS request_id;

ALTER TABLE api_request_logs ADD COLUMN request_id text;
CREATE INDEX api_logs_request_id_idx ON api_request_logs(request_id) WHERE request_id IS NOT NULL;

-- Integrity/performance: foreign keys used by cascading deletes (task and workspace deletion) and by the approval
-- and execution lookups had no supporting index, so each cascade scanned the whole child table. These tables are
-- moderate in size; CREATE INDEX briefly blocks writes on each table while it builds (run during low traffic).
-- Rollback: DROP INDEX IF EXISTS approvals_task_idx, tool_exec_step_idx, agent_messages_task_idx, generated_artifacts_step_idx, work_items_task_idx;
CREATE INDEX IF NOT EXISTS approvals_task_idx ON approvals(task_id);
CREATE INDEX IF NOT EXISTS tool_exec_step_idx ON tool_executions(step_id);
CREATE INDEX IF NOT EXISTS agent_messages_task_idx ON agent_messages(task_id);
CREATE INDEX IF NOT EXISTS generated_artifacts_step_idx ON generated_artifacts(step_id);
CREATE INDEX IF NOT EXISTS work_items_task_idx ON work_items(task_id);
