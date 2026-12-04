#!/usr/bin/env bash
# Self-test for provision-local.sh (review QA-15). Run as the local postgres user:
#   sudo -u postgres bash scripts/test-db/provision-selftest.sh
# Uses only names starting with nexus_selftest_; creates and removes them itself. Exits non-zero on any failure.
set -uo pipefail
[ "$(id -un)" = "postgres" ] || { echo "Run as postgres" >&2; exit 1; }
DIR=$(cd "$(dirname "$0")" && pwd)
P=(psql -X -q -At -v ON_ERROR_STOP=1)
R=nexus_selftest_role; D=nexus_selftest_disp; V=nexus_selftest_dev; X=nexus_selftest_extra
run() { NEXUS_PROVISION_SELFTEST=1 NEXUS_PROVISION_ROLE=$R NEXUS_PROVISION_DISPOSABLE=$D NEXUS_PROVISION_DEV=$V bash "$DIR/provision-local.sh" >/tmp/selftest.out 2>&1; }
cleanup() {
  for db in $D $V $X; do "${P[@]}" -d postgres -c "DROP DATABASE IF EXISTS $db WITH (FORCE)"; done
  "${P[@]}" -d postgres -c "DROP ROLE IF EXISTS $R"; "${P[@]}" -d postgres -c "DROP ROLE IF EXISTS nexus_selftest_other"
}
pass=0; failn=0
ok()  { echo "PASS  $1"; pass=$((pass+1)); }
bad() { echo "FAIL  $1"; sed 's/^/      /' /tmp/selftest.out; failn=$((failn+1)); }
expect_ok()     { if run; then ok "$1"; else bad "$1"; fi; }
expect_refuse() { if run; then bad "$1 (was accepted)"; elif grep -q "$2" /tmp/selftest.out; then ok "$1"; else bad "$1 (wrong reason)"; fi; }
sentinel_kept() { [ "$("${P[@]}" -d "$1" -c "SELECT count(*) FROM sentinel")" = "1" ] && [ "$("${P[@]}" -d "$1" -c "SELECT to_regclass('nexus_disposable.marker') IS NULL")" = "t" ] && ok "  $1 left untouched" || bad "  $1 was modified"; }

cleanup
expect_ok "clean provisioning"
[ "$("${P[@]}" -d $D -c "SELECT kind FROM nexus_provision.provenance")" = "disposable" ] && ok "  provenance recorded (disposable)" || bad "  provenance"
[ "$("${P[@]}" -d $V -c "SELECT to_regclass('nexus_disposable.marker') IS NULL")" = "t" ] && ok "  dev database has no disposable marker" || bad "  dev marker"
expect_ok "rerun is idempotent"

# An existing database without provenance is refused, even when the role owns it.
cleanup
"${P[@]}" -d postgres -c "CREATE ROLE $R LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION NOBYPASSRLS"
"${P[@]}" -d postgres -c "CREATE DATABASE $D OWNER $R"; "${P[@]}" -d $D -c "CREATE TABLE sentinel(x int); INSERT INTO sentinel VALUES (1)"
expect_refuse "existing database owned by the role but without provenance" "without provenance"; sentinel_kept $D

# An existing database owned by someone else is refused.
cleanup
"${P[@]}" -d postgres -c "CREATE DATABASE $D"; "${P[@]}" -d $D -c "CREATE TABLE sentinel(x int); INSERT INTO sentinel VALUES (1)"
expect_refuse "existing database owned by another role" "owned by postgres"; sentinel_kept $D

# Provenance forged by the (database-owning) role is refused.
cleanup
"${P[@]}" -d postgres -c "CREATE ROLE $R LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION NOBYPASSRLS"
"${P[@]}" -d postgres -c "CREATE DATABASE $D OWNER $R"
"${P[@]}" -d $D -c "SET ROLE $R; CREATE SCHEMA nexus_provision; CREATE TABLE nexus_provision.provenance(database_name text, kind text, script_version int, created_at timestamptz); INSERT INTO nexus_provision.provenance VALUES ('$D','disposable',2,now()); CREATE TABLE public.sentinel(x int); INSERT INTO public.sentinel VALUES (1)"
expect_refuse "provenance forged by the role" "found: forged"; sentinel_kept $D

# Unsafe role configurations are refused and never altered.
for attr in SUPERUSER CREATEDB CREATEROLE REPLICATION BYPASSRLS; do
  cleanup; "${P[@]}" -d postgres -c "CREATE ROLE $R LOGIN $attr"
  expect_refuse "existing role with $attr" "unsafe attributes"
  [ "$("${P[@]}" -d postgres -c "SELECT count(*) FROM pg_database WHERE datname IN ('$D','$V')")" = "0" ] && ok "  nothing created" || bad "  databases were created"
done
cleanup; "${P[@]}" -d postgres -c "CREATE ROLE $R LOGIN"; "${P[@]}" -d postgres -c "CREATE ROLE nexus_selftest_other NOLOGIN"; "${P[@]}" -d postgres -c "GRANT nexus_selftest_other TO $R"
expect_refuse "role that is a member of another role" "member of other roles"
cleanup; "${P[@]}" -d postgres -c "CREATE ROLE $R LOGIN"; "${P[@]}" -d postgres -c "CREATE DATABASE $X OWNER $R"
expect_refuse "role that owns an unexpected database" "owns unexpected databases"

# Self-test names are enforced.
if NEXUS_PROVISION_SELFTEST=1 NEXUS_PROVISION_ROLE=nexus_test_runner NEXUS_PROVISION_DISPOSABLE=$D bash "$DIR/provision-local.sh" >/tmp/selftest.out 2>&1; then bad "self-test mode accepted a real name"; else ok "self-test mode rejects non-selftest names"; fi

cleanup
echo "provision self-test: $pass passed, $failn failed"
[ "$failn" = "0" ]
