# LOCAL_PROGRESS

"Local" here means Claude Code's hosted checkout, not the owner's computer.

- **Timestamp (Riyadh):** 2026-12-04, about 15:45.
- **Repository, branch, base:**
  - repository: `mohamedwaheedmohamed544-droid/agent-claude` at `/home/user/agent-claude`;
  - branch: `personalization/hosted-integration`, **local only, not pushed**;
  - base: `origin/main` `b55a1b258ed4e018675a1a77d00081c80ead3fff`.
- **Local commits (oldest first):**
  - `be1e2ee`: 0.0a (cherry-pick of `0f4c82c`);
  - `84622fc`: 0.1 (cherry-pick of `2582d1c`);
  - `d72dd2e`: 0.0b guarded test resets;
  - `1680785`: onboarding relevance and internal HR;
  - `b33b6b9`: sign-up footer fix on mobile;
  - plus the docs commit that adds this folder.
- **Current work package:** onboarding remediation and safety work are done. COP is waiting for owner decisions.
- **Completed, with evidence:**
  - 0.0a, 0.1 and 0.0b recovered or implemented.
  - Full unit suite: **73 files, 688 tests passed**.
  - E2E: **79/80 on the full run**. The one failure was a pre-existing mobile overflow; after the fix, 17/17 pass in the affected projects.
  - Build, typecheck and lint are clean.
  - Details: `PERSONALIZATION_TEST_REPORT.md`.
- **Local app:** `next start` on port 3000 inside the hosted workspace, against `nexus_dev`, with the mock LLM. `GET /api/health` returned `{"status":"ok", "database":"ok", "migrationsApplied":46, "pgvector":true, "aiMode":"mock"}`. **It cannot be reached from the owner's computer**: there is no verified preview or forwarded URL.
- **Security findings:**
  - Test resets trusted a "test" substring in the URL. Fixed.
  - The runner could forge a disposable marker in a database it owns. Fixed by the superuser-ownership check, found by a live test.
  - No unresolved failures.
- **Open product and environment gates:**
  - D-P1: starter workforce and leftover departments.
  - D-P2: context questions at sign-up.
  - COP 1.1: D2, D2a, D10, D21, D22, D26, D28.
  - 0.11: mechanism scope and the production fingerprint.
  - Release: BLK-8, 9, 10, 13, 14, 15, 16.
- **Next independent approved task:** a CI-ready local workflow draft (handover §8.1). Then 0.11, P-1 or P-2, as soon as the owner decides.
- **Remote publication (authorized by the owner on 2026-12-04: "make it to branches ... not merged til I approved"):** these branches were pushed. No pull request was opened, nothing was merged, and nothing was deployed by Claude.
  - `personalization/pr-0.0b-safe-test-infrastructure`
  - `personalization/onb-1-onboarding-relevance`
  - `personalization/hosted-integration`
  - `personalization/up-1-capability-registry`
  - The repository is **public**, and Vercel may build previews (BLK-16 is unverified).
- **Direction update (2026-12-04): universal personalization.** UP-1 (capability registry, generic resolver, parameterized tests) is done. The consolidated plan is in `UNIVERSAL_PERSONALIZATION_PLAN.md`, and the module matrix in `UNIVERSAL_MODULE_TRACEABILITY.md`. Latest results: unit **74 files, 887 passed**; affected E2E **22 passed**.
- **QA review of UP-1 (2026-12-04):** all 12 findings addressed; see §0 of `UNIVERSAL_PERSONALIZATION_PLAN.md`. Code commit `145a62c`: **full regression passed** (unit 75 files, 929 tests; E2E 80 of 80, all projects; scale 5 of 5; build OK). CI draft (`.github/workflows/ci.yml`) is manual-only and has not been run remotely. Coverage model: `CAPABILITY_COVERAGE_MODEL.md`.

## Reproduce

```bash
sudo -u postgres bash scripts/test-db/provision-local.sh        # once, local PostgreSQL 15+ with pgvector
npm ci
export NEXUS_ALLOW_TEST_DB_RESET=1                              # explicit opt-in for disposable resets
npx vitest run                                                  # unit and integration tests (nexus_test)
npm run build && npx playwright test --trace off                # E2E (nexus_e2e, port 3100)
DATABASE_URL=postgres://nexus_test_runner@127.0.0.1:5432/nexus_dev npx tsx scripts/migrate.ts
DATABASE_URL=postgres://nexus_test_runner@127.0.0.1:5432/nexus_dev NEXUS_LLM_PROVIDER=mock NEXUS_ALLOW_MOCK=1 \
  ANTHROPIC_MODEL=mock-model NEXUS_ENCRYPTION_KEY=$(openssl rand -hex 32) npx next start -p 3000
```
