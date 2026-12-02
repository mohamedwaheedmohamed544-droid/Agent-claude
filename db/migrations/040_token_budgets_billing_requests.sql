-- 040: Customer-facing usage in tokens, and billing requests from customers.
--
-- 1. Budgets are token limits now (settings.dailyTokenLimit, budgets.monthlyTokenLimit, departments/agents
--    dailyTokens/monthlyTokens). budget_alerts records amounts with their unit; earlier USD alerts stay as history.
-- 2. billing_requests: a customer's owner/admin asks for a plan, a plan change, a top-up or a cancellation from the
--    Billing page. Until a payment provider is connected the platform team completes the request in the admin panel
--    (which applies it with the normal, audited billing operations) or declines it.
--
-- Manual rollback:
--   DROP TABLE IF EXISTS billing_requests;
--   ALTER TABLE budget_alerts DROP CONSTRAINT budget_alerts_pkey;
--   ALTER TABLE budget_alerts ADD PRIMARY KEY (workspace_id, scope, scope_key, period, period_start, threshold);
--   ALTER TABLE budget_alerts DROP COLUMN unit;
--   ALTER TABLE budget_alerts RENAME COLUMN used_amount TO spent_usd; ALTER TABLE budget_alerts RENAME COLUMN limit_amount TO limit_usd;

ALTER TABLE budget_alerts RENAME COLUMN spent_usd TO used_amount;
ALTER TABLE budget_alerts RENAME COLUMN limit_usd TO limit_amount;
ALTER TABLE budget_alerts ALTER COLUMN used_amount TYPE numeric(20,2);
ALTER TABLE budget_alerts ALTER COLUMN limit_amount TYPE numeric(20,2);
ALTER TABLE budget_alerts ADD COLUMN unit text NOT NULL DEFAULT 'usd' CHECK (unit IN ('usd', 'tokens'));
ALTER TABLE budget_alerts ALTER COLUMN unit SET DEFAULT 'tokens';
ALTER TABLE budget_alerts DROP CONSTRAINT budget_alerts_pkey;
ALTER TABLE budget_alerts ADD PRIMARY KEY (workspace_id, scope, scope_key, period, period_start, threshold, unit);

CREATE TABLE billing_requests (
  id            uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  account_id    uuid NOT NULL REFERENCES billing_accounts(id) ON DELETE RESTRICT,
  kind          text NOT NULL CHECK (kind IN ('subscribe', 'change_plan', 'topup', 'cancel', 'resume')),
  plan_id       uuid REFERENCES billing_plans(id) ON DELETE RESTRICT,
  package_id    uuid REFERENCES topup_packages(id) ON DELETE RESTRICT,
  with_trial    boolean NOT NULL DEFAULT false,
  note          text CHECK (length(note) <= 1000),
  status        text NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'completed', 'declined', 'withdrawn')),
  -- Who asked (a customer user; kept as text too so history survives the user's deletion).
  requested_by  uuid REFERENCES users(id) ON DELETE SET NULL,
  requester     text NOT NULL,
  workspace_id  uuid,
  decided_at    timestamptz,
  decision_note text,
  result        jsonb,
  created_at    timestamptz NOT NULL DEFAULT now(),
  CHECK ((kind IN ('subscribe', 'change_plan') AND plan_id IS NOT NULL) OR (kind = 'topup' AND package_id IS NOT NULL) OR kind IN ('cancel', 'resume'))
);
-- One open request of each kind per account.
CREATE UNIQUE INDEX billing_requests_open_idx ON billing_requests(account_id, kind) WHERE status = 'pending';
CREATE INDEX billing_requests_pending_idx ON billing_requests(created_at) WHERE status = 'pending';
CREATE INDEX billing_requests_account_idx ON billing_requests(account_id, created_at DESC);
