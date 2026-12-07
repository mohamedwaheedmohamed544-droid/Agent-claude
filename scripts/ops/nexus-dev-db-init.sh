#!/usr/bin/env bash
case "$(head -c 65536 "$0")" in *$'\r'*) echo "refused: this script has Windows (CRLF) line endings; re-save it with LF" >&2; exit 2;; esac #
# nexus-dev-db-init.sh (CI variant, v1.1.0-ci1): ONE controlled initialization of the Nexus AI development
# database, run on a GitHub-hosted Actions runner (ops repo "migrate" job) instead of the owner's WSL machine.
#
#   Approval   NEXUS-DEV-DB-INIT-20261205-01  (exact match required; see CI-01)
#   Source     commit 81bd8a73f7d26739c05bbe0e0736df08fa5a057b (46 migrations through 044_shadow_pricing.sql)
#   Target     database nexus_development, role nexus_preview_runner,
#              fingerprint 93d729f9a72e3359814889714b5d04b8013a4718588525f7814962510a82c4fe
#              (the Neon project ID, branch ID and pinned Preview URL are NOT hardcoded here — see CI-05 below
#              and §4 of NEXUS_GITHUB_ACTIONS_EXECUTION_PACKAGE/README.md. They arrive as env vars from GitHub
#              Environment secrets and are redacted from every report this script writes, because this script
#              is committed to a repository that may be PUBLIC: reports are uploaded as workflow artifacts,
#              which are visible to anyone who can view a public repository until they expire.)
#
# Differences from the local (WSL) v1.1.0 script — everything else is byte-for-byte the same stage-by-stage
# logic (worktree, 46-checksum inventory, guard, runner, verifier, maintenance isolation, cleanup trap):
#   - No Vercel CLI anywhere (no link/login/whoami/env-ls/env-pull/logout). The two dedicated credentials
#     arrive directly as NEXUS_PREVIEW_DATABASE_URL[_UNPOOLED] in the process environment (GitHub Environment
#     secrets, gated by a required-reviewer approval at the job level). They are read in stage 3, written to
#     0600 credential files, immediately unset from this shell's own environment, and registered with the
#     runner's live-log masker (::add-mask::), so nothing but the explicitly-wrapped db_env/psqlq/clean_env
#     calls ever sees them deliberately — but that is about THIS process not leaking them onward; it says
#     nothing about which process they were ever handed to in the first place.
#   - FINAL PATCH / credential inheritance: dependency installation (`npm ci`, and any lifecycle script it
#     runs) never happens in this process when it is invoked the way the workflow invokes it (with
#     --workdir). GitHub Actions gives a job step's `env:` block — and anything in it, both secrets here —
#     to that step's ENTIRE process environment from the moment the step starts, not progressively as the
#     script "reaches" some internal stage; an earlier revision of this script ran `npm ci` at an internal
#     "stage 2b", reasoning that this was "before" stage 3's explicit read of the credential, and that
#     reasoning was wrong — the credential was already present in the process the whole time, stage 2b
#     included, regardless of which line the script happens to read it on. The only thing that actually
#     keeps a credential out of a process is never putting it in that process's `env:` in the first place.
#     So the workflow now runs dependency installation in a separate "Install dependencies" STEP, whose own
#     `env:` never names either database secret, calling this same script with --prepare-only --workdir
#     <path> (self-refuses if either credential IS present, as a backstop); the later "Run the adapted
#     script" step — the one whose env: does carry the secrets — is handed that already-built worktree via
#     --workdir and only re-verifies it (see verify_inventory_at() and stage "2-source-and-inventory" below),
#     never running npm ci or any lifecycle script itself. With no --workdir (local/rehearsal use only; the
#     real CI run always passes it), npm ci still runs inline, same as before — safe there only because that
#     fallback path is never given a database credential either.
#   - The "MIGRATE_ALLOW_NON_PRODUCTION must be absent in Vercel" check (before and after) cannot be executed
#     from here (no Vercel token is used, by design) and is instead a required operator attestation
#     (--attest-vercel-optin-absent), recorded as such in the report, never asserted as executed.
#   - NEON_PROJECT, NEON_BRANCH, PREVIEW_URL are required env vars, not literals, and are added to sanitize()'s
#     dynamic redaction set alongside the database password.
#   - The one-time-use guarantee is NOT this script's local marker alone (meaningless on an ephemeral runner):
#     the authoritative, durable claim is a separate commit to the ops repo, made by a separate job
#     (ci/claim-authorization.sh) that runs before this script and never receives database credentials. See
#     CI-02 in the design package. The local $HOME marker below is kept only as a harmless defense-in-depth
#     no-op (a fresh runner never has one).
#   - Forced-termination recovery: see RECOVERY.md in this package.
#
# Usage:
#   bash nexus-dev-db-init.sh --repo <checkout> --approval NEXUS-DEV-DB-INIT-20261205-01 \
#        --isolation-approval <owner reference> --attest-preview-protection --attest-history-retention \
#        --attest-vercel-optin-absent [--workdir <path>]
#   --preflight-only: read-only stages 1-6; nothing is written, the approval is NOT consumed, no isolation
#   approval or vercel-optin attestation needed (those are relevant only to a real write, not a read-only check).
#   --workdir <path>: use an already-prepared worktree (from a prior --prepare-only call) instead of creating
#   one and running npm ci inline. The real workflow always passes this, from a separate, secret-free step.
#   --prepare-only --repo <checkout> --workdir <path>: ONLY builds the worktree and runs npm ci in it; exits
#   0/2 and does nothing else. REFUSES to run if either database credential is present in its own environment.
#   Takes none of the other flags above (no approval, no attestations — this does nothing database-related).
# Required env vars for a normal (non --prepare-only) run (never pass these as CLI arguments):
#   NEXUS_PREVIEW_DATABASE_URL, NEXUS_PREVIEW_DATABASE_URL_UNPOOLED, NEON_PROJECT, NEON_BRANCH, PREVIEW_URL.
#   --prepare-only must be run with NEITHER of the two NEXUS_PREVIEW_DATABASE_URL* vars set; it does not use
#   NEON_PROJECT/NEON_BRANCH/PREVIEW_URL either.

set -Eeuo pipefail
shopt -s inherit_errexit
umask 077
export LC_ALL=C

# ---------------------------------------------------------------------------------------------------------------
# CI-05: disable shell tracing and refuse to run if the calling environment already enabled it (xtrace would
# print every expanded command, including ones that briefly hold a credential variable, to the public job log).
# Also refuse a GitHub Actions step-debug run, which raises the runner's own logging verbosity beyond what this
# script's own redaction can control.
# ---------------------------------------------------------------------------------------------------------------
set +x
case "$-" in *x*) echo "refused: shell tracing (set -x) is enabled; it can print secrets to the job log" >&2; exit 2 ;; esac
[[ "${ACTIONS_STEP_DEBUG:-}" != "true" && "${RUNNER_DEBUG:-}" != "1" ]] || { echo "refused: step/runner debug logging is enabled; disable it before an execute run (it can print masked-secret source lines)" >&2; exit 2; }

# ---------------------------------------------------------------------------------------------------------------
# Authorized constants. Any change to this block invalidates the authorization.
#
# 2026-12-07, Package B, single-repo adaptation (item 5 — reuse the complete original script, adapt only what
# architecture requires): in the original two-repo design, a NEW commit of this script (with its own updated
# SOURCE_SHA/APPROVAL/ISOLATION_APPROVAL_REQUIRED) WAS the approval event for a specific app-repo commit. That
# does not translate to a single repo containing both this script and the code it migrates: this script's own
# SHA-256 would have to be known before it is computed. APPROVAL, ISOLATION_APPROVAL_REQUIRED and SOURCE_SHA are
# therefore now REQUIRED ENV VARS (same validated-env-var pattern CI-05 already used below for the Neon/Preview
# identifiers), supplied by the workflow from the SAME repository variables / claim output that
# scripts/ops/claim-authorization.sh and the workflow's own re-assertion step already check — never a second,
# independent source of truth for "which commit and which approval". SOURCE_BRANCH is this single repo's actual
# branch (a public, non-secret fact, unlike the Neon/Preview identifiers), not a secret requiring CI-05 treatment.
# Everything else below is UNCHANGED from the original package, including the embedded 46-file migration
# checksum inventory further down — independently re-verified in this round against this repo's actual
# db/migrations (byte-identical; see evidence) and against `git rev-parse HEAD:db/migrations` (matches
# MIGRATIONS_TREE exactly). TARGET_FINGERPRINT, EXPECTED_SCHEMA, EXPECTED_SEEDED, EXPECTED_PUBLIC_TABLES,
# NEON_PROJECT_PIN and NEON_BRANCH_PIN are carried over from the original package UNVERIFIED by this round
# (they require a live connection to the actual target database/Neon project to recompute, which this round's
# "no live SQL" restriction rules out) — flagged in BLOCKERS.md; the owner must reconfirm them against the
# real target before the first real execution, not assume they are still correct. PREVIEW_URL_PIN is a
# DIFFERENT, more specific case (B04): it is not merely unverified, it is KNOWN to identify the historical
# cop-integration deployment's Preview URL, which almost certainly differs from the current `preview` branch's
# actual Preview URL — see its own inline comment below for the explicit, blocking re-pin this requires.
# CI-05: Neon project/branch IDs and the pinned Preview URL are deliberately NOT literals here (this file is
# committed to a repository that may be public). They are required, validated env vars instead — see the
# "confidential infrastructure identifiers" block further down, right after this one.
#
# 2026-12-07, B02 correction: NEXUS_INIT_SOURCE_SHA is required UNCONDITIONALLY here, including for
# --prepare-only, because --prepare-only's own code path (further down) builds the disposable worktree AT
# this exact commit -- it genuinely needs it. NEXUS_INIT_APPROVAL and NEXUS_INIT_ISOLATION_APPROVAL do NOT
# belong here: --prepare-only never references either (grep confirms every use of $APPROVAL/
# $ISOLATION_APPROVAL_REQUIRED is in the normal-run stages, after --prepare-only's own early exit), and the
# "Prepare the disposable worktree and its dependencies" workflow step that invokes --prepare-only is exactly
# as secret-free/metadata-free as the existing NEON_PROJECT/NEON_BRANCH/PREVIEW_URL step already correctly is
# -- requiring them here made --prepare-only fail outright (confirmed: it failed at this exact line before
# this fix). Moved below, into the SAME `if ((!PREPARE_ONLY))` guard NEON_PROJECT/NEON_BRANCH/PREVIEW_URL
# already use, right after arg parsing where $PREPARE_ONLY is actually known (it cannot be checked here --
# arg parsing has not run yet at this point in the file).
# ---------------------------------------------------------------------------------------------------------------
: "${NEXUS_INIT_SOURCE_SHA:?NEXUS_INIT_SOURCE_SHA env var is required (the exact commit the workflow already re-asserted against the claim)}"
[[ "$NEXUS_INIT_SOURCE_SHA" =~ ^[0-9a-f]{40}$ ]] || { echo "refused: NEXUS_INIT_SOURCE_SHA must be a full 40-character commit SHA" >&2; exit 2; }
readonly SOURCE_SHA="$NEXUS_INIT_SOURCE_SHA"
readonly SOURCE_BRANCH="preview"
readonly MIGRATIONS_TREE="f44a12df5ab6143120fd033aaf19e76624b00be5"
readonly INVENTORY_SHA256="f357e8a400becfaa1a800dc9170f0813a4b95cb50e0dfb1aa4555fb063848a72"
readonly MIGRATION_COUNT=46
readonly MIGRATION_LAST="044_shadow_pricing.sql"
readonly TARGET_FINGERPRINT="93d729f9a72e3359814889714b5d04b8013a4718588525f7814962510a82c4fe"   # UNVERIFIED this round -- see note above
readonly TARGET_DATABASE="nexus_development"
readonly TARGET_ROLE="nexus_preview_runner"
readonly TARGET_PG_MAJOR=18
readonly HISTORY_RETENTION_HOURS=6
readonly EXPECTED_PUBLIC_TABLES=101   # UNVERIFIED this round -- see note above
readonly EXPECTED_SCHEMA="1828|49c2848d09c430a3f39a45e2e9cd73ea|col=1072 con=485 ext=3 fn=6 idx=252 trg=10"   # UNVERIFIED this round
readonly EXPECTED_SEEDED="billing_settings=1 fx_rates=1 platform_ai_policy=1 platform_skill_settings=1 rate_card_items=14 rate_cards=4 schema_migrations=46 skill_domains=30"   # UNVERIFIED this round
readonly PSQL_SSLROOTCERT="system"      # libpq >= 16: verify against the operating system's trust store
readonly QUIET_SAMPLES=6                # quiescence check: samples x interval, no other session allowed
readonly QUIET_INTERVAL=5
readonly -a NODE_CA_ENV=()              # always empty for the real run (Node verifies against its bundled CAs)
# ---------------------------------------------------------------------------------------------------------------
# F03: SHA-256 pins of the exact approved Neon project id, Neon branch id and Preview URL. A hash does not
# reveal the original value, so these three CAN be public literals even though the values themselves must not
# be (CI-05) — exactly the same reasoning as TARGET_FINGERPRINT above. Pinning by hash (not just by shape) means
# a wrong-but-plausible value in a misconfigured secret (a typo, the wrong project copy-pasted, last month's
# Preview URL) is refused here, deterministically, rather than silently accepted because it merely "looks right".
# ---------------------------------------------------------------------------------------------------------------
readonly NEON_PROJECT_PIN="d9d2c9250ec4f6a2e8a8b843ff77a3afcf7a8923c1b41ba2c610f297b4521f59"       # preserved, verified Neon project pin -- not changed by B04
readonly NEON_BRANCH_PIN="ca2e24a9c46be93a3630dd0764b7c39a8c9dbe7ed66b677a5c150a2dc1ab8990"        # preserved, verified Neon branch pin -- not changed by B04
# 2026-12-07 correction (B04): UNLIKE the two pins above (preserved, verified identities), this ONE pin is
# KNOWN stale, not merely unverified: it was computed for the HISTORICAL cop-integration deployment's Preview
# URL, from before the branch rename to `preview`. Vercel assigns a Preview URL per branch, so the actual
# current Preview URL is almost certainly different and this pin will refuse it (fail closed, never silently
# accept a guess). This is an EXPLICIT, BLOCKING REVIEWED PREREQUISITE, not an assumed authorization carried
# forward: the owner must independently obtain the actual current Preview URL for the `preview` branch,
# confirm it with the owner as the correct, authorized one, compute `sha256sum` of that exact string, and
# replace the value below -- never computed or guessed by this session, which has no way to observe the real
# URL or to know it is the one the owner actually approved. See BLOCKERS.md.
readonly PREVIEW_URL_PIN="ddca89849927a77795517db09ee1629122380d07edc9d993b638cd991b74a68b"        # STALE -- see note above; must be re-pinned before first real use
readonly SCRIPT_VERSION="1.1.0-ci1"

