-- 031: Gate the admin panel's two-step enrollment.
-- A session may enroll an authenticator only after proving the one-time setup code from the deployment environment
-- (ADMIN_PANEL_SETUP_CODE), or right after it reset the second factor itself with a valid code. Additive.
-- Manual rollback: ALTER TABLE admin_panel_sessions DROP COLUMN IF EXISTS enroll_allowed;
ALTER TABLE admin_panel_sessions ADD COLUMN IF NOT EXISTS enroll_allowed boolean NOT NULL DEFAULT false;
