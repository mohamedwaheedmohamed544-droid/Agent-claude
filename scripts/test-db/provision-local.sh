#!/usr/bin/env bash
# Provision disposable LOCAL PostgreSQL databases for unit, E2E and scale tests, plus a local dev database.
#
#   sudo -u postgres bash scripts/test-db/provision-local.sh
#
# Run it as the local `postgres` superuser over the Unix socket. It never connects over TCP and never reads
# DATABASE_URL, so it cannot reach a remote server. It is idempotent.
#
# What it creates:
#   role  nexus_test_runner  (LOGIN, NOSUPERUSER, NOCREATEDB, NOCREATEROLE)
#   dbs   nexus_test, nexus_e2e, nexus_scale_test, nexus_signup_race_test  (owned by nexus_test_runner; disposable, carry a marker)
#   db    nexus_dev                                  (owned by nexus_test_runner; NOT disposable, no marker)
#
# Each database gets the extensions vector, pgcrypto and citext in a separate `extensions` schema, so that
# resetting the `public` schema never needs superuser rights (vector is not a trusted extension), and
# search_path = public, extensions.
#
# Each disposable database also gets nexus_disposable.marker, owned by the superuser and read-only to the
# runner. The reset guard (tests/db-reset-guard.ts) refuses to drop anything unless the marker names the
# database it is connected to. The runner cannot create or change a marker itself.
set -euo pipefail
if [ "$(id -un)" != "postgres" ]; then echo "Run as the local postgres user: sudo -u postgres bash $0" >&2; exit 1; fi
unset PGHOST PGHOSTADDR PGPORT PGSERVICE PGSERVICEFILE PGOPTIONS PGDATABASE PGUSER DATABASE_URL
PSQL=(psql -X -v ON_ERROR_STOP=1 -q)

"${PSQL[@]}" -d postgres <<'SQL'
DO $$ BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'nexus_test_runner') THEN
    CREATE ROLE nexus_test_runner LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION;
  END IF;
END $$;
SQL

for db in nexus_test nexus_e2e nexus_scale_test nexus_signup_race_test nexus_dev; do
  owner="$("${PSQL[@]}" -d postgres -Atc "SELECT pg_get_userbyid(datdba) FROM pg_database WHERE datname = '$db'")"
  if [ -z "$owner" ]; then
    "${PSQL[@]}" -d postgres -c "CREATE DATABASE $db OWNER nexus_test_runner"
  elif [ "$owner" != "nexus_test_runner" ]; then
    # Never adopt or alter a database this script did not create. Rename or remove it yourself, then rerun.
    echo "Refusing: database $db already exists and is owned by $owner, not nexus_test_runner." >&2; exit 1
  fi
  "${PSQL[@]}" -d "$db" <<SQL
CREATE SCHEMA IF NOT EXISTS extensions;
GRANT USAGE ON SCHEMA extensions TO PUBLIC;
CREATE EXTENSION IF NOT EXISTS vector   SCHEMA extensions;
CREATE EXTENSION IF NOT EXISTS pgcrypto SCHEMA extensions;
CREATE EXTENSION IF NOT EXISTS citext   SCHEMA extensions;
ALTER DATABASE $db SET search_path = public, extensions;
SQL
done

for db in nexus_test nexus_e2e nexus_scale_test nexus_signup_race_test; do
  "${PSQL[@]}" -d "$db" <<SQL
CREATE SCHEMA IF NOT EXISTS nexus_disposable AUTHORIZATION postgres;
CREATE TABLE IF NOT EXISTS nexus_disposable.marker (
  database_name text PRIMARY KEY,
  purpose       text NOT NULL,
  provisioned_at timestamptz NOT NULL DEFAULT now()
);
INSERT INTO nexus_disposable.marker (database_name, purpose) VALUES ('$db', 'disposable-test-database')
  ON CONFLICT (database_name) DO NOTHING;
REVOKE ALL ON SCHEMA nexus_disposable FROM PUBLIC;
GRANT USAGE ON SCHEMA nexus_disposable TO nexus_test_runner;
REVOKE ALL ON nexus_disposable.marker FROM PUBLIC;
GRANT SELECT ON nexus_disposable.marker TO nexus_test_runner;
SQL
done
echo "Provisioned: nexus_test, nexus_e2e, nexus_scale_test, nexus_signup_race_test (disposable) and nexus_dev, owned by nexus_test_runner."
