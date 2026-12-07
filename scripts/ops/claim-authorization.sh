#!/usr/bin/env bash
# claim-authorization.sh — the durable, atomic, one-time claim on a preview-database-initialization approval.
#
# REUSED, not reproduced (2026-12-07, Package B correction): this is the actual script from the originally
# reviewed two-repo GitHub Actions package, word-for-word except for one thing -- REQUIRED_OPS_BRANCH below,
# which named the separate ops repo's branch and now names this single repository's own dedicated claims
# branch instead (there is no separate ops repo in a single-repository architecture; everything else about
# how a claim is recorded and raced for is unchanged).
#
# This replaces an EARLIER, incorrect attempt in this same repository (a git-tag-based "consumption" marker)
# that ChatGPT independently caught and reproduced: pushing a lightweight tag at the exact same commit a
# second time is NOT rejected by git -- it reports "Everything up-to-date" and exits 0, because the tag
# object is byte-identical both times. That gave no real one-time guarantee at all. The mechanism below is
# the one this project had already built, tested (14/14, scripts/ops/claim-tests.sh) and reviewed BEFORE that
# mistake, and should have been reused from the start rather than re-derived.
#
# Runs in its OWN job (the "claim" job), with contents: write on THIS repository's dedicated claims branch and
# NO database credentials at all — it never sees NEXUS_PREVIEW_DATABASE_URL[_UNPOOLED]. Its only purpose is to
# answer, durably and atomically, "has this approval already been used?" and, if not, to mark it used before
# anything else runs.
#
# Why a separate job, and why git-push atomicity instead of a file check (or a tag) alone:
#   - A GitHub Actions job's own checkout is a snapshot taken at job start. Two concurrent dispatches could
#     both check out before either commits a claim, see "no claim file," and both proceed — a classic
#     check-then-act race. This script re-fetches the CURRENT remote tip immediately before writing the
#     claim, and then relies on `git push`'s server-side atomicity: a non-fast-forward push (because a
#     concurrent run's claim commit already landed) FAILS, and this script treats that failure as "someone
#     else claimed it first" — it does not retry, rebase, or force-push. Exactly one claim can ever win a
#     race; the loser aborts cleanly. A COMMIT on a branch, unlike a tag at a fixed object, is exactly the
#     kind of ref update git will reject as non-fast-forward when the remote has moved -- the property the
#     tag-based attempt needed but did not actually have.
#   - Keeping this in its own job (no secrets) means a bug or compromise here can commit a marker file to a
#     branch that holds no credentials — it cannot leak a database connection string even in the worst case.
#   - The approval reference is an explicit, owner-chosen string (validated below), never derived from
#     github.sha: a new commit on `preview` does NOT get a fresh, unclaimed authorization for free. A specific
#     approval, once consumed, stays consumed; a genuinely new owner decision needs a genuinely new reference.
#
# Usage: claim-authorization.sh <approval-reference>
# Exit 0  : claim recorded (first use of this approval) — the caller may proceed to the migration job.
# Exit 10 : already claimed (found on the remote, or lost the atomic push race) — the caller MUST NOT proceed.
# Exit 2  : usage / git error.
set -Eeuo pipefail
shopt -s inherit_errexit

APPROVAL="${1:?usage: claim-authorization.sh <approval-reference>}"
[[ "$APPROVAL" =~ ^NEXUS-[A-Z0-9-]{6,80}$ ]] || { echo "refused: malformed approval reference" >&2; exit 2; }

# CI-02: a workflow rerun (github.run_attempt > 1) must never be treated as a fresh, retriable attempt.
# The workflow YAML also gates this at the job level (belt and suspenders — this script never assumes it is
# the only thing enforcing it).
if [[ -n "${GITHUB_RUN_ATTEMPT:-}" && "${GITHUB_RUN_ATTEMPT}" != "1" ]]; then
  echo "refused: github.run_attempt=${GITHUB_RUN_ATTEMPT} (a rerun); initialization never proceeds on a rerun, successful or not" >&2
  exit 10
fi

CLAIM_FILE="state/${APPROVAL}.used"
# Additional checks (carried over verbatim): no silent default. The dedicated claims branch (single-repo
# architecture: a branch of THIS repository, holding only claim marker files, never main or preview) must be
# named explicitly by the caller. A silent default could let a claim land on the wrong branch if this script
# were ever invoked with a stale/wrong assumption.
: "${NEXUS_OPS_BRANCH:?NEXUS_OPS_BRANCH env var is required (the dedicated claims branch; no default is assumed)}"
BRANCH="$NEXUS_OPS_BRANCH"
# Defense in depth, independent of the workflow's own branch-pin step. This script does not trust that its
# caller validated the branch correctly — it carries its own copy of the same literal pin and refuses outright
# on any mismatch, loudly, rather than silently trusting $NEXUS_OPS_BRANCH. Must be kept equal to
# CLAIMS_BRANCH in .github/workflows/preview-db-init.yml; a mismatch between the two pins is itself a sign one
# of them was edited without the other, and this check is what catches it.
readonly REQUIRED_OPS_BRANCH="ops/preview-db-init-claims"
[[ "$NEXUS_OPS_BRANCH" == "$REQUIRED_OPS_BRANCH" ]] \
  || { echo "refused: NEXUS_OPS_BRANCH must be exactly '$REQUIRED_OPS_BRANCH' (got '$NEXUS_OPS_BRANCH')" >&2; exit 2; }

git config user.name "nexus-ops-claim-bot"
git config user.email "nexus-ops-claim-bot@users.noreply.github.com"

# CI-02: check CURRENT remote state, not just the job's initial checkout — a concurrent run may have
# claimed it after this checkout was taken but before this step runs.
git fetch --quiet origin "$BRANCH"
git checkout --quiet "$BRANCH"
git reset --quiet --hard "origin/$BRANCH"

if [[ -f "$CLAIM_FILE" ]]; then
  echo "refused: $CLAIM_FILE already exists on origin/$BRANCH — this approval was already consumed" >&2
  cat "$CLAIM_FILE" >&2 || true
  exit 10
fi

mkdir -p "$(dirname "$CLAIM_FILE")"
{
  echo "approval: $APPROVAL"
  echo "claimed_at: $(date -u +%Y-%m-%dT%H:%M:%SZ)"
  echo "run_id: ${GITHUB_RUN_ID:-unknown}"
  echo "run_attempt: ${GITHUB_RUN_ATTEMPT:-unknown}"
  echo "actor: ${GITHUB_ACTOR:-unknown}"
  echo "workflow_sha: ${GITHUB_SHA:-unknown}"
} > "$CLAIM_FILE"

git add "$CLAIM_FILE"
git commit --quiet -m "claim: ${APPROVAL} consumed by run ${GITHUB_RUN_ID:-unknown} (attempt ${GITHUB_RUN_ATTEMPT:-unknown})"

# The atomic step: this push can only succeed if origin/$BRANCH has not moved since the reset above. If a
# concurrent run's claim commit landed in between, this is a non-fast-forward push and it FAILS — no retry,
# no rebase, no force. That failure IS the race-loser signal.
if ! git push origin "HEAD:$BRANCH"; then
  echo "refused: the claim commit could not be pushed (origin/$BRANCH moved — a concurrent run almost certainly won the race); not retrying" >&2
  exit 10
fi

echo "claimed: $APPROVAL (commit $(git rev-parse HEAD))"
exit 0
