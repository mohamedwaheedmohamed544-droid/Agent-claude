#!/usr/bin/env bash
# claim-tests.sh — REUSED (2026-12-07, Package B), adapted for the single-repo branch name AND for the
# 3-argument contract (<approval> <expected-commit-sha> <expected-migration-inventory-sha256>) that
# claim-authorization.sh now requires: exercises atomicity, the NEXUS_OPS_BRANCH requirement, the
# github.run_attempt rerun guard, and the new exact-SHA/inventory binding, against a disposable local
# "origin" bare repo. Never touches the real repository or any GitHub Actions infrastructure.
#
# 2026-12-07 correction (item 2): Test 7 previously ran run_a to COMPLETION, captured its result, and only
# then started run_b — a sequential call presented as a concurrency test, not a real race. It is rewritten
# below to launch both as independent background OS processes that each block on a shared barrier file
# until BOTH have been spawned, so neither can finish before the other has even started: the kernel, not
# the test script, decides which one's `git push` lands first. git's own non-fast-forward rejection is what
# is actually being proven, under genuine overlap.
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

# Synthetic, fixed, 40-hex-char SHA and 64-hex-char sha256 values -- never real commits or real migration
# inventories, just well-formed enough to pass the script's own format validation so tests can target the
# behaviour they're actually checking (branch, rerun-guard, atomicity, SHA-binding) one variable at a time.
GOOD_SHA="aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"
OTHER_SHA="bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb"
GOOD_INVENTORY="$(printf 'nexus-test-migration-inventory' | sha256sum | cut -d' ' -f1)"

# --- disposable bare "origin" + a clone to run the claim script against ---
ORIGIN="$WORK/origin.git"; git init --quiet --bare "$ORIGIN"
CLONE="$WORK/clone"
git clone --quiet "$ORIGIN" "$CLONE"
(cd "$CLONE" && git config user.name t && git config user.email t@example.com && git commit --quiet --allow-empty -m init && git branch -M ops/preview-db-init-claims && git push --quiet -u origin ops/preview-db-init-claims)

run_claim() ( cd "$CLONE" && git fetch --quiet origin ops/preview-db-init-claims >/dev/null 2>&1 || true; bash "$SCRIPT" "$@" )

echo "===================================================================="
echo "TEST 1: NEXUS_OPS_BRANCH unset -> refused (no silent default; FINAL PATCH)"
echo "===================================================================="
unset NEXUS_OPS_BRANCH GITHUB_RUN_ATTEMPT GITHUB_SHA || true
set +e
OUT1="$(run_claim "NEXUS-TEST-BRANCHLESS-000" "$GOOD_SHA" "$GOOD_INVENTORY" 2>&1)"; RC1=$?
set -e
check "no NEXUS_OPS_BRANCH: exit code 1 (bash's own \${var:?msg} exit status)" "1" "$RC1"
check "no NEXUS_OPS_BRANCH: error names the missing var" "true" "$(grep -q 'NEXUS_OPS_BRANCH' <<<"$OUT1" && echo true || echo false)"
echo

echo "===================================================================="
echo "TEST 2: NEXUS_OPS_BRANCH set to a wrong-but-plausible branch -> refused (defense-in-depth pin, FINAL PATCH)"
echo "===================================================================="
export NEXUS_OPS_BRANCH=develop
set +e
OUT2a="$(run_claim "NEXUS-TEST-WRONGBRANCH-000" "$GOOD_SHA" "$GOOD_INVENTORY" 2>&1)"; RC2a=$?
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
OUT3="$(run_claim "not-a-valid-approval" "$GOOD_SHA" "$GOOD_INVENTORY" 2>&1)"; RC3=$?
set -e
check "malformed approval: exit code 2" "2" "$RC3"
echo

echo "===================================================================="
echo "TEST 3b: malformed expected-commit-sha (not 40 hex chars) -> refused"
echo "===================================================================="
set +e
OUT3b="$(run_claim "NEXUS-TEST-BADSHA-000" "not-a-sha" "$GOOD_INVENTORY" 2>&1)"; RC3b=$?
set -e
check "malformed sha: exit code 2" "2" "$RC3b"
check "malformed sha: error names the problem" "true" "$(grep -q 'expected-commit-sha must be' <<<"$OUT3b" && echo true || echo false)"
echo

echo "===================================================================="
echo "TEST 3c: malformed expected-migration-inventory-sha256 (not 64 hex chars) -> refused"
echo "===================================================================="
set +e
OUT3c="$(run_claim "NEXUS-TEST-BADINV-000" "$GOOD_SHA" "not-a-sha256" 2>&1)"; RC3c=$?
set -e
check "malformed inventory hash: exit code 2" "2" "$RC3c"
check "malformed inventory hash: error names the problem" "true" "$(grep -q 'expected-migration-inventory-sha256 must be' <<<"$OUT3c" && echo true || echo false)"
echo

