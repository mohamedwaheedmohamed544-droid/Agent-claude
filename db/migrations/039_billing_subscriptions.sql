-- 039: Billing & subscription base (Commercial Billing Engine V1.0, see docs/BILLING_BLUEPRINT.md).
--
-- Adds, without changing any existing behaviour:
--   billing_settings        versioned commercial settings (credit denomination, target margin, minimum charge, expiry)
--   billing_plans           subscription plans (monthly / annual) with a credit allocation per billing cycle
--   topup_packages          credit packages, priced independently of the credit denomination
--   billing_accounts        one per customer: an organization, or a workspace that belongs to no organization
--   credit_wallets          subscription / purchased / promotional / enterprise wallet per account
--   credit_lots             each grant of credits, with its own remaining balance and expiry
--   credit_ledger_entries   append-only, hash-chained (per account) record of every balance change
--   subscriptions, subscription_cycles
--
-- Financial history must outlive customers: no foreign key to workspaces / organizations, nothing cascades from them.
-- Credits are whole numbers (bigint). Money is numeric. Nothing here is charged yet: execution metering and payments
-- are later steps.
--
-- Manual rollback (drops billing history; export it first):
--   DROP TABLE IF EXISTS subscription_cycles, subscriptions, credit_ledger_entries, credit_lots, credit_wallets,
--     billing_accounts, topup_packages, billing_plans, billing_settings;
--   DROP FUNCTION IF EXISTS billing_append_only();

CREATE FUNCTION billing_append_only() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  RAISE EXCEPTION '% is append-only (% rejected)', TG_TABLE_NAME, TG_OP USING ERRCODE = 'insufficient_privilege';
END $$;

-- ───────────────────────── Settings (versioned, append-only) ─────────────────────────

CREATE TABLE billing_settings (
  version                    int PRIMARY KEY CHECK (version > 0),
  credit_value_sar           numeric(12,6) NOT NULL CHECK (credit_value_sar > 0),
  target_margin              numeric(6,5)  NOT NULL CHECK (target_margin >= 0 AND target_margin < 1),
  min_execution_credits      int NOT NULL CHECK (min_execution_credits >= 0),
  -- Days a grant stays valid per wallet type; NULL = does not expire. Subscription credits always expire at the end
  -- of their billing cycle.
  purchased_validity_days    int CHECK (purchased_validity_days > 0),
  promotional_validity_days  int CHECK (promotional_validity_days > 0),
  enterprise_validity_days   int CHECK (enterprise_validity_days > 0),
  -- Wallet order used when credits are spent (within a wallet type: soonest expiry first).
  consumption_order          text[] NOT NULL CHECK (consumption_order @> ARRAY['subscription','purchased','promotional','enterprise']
                                                    AND cardinality(consumption_order) = 4),
  reason                     text,
  created_by                 text NOT NULL,
  created_at                 timestamptz NOT NULL DEFAULT now()
);
CREATE TRIGGER billing_settings_append_only BEFORE UPDATE OR DELETE ON billing_settings
  FOR EACH ROW EXECUTE FUNCTION billing_append_only();

-- Approved V1.0 values: 1 credit = SAR 0.01, 65% target margin.
INSERT INTO billing_settings(version, credit_value_sar, target_margin, min_execution_credits, purchased_validity_days,
  promotional_validity_days, enterprise_validity_days, consumption_order, reason, created_by)
VALUES (1, 0.01, 0.65, 1, 365, 90, NULL, ARRAY['subscription','promotional','purchased','enterprise'],
  'Initial values from the Commercial Billing Engine specification V1.0', 'migration');

-- ───────────────────────── Catalogue ─────────────────────────

