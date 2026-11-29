-- 016: Connector framework (Blueprint Phase 3): connection kind (oauth / api_key) and health-check time.
--
-- Additive only. Manual rollback:
--   ALTER TABLE integrations DROP COLUMN IF EXISTS kind, DROP COLUMN IF EXISTS last_checked_at;

ALTER TABLE integrations ADD COLUMN kind text NOT NULL DEFAULT 'oauth' CHECK (kind IN ('oauth', 'api_key'));
ALTER TABLE integrations ADD COLUMN last_checked_at timestamptz;
CREATE INDEX integrations_health_idx ON integrations(status, last_checked_at) WHERE encrypted_tokens IS NOT NULL;
