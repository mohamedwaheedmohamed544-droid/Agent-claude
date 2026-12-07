#!/usr/bin/env bash
# credential-separation-test.sh — executable regression test for B01 (2026-12-07 integration review).
#
# Extracts the ACTUAL embedded extract.js logic from scripts/ops/nexus-dev-db-init.sh (never a reimplementation
# of it) and runs it with synthetic, well-formed-but-fake postgres:// URLs -- no real database, no network
# connection (extract.js only parses and shape-validates the URL strings; it never connects). Proves two things
# executably, not just by inspection:
#
#   1. The root cause of B01 is real: feeding the script Package A's actual role-separated pair (pooled =
#      RUNTIME role, direct = MIGRATION role) is correctly rejected as "the pooled and direct credentials
#      differ" -- i.e. the reused script genuinely cannot accept Vercel's own runtime-shaped pair, confirming
#      why NEXUS_PREVIEW_DATABASE_URL in the init step must come from a dedicated migration-role secret, not
#      from Vercel's pair.
#   2. The fix works: a pooled+direct pair that are both the SAME migration role with the SAME password (the
#      shape NEON_MIGRATION_ROLE_POOLED_URL + NEXUS_PREVIEW_DATABASE_URL_UNPOOLED actually have) is accepted.
set -Eeuo pipefail
SCRIPT="${1:?usage: credential-separation-test.sh <path-to-scripts/ops/nexus-dev-db-init.sh>}"
WORK="$(mktemp -d)"
trap 'rm -rf "$WORK"' EXIT

sed -n '/^cat > "\$TMP\/extract\.js" <<.EOF.$/,/^EOF$/p' "$SCRIPT" | sed '1d;$d' > "$WORK/extract.js"
[[ -s "$WORK/extract.js" ]] || { echo "FAIL: could not extract extract.js from $SCRIPT (heredoc markers changed?)" >&2; exit 2; }

PASS=0 FAIL=0
check() { if [[ "$2" == "$3" ]]; then echo "PASS: $1"; PASS=$((PASS+1)); else echo "FAIL: $1 (expected [$2] got [$3])"; FAIL=$((FAIL+1)); fi; }

run_extract() {
  node "$WORK/extract.js" "$WORK/dedicated.env" "$WORK/pg_service.conf" "$WORK/info" "$1" "$2" system "$WORK/db.env"
}

echo "===================================================================="
echo "CASE 1 (B01 root cause): pooled = RUNTIME role, direct = MIGRATION role (Package A's actual shape,"
echo "        i.e. feeding this script the Guard pre-check's own runtime-shaped pair) -> must be REFUSED"
echo "===================================================================="
export NEXUS_PREVIEW_DATABASE_URL='postgresql://nexus_preview_runtime:samepassword123@ep-fake-host-pooler.c-2.us-east-2.aws.neon.tech/nexus_development?sslmode=require'
export NEXUS_PREVIEW_DATABASE_URL_UNPOOLED='postgresql://nexus_preview_runner:samepassword123@ep-fake-host.c-2.us-east-2.aws.neon.tech/nexus_development?sslmode=require'
set +e
OUT1="$(run_extract nexus_preview_runner nexus_development 2>&1)"; RC1=$?
set -e
check "different roles: refused (nonzero exit)" "true" "$([[ "$RC1" != 0 ]] && echo true || echo false)"
check "different roles: error names the actual cause" "true" "$(grep -qi 'role is not\|credentials differ' <<<"$OUT1" && echo true || echo false)"
echo

echo "===================================================================="
echo "CASE 2 (B01 fix): pooled AND direct are the SAME migration role, SAME password (the shape"
echo "        NEON_MIGRATION_ROLE_POOLED_URL + NEXUS_PREVIEW_DATABASE_URL_UNPOOLED actually have) -> accepted"
echo "===================================================================="
export NEXUS_PREVIEW_DATABASE_URL='postgresql://nexus_preview_runner:samepassword123@ep-fake-host-pooler.c-2.us-east-2.aws.neon.tech/nexus_development?sslmode=require'
export NEXUS_PREVIEW_DATABASE_URL_UNPOOLED='postgresql://nexus_preview_runner:samepassword123@ep-fake-host.c-2.us-east-2.aws.neon.tech/nexus_development?sslmode=require'
set +e
OUT2="$(run_extract nexus_preview_runner nexus_development 2>&1)"; RC2=$?
set -e
check "same migration role, same password: accepted (exit 0)" "0" "$RC2"
check "same migration role: dedicated.env was written" "true" "$([[ -s "$WORK/dedicated.env" ]] && echo true || echo false)"
unset NEXUS_PREVIEW_DATABASE_URL NEXUS_PREVIEW_DATABASE_URL_UNPOOLED
echo

echo "===================================================================="
echo "CASE 3 (sanity): same role but DIFFERENT passwords -> still refused (extract.js's own check, unrelated"
echo "        to B01, confirmed still intact)"
echo "===================================================================="
export NEXUS_PREVIEW_DATABASE_URL='postgresql://nexus_preview_runner:passwordA@ep-fake-host-pooler.c-2.us-east-2.aws.neon.tech/nexus_development?sslmode=require'
export NEXUS_PREVIEW_DATABASE_URL_UNPOOLED='postgresql://nexus_preview_runner:passwordB@ep-fake-host.c-2.us-east-2.aws.neon.tech/nexus_development?sslmode=require'
set +e
OUT3="$(run_extract nexus_preview_runner nexus_development 2>&1)"; RC3=$?
set -e
check "same role, different passwords: refused (nonzero exit)" "true" "$([[ "$RC3" != 0 ]] && echo true || echo false)"
unset NEXUS_PREVIEW_DATABASE_URL NEXUS_PREVIEW_DATABASE_URL_UNPOOLED

echo
echo "===================================================================="
echo "RESULT: $PASS passed, $FAIL failed"
echo "===================================================================="
[[ "$FAIL" == 0 ]]
