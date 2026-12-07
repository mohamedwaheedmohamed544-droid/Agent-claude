#!/usr/bin/env bash
# claim-readback-test.sh — executable regression test for the final surgical patch's item 3 (durable claim
# readback). Extracts the ACTUAL "Durable claim readback" step's run: block from the real workflow file (never
# a reimplementation) and runs it against a disposable local bare "origin" with a real committed claim file on
# a real ops/preview-db-init-claims-shaped branch -- no GitHub Actions infrastructure, no database credential.
set -Eeuo pipefail
WORKFLOW="${1:?usage: claim-readback-test.sh <path-to-.github/workflows/preview-db-init.yml>}"
WORK="$(mktemp -d)"
trap 'rm -rf "$WORK"' EXIT

python3 -c "
import yaml, sys
d = yaml.safe_load(open('$WORKFLOW'))
for s in d['jobs']['init']['steps']:
    if s.get('name','').startswith('Durable claim readback'):
        open('$WORK/readback.sh', 'w').write(s['run'])
        sys.exit(0)
sys.exit('step not found')
" || { echo "FAIL: could not extract the Durable claim readback step from $WORKFLOW" >&2; exit 2; }
[[ -s "$WORK/readback.sh" ]] || { echo "FAIL: extracted readback.sh is empty" >&2; exit 2; }

PASS=0 FAIL=0
check() { if [[ "$2" == "$3" ]]; then echo "PASS: $1"; PASS=$((PASS+1)); else echo "FAIL: $1 (expected [$2] got [$3])"; FAIL=$((FAIL+1)); fi; }

# A disposable bare "origin" with a real claims-branch commit, exactly as claim-authorization.sh would leave it.
ORIGIN="$WORK/origin.git"; git init --quiet --bare "$ORIGIN"
CLONE="$WORK/clone"; git clone --quiet "$ORIGIN" "$CLONE"
(cd "$CLONE" && git config user.name t && git config user.email t@example.com \
  && git commit --quiet --allow-empty -m init && git branch -M ops/preview-db-init-claims \
  && git push --quiet -u origin ops/preview-db-init-claims)

GOOD_SHA="aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"
GOOD_INVENTORY="f357e8a400becfaa1a800dc9170f0813a4b95cb50e0dfb1aa4555fb063848a72"

write_claim() { # approval sha inventory run_id run_attempt
  mkdir -p "$CLONE/state"
  {
    echo "approval: $1"
    echo "claimed_at: 2026-12-07T00:00:00Z"
    echo "run_id: $4"
    echo "run_attempt: $5"
    echo "actor: test"
    echo "workflow_sha: $2"
    echo "approved_sha: $2"
    echo "approved_migration_inventory_sha256: $3"
    echo "nonce: 00000000000000000000000000000000"
  } > "$CLONE/state/$1.used"
  (cd "$CLONE" && git add "state/$1.used" && git commit --quiet -m "claim: $1" && git push --quiet origin ops/preview-db-init-claims)
}

run_readback() { # approval expected_sha expected_inventory run_id run_attempt
  (cd "$CLONE" && git remote set-url origin "$ORIGIN" 2>/dev/null || true
   CLAIMS_BRANCH=ops/preview-db-init-claims \
   EXPECTED_MIGRATION_MANIFEST_SHA256="$3" \
   GITHUB_RUN_ID="$4" GITHUB_RUN_ATTEMPT="$5" \
   CLAIM_APPROVAL="$1" CLAIM_PINNED_SHA="$2" \
   bash "$WORK/readback.sh" 2>&1)
}

echo "===================================================================="
echo "CASE 1: everything matches exactly (approval, sha, inventory, run_id, run_attempt) -> accepted"
echo "===================================================================="
write_claim "NEXUS-TEST-RB-GOOD-000" "$GOOD_SHA" "$GOOD_INVENTORY" "555" "1"
set +e
OUT1="$(run_readback "NEXUS-TEST-RB-GOOD-000" "$GOOD_SHA" "$GOOD_INVENTORY" "555" "1")"; RC1=$?
set -e
check "all fields match: accepted (exit 0)" "0" "$RC1"
check "all fields match: confirms all five checked" "true" "$(grep -q 'all match' <<<"$OUT1" && echo true || echo false)"
echo