echo "===================================================================="
echo "TEST 3d (item 3/10): this run's own commit does not equal the approved commit -> refused BEFORE"
echo "        touching the claims branch at all (an unrelated/unreviewed push must never consume it)"
echo "===================================================================="
export GITHUB_SHA="$OTHER_SHA"
set +e
OUT3d="$(run_claim "NEXUS-TEST-SHAMISMATCH-000" "$GOOD_SHA" "$GOOD_INVENTORY" 2>&1)"; RC3d=$?
set -e
unset GITHUB_SHA
check "sha mismatch: exit code 2" "2" "$RC3d"
check "sha mismatch: error says not the reviewed push" "true" "$(grep -q 'does not match the approved commit' <<<"$OUT3d" && echo true || echo false)"
check "sha mismatch: no claim file was pushed" "true" "$( (cd "$CLONE" && git fetch --quiet origin ops/preview-db-init-claims && git show origin/ops/preview-db-init-claims --stat 2>/dev/null | grep -q 'state/NEXUS-TEST-SHAMISMATCH-000.used') && echo false || echo true)"
echo

echo "===================================================================="
echo "TEST 4: github.run_attempt != 1 -> refused, never treated as retriable"
echo "===================================================================="
export GITHUB_RUN_ATTEMPT=2
set +e
OUT4="$(run_claim "NEXUS-TEST-RERUN-000" "$GOOD_SHA" "$GOOD_INVENTORY" 2>&1)"; RC4=$?
set -e
unset GITHUB_RUN_ATTEMPT
check "run_attempt=2: exit code 10" "10" "$RC4"
check "run_attempt=2: no claim file was pushed" "true" "$( (cd "$CLONE" && git fetch --quiet origin ops/preview-db-init-claims && git show origin/ops/preview-db-init-claims --stat 2>/dev/null | grep -q 'state/NEXUS-TEST-RERUN-000.used') && echo false || echo true)"
echo

echo "===================================================================="
echo "TEST 5: first claim on a fresh approval -> succeeds, commit lands on origin/ops/preview-db-init-claims,"
echo "        and durably records the approved SHA + migration inventory it was bound to (item 3)"
echo "===================================================================="
export GITHUB_RUN_ATTEMPT=1
set +e
OUT5="$(run_claim "NEXUS-TEST-FIRSTCLAIM-000" "$GOOD_SHA" "$GOOD_INVENTORY" 2>&1)"; RC5=$?
set -e
check "first claim: exit code 0" "0" "$RC5"
check "first claim: state file landed on origin/ops/preview-db-init-claims" "true" "$( (cd "$CLONE" && git fetch --quiet origin ops/preview-db-init-claims && git show origin/ops/preview-db-init-claims:state/NEXUS-TEST-FIRSTCLAIM-000.used >/dev/null 2>&1) && echo true || echo false)"
check "first claim: claim file records the approved sha" "true" "$( (cd "$CLONE" && git show origin/ops/preview-db-init-claims:state/NEXUS-TEST-FIRSTCLAIM-000.used 2>/dev/null | grep -q "approved_sha: $GOOD_SHA") && echo true || echo false)"
check "first claim: claim file records the approved migration inventory hash" "true" "$( (cd "$CLONE" && git show origin/ops/preview-db-init-claims:state/NEXUS-TEST-FIRSTCLAIM-000.used 2>/dev/null | grep -q "approved_migration_inventory_sha256: $GOOD_INVENTORY") && echo true || echo false)"
check "first claim: claim file records a 32-hex-char random nonce" "true" "$( (cd "$CLONE" && git show origin/ops/preview-db-init-claims:state/NEXUS-TEST-FIRSTCLAIM-000.used 2>/dev/null | grep -qE 'nonce: [0-9a-f]{32}$') && echo true || echo false)"
echo

echo "===================================================================="
echo "TEST 5b (regression for the nonce fix): two DIFFERENT approvals claimed back to back, with every other"
echo "        field held identical (same unset GITHUB_RUN_ID, same approved sha/inventory) -> their claim"
echo "        files must NOT carry the same nonce. Before the fix, nothing in the claim content varied unless"
echo "        GITHUB_RUN_ID or the wall-clock second did -- this is the direct, non-probabilistic proof that"
echo "        is no longer true."
echo "===================================================================="
set +e
OUT5b1="$(run_claim "NEXUS-TEST-NONCE-A-000" "$GOOD_SHA" "$GOOD_INVENTORY" 2>&1)"; RC5b1=$?
OUT5b2="$(run_claim "NEXUS-TEST-NONCE-B-000" "$GOOD_SHA" "$GOOD_INVENTORY" 2>&1)"; RC5b2=$?
set -e
check "nonce regression: both claims succeeded" "0 0" "$RC5b1 $RC5b2"
NONCE_A="$(cd "$CLONE" && git fetch --quiet origin ops/preview-db-init-claims && git show origin/ops/preview-db-init-claims:state/NEXUS-TEST-NONCE-A-000.used 2>/dev/null | grep '^nonce: ' | cut -d' ' -f2)"
NONCE_B="$(cd "$CLONE" && git show origin/ops/preview-db-init-claims:state/NEXUS-TEST-NONCE-B-000.used 2>/dev/null | grep '^nonce: ' | cut -d' ' -f2)"
check "nonce regression: both nonces are present and well-formed" "true true" "$([[ "$NONCE_A" =~ ^[0-9a-f]{32}$ ]] && echo true || echo false) $([[ "$NONCE_B" =~ ^[0-9a-f]{32}$ ]] && echo true || echo false)"
check "nonce regression: the two nonces differ" "true" "$([[ "$NONCE_A" != "$NONCE_B" ]] && echo true || echo false)"
echo

