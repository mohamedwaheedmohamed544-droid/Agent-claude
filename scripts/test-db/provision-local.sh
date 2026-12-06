#!/usr/bin/env bash
# Provision disposable LOCAL PostgreSQL databases for unit, E2E, scale and signup-race tests, plus a local dev database.
#
#   sudo -u postgres bash scripts/test-db/provision-local.sh
#
# Runs as the local `postgres` superuser over the Unix socket only (it refuses a TCP connection), never reads
# DATABASE_URL, and is idempotent.
#
# Positive evidence only (review QA-15): an EXISTING database is accepted only if this script created it, proven by a
# provenance record in nexus_provision.provenance that is owned by a superuser and names that database and its kind.
# Ownership alone proves nothing and is never enough: an existing database without that record is refused and left
# untouched (rename or drop it yourself, then rerun). An existing role is accepted only with safe attributes and no
# role memberships; the script never alters an existing role's attributes.
#
# Creates:
#   role  nexus_test_runner  LOGIN, NOSUPERUSER, NOCREATEDB, NOCREATEROLE, NOREPLICATION, NOBYPASSRLS, no memberships
#   disposable: nexus_test, nexus_e2e, nexus_scale_test, nexus_signup_race_test  (+ nexus_disposable.marker)
#   dev:        nexus_dev                                                         (no disposable marker)
# Each database: owned by the role; extensions vector, pgcrypto, citext in schema `extensions`; search_path set.
#
# Self-test hook (scripts/test-db/provision-selftest.sh only): NEXUS_PROVISION_SELFTEST=1 lets the role and database
# names be overridden, and only with names starting with nexus_selftest_.
set -euo pipefail
SCRIPT_VERSION=2
if [ "$(id -un)" != "postgres" ]; then echo "Run as the local postgres user: sudo -u postgres bash $0" >&2; exit 1; fi
unset PGHOST PGHOSTADDR PGPORT PGSERVICE PGSERVICEFILE PGOPTIONS PGDATABASE PGUSER PGPASSFILE PGSSLMODE DATABASE_URL

ROLE=nexus_test_runner
DISPOSABLE="nexus_test nexus_e2e nexus_scale_test nexus_signup_race_test"
DEV="nexus_dev"
if [ "${NEXUS_PROVISION_SELFTEST:-}" = "1" ]; then
  ROLE=${NEXUS_PROVISION_ROLE:?}; DISPOSABLE=${NEXUS_PROVISION_DISPOSABLE:?}; DEV=${NEXUS_PROVISION_DEV:-}
  for n in $ROLE $DISPOSABLE $DEV; do [[ "$n" =~ ^nexus_selftest_[a-z0-9_]+$ ]] || { echo "Self-test names must start with nexus_selftest_: $n" >&2; exit 1; }; done
fi
for n in $ROLE $DISPOSABLE $DEV; do [[ "$n" =~ ^[a-z][a-z0-9_]{2,62}$ ]] || { echo "Invalid identifier: $n" >&2; exit 1; }; done

PSQL=(psql -X -v ON_ERROR_STOP=1 -q -At)
fail() { echo "Refusing: $*" >&2; exit 1; }

# 1. The connection is the local Unix socket (no TCP, so no tunnel or remote server), and the server is 15+.
[ "$("${PSQL[@]}" -d postgres -c "SELECT inet_server_addr() IS NULL")" = "t" ] || fail "not connected over the local Unix socket"
[ "$("${PSQL[@]}" -d postgres -c "SELECT current_setting('server_version_num')::int >= 150000")" = "t" ] || fail "PostgreSQL 15 or later is required"

# 2. The role: create it, or accept an existing one only if it is exactly as safe as one we would create.
if [ "$("${PSQL[@]}" -d postgres -c "SELECT count(*) FROM pg_roles WHERE rolname='$ROLE'")" = "0" ]; then
  "${PSQL[@]}" -d postgres -c "CREATE ROLE $ROLE LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION NOBYPASSRLS"
else
  attrs=$("${PSQL[@]}" -d postgres -c "SELECT rolsuper::text||rolcreatedb::text||rolcreaterole::text||rolreplication::text||rolbypassrls::text||rolcanlogin::text FROM pg_roles WHERE rolname='$ROLE'")
  [ "$attrs" = "falsefalsefalsefalsefalsetrue" ] || fail "role $ROLE exists with unsafe attributes (superuser/createdb/createrole/replication/bypassrls must be off, login on)"
