#!/usr/bin/env bash
# artifact-validation-gate-test.sh — executable regression test for B06 (2026-12-07 integration review).
#
# Extracts the ACTUAL "Independent artifact-validation gate" step's run: block from the real workflow file
# (never a reimplementation of it, so this test can never silently drift from what the workflow actually runs)
# and runs it against synthetic, disposable scenarios -- no real report, no real credentials, no GitHub Actions
# infrastructure. Proves the gate does what B06 asked for: never publish merely because a file exists, and an
# interruption before the report script's own final validation step cannot cause publication.
set -Eeuo pipefail
WORKFLOW="${1:?usage: artifact-validation-gate-test.sh <path-to-.github/workflows/preview-db-init.yml>}"
WORK="$(mktemp -d)"
trap 'rm -rf "$WORK"' EXIT

python3 -c "
import yaml, sys
d = yaml.safe_load(open('$WORKFLOW'))
for s in d['jobs']['init']['steps']:
    if s.get('name','').startswith('Independent artifact-validation'):
        open('$WORK/gate.sh', 'w').write(s['run'])
        sys.exit(0)
sys.exit('step not found')
" || { echo "FAIL: could not extract the validation-gate step from $WORKFLOW (renamed or removed?)" >&2; exit 2; }
[[ -s "$WORK/gate.sh" ]] || { echo "FAIL: extracted gate.sh is empty" >&2; exit 2; }

PASS=0 FAIL=0
check() { if [[ "$2" == "$3" ]]; then echo "PASS: $1"; PASS=$((PASS+1)); else echo "FAIL: $1 (expected [$2] got [$3])"; FAIL=$((FAIL+1)); fi; }

run_gate() { # out_dir
  # GITHUB_OUTPUT is append-only and "last value for a given name wins" -- the gate script itself writes
  # validated=false unconditionally up front, then validated=true only on the one success path further down
  # (exactly as GitHub Actions' real $GITHUB_OUTPUT is written to and read). Take the LAST line, not the first.
  local out_dir="$1" ghout="$WORK/github_output"
  : > "$ghout"
  OUT_DIR="$out_dir" GITHUB_OUTPUT="$ghout" bash "$WORK/gate.sh" >/dev/null 2>&1 || true
  grep '^validated=' "$ghout" | tail -1 | cut -d= -f2
}
run_gate_zip_path() { # out_dir -- the exact validated_zip_path output, or empty if never written
  local out_dir="$1" ghout="$WORK/github_output"
  : > "$ghout"
  OUT_DIR="$out_dir" GITHUB_OUTPUT="$ghout" bash "$WORK/gate.sh" >/dev/null 2>&1 || true
  grep '^validated_zip_path=' "$ghout" | tail -1 | cut -d= -f2-
}

echo "===================================================================="
echo "CASE 1: no report directory at all -> never validated"
echo "===================================================================="
check "no OUT_DIR: validated=false" "false" "$(run_gate "$WORK/does-not-exist")"
echo

echo "===================================================================="
echo "CASE 2: report directory exists but no zip was ever produced -> never validated"
echo "===================================================================="
mkdir -p "$WORK/empty-report"
check "empty report dir, no zip: validated=false" "false" "$(run_gate "$WORK/empty-report")"
echo

echo "===================================================================="
echo "CASE 3 (B06, the interruption scenario): a zip EXISTS but its paired .sha256 file is MISSING --"
echo "        simulates a process killed between writing the zip and finishing its own validation."
echo "        This is exactly the case the previous workflow shape (bare glob + if-no-files-found: ignore)"
echo "        would have published."
echo "===================================================================="
mkdir -p "$WORK/interrupted"
echo "partial content, process was killed before this was even a real zip" > "$WORK/interrupted/REPORT.zip"
check "zip with no .sha256 (interrupted): validated=false" "false" "$(run_gate "$WORK/interrupted")"
echo

echo "===================================================================="
echo "CASE 4: a zip exists with a .sha256 file, but the hash does NOT match the actual file --"
echo "        (tampered, truncated, or corrupted after the .sha256 was written) -> never validated"
echo "===================================================================="
mkdir -p "$WORK/mismatched"
echo "real content" > "$WORK/mismatched/REPORT.zip"
echo "0000000000000000000000000000000000000000000000000000000000000000" > "$WORK/mismatched/REPORT.sha256"
check "zip with mismatched .sha256: validated=false" "false" "$(run_gate "$WORK/mismatched")"
echo

echo "===================================================================="
echo "CASE 5: a zip exists with a .sha256 file that DOES match, and the zip is a genuinely valid archive"
echo "        (unzip -tq passes) -> validated=true -- the only case upload-artifact should ever run for"
echo "===================================================================="
mkdir -p "$WORK/valid/inner" "$WORK/valid"
echo "sample report content" > "$WORK/valid/inner/report.txt"
(cd "$WORK/valid" && zip -qr REPORT.zip inner)
sha256sum "$WORK/valid/REPORT.zip" | cut -d' ' -f1 > "$WORK/valid/REPORT.sha256"
check "genuinely valid zip + matching sha256: validated=true" "true" "$(run_gate "$WORK/valid")"
check "validated_zip_path output is the exact, specific file (item 2)" "$WORK/valid/REPORT.zip" "$(run_gate_zip_path "$WORK/valid")"
echo

echo "===================================================================="
echo "CASE 5b (final surgical patch, item 2): the SAME genuinely valid, properly validated zip as case 5,"
echo "        but with a SECOND, unrelated, never-validated zip ALSO present in the report directory --"
echo "        reproduces what ChatGPT reported (a successful validation alongside an additional unvalidated"
echo "        archive). Before this fix, 'find ... | head -1' would validate one and silently ignore the"
echo "        other, while upload-artifact's old *.zip glob would have published BOTH anyway."
echo "===================================================================="
mkdir -p "$WORK/two-archives/inner"
echo "sample report content" > "$WORK/two-archives/inner/report.txt"
(cd "$WORK/two-archives" && zip -qr REPORT.zip inner)
sha256sum "$WORK/two-archives/REPORT.zip" | cut -d' ' -f1 > "$WORK/two-archives/REPORT.sha256"
echo "an unrelated archive this gate never validated" > "$WORK/two-archives/unexpected-inner.txt"
(cd "$WORK/two-archives" && zip -q UNEXPECTED.zip unexpected-inner.txt)
check "two archives present: validated=false (refuses to guess or publish either)" "false" "$(run_gate "$WORK/two-archives")"
check "two archives present: no validated_zip_path is ever emitted" "" "$(run_gate_zip_path "$WORK/two-archives")"
echo

echo "===================================================================="
echo "CASE 6: a zip exists with a CORRECTLY matching .sha256 (so case 4's check alone would pass) but the"
echo "        zip itself is not actually a valid archive (corrupted bytes that happen to still hash to"
echo "        whatever is in the .sha256 file written for them) -> the independent unzip -tq check catches it"
echo "===================================================================="
mkdir -p "$WORK/corrupt-but-matching"
printf 'PK\x03\x04not a real zip, just starts like one' > "$WORK/corrupt-but-matching/REPORT.zip"
sha256sum "$WORK/corrupt-but-matching/REPORT.zip" | cut -d' ' -f1 > "$WORK/corrupt-but-matching/REPORT.sha256"
check "matching sha256 but corrupt zip: validated=false" "false" "$(run_gate "$WORK/corrupt-but-matching")"

echo
echo "===================================================================="
echo "RESULT: $PASS passed, $FAIL failed"
echo "===================================================================="
[[ "$FAIL" == 0 ]]
