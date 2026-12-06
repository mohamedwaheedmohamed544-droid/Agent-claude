#!/usr/bin/env bash
# Starts a local PgBouncer in TRANSACTION mode in front of the local disposable test database, for the workforce-lock
# pooler tests (the pooling mode behind Neon's pooled endpoint). Local and disposable only: it refuses any target other
# than 127.0.0.1:5432/nexus_test. Run as root or postgres. Then:
#   WORKFORCE_LOCK_POOLER_URL=postgres://nexus_test_runner@127.0.0.1:6433/nexus_test NEXUS_ALLOW_TEST_DB_RESET=1 \
#     npx vitest run tests/workforce-lock-pooler.test.ts
set -euo pipefail
DIR=${PGB_DIR:-/var/tmp/nexus-pgb}
command -v pgbouncer >/dev/null || { echo "pgbouncer is not installed (apt-get install -y pgbouncer)" >&2; exit 1; }
mkdir -p "$DIR"
cat > "$DIR/pgbouncer.ini" <<INI
[databases]
nexus_test = host=127.0.0.1 port=5432 dbname=nexus_test
[pgbouncer]
listen_addr = 127.0.0.1
listen_port = 6433
auth_type = trust
auth_file = $DIR/userlist.txt
pool_mode = transaction
default_pool_size = 10
max_client_conn = 200
logfile = $DIR/pgbouncer.log
pidfile = $DIR/pgbouncer.pid
ignore_startup_parameters = extra_float_digits,statement_timeout,lock_timeout,options
INI
echo '"nexus_test_runner" ""' > "$DIR/userlist.txt"
chown -R postgres "$DIR" 2>/dev/null || true
if [ -f "$DIR/pgbouncer.pid" ] && kill -0 "$(cat "$DIR/pgbouncer.pid")" 2>/dev/null; then echo "already running"; exit 0; fi
if [ "$(id -u)" = 0 ]; then su postgres -s /bin/bash -c "pgbouncer -d $DIR/pgbouncer.ini"; else pgbouncer -d "$DIR/pgbouncer.ini"; fi
echo "PgBouncer (transaction mode) on 127.0.0.1:6433 -> 127.0.0.1:5432/nexus_test"
