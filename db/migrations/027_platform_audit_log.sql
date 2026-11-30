-- 027: Platform audit log (Super Admin blueprint, Phase 1 step 3).
-- Records every platform-level action: who, what, on which customer, why. Append-only: UPDATE, DELETE and TRUNCATE are
-- rejected by triggers. Each row also carries a SHA-256 hash chained to the previous row, so any change made by someone
-- able to bypass the triggers (e.g. a database superuser) is detectable with verifyPlatformAudit / the CLI.
-- No foreign keys: history must outlive deleted users and workspaces.
-- Manual rollback (drops the history; export it first):
--   DROP TABLE IF EXISTS platform_audit_log; DROP FUNCTION IF EXISTS platform_audit_log_immutable();

CREATE TABLE platform_audit_log (
  id bigserial PRIMARY KEY,
  occurred_at timestamptz NOT NULL,
  actor_user_id uuid,
  actor_label text NOT NULL,            -- email at the time, or 'cli' / 'bootstrap' / 'system'
  action text NOT NULL,
  target_type text,
  target_id text,
  customer_ref text,                    -- workspace or organization id the action concerns, if any
  reason text,
  metadata jsonb NOT NULL DEFAULT '{}'::jsonb,
  ip text,
  prev_hash text NOT NULL,
  hash text NOT NULL UNIQUE
);
CREATE INDEX platform_audit_log_occurred_idx ON platform_audit_log(occurred_at DESC);
CREATE INDEX platform_audit_log_actor_idx ON platform_audit_log(actor_user_id, occurred_at DESC);
CREATE INDEX platform_audit_log_action_idx ON platform_audit_log(action, occurred_at DESC);

CREATE FUNCTION platform_audit_log_immutable() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  RAISE EXCEPTION 'platform_audit_log is append-only (% rejected)', TG_OP USING ERRCODE = 'insufficient_privilege';
END $$;

CREATE TRIGGER platform_audit_log_no_update BEFORE UPDATE OR DELETE ON platform_audit_log
  FOR EACH ROW EXECUTE FUNCTION platform_audit_log_immutable();
CREATE TRIGGER platform_audit_log_no_truncate BEFORE TRUNCATE ON platform_audit_log
  FOR EACH STATEMENT EXECUTE FUNCTION platform_audit_log_immutable();
