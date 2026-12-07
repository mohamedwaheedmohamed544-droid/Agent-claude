#!/usr/bin/env bash
# prepare-only-test.sh — executable regression test for B02, corrected per the 2026-12-07 final surgical patch
# (item 1): the PREVIOUS version of this test injected NEXUS_INIT_SOURCE_SHA directly, independently of the
# workflow's own declared environment -- which is exactly why it passed while the real workflow step (which
# never set that var) would have failed outright on real GitHub Actions infrastructure. This version instead
# EXTRACTS the actual "Prepare the disposable worktree and its dependencies" step's `run:` block AND its own
# `env:` block straight from the real workflow file, substitutes ONLY the one GitHub Actions expression that
# block contains (`${{ needs.claim.outputs.pinned_sha }}`, which GitHub itself would substitute before bash
# ever sees the script) with a real, test-supplied SHA, and executes the step's run: block completely
# unmodified otherwise -- so a missing env var in the real workflow step is caught here, not papered over.
set -Eeuo pipefail
WORKFLOW="${1:?usage: prepare-only-test.sh <path-to-.github/workflows/preview-db-init.yml> <path-to-this-repo-checkout>}"
REPO_SRC="${2:?usage: prepare-only-test.sh <path-to-.github/workflows/preview-db-init.yml> <path-to-this-repo-checkout>}"
REPO_SRC="$(cd "$REPO_SRC" && pwd)"
WORK="$(mktemp -d)"
trap 'rm -rf "$WORK"' EXIT

PASS=0 FAIL=0
check() { if [[ "$2" == "$3" ]]; then echo "PASS: $1"; PASS=$((PASS+1)); else echo "FAIL: $1 (expected [$2] got [$3])"; FAIL=$((FAIL+1)); fi; }

echo "===================================================================="
echo "Setting up a disposable local clone of this repository (real db/migrations, needed for"
echo "verify_inventory_at's own content/tree-hash checks to mean anything) -- never the real checkout itself."
echo "===================================================================="
CLONE="$WORK/repo"
git clone --quiet "$REPO_SRC" "$CLONE"
SOURCE_SHA="$(git -C "$CLONE" rev-parse HEAD)"
git -C "$CLONE" rev-parse --verify "origin/preview" >/dev/null 2>&1 \
  || { echo "FAIL: setup: origin/preview does not exist in the disposable clone (is the real repo on that branch?)" >&2; exit 2; }
echo "disposable clone HEAD = $SOURCE_SHA (on origin/preview)"

echo
echo "===================================================================="
echo "Extracting the ACTUAL 'Prepare the disposable worktree and its dependencies' step -- its run: block"
echo "AND its own env: block -- from the real workflow file. The ONLY substitution made is for the single"
echo "GitHub Actions expression that env: block contains; everything else runs exactly as declared."
echo "===================================================================="
python3 -c "
import yaml, json, sys
d = yaml.safe_load(open('$WORKFLOW'))
for s in d['jobs']['init']['steps']:
    if s.get('id') == 'prepare':
        open('$WORK/step.sh', 'w').write(s['run'])
        json.dump(s.get('env') or {}, open('$WORK/step_env.json', 'w'))
        sys.exit(0)
sys.exit('id: prepare step not found')
" || { echo "FAIL: could not extract the prepare step (id: prepare) from $WORKFLOW" >&2; exit 2; }
[[ -s "$WORK/step.sh" ]] || { echo "FAIL: extracted step.sh is empty" >&2; exit 2; }

# Build the real env: this step actually declares, substituting the one GitHub Actions expression a real
# workflow run would substitute -- not adding anything the workflow file does not itself already declare.
declare -a ENV_ASSIGNMENTS=()
while IFS=$'\t' read -r key val; do
  val="${val//\$\{\{ needs.claim.outputs.pinned_sha \}\}/$SOURCE_SHA}"
  ENV_ASSIGNMENTS+=("$key=$val")