CREATE TABLE billing_plans (
  id                uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  key               text NOT NULL UNIQUE CHECK (key ~ '^[a-z0-9][a-z0-9_-]{1,40}$'),
  name              text NOT NULL CHECK (length(name) BETWEEN 1 AND 120),
  name_ar           text NOT NULL DEFAULT '',
  description       text NOT NULL DEFAULT '',
  billing_interval  text NOT NULL CHECK (billing_interval IN ('month', 'year')),
  price_sar         numeric(12,2) NOT NULL CHECK (price_sar >= 0),
  credits_per_cycle bigint NOT NULL CHECK (credits_per_cycle >= 0),
  trial_days        int NOT NULL DEFAULT 0 CHECK (trial_days BETWEEN 0 AND 365),
  trial_credits     bigint NOT NULL DEFAULT 0 CHECK (trial_credits >= 0),
  status            text NOT NULL DEFAULT 'draft' CHECK (status IN ('draft', 'active', 'archived')),
  sort              int NOT NULL DEFAULT 0,
  created_at        timestamptz NOT NULL DEFAULT now(),
  updated_at        timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE topup_packages (
  id            uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  key           text NOT NULL UNIQUE CHECK (key ~ '^[a-z0-9][a-z0-9_-]{1,40}$'),
  name          text NOT NULL CHECK (length(name) BETWEEN 1 AND 120),
  name_ar       text NOT NULL DEFAULT '',
  credits       bigint NOT NULL CHECK (credits > 0),
  price_sar     numeric(12,2) NOT NULL CHECK (price_sar >= 0),
  -- NULL = the purchased-credit validity in billing_settings.
  validity_days int CHECK (validity_days > 0),
  status        text NOT NULL DEFAULT 'draft' CHECK (status IN ('draft', 'active', 'archived')),
  sort          int NOT NULL DEFAULT 0,
  created_at    timestamptz NOT NULL DEFAULT now(),
  updated_at    timestamptz NOT NULL DEFAULT now()
);

-- ───────────────────────── Accounts, wallets, lots, ledger ─────────────────────────

CREATE TABLE billing_accounts (
  id          uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  kind        text NOT NULL CHECK (kind IN ('organization', 'workspace')),
  customer_id uuid NOT NULL,
  created_at  timestamptz NOT NULL DEFAULT now(),
  UNIQUE (kind, customer_id)
);

CREATE TABLE credit_wallets (
  id          uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  account_id  uuid NOT NULL REFERENCES billing_accounts(id) ON DELETE RESTRICT,
  type        text NOT NULL CHECK (type IN ('subscription', 'purchased', 'promotional', 'enterprise')),
  created_at  timestamptz NOT NULL DEFAULT now(),
  UNIQUE (account_id, type)
);

CREATE TABLE credit_lots (
  id          uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  account_id  uuid NOT NULL REFERENCES billing_accounts(id) ON DELETE RESTRICT,
  wallet_id   uuid NOT NULL REFERENCES credit_wallets(id) ON DELETE RESTRICT,
  wallet_type text NOT NULL CHECK (wallet_type IN ('subscription', 'purchased', 'promotional', 'enterprise')),
  granted     bigint NOT NULL CHECK (granted > 0),
  remaining   bigint NOT NULL CHECK (remaining >= 0 AND remaining <= granted),
  expires_at  timestamptz,
  source      text NOT NULL CHECK (source IN ('subscription', 'trial', 'topup', 'grant')),
  source_ref  text,
  -- Set when the lot's unused balance was written off at expiry.
  expired_at  timestamptz,
  created_at  timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX credit_lots_spendable_idx ON credit_lots(account_id, wallet_type, expires_at) WHERE remaining > 0;
CREATE INDEX credit_lots_expiry_idx ON credit_lots(expires_at) WHERE remaining > 0 AND expires_at IS NOT NULL;

CREATE TABLE credit_ledger_entries (
  id              bigserial PRIMARY KEY,
  account_id      uuid NOT NULL REFERENCES billing_accounts(id) ON DELETE RESTRICT,
  wallet_type     text NOT NULL CHECK (wallet_type IN ('subscription', 'purchased', 'promotional', 'enterprise')),
  lot_id          uuid NOT NULL REFERENCES credit_lots(id) ON DELETE RESTRICT,
  entry_type      text NOT NULL CHECK (entry_type IN ('grant', 'consume', 'adjust_credit', 'adjust_debit', 'expire')),
  amount          bigint NOT NULL CHECK (amount <> 0),
  -- Spendable balance of the whole account immediately after this entry.
  balance_after   bigint NOT NULL CHECK (balance_after >= 0),
  reason          text,
  actor_label     text NOT NULL,
  ref_type        text,
  ref_id          text,
  -- Shared by the entries one operation writes (one per lot), unique per operation.
  operation_id    uuid NOT NULL,
  idempotency_key text,
  metadata        jsonb NOT NULL DEFAULT '{}'::jsonb,
  created_at      timestamptz NOT NULL DEFAULT now(),
  prev_hash       text NOT NULL,
  hash            text NOT NULL UNIQUE,
  CHECK ((entry_type IN ('grant', 'adjust_credit') AND amount > 0) OR (entry_type IN ('consume', 'adjust_debit', 'expire') AND amount < 0))
);
CREATE INDEX credit_ledger_account_idx ON credit_ledger_entries(account_id, id DESC);
CREATE INDEX credit_ledger_type_idx ON credit_ledger_entries(entry_type, created_at DESC);
-- One operation per idempotency key (an operation may write several entries, all carrying the key).
CREATE UNIQUE INDEX credit_ledger_idem_idx ON credit_ledger_entries(idempotency_key, lot_id) WHERE idempotency_key IS NOT NULL;
CREATE TRIGGER credit_ledger_append_only BEFORE UPDATE OR DELETE ON credit_ledger_entries
  FOR EACH ROW EXECUTE FUNCTION billing_append_only();
CREATE TRIGGER credit_ledger_no_truncate BEFORE TRUNCATE ON credit_ledger_entries
  FOR EACH STATEMENT EXECUTE FUNCTION billing_append_only();

-- ───────────────────────── Subscriptions ─────────────────────────

CREATE TABLE subscriptions (
  id                    uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  account_id            uuid NOT NULL REFERENCES billing_accounts(id) ON DELETE RESTRICT,
  plan_id               uuid NOT NULL REFERENCES billing_plans(id) ON DELETE RESTRICT,
  status                text NOT NULL CHECK (status IN ('trialing', 'active', 'past_due', 'cancelled')),
  -- Snapshot of the plan's terms when they were last applied (plan edits never change a running cycle).
  billing_interval      text NOT NULL CHECK (billing_interval IN ('month', 'year')),
  price_sar             numeric(12,2) NOT NULL CHECK (price_sar >= 0),
  credits_per_cycle     bigint NOT NULL CHECK (credits_per_cycle >= 0),
  current_period_start  timestamptz NOT NULL,
  current_period_end    timestamptz NOT NULL CHECK (current_period_end > current_period_start),
  -- Cycle boundaries are anchor + n × interval, so month-end dates do not drift (Jan 31 → Feb 28 → Mar 31).
  billing_anchor        timestamptz NOT NULL,
  trial_ends_at         timestamptz,
  cancel_at_period_end  boolean NOT NULL DEFAULT false,
  -- Downgrade or interval change waiting for the next renewal.
  pending_plan_id       uuid REFERENCES billing_plans(id) ON DELETE RESTRICT,
  cancelled_at          timestamptz,
  created_at            timestamptz NOT NULL DEFAULT now(),
  updated_at            timestamptz NOT NULL DEFAULT now()
);
-- At most one live subscription per account.
CREATE UNIQUE INDEX subscriptions_live_idx ON subscriptions(account_id) WHERE status <> 'cancelled';
CREATE INDEX subscriptions_due_idx ON subscriptions(current_period_end) WHERE status IN ('trialing', 'active');

CREATE TABLE subscription_cycles (
  id               uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  subscription_id  uuid NOT NULL REFERENCES subscriptions(id) ON DELETE RESTRICT,
  seq              int NOT NULL CHECK (seq > 0),
  kind             text NOT NULL CHECK (kind IN ('trial', 'paid', 'upgrade')),
  plan_id          uuid NOT NULL REFERENCES billing_plans(id) ON DELETE RESTRICT,
  period_start     timestamptz NOT NULL,
  period_end       timestamptz NOT NULL,
  price_sar        numeric(12,2) NOT NULL,
  credits_granted  bigint NOT NULL CHECK (credits_granted >= 0),
  lot_id           uuid REFERENCES credit_lots(id) ON DELETE RESTRICT,
  created_at       timestamptz NOT NULL DEFAULT now(),
  UNIQUE (subscription_id, seq)
);
