-- 026: Multi-factor authentication and sign-in lockout (Super Admin blueprint, Phase 1 step 2).
-- Additive only: no existing row changes meaning. Existing sessions are not MFA-verified (mfa_verified=false), which
-- only matters for platform-role permissions; customers are unaffected.
-- Manual rollback:
--   DROP TABLE IF EXISTS mfa_challenges, mfa_recovery_codes, user_mfa, login_failures;
--   ALTER TABLE sessions DROP COLUMN IF EXISTS mfa_verified;

-- TOTP secret (encrypted with encryptSecret). enabled_at NULL = enrollment started but not confirmed.
-- last_used_step blocks replay of a code within its validity window.
CREATE TABLE user_mfa (
  user_id uuid PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
  secret_enc text NOT NULL,
  enabled_at timestamptz,
  last_used_step bigint,
  created_at timestamptz NOT NULL DEFAULT now()
);

-- One-time recovery codes, stored as SHA-256 hashes (the codes are random, high-entropy values).
CREATE TABLE mfa_recovery_codes (
  user_id uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  code_hash text NOT NULL,
  used_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (user_id, code_hash)
);

-- Second sign-in step: issued after a correct password when MFA is enabled; no session exists until it is completed.
CREATE TABLE mfa_challenges (
  token_hash text PRIMARY KEY,
  user_id uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  attempts int NOT NULL DEFAULT 0,
  expires_at timestamptz NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX mfa_challenges_expires_idx ON mfa_challenges(expires_at);

-- Failed sign-in attempts per email (kept for unknown emails too, so lockout does not reveal which accounts exist).
CREATE TABLE login_failures (
  email text PRIMARY KEY,
  failures int NOT NULL DEFAULT 0,
  last_failed_at timestamptz NOT NULL DEFAULT now(),
  locked_until timestamptz
);

ALTER TABLE sessions ADD COLUMN mfa_verified boolean NOT NULL DEFAULT false;