echo "===================================================================="
echo "CASE 2: no claim marker exists at all for this approval -> refused, fail closed"
echo "===================================================================="
set +e
OUT2="$(run_readback "NEXUS-TEST-RB-NEVER-CLAIMED-000" "$GOOD_SHA" "$GOOD_INVENTORY" "555" "1")"; RC2=$?
set -e
check "missing marker: refused (nonzero)" "true" "$([[ "$RC2" != 0 ]] && echo true || echo false)"
check "missing marker: error names it as never durably committed" "true" "$(grep -qi 'never actually durably committed\|no durable claim marker' <<<"$OUT2" && echo true || echo false)"
echo

echo "===================================================================="
echo "CASE 3: marker exists but its approved_sha does NOT match this run's pinned sha -> refused"
echo "===================================================================="
OTHER_SHA="bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb"
write_claim "NEXUS-TEST-RB-WRONGSHA-000" "$OTHER_SHA" "$GOOD_INVENTORY" "556" "1"
set +e
OUT3="$(run_readback "NEXUS-TEST-RB-WRONGSHA-000" "$GOOD_SHA" "$GOOD_INVENTORY" "556" "1")"; RC3=$?
set -e
check "approved_sha mismatch: refused (nonzero)" "true" "$([[ "$RC3" != 0 ]] && echo true || echo false)"
check "approved_sha mismatch: error names the field" "true" "$(grep -q 'approved source SHA' <<<"$OUT3" && echo true || echo false)"
echo

echo "===================================================================="
echo "CASE 4: marker exists, sha matches, but the migration inventory hash does NOT -> refused"
echo "===================================================================="
write_claim "NEXUS-TEST-RB-WRONGINV-000" "$GOOD_SHA" "0000000000000000000000000000000000000000000000000000000000000000" "557" "1"
set +e
OUT4="$(run_readback "NEXUS-TEST-RB-WRONGINV-000" "$GOOD_SHA" "$GOOD_INVENTORY" "557" "1")"; RC4=$?
set -e
check "inventory mismatch: refused (nonzero)" "true" "$([[ "$RC4" != 0 ]] && echo true || echo false)"
check "inventory mismatch: error names the field" "true" "$(grep -q 'migration inventory' <<<"$OUT4" && echo true || echo false)"
echo

echo "===================================================================="
echo "CASE 5: marker exists and matches everything EXCEPT run_id -- simulates the marker from a DIFFERENT"
echo "        workflow run than the one now trying to use it -> refused"
echo "===================================================================="
write_claim "NEXUS-TEST-RB-WRONGRUN-000" "$GOOD_SHA" "$GOOD_INVENTORY" "999" "1"
set +e
OUT5="$(run_readback "NEXUS-TEST-RB-WRONGRUN-000" "$GOOD_SHA" "$GOOD_INVENTORY" "558" "1")"; RC5=$?
set -e
check "run_id mismatch: refused (nonzero)" "true" "$([[ "$RC5" != 0 ]] && echo true || echo false)"
check "run_id mismatch: error names the field" "true" "$(grep -q 'run ID' <<<"$OUT5" && echo true || echo false)"
echo

echo "===================================================================="
echo "CASE 6: marker exists and matches everything EXCEPT run_attempt -> refused"
echo "===================================================================="
write_claim "NEXUS-TEST-RB-WRONGATTEMPT-000" "$GOOD_SHA" "$GOOD_INVENTORY" "560" "1"
set +e
OUT6="$(run_readback "NEXUS-TEST-RB-WRONGATTEMPT-000" "$GOOD_SHA" "$GOOD_INVENTORY" "560" "2")"; RC6=$?
set -e
check "run_attempt mismatch: refused (nonzero)" "true" "$([[ "$RC6" != 0 ]] && echo true || echo false)"
check "run_attempt mismatch: error names the field" "true" "$(grep -q 'run attempt' <<<"$OUT6" && echo true || echo false)"

echo
echo "===================================================================="
echo "RESULT: $PASS passed, $FAIL failed"
echo "===================================================================="
[[ "$FAIL" == 0 ]]