fi
members=$("${PSQL[@]}" -d postgres -c "SELECT count(*) FROM pg_auth_members m JOIN pg_roles r ON r.oid=m.member WHERE r.rolname='$ROLE'")
[ "$members" = "0" ] || fail "role $ROLE is a member of other roles (it would inherit their privileges)"
others=$("${PSQL[@]}" -d postgres -c "SELECT string_agg(datname, ',') FROM pg_database WHERE pg_get_userbyid(datdba)='$ROLE' AND datname NOT IN ($(for d in $DISPOSABLE $DEV; do printf "'%s'," "$d"; done | sed 's/,$//'))")
[ -z "$others" ] || fail "role $ROLE owns unexpected databases: $others"

# 3. Databases: create with provenance, or accept an existing one only with superuser-owned provenance naming it.
provision() { # $1 = database, $2 = kind (disposable|dev)
  local db=$1 kind=$2
  if [ "$("${PSQL[@]}" -d postgres -c "SELECT count(*) FROM pg_database WHERE datname='$db'")" = "0" ]; then
    "${PSQL[@]}" -d postgres -c "CREATE DATABASE $db OWNER $ROLE"
    "${PSQL[@]}" -d "$db" <<SQL
CREATE SCHEMA nexus_provision AUTHORIZATION postgres;
CREATE TABLE nexus_provision.provenance (database_name text PRIMARY KEY, kind text NOT NULL CHECK (kind IN ('disposable','dev')),
  script_version int NOT NULL, created_at timestamptz NOT NULL DEFAULT now());
INSERT INTO nexus_provision.provenance (database_name, kind, script_version) VALUES ('$db', '$kind', $SCRIPT_VERSION);
REVOKE ALL ON SCHEMA nexus_provision FROM PUBLIC;
GRANT USAGE ON SCHEMA nexus_provision TO $ROLE;
GRANT SELECT ON nexus_provision.provenance TO $ROLE;
SQL
  else
    local owner prov
    owner=$("${PSQL[@]}" -d postgres -c "SELECT pg_get_userbyid(datdba) FROM pg_database WHERE datname='$db'")
    [ "$owner" = "$ROLE" ] || fail "database $db exists and is owned by $owner, not $ROLE; it was not created by this script"
    if [ "$("${PSQL[@]}" -d "$db" -c "SELECT to_regclass('nexus_provision.provenance') IS NULL")" = "t" ]; then
      prov=missing
    else
      prov=$("${PSQL[@]}" -d "$db" -c "SELECT CASE WHEN (SELECT rolsuper FROM pg_roles WHERE oid=c.relowner) AND (SELECT rolsuper FROM pg_roles WHERE oid=n.nspowner)
                  THEN COALESCE((SELECT kind FROM nexus_provision.provenance WHERE database_name='$db'), 'unnamed') ELSE 'forged' END
        FROM pg_class c JOIN pg_namespace n ON n.oid=c.relnamespace WHERE c.oid='nexus_provision.provenance'::regclass")
    fi
    [ "$prov" = "$kind" ] || fail "database $db exists without provenance from this script (found: $prov); it is left untouched"
  fi
  "${PSQL[@]}" -d "$db" <<SQL
CREATE SCHEMA IF NOT EXISTS extensions AUTHORIZATION postgres;
GRANT USAGE ON SCHEMA extensions TO PUBLIC;
CREATE EXTENSION IF NOT EXISTS vector   SCHEMA extensions;
CREATE EXTENSION IF NOT EXISTS pgcrypto SCHEMA extensions;
CREATE EXTENSION IF NOT EXISTS citext   SCHEMA extensions;
ALTER DATABASE $db SET search_path = public, extensions;
SQL
  if [ "$kind" = "disposable" ]; then
    "${PSQL[@]}" -d "$db" <<SQL
CREATE SCHEMA IF NOT EXISTS nexus_disposable AUTHORIZATION postgres;
CREATE TABLE IF NOT EXISTS nexus_disposable.marker (database_name text PRIMARY KEY, purpose text NOT NULL, provisioned_at timestamptz NOT NULL DEFAULT now());
INSERT INTO nexus_disposable.marker (database_name, purpose) VALUES ('$db', 'disposable-test-database') ON CONFLICT (database_name) DO NOTHING;
REVOKE ALL ON SCHEMA nexus_disposable FROM PUBLIC;
GRANT USAGE ON SCHEMA nexus_disposable TO $ROLE;
REVOKE ALL ON nexus_disposable.marker FROM PUBLIC;
GRANT SELECT ON nexus_disposable.marker TO $ROLE;
SQL
  fi
}
for db in $DISPOSABLE; do provision "$db" disposable; done
for db in $DEV; do provision "$db" dev; done
echo "Provisioned (script v$SCRIPT_VERSION): disposable [$DISPOSABLE], dev [$DEV], role $ROLE."