REPO="" APPROVAL_ARG="" ISOLATION_APPROVAL="" ATTEST_PROTECTION=0 ATTEST_RETENTION=0 ATTEST_OPTIN_ABSENT=0 PREFLIGHT_ONLY=0
PREPARE_ONLY=0 WORKDIR_ARG=""
OUT_DIR="${HOME}/nexus-dev-db-init-report"
TMP="" WT="" REPORT="" STAGE="start" STATUS="FAIL" FAIL_REASON="" STARTED_AT="" T0="" T0_LSN="" COMPLETED_AT=""
RUNNER_STARTED=0 RUNNER_RC="" REPO_HEAD_BEFORE="" REPO_STATUS_BEFORE="" SECRET_PASSWORD=""
# TARGET_VERIFIED=1 only after the exact authorized fingerprint, a verified TLS session and the server-reported identity
# (database, role, version, primary, owner) all matched. No diagnostic connection is ever made before that.
TARGET_VERIFIED=0
# ISOLATION_SET=1 from just before the maintenance isolation is applied until it is verifiably reset.
ISOLATION_SET=0
FINDINGS=()

usage() { sed -n '3,22p' "$0" | sed 's/^# \{0,1\}//'; exit 2; }
while (($#)); do
  case "$1" in
    --repo) REPO="${2:?}"; shift 2 ;;
    --isolation-approval) ISOLATION_APPROVAL="${2:?}"; shift 2 ;;
    --approval) APPROVAL_ARG="${2:?}"; shift 2 ;;
    --out) OUT_DIR="${2:?}"; shift 2 ;;
    --attest-preview-protection) ATTEST_PROTECTION=1; shift ;;
    --attest-history-retention) ATTEST_RETENTION=1; shift ;;
    --attest-vercel-optin-absent) ATTEST_OPTIN_ABSENT=1; shift ;;
    --preflight-only) PREFLIGHT_ONLY=1; shift ;;
    --prepare-only) PREPARE_ONLY=1; shift ;;
    --workdir) WORKDIR_ARG="${2:?}"; shift 2 ;;
    -h|--help) usage ;;
    *) echo "unknown argument: $1" >&2; exit 2 ;;
  esac
done

if ((PREFLIGHT_ONLY)); then REPORT_NAME="NEXUS_DEV_DB_INIT_PREFLIGHT_REPORT"; else REPORT_NAME="NEXUS_DEV_DB_INIT_EXECUTION_REPORT"; fi
readonly REPORT_NAME PREFLIGHT_ONLY

# ---------------------------------------------------------------------------------------------------------------
# Confidential infrastructure identifiers (CI-05): required env vars, never literals, never echoed verbatim.
# Validated for shape AND against the exact pin above (never logged) and added to sanitize()'s dynamic
# redaction set below. Skipped entirely for --prepare-only (FINAL PATCH): the "Install dependencies" workflow
# step that invokes --prepare-only is secret-free end to end, not merely free of the two database credentials
# — it never sets NEON_PROJECT/NEON_BRANCH/PREVIEW_URL either, so requiring them here would make that step
# fail every time. --prepare-only's own code path never references any of the three below.
# ---------------------------------------------------------------------------------------------------------------
if ((!PREPARE_ONLY)); then
  # B02 correction (moved from the top-of-file constants block -- see the note there): only the normal run
  # needs these; requiring them unconditionally broke --prepare-only, which never references either.
  : "${NEXUS_INIT_APPROVAL:?NEXUS_INIT_APPROVAL env var is required (the same approval reference already claimed by scripts/ops/claim-authorization.sh)}"
  : "${NEXUS_INIT_ISOLATION_APPROVAL:?NEXUS_INIT_ISOLATION_APPROVAL env var is required (the maintenance-isolation decision reference set by the owner)}"
  [[ "$NEXUS_INIT_APPROVAL" =~ ^NEXUS-[A-Z0-9-]{6,80}$ ]] || { echo "refused: NEXUS_INIT_APPROVAL has an unexpected shape" >&2; exit 2; }
  [[ "$NEXUS_INIT_ISOLATION_APPROVAL" =~ ^NEXUS-[A-Z0-9-]{6,80}$ ]] || { echo "refused: NEXUS_INIT_ISOLATION_APPROVAL has an unexpected shape" >&2; exit 2; }
  readonly APPROVAL="$NEXUS_INIT_APPROVAL"
  readonly ISOLATION_APPROVAL_REQUIRED="$NEXUS_INIT_ISOLATION_APPROVAL"   # CI-01: both references are matched exactly, not just by shape
  : "${NEON_PROJECT:?NEON_PROJECT env var is required (the Neon project id; kept out of this public script)}"
  : "${NEON_BRANCH:?NEON_BRANCH env var is required (the Neon branch id; kept out of this public script)}"
  : "${PREVIEW_URL:?PREVIEW_URL env var is required (the pinned Vercel Preview URL; kept out of this public script)}"
  [[ "$NEON_PROJECT" =~ ^[a-z0-9-]{6,80}$ ]] || { echo "refused: NEON_PROJECT has an unexpected shape" >&2; exit 2; }
  [[ "$NEON_BRANCH" =~ ^[a-z0-9-]{6,80}$ ]] || { echo "refused: NEON_BRANCH has an unexpected shape" >&2; exit 2; }
  [[ "$PREVIEW_URL" =~ ^https://[a-z0-9.-]+\.vercel\.app$ ]] || { echo "refused: PREVIEW_URL has an unexpected shape" >&2; exit 2; }
  # die() is not defined yet at this point in the script (it is declared further down, in the helpers
  # section) — these checks use the same plain "echo to stderr; exit 2" form as the shape checks just above,
  # for the same reason.
  [[ "$(printf '%s' "$NEON_PROJECT" | sha256sum | cut -c1-64)" == "$NEON_PROJECT_PIN" ]] \
    || { echo "refused: NEON_PROJECT does not match its pinned identity (F03)" >&2; exit 2; }
  [[ "$(printf '%s' "$NEON_BRANCH" | sha256sum | cut -c1-64)" == "$NEON_BRANCH_PIN" ]] \
    || { echo "refused: NEON_BRANCH does not match its pinned identity (F03)" >&2; exit 2; }
  [[ "$(printf '%s' "$PREVIEW_URL" | sha256sum | cut -c1-64)" == "$PREVIEW_URL_PIN" ]] \
    || { echo "refused: PREVIEW_URL does not match its pinned identity (F03)" >&2; exit 2; }
  readonly NEON_PROJECT NEON_BRANCH PREVIEW_URL
  # Everything sanitize() must strip from reports in addition to the database password, now that this
  # script's confidential values are runtime env vars rather than literals an operator could already see.
  readonly -a CONFIDENTIAL_IDENTIFIERS=("$NEON_PROJECT" "$NEON_BRANCH" "$PREVIEW_URL")
else
  readonly -a CONFIDENTIAL_IDENTIFIERS=()
  readonly APPROVAL="" ISOLATION_APPROVAL_REQUIRED=""
fi

# ------------------------------------------------- helpers ------------------------------------------------------
now() { date -u +%Y-%m-%dT%H:%M:%SZ; }
log() {
  # FINAL PATCH fix: --prepare-only logs before any $REPORT directory exists (it writes no report at all), so
  # this can no longer assume $REPORT is set the way the normal run guarantees from stage "1-environment" on.
  if [[ -n "$REPORT" ]]; then printf '%s [%s] %s\n' "$(now)" "$STAGE" "$*" | tee -a "$REPORT/execution.log" >&2
  else printf '%s [%s] %s\n' "$(now)" "$STAGE" "$*" >&2; fi
}
stage() { STAGE="$1"; log "---- $1"; }
die() { FAIL_REASON="$*"; log "STOP: $*"; exit 1; }
need() { [[ "$1" == "$2" ]] || die "$3 (expected '$2', got '$1')"; }
on_err() { local rc=$? line=$1 cmd=$2; FAIL_REASON="${FAIL_REASON:-command failed (exit $rc) at line $line: ${cmd%% *}}"; log "STOP: $FAIL_REASON"; exit 1; }
trap 'on_err $LINENO "$BASH_COMMAND"' ERR
trap 'FAIL_REASON="interrupted"; exit 130' INT TERM HUP

# A clean environment for every child that touches the database: nothing from the operator's shell
# (no PG*, DATABASE_URL*, VERCEL*, NODE_OPTIONS, NODE_TLS_REJECT_UNAUTHORIZED) can reach it.
clean_env() { env -i PATH="$PATH" HOME="$HOME" LC_ALL=C "${NODE_CA_ENV[@]}" "$@"; }
# psql through a 0600 service file: certificate AND hostname verification (verify-full), no URL on the command line.
# Service "nexus" carries "-c default_transaction_read_only=off" so this script's own sessions keep working while the
# maintenance isolation is active; "nexus_plain" has no session options (it sees what the application would see);
# "nexus_probe" proves the endpoint honours session options. All three: same verified target.
psqlq() { clean_env PGSERVICEFILE="$TMP/pg_service.conf" PGSERVICE=nexus psql -X -w -v ON_ERROR_STOP=1 -q "$@"; }
psql_plain() { clean_env PGSERVICEFILE="$TMP/pg_service.conf" PGSERVICE=nexus_plain psql -X -w -v ON_ERROR_STOP=1 -q "$@"; }
psql_probe() { clean_env PGSERVICEFILE="$TMP/pg_service.conf" PGSERVICE=nexus_probe psql -X -w -v ON_ERROR_STOP=1 -q "$@"; }
readonly ISOLATION_SQL_SET="ALTER DATABASE ${TARGET_DATABASE} SET default_transaction_read_only = on"
readonly ISOLATION_SQL_RESET="ALTER DATABASE ${TARGET_DATABASE} RESET default_transaction_read_only"
# The database-level setting as stored in the catalog ("on", or "absent").
isolation_state() {
  psqlq -A -t -c "SELECT coalesce((SELECT split_part(c, '=', 2) FROM pg_db_role_setting s, unnest(s.setconfig) c
    WHERE s.setdatabase = (SELECT oid FROM pg_database WHERE datname = current_database()) AND s.setrole = 0
      AND c LIKE 'default_transaction_read_only=%'), 'absent')"
}
# Undo the isolation and prove it: catalog entry gone, and a fresh session without options is read-write by default.
reset_isolation() {
  psqlq -c "$ISOLATION_SQL_RESET" || return 1
  [[ "$(isolation_state)" == "absent" ]] || return 1
  [[ "$(psql_plain -A -t -c "SHOW default_transaction_read_only")" == "off" ]] || return 1
  ISOLATION_SET=0
}
# The pair reaches child processes only through a 0600 file sourced inside the clean environment: never as a
# command-line argument (which other processes could read from the process list).
db_env() { clean_env NEXUS_DB_ENV_FILE="$TMP/db.env" bash -c 'set -a; . "$NEXUS_DB_ENV_FILE"; set +a; unset NEXUS_DB_ENV_FILE; exec "$@"' nexus-db-env "$@"; }

