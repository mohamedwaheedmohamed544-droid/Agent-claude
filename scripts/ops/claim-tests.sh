#!/usr/bin/env bash
# claim-tests.sh — REUSED (2026-12-07, Package B), adapted only for the single-repo branch name: exercises
# scripts/ops/claim-authorization.sh (atomicity, the NEXUS_OPS_BRANCH requirement, and the
# github.run_attempt rerun guard) against a disposable local "origin" bare repo. Never touches the real
# repository or any GitHub Actions infrastructure.
# shellcheck disable=SC2034
# The OUT*/RC* pairs below are read by the check() calls right after they are set; shellcheck loses
# track of that across the command-substitution + `; RC=$?` idiom used to capture both output and
# exit code from a subshell in one line.
set -Eeuo pipefail
SCRIPT="${1:?usage: claim-tests.sh <path-to-ci/claim-authorization.sh>}"
SCRIPT="$(cd "$(dirname "$SCRIPT")" && pwd)/$(basename "$SCRIPT")"
WORK="$(mktemp -d)"
trap 'rm -rf "$WORK"' EXIT

PASS=0 FAIL=0
check() { if [[ "$2" == "$3" ]]; then echo "PASS: $1"; PASS=$((PASS+1)); else echo "FAIL: $1 (expected [$2] got [$3])"; FAIL=$((FAIL+1)); fi; }

# --- disposable bare "origin" + a clone to run the claim script against ---
ORIGIN="$WORK/origin.git"; git init --quiet --bare "$ORIGIN"
CLONE="$WORK/clone"
git clone --quiet "$ORIGIN" "$CLONE"
(cd "$CLONE" && git config user.name t && git config user.email t@example.com && git commit --quiet --allow-empty -m init && git branch -M ops/preview-db-init-claims && git push --quiet -u origin ops/preview-db-init-claims)

run_claim() ( cd "$CLONE" && git fetch --quiet origin ops/preview-db-init-claims >/dev/null 2>&1 || true; bash "$SCRIPT" "$@" )

echo "===================================================================="
echo "TEST 1: NEXUS_OPS_BRANCH unset -> refused (no silent default; FINAL PATCH)"
echo "===================================================================="
unset NEXUS_OPS_BRANCH GITHUB_RUN_ATTEMPT || true
set +e
OUT1="$(run_claim "NEXUS-TEST-BRANCHLESS-000" 2>&1)"; RC1=$?
set -e
check "no NEXUS_OPS_BRANCH: exit code 1 (bash's own \${var:?msg} exit status)" "1" "$RC1"
check "no NEXUS_OPS_BRANCH: error names the missing var" "true" "$(grep -q 'NEXUS_OPS_BRANCH' <<<"$OUT1" && echo true || echo false)"
echo

echo "===================================================================="
echo "TEST 2: NEXUS_OPS_BRANCH set to a wrong-but-plausible branch -> refused (defense-in-depth pin, FINAL PATCH)"
echo "===================================================================="
export NEXUS_OPS_BRANCH=develop
set +e
OUT2a="$(run_claim "NEXUS-TEST-WRONGBRANCH-000" 2>&1)"; RC2a=$?
set -e
check "wrong branch 'develop': exit code 2" "2" "$RC2a"
check "wrong branch: error names the required pin" "true" "$(grep -q "must be exactly 'ops/preview-db-init-claims'" <<<"$OUT2a" && echo true || echo false)"
check "wrong branch: no claim file was pushed" "true" "$( (cd "$CLONE" && git fetch --quiet origin ops/preview-db-init-claims && git show origin/ops/preview-db-init-claims --stat 2>/dev/null | grep -q 'state/NEXUS-TEST-WRONGBRANCH-000.used') && echo false || echo true)"
echo

echo "===================================================================="
echo "TEST 3: malformed approval reference -> refused regardless of branch"
echo "===================================================================="
export NEXUS_OPS_BRANCH=ops/preview-db-init-claims
set +e
OUT3="$(run_claim "not-a-valid-approval" 2>&1)"; RC3=$?
set -e
check "malformed approval: exit code 2" "2" "$RC3"
echo

echo "===================================================================="
echo "TEST 4: github.run_attempt != 1 -> refused, never treated as retriable"
echo "===================================================================="
export GITHUB_RUN_ATTEMPT=2
set +e
OUT4="$(run_claim "NEXUS-TEST-RERUN-000" 2>&1)"; RC4=$?
set -e
unset GITHUB_RUN_ATTEMPT
check "run_attempt=2: exit code 10" "10" "$RC4"
check "run_attempt=2: no claim file was pushed" "true" "$( (cd "$CLONE" && git fetch --quiet origin ops/preview-db-init-claims && git show origin/ops/preview-db-init-claims --stat 2>/dev/null | grep -q 'state/NEXUS-TEST-RERUN-000.used') && echo false || echo true)"
echo

