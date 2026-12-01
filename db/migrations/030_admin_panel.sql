-- 030: Owner-only admin panel on its own domain.
-- The panel no longer uses customer accounts or platform roles: its single administrator signs in with the username and
-- password set in the deployment's environment (ADMIN_PANEL_USERNAME / ADMIN_PANEL_PASSWORD), then must pass a TOTP
-- second factor configured inside the panel. These tables hold the panel's sessions and that second factor.
-- platform_roles is kept (no longer read by the application) so its history is not destroyed; the platform audit log
-- also keeps every past grant.
-- Manual rollback: DROP TABLE IF EXISTS admin_panel_recovery_codes, admin_panel_mfa, admin_panel_sessions;

CREATE TABLE IF NOT EXISTS admin_panel_sessions (
  token_hash text PRIMARY KEY,
  -- Keyed hash of the configured credentials: changing the username or password in the environment ends every session.
  credential_fp text NOT NULL,
  mfa_verified boolean NOT NULL DEFAULT false,
  created_at timestamptz NOT NULL DEFAULT now(),
  expires_at timestamptz NOT NULL,
  ip text,
  user_agent text
);
CREATE INDEX IF NOT EXISTS admin_panel_sessions_expires_idx ON admin_panel_sessions(expires_at);

-- At most one row: the administrator's authenticator secret (encrypted). enabled_at NULL = set-up started, not confirmed.
CREATE TABLE IF NOT EXISTS admin_panel_mfa (
  id smallint PRIMARY KEY DEFAULT 1 CHECK (id = 1),
  secret_enc text NOT NULL,
  enabled_at timestamptz,
  last_used_step bigint,
  created_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS admin_panel_recovery_codes (
  code_hash text PRIMARY KEY,
  used_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now()
);
