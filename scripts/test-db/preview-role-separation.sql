-- Operator script: NOT executed by any code in this repository. Prepared for the owner/operator to run by hand
-- in the Neon SQL Editor, on the `nexus_development` database's `preview` branch (the database
-- `personalization/cop-integration` already used — NOT the `neondb` branch Vercel auto-provisioned for the
-- `preview` git branch, which is being retired).
--
-- Purpose (2026-12-07 correction):
--   1. Create a new, least-privilege runtime role, separate from the existing migration role.
--   2. Rotate both roles' passwords, so any already-running or cached deployment that captured the old
--      password (e.g. a prior Vercel build's environment) can no longer authenticate with it.
-- Nothing here deletes, resets, or migrates data. No table is touched. Run each numbered step in order; stop and
-- ask if any step errors unexpectedly.

-- ───────────────────────────────────────────────────────────────────────────────────────────────────────────
-- 1. Create the new least-privilege runtime role (replace the password placeholder before running).
-- ───────────────────────────────────────────────────────────────────────────────────────────────────────────
CREATE ROLE nexus_preview_runtime WITH LOGIN PASSWORD '<choose a strong password>';

-- Least privilege: read/write on existing data, no DDL (no CREATE TABLE, no ALTER, no DROP), no ownership.
GRANT CONNECT ON DATABASE nexus_development TO nexus_preview_runtime;
GRANT USAGE ON SCHEMA public TO nexus_preview_runtime;
GRANT SELECT, INSERT, UPDATE, DELETE ON ALL TABLES IN SCHEMA public TO nexus_preview_runtime;
GRANT USAGE, SELECT ON ALL SEQUENCES IN SCHEMA public TO nexus_preview_runtime;
-- So a FUTURE migration's new tables/sequences are usable by the runtime role without re-running this grant:
ALTER DEFAULT PRIVILEGES IN SCHEMA public GRANT SELECT, INSERT, UPDATE, DELETE ON TABLES TO nexus_preview_runtime;
ALTER DEFAULT PRIVILEGES IN SCHEMA public GRANT USAGE, SELECT ON SEQUENCES TO nexus_preview_runtime;
-- Functions: Postgres already grants EXECUTE to PUBLIC by default on every new function unless a migration
-- explicitly revokes it, so the runtime role can already call any trigger function or future direct-call
-- function without this -- stated explicitly anyway, for an auditable, non-implicit grant record rather than
-- relying on an easily-overlooked platform default:
ALTER DEFAULT PRIVILEGES IN SCHEMA public GRANT EXECUTE ON FUNCTIONS TO nexus_preview_runtime;
-- Current schema check (2026-12-07): every function in db/migrations through 044_shadow_pricing.sql is a
-- trigger function (platform_audit_log_immutable, skills_tsv_update, billing_append_only, rate_card_lock) --
-- Postgres fires these automatically regardless of the triggering role's own EXECUTE grant, so no app code
-- calls any function directly today; this default-privilege line is forward cover for if that changes.

-- Explicit, defense-in-depth denial of DDL/administrative privileges (belt-and-braces: none of these were ever
-- granted above, and PostgreSQL 15+ no longer grants schema CREATE to PUBLIC by default either, but an explicit
-- REVOKE here means this role's lack of DDL rights does not depend on remembering that default):
REVOKE CREATE ON SCHEMA public FROM nexus_preview_runtime;
REVOKE CREATE ON DATABASE nexus_development FROM nexus_preview_runtime;
REVOKE ALL ON SCHEMA public FROM PUBLIC; -- harmless if already revoked; ensures no other role inherits schema CREATE via PUBLIC

-- Verify after creating it -- run this and confirm every column reads exactly as noted:
--   SELECT rolname, rolsuper, rolcreaterole, rolcreatedb, rolreplication, rolbypassrls
--     FROM pg_roles WHERE rolname = 'nexus_preview_runtime';
--   -- expected: rolsuper=false, rolcreaterole=false, rolcreatedb=false, rolreplication=false, rolbypassrls=false
--   SELECT pg_has_role('nexus_preview_runtime', 'neon_superuser', 'member');
--   -- expected: false
--   SELECT has_schema_privilege('nexus_preview_runtime', 'public', 'CREATE') AS can_create_in_schema,
--          has_database_privilege('nexus_preview_runtime', 'nexus_development', 'CREATE') AS can_create_database_objects;
--   -- expected: both false
--   SELECT table_name, privilege_type FROM information_schema.role_table_grants
--     WHERE grantee = 'nexus_preview_runtime' ORDER BY table_name, privilege_type;
--   -- expected: only SELECT, INSERT, UPDATE, DELETE rows -- no TRUNCATE, TRIGGER, REFERENCES unless a
--   -- specific table genuinely needs them (none does as of 044_shadow_pricing.sql)

-- ───────────────────────────────────────────────────────────────────────────────────────────────────────────
-- 2. Rotate the existing migration role's password (invalidates any deployment that captured the old one).
--    nexus_preview_runner keeps its existing (already-broad) privileges -- it is now used for migrations only.
-- ───────────────────────────────────────────────────────────────────────────────────────────────────────────
ALTER ROLE nexus_preview_runner WITH PASSWORD '<choose a different strong password>';

-- ───────────────────────────────────────────────────────────────────────────────────────────────────────────
-- 3. After both roles above are confirmed working (see the companion .md runbook for the exact Vercel steps),
--    retire the OLD neondb-branch role this correction replaces. Run this on the `neondb` database on the
--    `preview` git branch's Neon branch (NOT on nexus_development) -- a different branch/database entirely.
-- ───────────────────────────────────────────────────────────────────────────────────────────────────────────
-- ALTER ROLE nexus_preview_branch_runner WITH PASSWORD '<a throwaway value nobody will use>'; -- invalidates it
-- -- or, once nothing references it at all:
-- DROP ROLE IF EXISTS nexus_preview_branch_runner;
