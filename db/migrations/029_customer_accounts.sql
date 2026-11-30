-- 029: Customer account states (Super Admin blueprint, Phase 1 step 8).
-- One row per customer whose state differs from the default: an organization, or a workspace that belongs to no
-- organization. No row = active, so every existing customer keeps working exactly as before.
-- Manual rollback:
--   DROP TABLE IF EXISTS customer_accounts;

CREATE TABLE customer_accounts (
  kind text NOT NULL CHECK (kind IN ('organization', 'workspace')),
  customer_id uuid NOT NULL,
  status text NOT NULL DEFAULT 'active' CHECK (status IN ('trial', 'active', 'past_due', 'suspended', 'cancelled')),
  reason text,
  trial_ends_at timestamptz,
  updated_by uuid,
  updated_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (kind, customer_id)
);
