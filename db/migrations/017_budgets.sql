-- 017: Resource hierarchy (Product Master V1.1 §9): workspace / department / agent budgets with threshold alerts.
-- Budget limits live in workspaces.settings.budgets (validated by WorkspaceSettingsSchema); this table records each
-- alert once per scope, period and threshold so admins are warned once, not on every call.
--
-- Additive only. Manual rollback:
--   DROP TABLE IF EXISTS budget_alerts; DROP INDEX IF EXISTS usage_agent_period_idx;

CREATE TABLE budget_alerts (
  workspace_id  uuid NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
  scope         text NOT NULL CHECK (scope IN ('workspace', 'department', 'agent')),
  scope_key     text NOT NULL,
  period        text NOT NULL CHECK (period IN ('day', 'month')),
  period_start  date NOT NULL,
  threshold     int  NOT NULL,
  spent_usd     numeric(12,6) NOT NULL,
  limit_usd     numeric(12,6) NOT NULL,
  created_at    timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (workspace_id, scope, scope_key, period, period_start, threshold)
);

CREATE INDEX usage_agent_period_idx ON usage_records(workspace_id, agent_slug, created_at DESC);