# Untracked .env* files in the worktree (defense in depth; nothing should write one here, no Vercel CLI runs): shredded, never read.
shred_untracked_env() {
  local f
  while IFS= read -r -d '' f; do shred -u "$WT/$f" 2>/dev/null || rm -f "$WT/$f"; done \
    < <(git -C "$WT" ls-files -z --others -- '.env*' 2>/dev/null)
}
sanitize() { # file... : redact URLs, Neon passwords, password parameters, the literal password, and (CI-05) the
             # confidential infrastructure identifiers (Neon project/branch id, pinned Preview URL) in place.
  (($#)) || return 0
  SECRET="$SECRET_PASSWORD" perl -pi -e '
    s#postgres(?:ql)?://\S+#<redacted-connection-string>#gi;
    s#npg_[A-Za-z0-9]+#<redacted>#g;
    s#(password\s*[=:]\s*)[^\s&"'"'"']+#${1}<redacted>#gi;
    if (length $ENV{SECRET}) { s#\Q$ENV{SECRET}\E#<redacted>#g }' "$@"
  local id
  for id in "${CONFIDENTIAL_IDENTIFIERS[@]}"; do
    [[ -n "$id" ]] || continue
    SECRET="$id" perl -pi -e 'if (length $ENV{SECRET}) { s#\Q$ENV{SECRET}\E#<redacted-infrastructure-id>#g }' "$@"
  done
}

cred_files_left() {
  local n=0 f
  for f in dedicated.env db.env pg_service.conf info; do [[ -n "$TMP" && -e "$TMP/$f" ]] && n=$((n + 1)); done
  echo "$n"
}

# verify_inventory_at <worktree-path> <scratch-tmp-dir> [<report-file>] : checks the worktree's HEAD against
# SOURCE_SHA and db/migrations tree, then re-derives and compares the full 46-migration checksum inventory
# two independent ways (raw file bytes, and the runner's own hashing algorithm). Never trusts a worktree —
# whether this process just created it (the old, still-supported no-split path) or it was handed off, already
# built, by a separate --prepare-only step (the targeted security patch's credential-isolation fix below) —
# without re-deriving this from the checked-out commit itself. Returns 0 on success, 1 on any mismatch
# (reason on stderr); writes <report-file> if one is given, same content either way.
verify_inventory_at() {
  local wt="$1" tmp="$2" report_file="${3:-}"
  [[ "$(git -C "$wt" rev-parse HEAD)" == "$SOURCE_SHA" ]] || { echo "worktree commit mismatch (expected $SOURCE_SHA)" >&2; return 1; }
  # node_modules may already exist here (hand-off mode: a separate --prepare-only step already ran npm ci
  # in this exact worktree) — excluded explicitly by pathspec so this check does not depend on whether the
  # target repo's own .gitignore happens to cover it; everything else in the worktree must still be clean.
  [[ "$(git -C "$wt" status --porcelain -- . ':(exclude)node_modules' | wc -l)" == "0" ]] || { echo "worktree is not clean (outside node_modules)" >&2; return 1; }
  [[ "$(git -C "$wt" rev-parse HEAD:db/migrations)" == "$MIGRATIONS_TREE" ]] || { echo "db/migrations git tree mismatch" >&2; return 1; }
  cat > "$tmp/inventory.expected" <<'EOF'
76ec2c3b052b2c43a03888f2810da3c4c87132d2611a5af327e0267f4c710d75  001_init.sql
d1bc313ee0f4b675d647a76893b6a495148508d5825877389356c42f2c4df4c4  002_file_dedupe_index.sql
83c875cbec4bb6849f316f88ce8d067d5f84af53790cea6ea858e3944b3239d8  003_claude_voyage_embeddings.sql
8153efd9d1f098586010548f3e04e2c416c681134f0f9a0825fb46a541e0a2c5  004_virtual_office.sql
56bae580629b2d53405a0fde5d8f6e7a2304c63263448f419ad7231df85f4f38  005_dynamic_agents.sql
960db6ed703d1d5cc3545d8236e930bcec355ab20bea0f95b2526687f03d8836  006_presence_statuses.sql
d38f77ff67c712558fc34a04db26c69889707b0c0d408f47f2eacb74eef842ba  007_onboarding.sql
1a3b2a921c43de4131c57c5360271796395be09972c438bfa840f605652409e9  008_scheduled_tasks.sql
932537d6984319492350aec2d71e5fce46ee9ea71341cb5f55ed7e38843e1cb7  009_invitations.sql
dd3c10be839e394f9598114992f9cd095a1799e689d8e7e341eb8ad061fc65bb  010_workflows.sql
a723ad64a6e2dade507480050970ef296d520cc5203e0dcbecb92c7993524b16  011_data_classification_protocol.sql
9dd8440e19c5867675c00e0f16bea12058b4e3ee7b8d98867c1970aa1f398969  012_executable_skills.sql
5c587be2d395bd44da1a601aad415b90b35f48dda02d746921389b805498e5d0  013_memory_classification.sql
fa8c29ae9ca568b607e6cb4ed8fd72e2ade5d95aa0a43e5e7104e272899cba36  014_workflow_triggers.sql
b05ef22a7d2ea4dc63ba7eec0839a98d7574e4d0f9cb051cdfcb0dd9bebdb41f  015_multi_provider.sql
98f22a65665ee960b1996cace7d3f33241bbdbabc43555173494079cb350023d  016_connector_health.sql
8e7986c26b1bd31e927ece09a655f1cbbb3acd433eeb9df3c4362a891d191a32  017_budgets.sql
69bea92c5c5675922dbbc53d6d627309cc0cc8d8d72f4e5fda44b67b5bb1e7ee  018_organizations.sql
04097e3919c539eae4fbfdd4d9192b228c80d05c6464ae87ecf2d6f1ff604ae6  019_data_lifecycle.sql
ecac7785a5a6c3c2865de9ac6425be8880924388cdcd546eb4fc55217799df09  020_feedback_learning.sql
9d264081feb052a24e98f5bfd5616737f88ccefe2f15b62e3eda800a0f150036  021_runtime_optimizer.sql
3085ccb600e612adf562f85b16c904f7ac0efd8ba6a24782e9167f93bdf4329e  021a_dedupe_live_approvals.sql
5516c8bd4a925584a0d7bba96f7ceaee6411e514b238dc6c5fed8ced9d8ba989  022_execution_reliability.sql
0a4fd99ec61d0719b95c22c12a6ef2445d70967c292a243d8f41fc35ac5fe8b3  023_observability.sql
949d581818ea6332ad14a37d6911fb65024aa2929150144a17b514dbd0313087  024_cache_policy.sql
df2437ecdec4caf9371c0e034511491f20b1646186c67a87737817e94046ef19  025_platform_roles.sql
ffd1e5261384ee4c43cae8e6fc118206af921c098d65a94070f1862ae07bc81f  026_mfa_lockout.sql
6f6d0031a455c26e7ff94e11a981f36f3f02ec764b14ca4fa6667dcfa3a8b1da  027_platform_audit_log.sql
316bd6bd0e9db85f865ada0297e9259407fbe47424fe212bcb0ce1ed696923e1  028_platform_ai_policy.sql
796da2b41551e236a49759f814d3d84e681af8745eb68ca211035beca62ea178  029_customer_accounts.sql
a9c31934a9143f803cbe5b3fdd85623bd51914a6ff1abd481347a7c0bfac663f  030_admin_panel.sql
f83876cb0b4e2e2132ca270a5293495215cb0a7d14c2c9d6bcbf54c0188266aa  031_admin_panel_enroll_gate.sql
1d15a3de968f37a4c2f3e078ab04c854b2bf4edced403be4e4babfd332b461a9  031_skills_library.sql
c8a547a75b4a00d0b808de262e9088c58bab38e5824cda914cec716129577a3b  032_skill_discovery.sql
6d91cb83497144b1661c3dfce21ee038155e162352757af65ae4f5626cbc6683  033_skill_execution.sql
3c7f7fc49794c5efe062c6fdd5512452541c35c71ca1022c851b121e4da5c10b  034_skills_factory.sql
0dd43cf0481d982e6e5fb582f5212dbea1795103204f5bc29b185a1b72aa8d59  035_skills_governance.sql
e70b071587b90f8e839ee4b2c11f3167b75b564b49566c97c3596fa3d33816cb  036_skills_hardening.sql
b76f7eb694720fcb170c0e281137194292f83ac893a8c80463f38e15caee33a8  037_skill_evaluation.sql
7ababcee90161895eacbc851d7e2df53bb94699328d45d6494a0abb9ddee1d91  038_skill_tokens.sql
209257ce3246c867091fc2e94cf0412abefa060865ff84e55e3897a7a0d776af  039_billing_subscriptions.sql
5a96b221ec3c344354b26594b36d072c14ff3aaab24cdbf6b012880a6c09eb23  040_token_budgets_billing_requests.sql
f7a207cb48c8f0dc1d6457564e348bce4ed93d91875d0b86131df586b32fd99d  041_credit_usage.sql
a0a967ae280d6909db9c31975d8d408c6317a7ac78d08777126ba9b4a8d8176a  042_usage_metering.sql
fd37b9955b0e10f0ff4a62255646b856d603d51dc5e5268f9dfaed824bb810a5  043_rate_cards.sql
3f837f308d69d7b3c8860132414c94eb2061fe5b0183a1e383968e1646e5e44c  044_shadow_pricing.sql
EOF
  [[ "$(sha256sum < "$tmp/inventory.expected" | cut -c1-64)" == "$INVENTORY_SHA256" ]] || { echo "embedded inventory integrity failure" >&2; return 1; }
  (cd "$wt/db/migrations" && sha256sum -- *.sql) > "$tmp/inventory.actual"   # LC_ALL=C: glob order = runner order
  (cd "$wt/db/migrations" && node -e 'const fs=require("fs"),c=require("crypto");for(const f of fs.readdirSync(".").filter(f=>f.endsWith(".sql")).sort())console.log(c.createHash("sha256").update(fs.readFileSync(f,"utf8")).digest("hex")+"  "+f)') > "$tmp/inventory.runner"
  if [[ -n "$report_file" ]]; then
    {
      echo "commit: $(git -C "$wt" rev-parse HEAD)  (published on origin/$SOURCE_BRANCH: yes)"
      echo "db/migrations tree: $(git -C "$wt" rev-parse HEAD:db/migrations)"
      echo "files: $(wc -l < "$tmp/inventory.actual")  last: $(tail -1 "$tmp/inventory.actual" | cut -c67-)"
      echo "inventory sha256 (file bytes): $(sha256sum < "$tmp/inventory.actual" | cut -c1-64)"
      echo "inventory sha256 (runner algorithm): $(sha256sum < "$tmp/inventory.runner" | cut -c1-64)"
      echo "expected: $INVENTORY_SHA256"
      echo "files with CR line endings: $(cd "$wt/db/migrations" && grep -l $'\r' -- *.sql | wc -l)"
      echo; echo "# per-file comparison (expected vs actual)"; diff "$tmp/inventory.expected" "$tmp/inventory.actual" && echo "identical: 46/46"
      echo; cat "$tmp/inventory.actual"
    } > "$report_file" 2>&1 || true
  fi
  diff -q "$tmp/inventory.expected" "$tmp/inventory.actual" >/dev/null || { echo "migration checksums differ from the authorized inventory" >&2; return 1; }
  diff -q "$tmp/inventory.expected" "$tmp/inventory.runner" >/dev/null || { echo "runner-algorithm checksums differ from the authorized inventory" >&2; return 1; }
  [[ "$(wc -l < "$tmp/inventory.actual" | tr -d ' ')" == "$MIGRATION_COUNT" ]] || { echo "migration count mismatch" >&2; return 1; }
  [[ "$(tail -1 "$tmp/inventory.actual" | cut -c67-)" == "$MIGRATION_LAST" ]] || { echo "last migration mismatch" >&2; return 1; }
  return 0
}

# ------------------------------------------------- exit handler -------------------------------------------------
on_exit() {
  local rc=$?
  set +e; trap - ERR
  [[ -z "$REPORT" ]] && exit "$rc"
  [[ "$STATUS" == "PASS" || "$STATUS" == "PREFLIGHT-PASS" ]] || STATUS="FAIL"
  COMPLETED_AT="$(now)"

  local -a cleanup_errors=()

  # The actual database state after a failure: ONLY for the verified, authorized target (never a rejected endpoint).
  if [[ "$STATUS" == "FAIL" ]]; then
    if [[ "$TARGET_VERIFIED" == 1 ]]; then
      {
        echo "# Read-only state of the verified target after the failure ($(now))"
        psqlq -A -t -F'|' -c "BEGIN READ ONLY" -c "SELECT 'public_tables='||count(*) FROM pg_tables WHERE schemaname='public'" \
          -c "SELECT 'schema_migrations_rows='||CASE WHEN to_regclass('public.schema_migrations') IS NULL THEN 'absent'
                ELSE (xpath('/row/c/text()', query_to_xml('SELECT count(*) AS c FROM public.schema_migrations', false, true, '')))[1]::text END" \
          -c "SELECT 'last_applied='||CASE WHEN to_regclass('public.schema_migrations') IS NULL THEN 'absent'
                ELSE coalesce((xpath('/row/m/text()', query_to_xml('SELECT max(name) AS m FROM public.schema_migrations', false, true, '')))[1]::text, 'none') END" \
          -c "SELECT 'extensions='||coalesce(string_agg(extname,',' ORDER BY extname),'') FROM pg_extension WHERE extname<>'plpgsql'" -c "ROLLBACK" 2>&1
        if [[ -f "$WT/node_modules/.bin/tsx" ]]; then
          db_env bash -c 'cd "$0" && npx tsx scripts/test-db/verify-migration-state.ts --env-file "$1" --expect complete --expect-fingerprint "$2"' \
            "$WT" "$TMP/dedicated.env" "$TARGET_FINGERPRINT" 2>&1
        fi
      } > "$REPORT/90-state-after-failure.txt" 2>&1
    else
      echo "Database state not queried: the target was never verified (no diagnostic connection is made to an unverified or rejected endpoint)." \
        > "$REPORT/90-state-after-failure.txt"
    fi
  fi

  # Maintenance isolation: always undone (and verified) if it was applied.
  if [[ "$ISOLATION_SET" == 1 ]]; then
    {
      echo "# Maintenance isolation reset on exit ($(now))"
      if reset_isolation; then echo "reset: ok (catalog entry absent; a session without options is read-write by default)"
      else echo "reset: FAILED. The database may still default to read-only. Owner action: $ISOLATION_SQL_RESET"; fi
    } > "$REPORT/85-isolation-reset.txt" 2>&1
    [[ "$ISOLATION_SET" == 0 ]] || cleanup_errors+=("maintenance isolation could not be reset (database may still default to read-only)")
  fi

  # Cleanup: credentials, temporary authorization, worktree. Unconditional.
  {
    echo "# Cleanup ($(now))"
    for f in "$TMP/dedicated.env" "$TMP/db.env" "$TMP/pg_service.conf"; do
      if [[ -n "$TMP" && -e "$f" ]]; then shred -u "$f" 2>/dev/null || rm -f "$f"; fi
    done
    if [[ -n "$WT" && -d "$WT" ]]; then
      shred_untracked_env
      git -C "$REPO" worktree remove --force "$WT" 2>&1 || rm -rf "$WT"
    fi
    [[ -n "$REPO" ]] && git -C "$REPO" worktree prune 2>&1
    [[ -n "$TMP" && -d "$TMP" ]] && rm -rf "$TMP"
    echo "temporary directory removed: $([[ -n "$TMP" && ! -e "$TMP" ]] && echo yes || echo NO)"
    echo "credential files remaining (dedicated.env, db.env, pg_service.conf, info): $(cred_files_left)"
    echo "disposable worktree (temporary authorization) removed: $([[ -z "$WT" || ! -e "$WT" ]] && echo yes || echo NO)"
    echo "worktrees still registered for it: $([[ -n "$REPO" && -n "$WT" ]] && { git -C "$REPO" worktree list --porcelain | grep -c "^worktree $WT\$" || true; } || echo 0)"
    if [[ -n "$REPO" && -n "$REPO_HEAD_BEFORE" ]]; then
      echo "operator repository HEAD unchanged: $([[ "$(git -C "$REPO" rev-parse HEAD)" == "$REPO_HEAD_BEFORE" ]] && echo yes || echo NO)"
      echo "operator repository status (porcelain lines): $(git -C "$REPO" status --porcelain | wc -l)"
      echo "temporary entry present in operator repository config: $(grep -c 'INIT-ONLY' "$REPO/config/migration-targets.json")"
    fi
  } > "$REPORT/80-cleanup.txt" 2>&1
  # Cleanup verdict: any residue is a failed execution, never PASS.
  [[ "$(cred_files_left)" == 0 ]] || cleanup_errors+=("credential files not removed")
  [[ -z "$TMP" || ! -e "$TMP" ]] || cleanup_errors+=("temporary directory (credentials) not removed: $TMP")
  [[ -z "$WT" || ! -e "$WT" ]] || cleanup_errors+=("disposable worktree (temporary authorization) not removed")
  if [[ -n "$REPO" && -n "$WT" ]] && git -C "$REPO" worktree list --porcelain 2>/dev/null | grep -q "^worktree $WT\$"; then
    cleanup_errors+=("disposable worktree still registered in the operator repository")
  fi
  if [[ -n "$REPO" && -n "$REPO_HEAD_BEFORE" ]]; then
    [[ "$(git -C "$REPO" rev-parse HEAD 2>/dev/null)" == "$REPO_HEAD_BEFORE" ]] || cleanup_errors+=("operator repository HEAD changed")
    [[ "$(git -C "$REPO" status --porcelain 2>/dev/null | sha256sum)" == "$REPO_STATUS_BEFORE" ]] || cleanup_errors+=("operator repository working tree changed")
    ! grep -q 'INIT-ONLY' "$REPO/config/migration-targets.json" 2>/dev/null || cleanup_errors+=("temporary entry present in the operator repository")
  fi
  if ((${#cleanup_errors[@]})); then
    printf 'CLEANUP VERDICT: FAILED\n' >> "$REPORT/80-cleanup.txt"; printf -- '- %s\n' "${cleanup_errors[@]}" >> "$REPORT/80-cleanup.txt"
    if [[ "$STATUS" != "FAIL" ]]; then STATUS="FAIL"; FAIL_REASON="cleanup failed: ${cleanup_errors[*]}"; STAGE="cleanup"
    else FAIL_REASON="$FAIL_REASON; cleanup failed: ${cleanup_errors[*]}"; fi
  else
    echo "CLEANUP VERDICT: ok" >> "$REPORT/80-cleanup.txt"
  fi

  # Findings.
  {
    echo "# Outstanding findings"
    [[ "$STATUS" != "FAIL" ]] || echo "- FAILED at stage '$STAGE': $FAIL_REASON"
    for f in "${FINDINGS[@]}"; do echo "- $f"; done
    echo "- Concurrent-write safeguard: maintenance isolation (database default read-only during the run, owner decision ${ISOLATION_APPROVAL:-not given}) enforces it for every session that does not explicitly override the setting, which includes the application. A holder of the database credential could still override it deliberately; protection (probed and attested), Production-only cron, zero webhooks and the session checks cover that residual path."
    echo "- Credential isolation of nexus_preview_runner from Production rests on control-plane evidence (NEXUS-P2-CP-20261205-01), not an executed authentication test."
    echo "- Rollback (not performed; needs separate authorization): Neon point-in-time restore of the target branch (identifier redacted; see secret NEON_BRANCH) to T0=${T0:-n/a} (LSN ${T0_LSN:-n/a}), within ${HISTORY_RETENTION_HOURS} h of T0."
  } > "$REPORT/95-findings.txt"

  # F02: validate BEFORE anything is ever eligible for publication. Nothing downstream of this point ever
  # gets a chance to look at the raw $REPORT if it fails — not a separate job, not a "preliminary" artifact.
  local packaging_error="" status_before_packaging="$STATUS"
  # Targeted security patch: every scan below sets SCAN_RC to 0 = clean, 1 = FOUND (a leak), or 2 = the
  # scanner itself failed (unreadable file, grep I/O error, etc.) — and EVERY caller below treats 2 the same
  # as 1, never as "clean". The earlier design used `grep ... && packaging_error=...`, which silently
  # treated ANY non-zero grep exit (both "no match", exit 1, AND "grep itself errored", exit >=2) as
  # "nothing found" — a scanner failure could have fallen straight through as a false "clean".
  # The functions themselves always `return 0` and communicate their real result via $SCAN_RC rather than
  # their own exit status: this script runs under `set -e`, and a bare `scan_secret_shaped "$x"` statement
  # that itself returned 1 or 2 would trip errexit right there — aborting on_exit() (which runs from the
  # EXIT trap) before the `case` below it ever got a chance to set packaging_error, shred the report, or
  # write WITHHELD.txt. Routing the result through a variable instead of the function's own exit status
  # means the bare call always succeeds, and the fail-closed handling after it always actually runs.
  local SCAN_RC=0
  scan_secret_shaped() { grep -rIlE 'postgres(ql)?://|npg_[A-Za-z0-9]' "$@" >/dev/null 2>&1; local rc=$?; if ((rc == 1)); then SCAN_RC=0; elif ((rc == 0)); then SCAN_RC=1; else SCAN_RC=2; fi; return 0; }
  scan_literal() { local needle="$1"; shift; grep -rIlF "$needle" "$@" >/dev/null 2>&1; local rc=$?; if ((rc == 1)); then SCAN_RC=0; elif ((rc == 0)); then SCAN_RC=1; else SCAN_RC=2; fi; return 0; }
  # Applies packaging_error to STATUS/STAGE/FAIL_REASON using the ORIGINAL pre-packaging status snapshot, so
  # a problem found here is appended to an already-failed run's reason, or starts a fresh one for an
  # otherwise-successful run — exactly once per call, called again below if a later pass finds something new.
  apply_packaging_error() {
    [[ -n "$packaging_error" ]] || return 0
    if [[ "$status_before_packaging" != "FAIL" ]]; then STAGE="report"; FAIL_REASON="report generation failed: $packaging_error"
    else FAIL_REASON="$FAIL_REASON; report generation failed: $packaging_error"; fi
    STATUS="FAIL"
  }

  # Pass 1: sanitize and check everything written so far (summary.json does not exist yet — see pass 2).
  local -a files=(); mapfile -d '' files < <(find "$REPORT" -type f -print0)
  sanitize "${files[@]}" || packaging_error="sanitization failed"
  if [[ -z "$packaging_error" ]]; then
    scan_secret_shaped "$REPORT"
    case $SCAN_RC in 1) packaging_error="a secret-shaped string survived sanitization" ;;
               2) packaging_error="the sanitization scanner itself failed (treated as a possible leak)" ;; esac
  fi
  # Independently check for the literal, decoded database password itself — not just secret-SHAPED patterns
  # (a bare password with no surrounding postgres:// URL or password= param would otherwise slip past both).
  if [[ -z "$packaging_error" && -n "$SECRET_PASSWORD" ]]; then
    scan_literal "$SECRET_PASSWORD" "$REPORT"
    case $SCAN_RC in 1) packaging_error="the literal database password survived sanitization" ;;
               2) packaging_error="the sanitization scanner itself failed while checking for the literal password (treated as a possible leak)" ;; esac
  fi
  if [[ -z "$packaging_error" ]]; then
    local id
    for id in "${CONFIDENTIAL_IDENTIFIERS[@]}"; do
      [[ -n "$id" ]] || continue
      scan_literal "$id" "$REPORT"
      case $SCAN_RC in 1) packaging_error="a confidential infrastructure identifier survived sanitization" ;;
                 2) packaging_error="the sanitization scanner itself failed while checking for a confidential identifier (treated as a possible leak)" ;; esac
      [[ -z "$packaging_error" ]] || break
    done
  fi
  apply_packaging_error   # so summary.json below, if pass 1 already failed, is written with the correct status

  # F02: summary.json is generated only now (so its "status" field reflects pass 1's outcome), and is itself a
  # new file that pass 1 never saw — it gets its OWN sanitize + independent re-check in pass 2 below, never
  # assumed safe just because every value plugged into it already looks redacted.
  write_summary() {
  cat > "$REPORT/summary.json" <<EOF
{
  "approvalReference": "$APPROVAL",
  "scriptVersion": "$SCRIPT_VERSION",
  "scriptSha256": "$(sha256sum "$0" | cut -c1-64)",
  "status": "$STATUS",
  "mode": "$([[ "$PREFLIGHT_ONLY" == 1 ]] && echo preflight-only || echo initialization)",
  "stageReached": "$STAGE",
  "failureReason": $(node -e 'process.stdout.write(JSON.stringify(process.argv[1].replace(/\s+/g," ")))' "$FAIL_REASON" 2>/dev/null || echo '"(unavailable)"'),
  "targetVerified": $([[ "$TARGET_VERIFIED" == 1 ]] && echo true || echo false),
  "isolationApproval": "${ISOLATION_APPROVAL:-none}",
  "isolationActiveAtExit": $([[ "$ISOLATION_SET" == 1 ]] && echo true || echo false),
  "runnerStarted": $([[ "$RUNNER_STARTED" == 1 ]] && echo true || echo false),
  "runnerExitCode": "${RUNNER_RC:-not-run}",
  "startedAt": "$STARTED_AT",
  "t0": "${T0:-not-reached}",
  "t0WalLsn": "${T0_LSN:-not-reached}",
  "completedAt": "$COMPLETED_AT",
  "target": { "neonProject": "<redacted-infrastructure-id>", "neonBranch": "<redacted-infrastructure-id>", "database": "$TARGET_DATABASE", "role": "$TARGET_ROLE", "fingerprint": "$TARGET_FINGERPRINT" },
  "source": { "commit": "$SOURCE_SHA", "migrationsTree": "$MIGRATIONS_TREE", "inventorySha256": "$INVENTORY_SHA256", "count": $MIGRATION_COUNT, "last": "$MIGRATION_LAST" },
  "previewUrl": "<redacted-infrastructure-id>"
}
EOF
  }
  if write_summary; then
    # Pass 2: sanitize + independently re-check summary.json specifically. Its content is built entirely from
    # script-internal variables that were already redacted (or never secret), so this is expected to be a
    # no-op — but it is never ASSUMED to be; a failure here is treated exactly like a pass-1 failure. If pass 1
    # already failed, packaging_error is already set and this pass only adds further (harmless) specificity.
    if [[ -z "$packaging_error" ]]; then
      sanitize "$REPORT/summary.json" || packaging_error="sanitization failed (summary.json)"
    fi
    if [[ -z "$packaging_error" ]]; then
      scan_secret_shaped "$REPORT/summary.json"
      case $SCAN_RC in 1) packaging_error="a secret-shaped string survived sanitization (summary.json)" ;;
                 2) packaging_error="the sanitization scanner itself failed (summary.json; treated as a possible leak)" ;; esac
    fi
    if [[ -z "$packaging_error" && -n "$SECRET_PASSWORD" ]]; then
      scan_literal "$SECRET_PASSWORD" "$REPORT/summary.json"
      case $SCAN_RC in 1) packaging_error="the literal database password survived sanitization (summary.json)" ;;
                 2) packaging_error="the sanitization scanner itself failed while checking for the literal password (summary.json; treated as a possible leak)" ;; esac
    fi
    if [[ -z "$packaging_error" ]]; then
      local id2
      for id2 in "${CONFIDENTIAL_IDENTIFIERS[@]}"; do
        [[ -n "$id2" ]] || continue
        scan_literal "$id2" "$REPORT/summary.json"
        case $SCAN_RC in 1) packaging_error="a confidential infrastructure identifier survived sanitization (summary.json)" ;;
                   2) packaging_error="the sanitization scanner itself failed while checking for a confidential identifier (summary.json; treated as a possible leak)" ;; esac
        [[ -z "$packaging_error" ]] || break
      done
    fi
  elif [[ -z "$packaging_error" ]]; then
    packaging_error="summary could not be written"
  fi
  apply_packaging_error   # a no-op if pass 1 already applied it and pass 2 found nothing new
  unset -f apply_packaging_error
  # SECRET_PASSWORD is kept (not cleared yet) through the archive re-inspection below, which needs it for
  # its own independent literal-password check; it is cleared right after that, before anything else runs.

  if [[ -n "$packaging_error" ]]; then
    # F02: produce a safe, minimal failure report instead — never the rejected files. Destroy every real
    # report file first (not just leave them alongside a warning), then write the one replacement file. No
    # filename, no content fragment, no specific check name that failed is included — only the already-generic
    # packaging_error category text, which by construction (see above) never contains a secret or confidential
    # identifier itself.
    find "$REPORT" -type f -exec shred -u {} + 2>/dev/null || find "$REPORT" -type f -delete
    {
      echo "NEXUS_DEV_DB_INIT: report withheld"
      echo "reason category: $packaging_error"
      echo "status: FAIL"
      echo "stage reached: $STAGE"
      echo "withheld at: $(now)"
      echo "run: ${GITHUB_RUN_ID:-n/a} (attempt ${GITHUB_RUN_ATTEMPT:-n/a})"
      echo "No other file from this run is included. Nothing in this run's checks implicates the migration"
      echo "inventory, the target fingerprint or the approval references themselves — only report packaging."
    } > "$REPORT/WITHHELD.txt"
  fi

  # Package whatever $REPORT now holds (the full validated report, or the minimal WITHHELD.txt above) into
  # the one zip the workflow is ever told to upload — so "no zip at $OUT_DIR" and "the zip exists" are the
  # whole decision surface outside this script; nothing partially-checked ever reaches that boundary.
  local zip_ok=1
  (cd "$OUT_DIR" && rm -f "$REPORT_NAME.zip" && zip -qr "$REPORT_NAME.zip" "$REPORT_NAME" && unzip -tq "$REPORT_NAME.zip" >/dev/null) || zip_ok=0
  if ((zip_ok)); then
    # F02 "inspect the contents of report archives": re-extract the just-built zip to a SEPARATE scratch
    # directory and re-run the same checks against what actually came out of it — not the pre-zip
    # directory a moment ago, the archive itself, in case zip somehow picked up something stale or extra.
    # Same fail-closed helpers as pass 1/2 above: a scanner error here ALSO forces zip_ok=0, never "clean".
    local unpack; unpack="$(mktemp -d "${TMP:-$OUT_DIR}/archive-check.XXXXXX" 2>/dev/null || mktemp -d)"
    if unzip -qq "$OUT_DIR/$REPORT_NAME.zip" -d "$unpack" 2>/dev/null; then
      scan_secret_shaped "$unpack"
      case $SCAN_RC in
        1) zip_ok=0; packaging_error="${packaging_error:-a secret-shaped string survived sanitization (found only on re-inspecting the built archive)}" ;;
        2) zip_ok=0; packaging_error="${packaging_error:-the sanitization scanner itself failed while re-inspecting the built archive (treated as a possible leak)}" ;;
      esac
      if ((zip_ok)) && [[ -n "$SECRET_PASSWORD" ]]; then
        scan_literal "$SECRET_PASSWORD" "$unpack"
        case $SCAN_RC in
          1) zip_ok=0; packaging_error="${packaging_error:-the literal database password survived sanitization (found only on re-inspecting the built archive)}" ;;
          2) zip_ok=0; packaging_error="${packaging_error:-the sanitization scanner itself failed while re-inspecting the built archive for the literal password (treated as a possible leak)}" ;;
        esac
      fi
      if ((zip_ok)); then
        local id3
        for id3 in "${CONFIDENTIAL_IDENTIFIERS[@]}"; do
          [[ -n "$id3" ]] || continue
          scan_literal "$id3" "$unpack"
          case $SCAN_RC in
            1) zip_ok=0; packaging_error="${packaging_error:-a confidential infrastructure identifier survived sanitization (found only on re-inspecting the built archive)}" ;;
            2) zip_ok=0; packaging_error="${packaging_error:-the sanitization scanner itself failed while re-inspecting the built archive for a confidential identifier (treated as a possible leak)}" ;;
          esac
          ((zip_ok)) || break
        done
      fi
    else
      zip_ok=0; packaging_error="${packaging_error:-the report archive could not be re-extracted for inspection}"
    fi
    rm -rf "$unpack"
  fi
  unset -f scan_secret_shaped scan_literal
  SECRET_PASSWORD=""
  if ((!zip_ok)); then
    local zip_error="${packaging_error:-the report archive could not be created or verified}"
    if [[ "$STATUS" != "FAIL" ]]; then STAGE="report"; FAIL_REASON="report generation failed: $zip_error"
    else FAIL_REASON="$FAIL_REASON; report generation failed: $zip_error"; fi
    STATUS="FAIL"
    rm -f "$OUT_DIR/$REPORT_NAME.zip" "$OUT_DIR/$REPORT_NAME.sha256"
  else
    sha256sum "$OUT_DIR/$REPORT_NAME.zip" | cut -c1-64 > "$OUT_DIR/$REPORT_NAME.sha256"
  fi
  echo >&2
  echo "==== $STATUS  (stage: $STAGE)${FAIL_REASON:+  $FAIL_REASON}" >&2
  if ((zip_ok)); then
    echo "==== report: $OUT_DIR/$REPORT_NAME.zip  sha256 $(cat "$OUT_DIR/$REPORT_NAME.sha256")" >&2
    [[ -z "$packaging_error" ]] || echo "==== this is the minimal WITHHELD report, not the full one (see reason above)" >&2
  else
    echo "==== NO ARTIFACT PRODUCED: this run leaves nothing at $OUT_DIR for any later step to publish" >&2
  fi
  [[ "$STATUS" != "FAIL" ]] && exit 0 || exit 1
}

