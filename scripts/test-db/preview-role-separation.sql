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
-- So a FUTURE migration's new tables are usable by the runtime role without re-running this grant:
ALTER DEFAULT PRIVILEGES IN SCHEMA public GRANT SELECT, INSERT, UPDATE, DELETE ON TABLES TO nexus_preview_runtime;
ALTER DEFAULT PRIVILEGES IN SCHEMA public GRANT USAGE, SELECT ON SEQUENCES TO nexus_preview_runtime;
-- Deliberately NOT granted: CREATEDB, CREATEROLE, SUPERUSER, BYPASSRLS, neon_superuser membership, or any DDL
-- privilege (CREATE on the schema/database). Verify after creating it:
--   SELECT rolname, rolsuper, rolcreaterole, rolcreatedb, rolreplication FROM pg_roles WHERE rolname = 'nexus_preview_runtime';
-- Expected: all four boolean columns false.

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
