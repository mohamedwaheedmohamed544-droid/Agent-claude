#!/usr/bin/env bash
# workflow-shell-regression-test.sh -- F02 (2026-12-07 pre-push security correction). Extracts the "Guard
# pre-check" and "Actual controlled initialization" run: blocks VERBATIM from
# .github/workflows/preview-db-init.yml and proves both defects ChatGPT independently reproduced, and that the
# fix actually closes them -- not just that the new code "looks right".
#
# Defect 1: GD11's exit code 78, from a command substitution assigned directly ("OUT=$(cmd); CODE=$?"), under
# bash's errexit (-e, which GitHub Actions' run: steps already apply), aborts the script AT THAT LINE -- CODE=$?
# never executes, so CODE is never 78: the script exits before the guard's actual decision is even inspected.
# Fix: `set +e` immediately before the substitution, `set -e` immediately after capturing $?.
#
# Defect 2: `cmd | tee file` reports `tee`'s own exit status (always 0, since tee itself did not fail) unless
# `pipefail` is active, silently masking `cmd`'s real failure. Fix: `set -o pipefail`, explicit, not assumed.
#
# Never touches a real GitHub Actions run, a real migration, or any real credential.
set -Eeuo pipefail
WORKFLOW="${1:?usage: workflow-shell-regression-test.sh <path-to-.github/workflows/preview-db-init.yml>}"
WORK="$(mktemp -d)"
trap 'rm -rf "$WORK"' EXIT
PASS=0 FAIL=0
check() { if [[ "$2" == "$3" ]]; then echo "PASS: $1"; PASS=$((PASS+1)); else echo "FAIL: $1 (expected [$2] got [$3])"; FAIL=$((FAIL+1)); fi; }

python3 -c "
import yaml
with open('$WORKFLOW') as f:
    doc = yaml.safe_load(f)
for step in doc['jobs']['init']['steps']:
    if step.get('name','').startswith('Guard pre-check'):
        open('$WORK/guard_precheck.sh', 'w').write(step['run'])
    if step.get('name','').startswith('Actual controlled initialization'):
        open('$WORK/migrate_step.sh', 'w').write(step['run'])
"
[[ -s "$WORK/guard_precheck.sh" ]] || { echo "could not find the Guard pre-check step"; exit 1; }
[[ -s "$WORK/migrate_step.sh" ]] || { echo "could not find the Actual controlled initialization step"; exit 1; }
bash -n "$WORK/guard_precheck.sh"
bash -n "$WORK/migrate_step.sh"

echo "===================================================================="
echo "DEFECT 1 DEMONSTRATION: the OLD pattern (no set +e around the capture)"
echo "        under errexit, a 78-exit command substitution aborts before CODE=\$? runs"
echo "===================================================================="
cat > "$WORK/fake_guard_exit78.sh" <<'EOF'
#!/usr/bin/env bash
echo "[migration-guard] GD11 -> skip: isolated target without opt-in: build only"
exit 78
EOF
chmod +x "$WORK/fake_guard_exit78.sh"

cat > "$WORK/old_buggy_pattern.sh" <<EOF
#!/usr/bin/env bash
set -Eeuo pipefail
OUT="\$("$WORK/fake_guard_exit78.sh" 2>&1)"; CODE=\$?
echo "REACHED: CODE=\$CODE"
EOF
chmod +x "$WORK/old_buggy_pattern.sh"
set +e; "$WORK/old_buggy_pattern.sh" > "$WORK/old.out" 2>&1; OLD_RC=$?; set -e
check "old pattern: script aborts (nonzero) instead of handling GD11's exit code" "true" "$([[ $OLD_RC -ne 0 ]] && echo true || echo false)"
check "old pattern: never reaches the 'REACHED' line (CODE=\$? never ran)" "false" "$(grep -q REACHED "$WORK/old.out" && echo true || echo false)"

echo
echo "===================================================================="
echo "DEFECT 1 FIX VERIFICATION: the committed guard pre-check block, run against a fake guard"
echo "        that exits 78, correctly reaches and evaluates CODE=78"
echo "===================================================================="
cat > "$WORK/new_pattern_runner.sh" <<EOF
#!/usr/bin/env bash
set -Eeuo pipefail
npx() { "$WORK/fake_guard_exit78.sh"; }  # stand in for 'npx tsx scripts/migration-guard.ts'
export -f npx
$(cat "$WORK/guard_precheck.sh")
echo "REACHED-END-OF-BLOCK"
EOF
chmod +x "$WORK/new_pattern_runner.sh"
set +e; OUT2="$(bash "$WORK/new_pattern_runner.sh" 2>&1)"; RC2=$?; set -e
check "fixed pattern: reaches the end of the block (GD11 recognized as the expected outcome, not a crash)" "true" "$(grep -qF 'REACHED-END-OF-BLOCK' <<<"$OUT2" && echo true || echo false)"
check "fixed pattern: exit code 0 (GD11/78 was the EXPECTED result, block does not itself fail)" "0" "$RC2"

echo
echo "===================================================================="
echo "DEFECT 2 DEMONSTRATION: cmd | tee file WITHOUT pipefail masks a real failure as exit 0"
echo "===================================================================="
cat > "$WORK/failing_migrate.sh" <<'EOF'
#!/usr/bin/env bash
echo "[migrate] applying 001_init.sql"
echo "[migrate] FATAL: connection terminated unexpectedly" >&2
exit 1
EOF
chmod +x "$WORK/failing_migrate.sh"
set +e; ( set +o pipefail; "$WORK/failing_migrate.sh" | tee "$WORK/masked.log" >/dev/null ); MASKED_RC=$?; set -e
check "WITHOUT pipefail: the pipeline's exit code is tee's (0), masking the real failure" "0" "$MASKED_RC"

echo
echo "===================================================================="
echo "DEFECT 2 FIX VERIFICATION: the committed migrate step (set -Eeuo pipefail, no tee at all --"
echo "        captured to a file via redirection only) correctly fails when the runner fails"
echo "===================================================================="
cat > "$WORK/new_migrate_runner.sh" <<EOF
#!/usr/bin/env bash
npx() { "$WORK/failing_migrate.sh"; }  # stand in for 'npx tsx scripts/migrate.ts'
export -f npx
$(cat "$WORK/migrate_step.sh")
EOF
chmod +x "$WORK/new_migrate_runner.sh"
set +e; bash "$WORK/new_migrate_runner.sh" >"$WORK/new_migrate.out" 2>&1; NEW_RC=$?; set -e
check "fixed migrate step: propagates the real failure (nonzero), not tee's success" "true" "$([[ $NEW_RC -ne 0 ]] && echo true || echo false)"

echo
echo "===================================================================="
echo "RESULT: $PASS passed, $FAIL failed"
echo "===================================================================="
[[ "$FAIL" == 0 ]]