# --prepare-only: build (or verify) the worktree and install its dependencies in a process that must never see
# either database credential — the FINAL PATCH's required fix for the credential-inheritance finding. It is
# meant to be invoked from a separate, secret-free GitHub Actions STEP (no NEXUS_PREVIEW_DATABASE_URL[_UNPOOLED]
# in that step's own env: block), because splitting it into a separate step is what actually isolates `npm ci`
# and any dependency's lifecycle script: a step's process environment is constructed fresh, at that step's own
# process start, from the job-level env: (if any) plus that step's OWN env: only — it is never inherited from a
# sibling step, however the two steps are ordered. (Running npm ci earlier *within the same step* as the
# credential-bearing run — as the previous revision of this script did in the old "stage 2b" below — has no
# such effect: that step's process already holds the credential in its environment from the moment the step
# starts, regardless of which line of the script happens to read it.) The self-check below is the backstop in
# case this is ever invoked without that step split: it refuses outright rather than silently proceeding.
if ((PREPARE_ONLY)); then
  [[ -z "${NEXUS_PREVIEW_DATABASE_URL:-}" && -z "${NEXUS_PREVIEW_DATABASE_URL_UNPOOLED:-}" ]] \
    || { echo "refused: --prepare-only must never run in a process whose environment holds a database credential (that would defeat the whole point of splitting it into a separate step)" >&2; exit 2; }
  [[ -n "$REPO" ]] || { echo "refused: --prepare-only requires --repo" >&2; exit 2; }
  [[ -n "$WORKDIR_ARG" ]] || { echo "refused: --prepare-only requires --workdir <path>" >&2; exit 2; }
  ((BASH_VERSINFO[0] > 4 || (BASH_VERSINFO[0] == 4 && BASH_VERSINFO[1] >= 4))) || die "bash >= 4.4 required"
  for t in git node npm sha256sum; do command -v "$t" >/dev/null || die "required tool missing: $t"; done
  [[ "$(node -v)" =~ ^v22\. ]] || die "Node.js 22.x required (found $(node -v))"
  [[ -d "$REPO/.git" || -f "$REPO/.git" ]] || die "--repo is not a git checkout: $REPO"
  case "$(cd "$REPO" && pwd -P)" in /mnt/*) die "--repo must be cloned inside the Linux filesystem, not under /mnt" ;; esac
  git -C "$REPO" fetch --quiet origin "$SOURCE_BRANCH" >/dev/null 2>&1 || log "git fetch failed; checking the local copy of origin/$SOURCE_BRANCH"
  git -C "$REPO" cat-file -e "$SOURCE_SHA^{commit}" 2>/dev/null || die "commit $SOURCE_SHA is not available in $REPO (git fetch failed?)"
  git -C "$REPO" merge-base --is-ancestor "$SOURCE_SHA" "origin/$SOURCE_BRANCH" || die "$SOURCE_SHA is not on the published origin/$SOURCE_BRANCH"
  [[ ! -e "$WORKDIR_ARG" ]] || die "--workdir already exists: $WORKDIR_ARG (--prepare-only creates it fresh)"
  mkdir -p "$(dirname "$WORKDIR_ARG")"
  git -C "$REPO" worktree add --quiet --detach "$WORKDIR_ARG" "$SOURCE_SHA"
  PREPARE_TMP="$(mktemp -d "${TMPDIR:-/tmp}/nexus-prepare.XXXXXXXXXX")"
  chmod 700 "$PREPARE_TMP"
  verify_inventory_at "$WORKDIR_ARG" "$PREPARE_TMP" || die "inventory verification failed for the prepared worktree"
  log "inventory verified: $MIGRATION_COUNT/$MIGRATION_COUNT checksums, tree and digest match (prepare-only)"
  (cd "$WORKDIR_ARG" && npm ci --no-audit --no-fund --loglevel=error)
  [[ -d "$WORKDIR_ARG/node_modules/.bin" ]] || die "npm ci did not populate node_modules/.bin"
  rm -rf "$PREPARE_TMP"
  echo "prepared: $WORKDIR_ARG (commit $SOURCE_SHA, dependencies installed, no database credential was present in this process)"
  exit 0
fi

# ------------------------------------------------- 1. operator environment --------------------------------------
[[ "$APPROVAL_ARG" == "$APPROVAL" ]] || { echo "refused: --approval must be exactly $APPROVAL" >&2; exit 2; }
[[ -n "$REPO" ]] || usage
if ((!PREFLIGHT_ONLY)); then
  # CI-01: the isolation reference is matched EXACTLY against the one pinned decision, not just its shape.
  [[ "$ISOLATION_APPROVAL" == "$ISOLATION_APPROVAL_REQUIRED" ]] || { echo "refused: --isolation-approval must be exactly $ISOLATION_APPROVAL_REQUIRED (see MAINTENANCE_ISOLATION.md). --preflight-only does not need it." >&2; exit 2; }
  ((ATTEST_OPTIN_ABSENT == 1)) || { echo "refused: --attest-vercel-optin-absent is required for the initialization (no Vercel token is used here; this must be independently verified by the operator immediately before dispatch)" >&2; exit 2; }
fi
case "$OUT_DIR" in /mnt/*) echo "refused: --out must be inside the Linux filesystem, not $OUT_DIR" >&2; exit 2 ;; esac
mkdir -p "$OUT_DIR"
REPORT="$OUT_DIR/$REPORT_NAME"
[[ ! -e "$REPORT" && ! -e "$OUT_DIR/$REPORT_NAME.zip" ]] || { echo "refused: a report already exists in $OUT_DIR (this script runs once)" >&2; exit 2; }
mkdir -m 700 "$REPORT"
trap on_exit EXIT
STARTED_AT="$(now)"
stage "1-environment"
echo "$APPROVAL" > "$REPORT/00-approval.txt"
grep -q $'\r' "$0" && die "this script has Windows (CRLF) line endings; re-save it with LF"
readonly MARKER_DIR="$HOME/.nexus-dev-db-init"
mkdir -p "$MARKER_DIR" && chmod 700 "$MARKER_DIR"
[[ ! -e "$MARKER_DIR/$APPROVAL.runner-started" ]] && [[ ! -e "$MARKER_DIR/$APPROVAL.started" ]] \
  || die "this approval was already used on this computer ($MARKER_DIR); a second run is not authorized"
((BASH_VERSINFO[0] > 4 || (BASH_VERSINFO[0] == 4 && BASH_VERSINFO[1] >= 4))) || die "bash >= 4.4 required"
# CI-06: no Vercel CLI dependency anywhere in this script — removed from the required-tool list, and no
# vercel invocation (link/login/whoami/env-ls/env-pull/logout) appears anywhere below.
for t in git node npm npx psql curl sha256sum perl zip unzip getent timeout stat shred mktemp; do
  command -v "$t" >/dev/null || die "required tool missing: $t"
done
[[ "$(node -v)" =~ ^v22\. ]] || die "Node.js 22.x required (found $(node -v))"
PSQL_MAJOR="$(psql --version | grep -oE '[0-9]+' | head -1)"
((PSQL_MAJOR >= 16)) || die "psql >= 16 required for sslrootcert=system (found $PSQL_MAJOR)"
((ATTEST_PROTECTION == 1)) || die "--attest-preview-protection is required (independently verified Vercel Authentication, no bypass, zero webhooks)"
((ATTEST_RETENTION == 1)) || die "--attest-history-retention is required (Neon history retention >= ${HISTORY_RETENTION_HOURS} h on the target branch)"
[[ -d "$REPO/.git" || -f "$REPO/.git" ]] || die "--repo is not a git checkout: $REPO"
case "$(cd "$REPO" && pwd -P)" in /mnt/*) die "--repo must be cloned inside the Linux filesystem, not under /mnt" ;; esac
REPO_HEAD_BEFORE="$(git -C "$REPO" rev-parse HEAD)"
REPO_STATUS_BEFORE="$(git -C "$REPO" status --porcelain | sha256sum)"
# From here on the approval is consumed: any later stop needs a new owner decision before another attempt.
if ((PREFLIGHT_ONLY)); then
  log "preflight-only: read-only stages 1-6; the approval is not consumed"
else
  ( set -o noclobber; : > "$MARKER_DIR/$APPROVAL.started" ) 2>/dev/null || die "this approval was already used on this computer"
fi
{
  echo "script version: $SCRIPT_VERSION"; echo "script sha256: $(sha256sum "$0" | cut -c1-64)"
  echo "started: $STARTED_AT"; echo "bash: $BASH_VERSION"; echo "node: $(node -v)"; echo "npm: $(npm -v)"
  echo "psql: $(psql --version)"; echo "git: $(git --version)"
  echo "os: $(uname -srm)"
  echo "runner: ${GITHUB_ACTIONS:+github-actions }${RUNNER_NAME:-unknown} run_id=${GITHUB_RUN_ID:-n/a} run_attempt=${GITHUB_RUN_ATTEMPT:-n/a}"
  echo "attestations: preview protection=yes, history retention=yes, vercel opt-in absent=$([[ "$ATTEST_OPTIN_ABSENT" == 1 ]] && echo yes || echo n/a-preflight) (operator flags, not executed checks)"
  echo "pinned Preview: <redacted-infrastructure-id> (see secret PREVIEW_URL)"
  echo "maintenance isolation approval: ${ISOLATION_APPROVAL:-none (preflight-only)}"
} > "$REPORT/01-environment.txt"

TMP="$(mktemp -d "${TMPDIR:-/tmp}/nexus-init.XXXXXXXXXX")"
case "$(cd "$TMP" && pwd -P)" in /mnt/*) die "temporary directory is on a Windows drive ($TMP); set TMPDIR to a Linux path" ;; esac
chmod 700 "$TMP"
need "$(stat -c '%a %u' "$TMP")" "700 $(id -u)" "temporary directory permissions"
log "temporary directory created (mode 700)"

# ------------------------------------------------- 2. source and inventory --------------------------------------
stage "2-source-and-inventory"
git -C "$REPO" fetch --quiet origin "$SOURCE_BRANCH" >/dev/null 2>&1 || log "git fetch failed; checking the local copy of origin/$SOURCE_BRANCH"
git -C "$REPO" cat-file -e "$SOURCE_SHA^{commit}" 2>/dev/null || die "commit $SOURCE_SHA is not available in $REPO (git fetch failed?)"
git -C "$REPO" merge-base --is-ancestor "$SOURCE_SHA" "origin/$SOURCE_BRANCH" || die "$SOURCE_SHA is not on the published origin/$SOURCE_BRANCH"
if [[ -n "$WORKDIR_ARG" ]]; then
  # Hand-off mode (FINAL PATCH, replacing the old same-process "stage 2b" below): the worktree and its
  # node_modules were already built by a separate, secret-free `--prepare-only` step — a different OS
  # process that never had either database credential in its environment (see the --prepare-only block
  # above for why that is what actually isolates `npm ci`, unlike the previous revision's in-script
  # reordering). This process does not create the worktree or run `npm ci`/any lifecycle script itself; it
  # only re-verifies, from scratch, what that other step produced, before trusting it with a live credential.
  WT="$WORKDIR_ARG"
  [[ -d "$WT/.git" || -f "$WT/.git" ]] || die "--workdir is not a git worktree: $WT (did the prepare-dependencies step run?)"
  verify_inventory_at "$WT" "$TMP" "$REPORT/02-inventory.txt" || die "inventory verification failed for the handed-off worktree (see 02-inventory.txt)"
  [[ -d "$WT/node_modules/.bin" ]] || die "node_modules/.bin is missing from the handed-off worktree (did the prepare-dependencies step run?)"
  log "inventory verified: $MIGRATION_COUNT/$MIGRATION_COUNT checksums, tree and digest match (worktree + dependencies handed off by a separate, secret-free step)"
else
  # No --workdir: local/rehearsal use only (test/nexus-dev-db-init.rehearsal.sh), kept for backward
  # compatibility — the real GitHub Actions workflow always passes --workdir and uses the branch above.
  # `npm ci` below still runs in THIS process; that is safe here only because this fallback path is never
  # given a database credential either (CI-01's secrets are read no earlier than stage 3, further below).
  WT="$TMP/wt"
  git -C "$REPO" worktree add --quiet --detach "$WT" "$SOURCE_SHA"
  verify_inventory_at "$WT" "$TMP" "$REPORT/02-inventory.txt" || die "inventory verification failed (see 02-inventory.txt)"
  log "inventory verified: $MIGRATION_COUNT/$MIGRATION_COUNT checksums, tree and digest match"
  stage "2b-dependencies"
  (cd "$WT" && npm ci --no-audit --no-fund --loglevel=error) > "$TMP/npm.log" 2>&1 || { sanitize "$TMP/npm.log"; cp "$TMP/npm.log" "$REPORT/02b-npm-ci.log"; die "npm ci failed"; }
  log "dependencies installed"
fi

# ------------------------------------------------- 3. dedicated credentials only --------------------------------
stage "3-credentials"
# CI-06: no Vercel CLI anywhere in this stage. The two dedicated values arrive directly as env vars (GitHub
# Environment secrets, released only after the required-reviewer approval for this job). They are read into
# this shell exactly once, immediately written to 0600 files by extract.js below, and then unset from this
# shell's own environment (see "unset" after the node invocation) — dependencies were already installed in
# stage 2b, before either secret ever existed in this process, so no subprocess spawned from here on can
# inherit them unless explicitly wrapped by db_env/clean_env.
: "${NEXUS_PREVIEW_DATABASE_URL:?NEXUS_PREVIEW_DATABASE_URL env var is required}"
: "${NEXUS_PREVIEW_DATABASE_URL_UNPOOLED:?NEXUS_PREVIEW_DATABASE_URL_UNPOOLED env var is required}"
cat > "$TMP/extract.js" <<'EOF'
// Reads the two dedicated values directly from the process environment (no Vercel pull, no other vars ever
// in scope), validates them, writes dedicated.env + pg_service.conf. Never reads or writes a connection
// string to argv (visible in the process list) — only via env (this call) and 0600 files (its output).
const fs = require("fs");
const [outEnv, outSvc, outInfo, role, db, sslroot, outDbEnv] = process.argv.slice(2);
const vars = { NEXUS_PREVIEW_DATABASE_URL: process.env.NEXUS_PREVIEW_DATABASE_URL, NEXUS_PREVIEW_DATABASE_URL_UNPOOLED: process.env.NEXUS_PREVIEW_DATABASE_URL_UNPOOLED };
const fail = (msg) => { console.error(msg); process.exit(3); };
const parse = (name) => {
  const raw = vars[name]; if (!raw) fail(`${name} is missing`);
  if (/[\s"'\\]/.test(raw)) fail(`${name} contains whitespace, quotes or backslashes`);
  let u; try { u = new URL(raw); } catch { fail(`${name} is not a URL`); }
  if (u.protocol !== "postgresql:" && u.protocol !== "postgres:") fail(`${name}: protocol`);
  const allowed = new Set(["sslmode", "channel_binding"]);
  for (const k of u.searchParams.keys()) if (!allowed.has(k.toLowerCase())) fail(`${name}: parameter '${k}' is not allowed`);
  if (u.searchParams.getAll("sslmode").length !== 1 || !/^(require|verify-full)$/.test(u.searchParams.get("sslmode"))) fail(`${name}: sslmode=require (or verify-full) required exactly once`);
  const user = decodeURIComponent(u.username), password = decodeURIComponent(u.password), database = decodeURIComponent(u.pathname.slice(1));
  if (user !== role) fail(`${name}: role is not ${role}`);
  if (database !== db) fail(`${name}: database is not ${db}`);
  if (!password) fail(`${name}: password missing`);
  return { host: u.hostname.toLowerCase(), port: u.port || "5432", user, password, database, cb: u.searchParams.get("channel_binding") };
};
const pooled = parse("NEXUS_PREVIEW_DATABASE_URL"), direct = parse("NEXUS_PREVIEW_DATABASE_URL_UNPOOLED");
const label = (h) => h.split(".")[0], rest = (h) => h.split(".").slice(1).join(".");
if (/-pooler$/.test(label(direct.host))) fail("the direct variable names a pooled host");
if (label(pooled.host) !== `${label(direct.host)}-pooler` || rest(pooled.host) !== rest(direct.host)) fail("the pooled host is not the -pooler twin of the direct host");
if (pooled.port !== direct.port || pooled.password !== direct.password) fail("the pooled and direct credentials differ");
fs.writeFileSync(outEnv, `NEXUS_PREVIEW_DATABASE_URL="${vars.NEXUS_PREVIEW_DATABASE_URL}"\nNEXUS_PREVIEW_DATABASE_URL_UNPOOLED="${vars.NEXUS_PREVIEW_DATABASE_URL_UNPOOLED}"\n`, { mode: 0o600 });
// Node children (runner, verifier) get the session option through PGOPTIONS, read by node-postgres at connect time.
fs.writeFileSync(outDbEnv, `DATABASE_URL='${vars.NEXUS_PREVIEW_DATABASE_URL}'\nDATABASE_URL_UNPOOLED='${vars.NEXUS_PREVIEW_DATABASE_URL_UNPOOLED}'\nPGOPTIONS='-c default_transaction_read_only=off'\n`, { mode: 0o600 });
const section = (name, extra) => [`[${name}]`, `host=${direct.host}`, `port=${direct.port}`, `dbname=${direct.database}`, `user=${direct.user}`,
  `password=${direct.password}`, `sslmode=verify-full`, `sslrootcert=${sslroot}`, `sslsni=1`, ...(direct.cb ? [`channel_binding=${direct.cb}`] : []),
  `connect_timeout=15`, `application_name=nexus-dev-db-init`, ...extra, ``];
fs.writeFileSync(outSvc, [...section("nexus", ["options=-c default_transaction_read_only=off"]), ...section("nexus_plain", []),
  ...section("nexus_probe", ["options=-c statement_timeout=123457"])].join("\n"), { mode: 0o600 });
fs.writeFileSync(outInfo, `${direct.host}\n${direct.port}\n${direct.password}\n`, { mode: 0o600 });
console.log(`pulled variables: ${Object.keys(vars).length}; extracted: NEXUS_PREVIEW_DATABASE_URL, NEXUS_PREVIEW_DATABASE_URL_UNPOOLED (all others discarded)`);
console.log(`direct: role ${direct.user}, database ${direct.database}, port ${direct.port}, sslmode ${direct.cb ? "require + channel_binding=" + direct.cb : "require"}; pooled: -pooler twin of the direct host`);
EOF
node "$TMP/extract.js" "$TMP/dedicated.env" "$TMP/pg_service.conf" "$TMP/info" "$TARGET_ROLE" "$TARGET_DATABASE" "$PSQL_SSLROOTCERT" "$TMP/db.env" \
  > "$REPORT/03-credentials.txt" 2>&1 || { cat "$REPORT/03-credentials.txt" >&2; die "dedicated credentials invalid (see 03-credentials.txt)"; }
# CI-06: the step's own environment is scrubbed of both values the instant they are safely on disk (0600),
# before anything else in this process (or a child it spawns unwrapped, e.g. npm ci in stage 4) can see them.
unset NEXUS_PREVIEW_DATABASE_URL NEXUS_PREVIEW_DATABASE_URL_UNPOOLED
{ read -r DB_HOST; read -r DB_PORT; read -r SECRET_PASSWORD; } < "$TMP/info"
shred -u "$TMP/info" 2>/dev/null || rm -f "$TMP/info"
# Additional check (final patch): register the raw password with the runner's own live-log masker, directly
# to stdout (never through log(), never into a report file — this line must not itself be something sanitize()
# has to clean up later). From this point on, the GitHub Actions runner redacts $SECRET_PASSWORD from this
# job's visible log output even if something later in this script accidentally echoes it raw — defense in
# depth underneath sanitize(), not instead of it. A no-op outside GitHub Actions (prints a literal, harmless
# line when run locally/in rehearsal).
printf '::add-mask::%s\n' "$SECRET_PASSWORD"
echo "credentials read directly from the job environment (no Vercel pull); removed from this shell's environment: yes" >> "$REPORT/03-credentials.txt"
echo "Vercel MIGRATE_ALLOW_NON_PRODUCTION (pre-run): NOT independently verified in this job (no Vercel token is used here, by design); attested by the operator immediately before dispatch (--attest-vercel-optin-absent)" >> "$REPORT/03-credentials.txt"
log "only the dedicated pair kept (0600 files in the temporary directory); removed from the shell environment"

# ------------------------------------------------- 4. identity and connectivity ---------------------------------
stage "4-identity-and-connectivity"
FP_OUT="$(db_env bash -c 'cd "$0" && npx tsx scripts/migration-guard.ts --fingerprint' "$WT" 2>&1)" || die "fingerprint helper failed"
DIRECT_LINE="$(grep -P '^DATABASE_URL_UNPOOLED\t' <<<"$FP_OUT" || true)"
POOLED_LINE="$(grep -P '^DATABASE_URL\t' <<<"$FP_OUT" || true)"
need "$DIRECT_LINE" "$(printf 'DATABASE_URL_UNPOOLED\t%s\tdirect\trole=%s' "$TARGET_FINGERPRINT" "$TARGET_ROLE")" "direct endpoint fingerprint and role"
TAB=$'\t'
[[ "$POOLED_LINE" == *"${TAB}pooled${TAB}role=${TARGET_ROLE}" ]] || die "the pooled variable is not a pooled endpoint for $TARGET_ROLE"
[[ "$POOLED_LINE" != *"$TARGET_FINGERPRINT"* ]] || die "the pooled variable has the direct fingerprint"
getent hosts "$DB_HOST" >/dev/null || die "DNS: the database host does not resolve from this computer"
timeout 10 bash -c 'exec 3<>"/dev/tcp/$0/$1"' "$DB_HOST" "$DB_PORT" 2>/dev/null || die "TCP: cannot reach the database host on port $DB_PORT (firewall/VPN?)"
TLS_OUT="$(psqlq -A -t -F'|' -c "SELECT ssl, version, cipher FROM pg_stat_ssl WHERE pid = pg_backend_pid()" 2>&1)" \
  || { printf '%s\n' "$TLS_OUT" > "$REPORT/04-tls-error.txt"; sanitize "$REPORT/04-tls-error.txt"; die "TLS connection with certificate and hostname verification (verify-full, sslrootcert=$PSQL_SSLROOTCERT) failed"; }
[[ "$TLS_OUT" == t\|* ]] || die "the session is not encrypted"
{
  echo "$FP_OUT"
  echo "DNS resolution: ok"; echo "TCP $DB_PORT: ok"
  echo "psql TLS: sslmode=verify-full, sslrootcert=$PSQL_SSLROOTCERT (certificate chain + hostname verified)"
  echo "pg_stat_ssl (ssl|protocol|cipher): $TLS_OUT"
  echo "migration runner TLS: node-postgres sslmode=require => full certificate + hostname verification; NODE_TLS_REJECT_UNAUTHORIZED cannot be inherited (clean environment)"
} > "$REPORT/04-identity-connectivity.txt"
log "fingerprint, role, DNS, TCP and verified TLS ok"

# ------------------------------------------------- 5. read-only preflight ---------------------------------------
stage "5-preflight"
PRE="$(psqlq -A -t -F'|' -c "BEGIN READ ONLY" -c "
SELECT current_database(), current_user, current_setting('server_version_num')::int / 10000, current_setting('server_version'),
       pg_is_in_recovery(), (SELECT datdba::regrole::text FROM pg_database WHERE datname = current_database()),
       CASE WHEN EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'neon_superuser') THEN pg_has_role(current_user, 'neon_superuser', 'member') END,
       has_database_privilege(current_database(), 'CREATE'), has_schema_privilege('public', 'CREATE'),
       (SELECT count(*) FROM pg_available_extensions WHERE name IN ('vector', 'pgcrypto', 'citext')),
       (SELECT count(*) FROM pg_tables WHERE schemaname = 'public'), to_regclass('public.schema_migrations') IS NOT NULL" -c "ROLLBACK")"
IFS='|' read -r P_DB P_ROLE P_MAJOR P_VERSION P_REPLICA P_OWNER P_NEONSU P_DBCREATE P_SCHEMACREATE P_EXT P_TABLES P_HASMIG <<<"$PRE"
{
  echo "database=$P_DB"; echo "role=$P_ROLE"; echo "server_version=$P_VERSION"; echo "read_replica=$P_REPLICA"; echo "database_owner=$P_OWNER"
  echo "neon_superuser_member=$P_NEONSU"; echo "database_create=$P_DBCREATE"; echo "public_create=$P_SCHEMACREATE"
  echo "required_extensions_available=$P_EXT/3"; echo "public_tables=$P_TABLES"; echo "has_schema_migrations=$P_HASMIG"
} > "$REPORT/05-preflight.txt"
need "$P_DB" "$TARGET_DATABASE" "server-reported database"
need "$P_ROLE" "$TARGET_ROLE" "server-reported role"
need "$P_MAJOR" "$TARGET_PG_MAJOR" "PostgreSQL major version"
need "$P_REPLICA" "f" "must be the primary (not a read replica)"
need "$P_OWNER" "$TARGET_ROLE" "database owner"
# Fingerprint (stage 4), verified TLS (stage 4) and server-reported identity (above) all match: the target is verified.
TARGET_VERIFIED=1
log "target verified: authorized fingerprint, verified TLS, server-reported database/role/version/primary/owner"
need "$P_NEONSU" "t" "neon_superuser membership (needed for CREATE EXTENSION)"
need "$P_DBCREATE|$P_SCHEMACREATE" "t|t" "database and public-schema CREATE privileges"
need "$P_EXT" "3" "vector, pgcrypto and citext available"
need "$P_TABLES" "0" "public tables (database must be empty)"
need "$P_HASMIG" "f" "migration history table must not exist"
db_env bash -c 'cd "$0" && npx tsx scripts/test-db/verify-migration-state.ts --env-file "$1" --expect empty --expect-fingerprint "$2" --expect-count "$3" --expect-last "$4"' \
  "$WT" "$TMP/dedicated.env" "$TARGET_FINGERPRINT" "$MIGRATION_COUNT" "$MIGRATION_LAST" > "$REPORT/05-verify-empty.json" 2>&1 \
  || die "verifier --expect empty failed (see 05-verify-empty.json)"
grep -q '"ok": true' "$REPORT/05-verify-empty.json" || die "verifier did not report ok"
# The maintenance isolation needs session options (-c ...) to reach the server, for psql AND node-postgres.
OPT_PSQL="$(psql_probe -A -t -c "SHOW statement_timeout")"
cat > "$TMP/optprobe.js" <<'EOF'
const { Client } = require(process.argv[2] + "/node_modules/pg");
(async () => { const c = new Client({ connectionString: process.env.DATABASE_URL_UNPOOLED }); await c.connect();
  const r = await c.query("SHOW statement_timeout"); console.log(r.rows[0].statement_timeout); await c.end(); })()
  .catch((e) => { console.error(e.message); process.exit(1); });
EOF
OPT_NODE="$(db_env env PGOPTIONS='-c statement_timeout=123457' node "$TMP/optprobe.js" "$WT" 2>/dev/null | tail -1)" || OPT_NODE="error"
printf 'session options honoured (psql -c statement_timeout=123457): %s\nsession options honoured (node-postgres PGOPTIONS): %s\n' "$OPT_PSQL" "$OPT_NODE" >> "$REPORT/05-preflight.txt"
need "$OPT_PSQL" "123457ms" "the endpoint must honour session options from psql (needed by the maintenance isolation)"
need "$OPT_NODE" "123457ms" "the endpoint must honour session options from node-postgres (needed by the maintenance isolation)"
log "preflight ok: empty PostgreSQL $P_MAJOR primary, owner and privileges as required"

# ------------------------------------------------- 6. concurrent-write safeguard -------------------------------
stage "6-no-concurrent-writes"
# Unauthenticated GET, no redirects followed. Valid deployment-protection evidence = HTTP 401 from Vercel's edge
# (Server: Vercel) carrying Vercel's SSO challenge (_vercel_sso_nonce cookie or a vercel.com/sso-api link).
# Anything else, including an application-level 401 or any other 4xx/5xx, is not accepted.
probe() { # path label
  local h="$TMP/probe-$2.headers" b="$TMP/probe-$2.body" code
  code="$(clean_env curl -sS --proto '=https' --max-time 20 -D "$h" -o "$b" -w '%{http_code}' "$PREVIEW_URL$1" 2>/dev/null)" || code="error"
  local server sso=no
  server="$(grep -i '^server:' "$h" 2>/dev/null | tail -1 | cut -d: -f2- | tr -d ' \r')"
  if grep -qi '^set-cookie: *_vercel_sso_nonce=' "$h" 2>/dev/null || grep -q 'vercel\.com/sso-api' "$b" 2>/dev/null; then sso=yes; fi
  echo "GET $1 -> HTTP $code, server=${server:-none}, vercel-sso-challenge=$sso"
  [[ "$code" == 401 && "${server,,}" == vercel && "$sso" == yes ]]
}
PROBE_OK=1
PROBE="$(probe / root)" || PROBE_OK=0
PROBE_API="$(probe /api/auth/me api)" || PROBE_OK=0
CRONS="$(node -e 'const c=(JSON.parse(require("fs").readFileSync(process.argv[1]+"/vercel.json","utf8")).crons||[]);console.log(c.map(x=>x.path+" "+x.schedule).join("; ")||"none")' "$WT")"
QUIET_LOG=""
for ((i = 1; i <= QUIET_SAMPLES; i++)); do
  S="$(psqlq -A -t -F'|' -c "SELECT count(*) FILTER (WHERE usename IS DISTINCT FROM 'cloud_admin'), count(*) FILTER (WHERE usename = 'cloud_admin')
        FROM pg_stat_activity WHERE datname = current_database() AND pid <> pg_backend_pid() AND backend_type = 'client backend'")"
  QUIET_LOG+="sample $i $(now): other client sessions=${S%%|*} (platform cloud_admin=${S##*|})"$'\n'
  [[ "${S%%|*}" == "0" ]] || { printf '%s' "$QUIET_LOG" > "$REPORT/06-concurrency.txt"; die "another client session is connected to $TARGET_DATABASE; wait until it is gone (the Preview pooler closes idle sessions) and do not use the Preview"; }
  if ((i < QUIET_SAMPLES)); then sleep "$QUIET_INTERVAL"; fi
done
{
  echo "pinned Preview: $PREVIEW_URL"
  echo "unauthenticated probe: $PROBE"
  echo "unauthenticated probe: $PROBE_API"
  echo "vercel.json crons: $CRONS (Vercel runs cron jobs only for Production deployments; none can run against this Preview database)"
  echo "background workers: none persistent (serverless functions run only for an incoming request, which protection blocks)"
  echo "webhooks / bypass: independently attested zero project webhooks, no automation or deployment bypass (operator flag)"
  printf '%s' "$QUIET_LOG"
} > "$REPORT/06-concurrency.txt"
((PROBE_OK)) || die "the Preview did not return valid deployment-protection evidence for both probes ($PROBE; $PROBE_API)"
log "Preview protected (Vercel SSO challenge on both probes), no Preview cron, no other session for $((QUIET_SAMPLES * QUIET_INTERVAL - QUIET_INTERVAL)) s"

# ------------------------------------------------- 7. temporary authorization (worktree only) -------------------
if ((PREFLIGHT_ONLY)); then
  STATUS="PREFLIGHT-PASS"; stage "preflight-done"
  log "PREFLIGHT-PASS: stages 1-6 passed; nothing was written; run again without --preflight-only to initialize"
  exit 0
fi
# ------------------------------------------------- 6b. maintenance isolation (owner decision) --------------------
stage "6b-maintenance-isolation"
[[ "$(isolation_state)" == "absent" ]] || die "a database-level default_transaction_read_only setting already exists; not touching it"
ISOLATION_SET=1
psqlq -c "$ISOLATION_SQL_SET"
need "$(isolation_state)" "on" "maintenance isolation recorded in the catalog"
need "$(psql_plain -A -t -c "SHOW default_transaction_read_only")" "on" "a new session without options must default to read-only"
need "$(psqlq -A -t -c "SHOW default_transaction_read_only")" "off" "this script's own sessions must be read-write"
OTHERS="$(psqlq -A -t -c "SELECT count(*) FROM pg_stat_activity WHERE datname = current_database() AND pid <> pg_backend_pid() AND backend_type = 'client backend' AND usename IS DISTINCT FROM 'cloud_admin'")"
{
  echo "owner decision: $ISOLATION_APPROVAL"
  echo "applied $(now): $ISOLATION_SQL_SET"
  echo "catalog: default_transaction_read_only=on for database $TARGET_DATABASE"
  echo "new session without options: default_transaction_read_only=on (application writes refused)"
  echo "this script's sessions: default_transaction_read_only=off (explicit session option)"
  echo "other client sessions right after applying (must be 0; older sessions would keep the old default): $OTHERS"
} > "$REPORT/06b-maintenance-isolation.txt"
need "$OTHERS" "0" "no other session may exist once the isolation is applied"
log "maintenance isolation active: every new session without an explicit override is read-only"

stage "7-temporary-authorization"
node -e 'const f=process.argv[1]+"/config/migration-targets.json",fs=require("fs"),c=JSON.parse(fs.readFileSync(f,"utf8"));
c.isolated.push({label:"INIT-ONLY nexus-development (remove after initialization)",fingerprint:process.argv[2],endpoint:"direct",contexts:["local"],roles:[process.argv[3]]});
fs.writeFileSync(f,JSON.stringify(c,null,2)+"\n")' "$WT" "$TARGET_FINGERPRINT" "$TARGET_ROLE"
need "$(git -C "$WT" status --porcelain)" " M config/migration-targets.json" "only the target configuration may change"
need "$(git -C "$WT" diff --numstat | tr '\t' ' ')" "11 0 config/migration-targets.json" "the temporary entry must be exactly 11 added lines"
git -C "$WT" diff > "$REPORT/07-temporary-authorization.diff"
log "temporary local-only entry added in the disposable worktree"

# ------------------------------------------------- 8. guard authorization ---------------------------------------
stage "8-guard"
GUARD_RC=0
GUARD_OUT="$(db_env env MIGRATION_CONTEXT=local MIGRATE_ALLOW_NON_PRODUCTION=1 bash -c 'cd "$0" && npx tsx scripts/migration-guard.ts --direct' "$WT" 2>&1)" || GUARD_RC=$?
printf '%s\nexit=%s\n' "$GUARD_OUT" "$GUARD_RC" > "$REPORT/08-guard.txt"
need "$GUARD_RC" "0" "guard exit code"
[[ "$GUARD_OUT" == *"(DATABASE_URL_UNPOOLED) GD1 → run: approved isolated target (context: local)"* ]] || die "guard did not authorize GD1"
log "guard: GD1 approved isolated target (local)"

# ------------------------------------------------- 9. T0 and the single run -------------------------------------
stage "9-migration"
T0="$(now)"
T0_LSN="$(psqlq -A -t -c "SELECT pg_current_wal_lsn()" 2>/dev/null || echo unavailable)"
printf 'T0=%s\nT0_WAL_LSN=%s\nrestore window ends (T0 + %s h)=%s\nNeon project=%s branch=%s\n' "$T0" "$T0_LSN" "$HISTORY_RETENTION_HOURS" \
  "$(date -u -d "@$(( $(date -u -d "$T0" +%s) + HISTORY_RETENTION_HOURS * 3600 ))" +%Y-%m-%dT%H:%M:%SZ)" "$NEON_PROJECT" "$NEON_BRANCH" > "$REPORT/09-t0.txt"
( set -o noclobber; : > "$MARKER_DIR/$APPROVAL.runner-started" ) 2>/dev/null || die "the runner was already started once for this approval"
RUNNER_STARTED=1
log "T0=$T0 LSN=$T0_LSN; starting the migration runner (exactly once, no retry)"
trap - ERR; set +e
db_env env MIGRATION_CONTEXT=local MIGRATE_ALLOW_NON_PRODUCTION=1 MIGRATE_EXPECT_FINGERPRINT="$TARGET_FINGERPRINT" \
  MIGRATE_EXPECT_COUNT="$MIGRATION_COUNT" MIGRATE_EXPECT_LAST="$MIGRATION_LAST" \
  bash -c 'cd "$0" && npx tsx scripts/migrate.ts' "$WT" > "$TMP/migrate.log" 2>&1
RUNNER_RC=$?
set -e; trap 'on_err $LINENO "$BASH_COMMAND"' ERR
sanitize "$TMP/migrate.log"
{ echo "# migration runner output (sanitized), started $T0, exit $RUNNER_RC"; cat "$TMP/migrate.log"; } > "$REPORT/10-migration.log"
need "$RUNNER_RC" "0" "migration runner exit code"
grep -q "^\[migrate\] done — $MIGRATION_COUNT applied, 0 already up to date\$" "$TMP/migrate.log" || die "runner did not report '$MIGRATION_COUNT applied, 0 already up to date'"
need "$(grep -c '^\[migrate\] applying ' "$TMP/migrate.log")" "$MIGRATION_COUNT" "number of 'applying' lines"
log "runner finished: $MIGRATION_COUNT applied"

# ------------------------------------------------- 10. post-initialization checks (read-only) ------------------
stage "10-verification"
db_env bash -c 'cd "$0" && npx tsx scripts/test-db/verify-migration-state.ts --env-file "$1" --expect complete --expect-fingerprint "$2" --expect-count "$3" --expect-last "$4"' \
  "$WT" "$TMP/dedicated.env" "$TARGET_FINGERPRINT" "$MIGRATION_COUNT" "$MIGRATION_LAST" > "$REPORT/11-verify-complete.json" 2>&1 \
  || die "verifier --expect complete failed (see 11-verify-complete.json)"
for k in '"ok": true' '"complete": true' "\"appliedCount\": $MIGRATION_COUNT" "\"last\": \"$MIGRATION_LAST\"" '"missing": []' '"extra": []' '"mismatched": []' "\"publicTables\": $EXPECTED_PUBLIC_TABLES"; do
  grep -qF "$k" "$REPORT/11-verify-complete.json" || die "verifier: expected $k"
done
psqlq -A -t -c "BEGIN READ ONLY" -c "SELECT checksum || '  ' || name FROM schema_migrations ORDER BY name COLLATE \"C\"" -c "ROLLBACK" > "$TMP/applied.txt"
{ echo "# schema_migrations checksums vs authorized inventory"; diff "$TMP/inventory.expected" "$TMP/applied.txt" && echo "identical: $MIGRATION_COUNT/$MIGRATION_COUNT, no missing, no extra, no mismatch"; echo; cat "$TMP/applied.txt"; } \
  > "$REPORT/12-applied-checksums.txt" 2>&1 || true
diff -q "$TMP/inventory.expected" "$TMP/applied.txt" >/dev/null || die "applied checksums differ from the authorized inventory"
SCHEMA="$(psqlq -A -t -F'|' -c "BEGIN READ ONLY" -c "
WITH _d(item) AS (
SELECT 'ext '||extname FROM pg_extension WHERE extname IN ('vector','pgcrypto','citext')
UNION ALL SELECT 'col '||c.relname||'.'||a.attname||' '||format_type(a.atttypid,a.atttypmod)||CASE WHEN a.attnotnull THEN ' NOT NULL' ELSE '' END
  FROM pg_class c JOIN pg_namespace n ON n.oid=c.relnamespace JOIN pg_attribute a ON a.attrelid=c.oid
  WHERE n.nspname='public' AND c.relkind IN ('r','p') AND a.attnum>0 AND NOT a.attisdropped
UNION ALL SELECT 'con '||c.relname||'.'||k.conname||' '||k.contype::text
  FROM pg_constraint k JOIN pg_class c ON c.oid=k.conrelid JOIN pg_namespace n ON n.oid=c.relnamespace WHERE n.nspname='public' AND k.contype <> 'n'
UNION ALL SELECT 'idx '||t.relname||'.'||i.relname
  FROM pg_index x JOIN pg_class i ON i.oid=x.indexrelid JOIN pg_class t ON t.oid=x.indrelid JOIN pg_namespace n ON n.oid=t.relnamespace WHERE n.nspname='public'
UNION ALL SELECT 'fn '||p.proname||'('||pg_get_function_identity_arguments(p.oid)||')'
  FROM pg_proc p JOIN pg_namespace n ON n.oid=p.pronamespace WHERE n.nspname='public' AND NOT EXISTS (SELECT 1 FROM pg_depend d WHERE d.objid=p.oid AND d.deptype='e')
UNION ALL SELECT 'trg '||c.relname||'.'||g.tgname
  FROM pg_trigger g JOIN pg_class c ON c.oid=g.tgrelid JOIN pg_namespace n ON n.oid=c.relnamespace WHERE n.nspname='public' AND NOT g.tgisinternal
UNION ALL SELECT 'view '||viewname FROM pg_views WHERE schemaname='public')
SELECT (SELECT count(*) FROM _d), (SELECT md5(string_agg(item, E'\n' ORDER BY item COLLATE \"C\")) FROM _d),
  (SELECT string_agg(k||'='||n, ' ' ORDER BY k) FROM (SELECT split_part(item,' ',1) k, count(*) n FROM _d GROUP BY 1) z)" -c "ROLLBACK")"
printf 'objects|digest|by_kind\n%s\nexpected:\n%s\n' "$SCHEMA" "$EXPECTED_SCHEMA" > "$REPORT/13-schema-digest.txt"
need "$SCHEMA" "$EXPECTED_SCHEMA" "schema digest"
psqlq -A -t -F'=' -c "BEGIN READ ONLY" -c "SELECT table_name, (xpath('/row/c/text()', query_to_xml(format('SELECT count(*) AS c FROM public.%I', table_name), false, true, '')))[1]::text
  FROM information_schema.tables WHERE table_schema = 'public' AND table_type = 'BASE TABLE' ORDER BY table_name COLLATE \"C\"" -c "ROLLBACK" > "$TMP/counts.txt"
NONZERO="$(grep -v '=0$' "$TMP/counts.txt" | tr '\n' ' ' | sed 's/ $//')"
{ echo "tables: $(wc -l < "$TMP/counts.txt")"; echo "non-empty: $NONZERO"; echo "expected non-empty: $EXPECTED_SEEDED"; echo; cat "$TMP/counts.txt"; } > "$REPORT/14-reference-counts.txt"
need "$(wc -l < "$TMP/counts.txt" | tr -d ' ')" "$EXPECTED_PUBLIC_TABLES" "public base tables"
need "$NONZERO" "$EXPECTED_SEEDED" "only migration-seeded reference data (no customer or synthetic records)"
POST="$(psqlq -A -t -c "SELECT count(*) FROM pg_stat_activity WHERE datname = current_database() AND pid <> pg_backend_pid() AND backend_type = 'client backend' AND usename IS DISTINCT FROM 'cloud_admin'")"
echo "other client sessions after verification ($(now)): $POST" >> "$REPORT/06-concurrency.txt"
need "$POST" "0" "no other session may appear during initialization and verification"
echo "Vercel MIGRATE_ALLOW_NON_PRODUCTION (post-run): NOT independently re-verified in this job (no Vercel token is used here, by design); confirm separately via the Vercel dashboard or 'vercel env ls' before relying on it" > "$REPORT/15-vercel-opt-in.txt"
reset_isolation || die "the maintenance isolation could not be reset and verified"
{ echo "reset $(now): $ISOLATION_SQL_RESET"; echo "catalog entry: absent"; echo "new session without options: default_transaction_read_only=off"; } >> "$REPORT/06b-maintenance-isolation.txt"
log "maintenance isolation removed and verified"
FINDINGS+=("V4 (idempotent re-run) intentionally skipped: a second runner invocation is not authorized.")
STATUS="PASS"
stage "done"
log "PASS: 46 applied, checksums identical, schema digest and reference data as expected"
