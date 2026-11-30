-- 025: Platform roles (Super Admin blueprint, Phase 1 step 1).
-- Replaces the single users.is_platform_admin flag with explicit platform roles. Every existing platform admin becomes
-- a platform 'owner', so nobody gains or loses access. The old column is kept (no longer read or written by the app)
-- so a rollback to the previous release keeps working; a later migration may drop it.
-- Manual rollback:
--   DROP TABLE IF EXISTS platform_roles;

CREATE TABLE platform_roles (
  user_id uuid PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
  role text NOT NULL CHECK (role IN ('owner', 'support', 'finance', 'readonly')),
  granted_by uuid REFERENCES users(id) ON DELETE SET NULL,
  granted_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX platform_roles_role_idx ON platform_roles(role);

INSERT INTO platform_roles(user_id, role) SELECT id, 'owner' FROM users WHERE is_platform_admin
ON CONFLICT (user_id) DO NOTHING;