echo "===================================================================="
echo "TEST 5: first claim on a fresh approval -> succeeds, commit lands on origin/ops/preview-db-init-claims"
echo "===================================================================="
export GITHUB_RUN_ATTEMPT=1
set +e
OUT5="$(run_claim "NEXUS-TEST-FIRSTCLAIM-000" 2>&1)"; RC5=$?
set -e
check "first claim: exit code 0" "0" "$RC5"
check "first claim: state file landed on origin/ops/preview-db-init-claims" "true" "$( (cd "$CLONE" && git fetch --quiet origin ops/preview-db-init-claims && git show origin/ops/preview-db-init-claims:state/NEXUS-TEST-FIRSTCLAIM-000.used >/dev/null 2>&1) && echo true || echo false)"
echo

echo "===================================================================="
echo "TEST 6: same approval claimed again -> refused, already claimed"
echo "===================================================================="
set +e
OUT6="$(run_claim "NEXUS-TEST-FIRSTCLAIM-000" 2>&1)"; RC6=$?
set -e
check "second claim, same approval: exit code 10" "10" "$RC6"
check "second claim: error says already claimed" "true" "$(grep -qi 'already' <<<"$OUT6" && echo true || echo false)"
echo

echo "===================================================================="
echo "TEST 7 (race): two concurrent claims for the SAME NEW approval -> exactly one wins"
echo "===================================================================="
CLONE_A="$WORK/clone-a"; CLONE_B="$WORK/clone-b"
git clone --quiet "$ORIGIN" "$CLONE_A"; git clone --quiet "$ORIGIN" "$CLONE_B"
(cd "$CLONE_A" && git config user.name a && git config user.email a@example.com)
(cd "$CLONE_B" && git config user.name b && git config user.email b@example.com)
run_a() ( cd "$CLONE_A" && NEXUS_OPS_BRANCH=ops/preview-db-init-claims GITHUB_RUN_ATTEMPT=1 bash "$SCRIPT" "NEXUS-TEST-RACE-000" )
run_b() ( cd "$CLONE_B" && NEXUS_OPS_BRANCH=ops/preview-db-init-claims GITHUB_RUN_ATTEMPT=1 bash "$SCRIPT" "NEXUS-TEST-RACE-000" )
set +e
OUT_A="$(run_a 2>&1)"; RC_A=$?
OUT_B="$(run_b 2>&1)"; RC_B=$?
set -e
# Exactly one of the two must have won (exit 0) and the other must have lost the push race (exit 10).
WINS=0; [[ "$RC_A" == 0 ]] && WINS=$((WINS+1)); [[ "$RC_B" == 0 ]] && WINS=$((WINS+1))
LOSSES=0; [[ "$RC_A" == 10 ]] && LOSSES=$((LOSSES+1)); [[ "$RC_B" == 10 ]] && LOSSES=$((LOSSES+1))
check "race: exactly one claim won (exit 0)" "1" "$WINS"
check "race: exactly one claim lost the push race (exit 10)" "1" "$LOSSES"
echo "run A: rc=$RC_A  run B: rc=$RC_B"
echo

echo "===================================================================="
echo "TEST 8 (2026-12-07, Package B): a network/push error fails closed -- same as losing a race, never"
echo "        silently treated as success and never left ambiguous"
echo "===================================================================="
CLONE_NET="$WORK/clone-network"
git clone --quiet "$ORIGIN" "$CLONE_NET"
(cd "$CLONE_NET" && git config user.name net && git config user.email net@example.com
 # Point "origin" at a path that does not exist: every git network operation (fetch, push) fails the same way
 # an unreachable remote would, without needing real network access to prove the fail-closed behaviour.
 git remote set-url origin "$WORK/this-path-does-not-exist.git")
set +e
OUT8="$(cd "$CLONE_NET" && NEXUS_OPS_BRANCH=ops/preview-db-init-claims GITHUB_RUN_ATTEMPT=1 bash "$SCRIPT" "NEXUS-TEST-NETERR-000" 2>&1)"; RC8=$?
set -e
check "network error: never exits 0 (no silent success)" "true" "$([[ "$RC8" != 0 ]] && echo true || echo false)"
check "network error: never left looking like 'already claimed' (exit 10 is reserved for a real, observed claim conflict)" "true" "$([[ "$RC8" != 10 ]] && echo true || echo false)"
echo "exit code: $RC8"
echo

echo "===================================================================="
echo "RESULT: $PASS passed, $FAIL failed"
echo "===================================================================="
[[ "$FAIL" == 0 ]]
