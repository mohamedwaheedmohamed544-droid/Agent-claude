-- Phase 3B.1 Task 4: restricted application runtime role, separate from the migration/owner role.
-- Operator-run once (as a superuser) against a disposable database that has already had
-- `scripts/migrate.ts` applied by the migration role (e.g. nexus_test_runner). Idempotent.
--
-- Local example:
--   sudo -u postgres psql -d nexus_role_test -v runtime_role=nexus_app_runtime \
--     -v runtime_password="'<local-only-password>'" -v owner_role=nexus_test_runner \
--     -f scripts/test-db/restricted-runtime-role.sql
--
-- Hosted (per Neon branch, via the Neon console/API, never through the app or this repo's CI):
-- create one such role per environment (Production runtime, Preview runtime, Development runtime),
-- distinct from that environment's migration role, before any DATABASE_URL env var is pointed at it.

-- Idempotent teardown: ignore "does not exist" errors from a role that was never created before.
\set ON_ERROR_STOP off
DROP OWNED BY :"runtime_role";
DROP ROLE :"runtime_role";
\set ON_ERROR_STOP on

CREATE ROLE :"runtime_role" LOGIN PASSWORD :runtime_password;

GRANT CONNECT ON DATABASE :"DBNAME" TO :"runtime_role";
GRANT USAGE ON SCHEMA public TO :"runtime_role";

-- Ordinary application data access only: no DDL, no ownership, no role-creation rights (none granted here
-- are superuser/createrole/createdb — CREATE ROLE above uses only the defaults, which are off).
GRANT SELECT, INSERT, UPDATE, DELETE ON ALL TABLES IN SCHEMA public TO :"runtime_role";
GRANT USAGE, SELECT ON ALL SEQUENCES IN SCHEMA public TO :"runtime_role";

-- Tables/sequences created later by the migration role automatically carry the same grants,
-- so a forgotten post-migration GRANT never silently widens or narrows runtime access.
ALTER DEFAULT PRIVILEGES FOR ROLE :"owner_role" IN SCHEMA public
  GRANT SELECT, INSERT, UPDATE, DELETE ON TABLES TO :"runtime_role";
ALTER DEFAULT PRIVILEGES FOR ROLE :"owner_role" IN SCHEMA public
  GRANT USAGE, SELECT ON SEQUENCES TO :"runtime_role";

-- Defense in depth: PUBLIC gets no schema-level CREATE either, so no other unlisted role can
-- create objects in this schema by default.
REVOKE CREATE ON SCHEMA public FROM PUBLIC;
