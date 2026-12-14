#!/usr/bin/env bash
# Local PostgreSQL 18 + pgvector for regression testing (Neon runs PostgreSQL 18). Disposable and local only:
# the container uses the host network and listens on 127.0.0.1:5432 only, so the local PostgreSQL 16 cluster is
# stopped while it runs.
# Provisioning and the self-test run INSIDE the container with the same scripts as for PostgreSQL 16.
#   sudo bash scripts/test-db/pg18-docker.sh up        # stop local 16, start 18, provision
#   sudo bash scripts/test-db/pg18-docker.sh selftest  # provisioning self-test inside 18
#   sudo bash scripts/test-db/pg18-docker.sh down      # remove the container, start local 16 again
set -euo pipefail
NAME=nexus-pg18
IMAGE=${PG18_IMAGE:-pgvector/pgvector:pg18}
DIR=$(cd "$(dirname "$0")" && pwd)
[ "$(id -u)" = 0 ] || { echo "run as root (it stops and starts the local cluster and uses docker)" >&2; exit 1; }
case "${1:-}" in
  up)
    pg_ctlcluster 16 main stop 2>/dev/null || true
    docker rm -f "$NAME" >/dev/null 2>&1 || true
    # Host network with PostgreSQL bound to 127.0.0.1 only: the server then sees real loopback connections, which the
    # test-database reset guard requires (a published Docker port would arrive from the bridge address and be refused).
    docker run -d --name "$NAME" --network host -e POSTGRES_PASSWORD=unused-local-only -e POSTGRES_HOST_AUTH_METHOD=trust \
      "$IMAGE" postgres -c listen_addresses=127.0.0.1 -c port=5432 >/dev/null
    for _ in $(seq 1 60); do docker exec "$NAME" pg_isready -q -U postgres 2>/dev/null && break; sleep 1; done
    docker exec "$NAME" psql -U postgres -At -c "SELECT version()"
    docker cp "$DIR/provision-local.sh" "$NAME:/tmp/provision-local.sh"
    docker exec -u postgres "$NAME" bash /tmp/provision-local.sh
    ;;
  selftest)
    docker cp "$DIR/provision-local.sh" "$NAME:/tmp/provision-local.sh"
    docker cp "$DIR/provision-selftest.sh" "$NAME:/tmp/provision-selftest.sh"
    docker exec -u postgres "$NAME" bash /tmp/provision-selftest.sh
    ;;
  down)
    docker rm -f "$NAME" >/dev/null 2>&1 || true
    pg_ctlcluster 16 main start
    ;;
  *) echo "usage: $0 up|selftest|down" >&2; exit 2 ;;
esac
