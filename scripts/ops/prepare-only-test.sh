#!/usr/bin/env bash
# prepare-only-test.sh — executable regression test for B02 (2026-12-07 integration review): proves
# `--prepare-only` succeeds with NO database credential and NO approval/isolation-approval metadata in its
# environment -- exactly the shape of the workflow's own "Prepare the disposable worktree and its dependencies"
# step. Before the fix, this failed outright at the top-of-file NEXUS_INIT_APPROVAL check; this test would have
# caught that, reproducibly, without needing GitHub Actions itself.
#
# Uses a real local clone of THIS repository (its actual db/migrations, matching the script's own embedded
# inventory and tree-hash pins) rather than a synthetic fake repo, because verify_inventory_at() checks those
# pins against real file content -- a fake repo with placeholder migrations would fail for an unrelated reason
# and prove nothing about B02 specifically.
set -Eeuo pipefail
SCRIPT="${1:?usage: prepare-only-test.sh <path-to-scripts/ops/nexus-dev-db-init.sh> <path-to-this-repo-checkout>}"
REPO_SRC="${2:?usage: prepare-only-test.sh <path-to-scripts/ops/nexus-dev-db-init.sh> <path-to-this-repo-checkout>}"
SCRIPT="$(cd "$(dirname "$SCRIPT")" && pwd)/$(basename "$SCRIPT")"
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
echo "CASE 1 (B02 regression): --prepare-only with NEITHER NEXUS_INIT_APPROVAL NOR"
echo "        NEXUS_INIT_ISOLATION_APPROVAL set, and NO database credential -- exactly the workflow's"
echo "        'Prepare the disposable worktree and its dependencies' step's own environment shape."
echo "===================================================================="
WORKDIR="$WORK/prepared-worktree"
set +e
unset NEXUS_INIT_APPROVAL NEXUS_INIT_ISOLATION_APPROVAL NEXUS_PREVIEW_DATABASE_URL NEXUS_PREVIEW_DATABASE_URL_UNPOOLED || true
OUT1="$(NEXUS_INIT_SOURCE_SHA="$SOURCE_SHA" timeout 180 bash "$SCRIPT" --prepare-only --repo "$CLONE" --workdir "$WORKDIR" 2>&1)"; RC1=$?
set -e
echo "$OUT1" | tail -15
check "prepare-only (no approval/isolation/credential vars): succeeds (exit 0)" "0" "$RC1"
check "prepare-only: never fails on NEXUS_INIT_APPROVAL (the B02 defect)" "true" "$(grep -q 'NEXUS_INIT_APPROVAL env var is required' <<<"$OUT1" && echo false || echo true)"
check "prepare-only: worktree was actually built" "true" "$([[ -d "$WORKDIR/.git" || -f "$WORKDIR/.git" ]] && echo true || echo false)"
check "prepare-only: dependencies were installed into it" "true" "$([[ -d "$WORKDIR/node_modules/.bin" ]] && echo true || echo false)"
echo

echo "===================================================================="
echo "CASE 2 (sanity, unrelated to B02): the normal (non-prepare-only) path STILL correctly requires"
echo "        NEXUS_INIT_APPROVAL -- the fix only removed the requirement for --prepare-only, not everywhere."
echo "===================================================================="
set +e
OUT2="$(NEXUS_INIT_SOURCE_SHA="$SOURCE_SHA" bash "$SCRIPT" --repo "$CLONE" --approval "NEXUS-TEST-000000" --isolation-approval "NEXUS-TEST-ISO-000" --out "$WORK/out" 2>&1)"; RC2=$?
set -e
check "normal path without NEXUS_INIT_APPROVAL env var: still refused" "true" "$([[ "$RC2" != 0 ]] && echo true || echo false)"
check "normal path: error still names NEXUS_INIT_APPROVAL" "true" "$(grep -q 'NEXUS_INIT_APPROVAL env var is required' <<<"$OUT2" && echo true || echo false)"

echo
echo "===================================================================="
echo "RESULT: $PASS passed, $FAIL failed"
echo "===================================================================="
[[ "$FAIL" == 0 ]]