echo "===================================================================="
echo "TEST 6: same approval claimed again -> refused, already claimed"
echo "===================================================================="
set +e
OUT6="$(run_claim "NEXUS-TEST-FIRSTCLAIM-000" "$GOOD_SHA" "$GOOD_INVENTORY" 2>&1)"; RC6=$?
set -e
check "second claim, same approval: exit code 10" "10" "$RC6"
check "second claim: error says already claimed" "true" "$(grep -qi 'already' <<<"$OUT6" && echo true || echo false)"
echo

echo "===================================================================="
echo "TEST 7 (race, item 2 — GENUINE overlap, not sequential calls presented as concurrent):"
echo "        two independent OS processes claim the SAME NEW approval, both gated on a shared barrier"
echo "        file so neither can start its real work until both have already been spawned -> exactly"
echo "        one wins; the kernel decides, not this test script's call ordering"
echo "===================================================================="
CLONE_A="$WORK/clone-a"; CLONE_B="$WORK/clone-b"
git clone --quiet "$ORIGIN" "$CLONE_A"; git clone --quiet "$ORIGIN" "$CLONE_B"
(cd "$CLONE_A" && git config user.name a && git config user.email a@example.com)
(cd "$CLONE_B" && git config user.name b && git config user.email b@example.com)
BARRIER="$WORK/race-go"
run_a_gated() (
  while [[ ! -e "$BARRIER" ]]; do sleep 0.01; done
  cd "$CLONE_A" && NEXUS_OPS_BRANCH=ops/preview-db-init-claims GITHUB_RUN_ATTEMPT=1 \
    bash "$SCRIPT" "NEXUS-TEST-RACE-000" "$GOOD_SHA" "$GOOD_INVENTORY"
)
run_b_gated() (
  while [[ ! -e "$BARRIER" ]]; do sleep 0.01; done
  cd "$CLONE_B" && NEXUS_OPS_BRANCH=ops/preview-db-init-claims GITHUB_RUN_ATTEMPT=1 \
    bash "$SCRIPT" "NEXUS-TEST-RACE-000" "$GOOD_SHA" "$GOOD_INVENTORY"
)
set +e
# Spawn BOTH as background OS processes first -- at this point neither has done any real work, both are
# parked in their `while [[ ! -e "$BARRIER" ]]` poll loop. Only once both PIDs exist do we drop the barrier
# file, releasing them at (as close as the OS scheduler allows to) the same instant. This is the actual fix
# for item 2: the previous version ran run_a to completion, in this same shell, before run_b's process even
# existed -- that was never a race at all, just two sequential calls.
run_a_gated >"$WORK/out_a" 2>&1 &
PID_A=$!
run_b_gated >"$WORK/out_b" 2>&1 &
PID_B=$!
# Give both subshells time to actually reach the poll loop before releasing them (they still have to fork,
# exec bash, and enter the loop -- this sleep is for THAT startup, not to space the two runs apart).
sleep 0.2
touch "$BARRIER"
wait "$PID_A"; RC_A=$?
wait "$PID_B"; RC_B=$?
set -e
OUT_A="$(cat "$WORK/out_a")"
OUT_B="$(cat "$WORK/out_b")"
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
OUT8="$(cd "$CLONE_NET" && NEXUS_OPS_BRANCH=ops/preview-db-init-claims GITHUB_RUN_ATTEMPT=1 bash "$SCRIPT" "NEXUS-TEST-NETERR-000" "$GOOD_SHA" "$GOOD_INVENTORY" 2>&1)"; RC8=$?
set -e
check "network error: never exits 0 (no silent success)" "true" "$([[ "$RC8" != 0 ]] && echo true || echo false)"
check "network error: never left looking like 'already claimed' (exit 10 is reserved for a real, observed claim conflict)" "true" "$([[ "$RC8" != 10 ]] && echo true || echo false)"
echo "exit code: $RC8"
echo

echo "===================================================================="
echo "RESULT: $PASS passed, $FAIL failed"
echo "===================================================================="
[[ "$FAIL" == 0 ]]