done < <(python3 -c "
import json
for k, v in json.load(open('$WORK/step_env.json')).items():
    print(f'{k}\t{v}')
")
echo "step's own declared env, after GitHub-Actions-style substitution: ${ENV_ASSIGNMENTS[*]:-(none declared)}"

echo
echo "===================================================================="
echo "CASE 1 (B02 + item-1 regression): run the ACTUAL step exactly as declared -- its own env:, nothing"
echo "        injected independently by this test. GITHUB_WORKSPACE and RUNNER_TEMP are the only values this"
echo "        harness supplies beyond the step's own declared env, because the real runner supplies those"
echo "        itself and the step's run: block reads them directly (same as every other step in this file)."
echo "===================================================================="
set +e
OUT1="$(env -i PATH="$PATH" HOME="${HOME:-/root}" GITHUB_WORKSPACE="$CLONE" RUNNER_TEMP="$WORK/runnertmp" GITHUB_OUTPUT="$WORK/github_output" \
  "${ENV_ASSIGNMENTS[@]}" bash "$WORK/step.sh" 2>&1)"; RC1=$?
set -e
echo "$OUT1" | tail -15
check "the actual workflow step (its own declared env): succeeds (exit 0)" "0" "$RC1"
check "never fails on NEXUS_INIT_SOURCE_SHA env var is required (item 1's defect)" "true" "$(grep -q 'NEXUS_INIT_SOURCE_SHA env var is required' <<<"$OUT1" && echo false || echo true)"
WORKDIR_OUT="$(grep -m1 '^workdir=' "$WORK/github_output" 2>/dev/null | tail -1 | cut -d= -f2)"
check "step output 'workdir' was written" "true" "$([[ -n "$WORKDIR_OUT" ]] && echo true || echo false)"
check "the worktree was actually built at that path" "true" "$([[ -n "$WORKDIR_OUT" && ( -d "$WORKDIR_OUT/.git" || -f "$WORKDIR_OUT/.git" ) ]] && echo true || echo false)"
check "dependencies were installed into it" "true" "$([[ -n "$WORKDIR_OUT" && -d "$WORKDIR_OUT/node_modules/.bin" ]] && echo true || echo false)"
echo

echo "===================================================================="
echo "CASE 2 (demonstrates WHY case 1 must use the step's own declared env, not an independently injected"
echo "        one): running the SAME extracted step.sh with NOTHING set beyond GITHUB_WORKSPACE/RUNNER_TEMP"
echo "        -- i.e. simulating what this test would have shown BEFORE item 1's workflow fix was applied,"
echo "        when the step declared no env: at all -- correctly fails."
echo "===================================================================="
set +e
OUT2="$(env -i PATH="$PATH" HOME="${HOME:-/root}" GITHUB_WORKSPACE="$CLONE" RUNNER_TEMP="$WORK/runnertmp2" GITHUB_OUTPUT="$WORK/github_output2" \
  bash "$WORK/step.sh" 2>&1)"; RC2=$?
set -e
check "without the step's own declared env: fails (nonzero)" "true" "$([[ "$RC2" != 0 ]] && echo true || echo false)"
check "without it: fails on exactly the missing var item 1 reported" "true" "$(grep -q 'NEXUS_INIT_SOURCE_SHA env var is required' <<<"$OUT2" && echo true || echo false)"

echo
echo "===================================================================="
echo "CASE 3 (sanity, unrelated to item 1): the normal (non-prepare-only) path still correctly requires"
echo "        NEXUS_INIT_APPROVAL -- confirms this patch did not touch that B02 fix."
echo "===================================================================="
set +e
OUT3="$(NEXUS_INIT_SOURCE_SHA="$SOURCE_SHA" bash "$REPO_SRC/scripts/ops/nexus-dev-db-init.sh" --repo "$CLONE" --approval "NEXUS-TEST-000000" --isolation-approval "NEXUS-TEST-ISO-000" --out "$WORK/out" 2>&1)"; RC3=$?
set -e
check "normal path without NEXUS_INIT_APPROVAL env var: still refused" "true" "$([[ "$RC3" != 0 ]] && echo true || echo false)"
check "normal path: error still names NEXUS_INIT_APPROVAL" "true" "$(grep -q 'NEXUS_INIT_APPROVAL env var is required' <<<"$OUT3" && echo true || echo false)"

echo
echo "===================================================================="
echo "RESULT: $PASS passed, $FAIL failed"
echo "===================================================================="
[[ "$FAIL" == 0 ]]
