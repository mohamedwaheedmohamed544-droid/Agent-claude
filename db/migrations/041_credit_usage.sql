-- 041: Customers see usage in credits only.
--
-- Credits consumed carry the workspace / agent / task they were used for in credit_ledger_entries.metadata
-- (workspaceId, agentSlug, taskId). These indexes serve the customer's usage views and credit budgets.
-- Budgets become credit limits: budget_alerts accepts the 'credits' unit (earlier usd / tokens alerts stay as history).
--
-- Manual rollback:
--   DROP INDEX IF EXISTS credit_ledger_usage_ws_idx, credit_ledger_usage_task_idx;
--   ALTER TABLE budget_alerts DROP CONSTRAINT budget_alerts_unit_check;
--   ALTER TABLE budget_alerts ADD CONSTRAINT budget_alerts_unit_check CHECK (unit IN ('usd', 'tokens'));

CREATE INDEX credit_ledger_usage_ws_idx ON credit_ledger_entries ((metadata->>'workspaceId'), created_at) WHERE entry_type = 'consume';
CREATE INDEX credit_ledger_usage_task_idx ON credit_ledger_entries ((metadata->>'taskId')) WHERE entry_type = 'consume';

ALTER TABLE budget_alerts DROP CONSTRAINT budget_alerts_unit_check;
ALTER TABLE budget_alerts ADD CONSTRAINT budget_alerts_unit_check CHECK (unit IN ('usd', 'tokens', 'credits'));
ALTER TABLE budget_alerts ALTER COLUMN unit SET DEFAULT 'credits';
