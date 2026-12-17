-- Phase 3B.1 (final corrections) Task 3: the shared-Preview runtime role pattern.
-- A shared Preview branch is used by smoke tests from several PR builds at once (Phase 2F/2D's
-- schema-compatibility gate already protects its SCHEMA; this protects its DATA). Per the task's own
-- instruction: rather than invent a synthetic write-scope, this role is read-only — ordinary
-- SELECT-based smoke checks work; any write-dependent smoke scenario must be redesigned to not need one,
-- or run against a non-shared target instead. Idempotent; operator-run (superuser) once per disposable or
-- shared-Preview database that has already had scripts/migrate.ts applied by the migration role.

\set ON_ERROR_STOP off
DROP OWNED BY :"runtime_role";
DROP ROLE :"runtime_role";
\set ON_ERROR_STOP on

CREATE ROLE :"runtime_role" LOGIN PASSWORD :runtime_password;
GRANT CONNECT ON DATABASE :"DBNAME" TO :"runtime_role";
GRANT USAGE ON SCHEMA public TO :"runtime_role";
GRANT SELECT ON ALL TABLES IN SCHEMA public TO :"runtime_role";
GRANT USAGE, SELECT ON ALL SEQUENCES IN SCHEMA public TO :"runtime_role";
ALTER DEFAULT PRIVILEGES FOR ROLE :"owner_role" IN SCHEMA public GRANT SELECT ON TABLES TO :"runtime_role";
ALTER DEFAULT PRIVILEGES FOR ROLE :"owner_role" IN SCHEMA public GRANT USAGE, SELECT ON SEQUENCES TO :"runtime_role";
REVOKE CREATE ON SCHEMA public FROM PUBLIC;
