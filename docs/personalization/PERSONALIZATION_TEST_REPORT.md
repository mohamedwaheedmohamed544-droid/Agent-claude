# Personalization — test report

## Environment

- Claude Code hosted workspace (Linux, Ubuntu 24.04). **This is not the owner's computer.**
- Toolchain: Node 22.23.5, npm 10.9.9, Next.js 16.4.6, Vitest 5, Playwright 1.63.0 with the pre-installed Chromium.
- Database: **local** PostgreSQL 16.15 on 127.0.0.1:5432, with pgvector 0.6.0, pgcrypto and citext installed in the `extensions` schema.
  - The disposable databases `nexus_test`, `nexus_e2e`, `nexus_scale_test` and `nexus_signup_race_test` are provisioned by `scripts/test-db/provision-local.sh` and owned by `nexus_test_runner` (not a superuser).
  - `nexus_dev` is for the running app.
  - No remote database, no Vercel, no Neon, no production credentials.
  - All model calls go to the mock provider (`NEXUS_LLM_PROVIDER=mock`). **This says nothing about live model quality.**
- Pre-existing databases `nexus_test` and `nexus_e2e`, left by earlier runs in this container, were **renamed** to `*_legacy_20261204`, not dropped.

## Runs

All times are UTC on 2026-12-04, on branch `personalization/hosted-integration`.

| # | Command | Code under test | Result | Exit |
|---|---|---|---|---|
| 1 | `npx vitest run tests/db-reset-guard.test.ts` **without** `NEXUS_ALLOW_TEST_DB_RESET` | 0.0b working tree | Global setup refused: "NEXUS_ALLOW_TEST_DB_RESET=1 is required". **Nothing was reset.** | 1 (expected) |
| 2 | `NEXUS_ALLOW_TEST_DB_RESET=1 npx vitest run tests/db-reset-guard.test.ts` (first run) | 0.0b working tree | 46 passed, **1 failed**: the runner could forge a marker in a database it owns. Fixed with the superuser-ownership check. | 1 |
| 3 | Same as #2 | 0.0b, fixed | **47 passed** | 0 |
| 4 | `npm run typecheck` / `npm run lint` | 0.0b | 0 errors / 0 errors, 12 warnings (all pre-existing, in untouched files) | 0 / 0 |
| 5 | `NEXUS_ALLOW_TEST_DB_RESET=1 npx vitest run` (full suite) | main + 0.0a + 0.1 + 0.0b, 12:15–12:16 | **72 files, 669 tests passed**, 0 failed, 0 skipped (73.0 s) | 0 |
| 6 | Same as #5 | + onboarding relevance (`1680785` content), 12:20–12:21 | **73 files, 688 tests passed**, 0 failed, 0 skipped (74.1 s) | 0 |
| 7 | `npm run build` (plain `next build`, no `DATABASE_URL`; `vercel-build` was **not** used) | as #6 | Success | 0 |
| 8 | `NEXUS_ALLOW_TEST_DB_RESET=1 npx playwright test --trace off` (all 20 projects), 12:21–12:30 | as #6 | **79 passed, 1 failed**: the new mobile check found 60 px of horizontal overflow on sign-up step 3 | 1 |
| 9 | Diagnosis (Playwright probe against the app on port 3000) | as #6 | The overflow is **pre-existing**: the `auth-form.tsx` footer, unchanged from main. It happens even with the new chip hidden. | — |
| 10 | `npx playwright test --project=onboarding-relevance --project=onboarding --project=mobile --project=responsive --project=desktop` | + footer fix (`b33b6b9`) | **17 passed**, 0 failed | 0 |

| 11 | `npx vitest run tests/capabilities-universal.test.ts tests/onboarding-recommend.test.ts tests/onboarding-engine.test.ts` | UP-1 registry and resolver (first run) | 235 passed, **6 failed**. Two were real resolver bugs: for an individual, the organization-only penalty overrode an explicit function or selection. Four were test expectations that were too narrow. All fixed. | 1 |
| 12 | Same as #11 | UP-1, fixed | **241 passed** | 0 |
| 13 | `NEXUS_ALLOW_TEST_DB_RESET=1 npx vitest run` (full suite), 13:1x UTC | UP-1 | **74 files, 887 tests passed**, 0 failed, 0 skipped | 0 |
| 14 | `npm run build`, then `npx playwright test --project=onboarding-relevance --project=onboarding --project=mobile --project=responsive --project=desktop --project=agents`, 13:15–13:20 UTC | UP-1 | **22 passed**, 0 failed | 0 |

| 15 | **Full regression, code of commit `145a62c`** (run on the working tree before the commit; only `docs/` and `.github/` changed afterwards), 13:30–13:41 UTC: <ul><li>`NEXUS_ALLOW_TEST_DB_RESET=1 npx vitest run`</li><li>`npm run build`</li><li>`npx playwright test --trace off` (**all projects**)</li><li>`npx vitest run --config vitest.scale.config.mts` on `nexus_scale_test`</li></ul> | UP-1 review fixes, UX-1, UX-2, UP-2 | **Unit: 75 files, 929 passed.** **Build: OK.** **E2E: 80 passed**, 0 failed, 0 skipped, all projects. **Scale: 1 file, 5 passed.** | 0 / 0 / 0 / 0 |

| 16 | `bash scripts/test-db/provision-selftest.sh` (as postgres) | QA-15 provisioning | **23 passed**, 0 failed (first run: 22 passed, 1 refused through a SQL error instead of its message; fixed) | 0 |
| 17 | **Full regression, code of commit `6ddffd7`** (only `docs/` and `README.md` changed afterwards), 13:55–14:06 UTC: <ul><li>provisioning self-test</li><li>re-provision</li><li>`npx vitest run`</li><li>`npm run build`</li><li>`npx playwright test --trace off` (**all projects**)</li><li>scale suite</li></ul> | QA-13 to QA-18 | **Self-test 23/23. Unit: 75 files, 1,036 passed. Build OK. E2E: 80 passed**, 0 failed, 0 skipped. **Scale: 5 passed.** | 0 / 0 / 0 / 0 / 0 |

| 18 | **Full regression, WF-1, code of `d70ceb2`**: provisioning self-test, unit, build, **all** E2E projects, scale | WF-1 | Self-test 23/23. **Unit 76 files, 1,060 passed. Build OK. E2E 81 passed. Scale 5 passed.** (The first WF-1 run had 2 E2E failures: a dashboard field that never existed, `active`, and the mock planner's hard-coded starter slugs; both fixed.) | 0 |
| 19 | **Full regression, ONB-2 + UP-8, code of `b16092c`** | ONB-2, UP-8 | Self-test 23/23. **Unit 77 files, 1,309 passed. Build OK. E2E 84 passed. Scale 5 passed.** (The new combination tests found that 13 industries without affinities produced empty suggestions; fixed with a neutral fallback.) | 0 |
| 20 | **Full regression, UP-4, code of `ca55d9e`** | UP-4 | Self-test 23/23. **Unit 78 files, 1,313 passed. Build OK. E2E 84 passed. Scale 5 passed.** | 0 |

| 21 | **Full regression, third QA review fixes, code of `2688213`** | QA-19 to QA-24 | Self-test 23/23. **Unit 79 files, 1,322 passed. Build OK. E2E 84 passed. Scale 5 passed.** | 0 |
| 22 | `NEXUS_ALLOW_TEST_DB_RESET=1 npx vitest run` (first full run after the fourth-review fixes) | Workforce lock v1 | 80 files passed, **1 failed**: `agent-management` "connection pool safety". The first lock held an application connection while waiting, so 8 parallel creations exhausted the 5-connection pool. **A real regression, caught by the existing suite.** Fixed: in-process queue (waiters hold no connection) plus the advisory lock on a separate 2-connection lock pool. Two pool tests added. | 1 |
| 23 | **Full regression, fourth QA review fixes** | Items 1, 2, 5, 6 (code) | Self-test 23/23. **Unit 81 files, 1,340 passed. Build OK.** **E2E 84 passed**, 0 failed (all projects). **Scale 5 passed.** Lint 0 errors; typecheck clean. | 0 |
| 24 | **Full regression, COP PR-1.1, code of `6b9b892`** (branch `personalization/cop-pr-1.1`) | PR-1.1 | Lint 0 errors; typecheck clean. **Unit 87 files, 1,530 passed** (190 new COP tests). `skills-acceptance` 22/22 (§8.13 gate). **Build OK. E2E 84 passed. Scale 5 passed.** | 0 |
| 25 | **Workforce lock validation and full regression, code of `2bdd051`** (branch `personalization/workforce-lock-pooler`) | Transaction-scoped lock | Lock validation 12/12 (direct + local PgBouncer transaction mode); the reviewed session lock fails 6/12. **Unit 82 files, 1,352 passed** (pooler cases enabled). **Build OK. E2E 84 passed. Scale 5 passed.** See `WORKFORCE_LOCK_VALIDATION.md`. | 0 |
| 26 | **Full regression, PR-0.11, code of `a301412`** (branch `personalization/pr-0.11-migration-guard`) | Migration guard | Lint 0 errors; typecheck clean. Provisioning self-test 23/23. **Unit 83 files, 1,430 passed** (guard tests included; the test harness migrates through the guard). **Build OK. E2E 84 passed** (E2E database migrated through the guard). **Scale 5 passed.** DP6, DP7, DP13, DP15 not performed (external evidence). | 0 |
| 27 | Combined regression on the first integration head `c30336b` | Integration | **Not valid as evidence.** A container restart left an earlier copy of the run alive, and the two runs overlapped on the same test databases (self-test 1/23 in the overlapping copy; E2E port collision). It also surfaced a real lint error from the lock branch (`require()` in the pooler probe), which earlier summaries had missed because only the last lint line was printed. Fixed in `6afd4c1`. | — |
| 28 | **Clean combined regression, integration head `15c204c`** (`personalization/cop-integration`: PR-1.1, lock, PR-0.11 and the checkpoint follow-ups) | Combined | Lint **0 errors** (12 pre-existing warnings); typecheck clean; provisioning self-test 23/23. **Unit 90 files, 1,651 passed** (pooler cases enabled). `skills-acceptance` 22/22. **Build OK.** Scale 5 passed. E2E first run: 73 passed, **1 failed** (`admin-skills`: "navigation interrupted by another navigation"; file and admin panel unchanged since the reviewed checkpoint), 10 did not run (dependent project). `admin-skills` repeated ×3: 33/33. **Full E2E re-run: 84 passed.** | 0 (E2E after re-run) |
| 29 | **Full regression on PostgreSQL 18, integration head `4ed73a7`** | Bound-session lock, MIG-D1 B, run lock, race fix | **PostgreSQL 18.7 + pgvector 0.8.7** (Docker `pgvector/pgvector:pg18`, host network, listening on 127.0.0.1 only; the reset guard sees loopback). Provisioning self-test 23/23 (inside the container). Lint 0 errors; typecheck clean. **Unit 90 files, 1,676 passed** (pooler cases on, PgBouncer → PG18). `skills-acceptance` 22/22. **Build OK. E2E 84 passed. Scale 5 passed.** First attempt refused by the reset guard (published Docker port = non-loopback); the guard is unchanged, and the container now uses the host network. | 0 |
| 30 | **Combined regression on PostgreSQL 18, integration head `209afea`** (bound-session lock, MIG-D1 B, P2, run lock, race fix) | Combined | PostgreSQL 18.7 + pgvector 0.8.7 (loopback). Self-test 23/23. Lint 0 errors; typecheck clean. **Unit 91 files, 1,692 passed** (pooler cases on). Skills 22/22. **Build OK. E2E 84 passed** (no flake). **Scale 5 passed.** | 0 |
| 31 | **Same commit `209afea` on PostgreSQL 16** | Combined | PostgreSQL 16.15 + pgvector 0.6.0. Self-test 23/23. Lint 0 errors; typecheck clean. **Unit 91 files, 1,692 passed.** Skills 22/22. **Build OK. E2E 84 passed. Scale 5 passed.** | 0 |

Local databases were recreated with provisioning v2 before run #17; the v1 databases had no provenance and are now refused by design.

After the footer fix, the other 15 E2E projects (api, tenancy, hardening, admin-panel, billing, customer-billing, admin-skills, mfa, organizations, data, learning, workflows, agents, office, skills-hidden) were **not re-run**. Their last result is run #8, where all of them passed. The fix changes one CSS class on the sign-up page.

## New and changed tests

| Test | What it proves |
|---|---|
| `tests/db-reset-guard.test.ts` (47) | Refuses each of these before connecting:<ul><li>missing opt-in;</li><li>hosted indicators;</li><li>libpq overrides;</li><li>remote or pooler hosts, and a host that merely contains "localhost";</li><li>other ports;</li><li>a "test" substring alone;</li><li>the dev database, or another suite's database;</li><li>a superuser;</li><li>URL parameters.</li></ul>No connection is opened when the pre-check fails. On a live connection it refuses: no marker; the wrong database; a superuser; a marker forged by the runner. The runner cannot alter the marker. |
| `tests/onboarding-recommend.test.ts` (19) | <ul><li>Catalogue integrity and bilingual labels.</li><li>Legacy keys unchanged.</li><li>Every industry: suggestions and the rest together cover every area exactly once.</li><li>Recruitment & HR: HR areas first, no sales or tenders.</li><li>Neutral default.</li><li>Tenders only for consulting.</li><li>Deterministic.</li><li>No silent loss of selections.</li><li>The server accepts any valid key.</li><li>Internal HR → `hr`, client recruitment → `recruitment`.</li><li>An HR-only blueprint has the HR Coordinator and no Business Development or proposal roles.</li></ul> |
| `e2e/onboarding-relevance.spec.ts` (4) | Real browser: <ul><li>HR context ordering;</li><li>"Show all" by keyboard;</li><li>a selection survives collapsing, Back and an industry change;</li><li>the proposal = 1 agent (HR Coordinator), 0 Business Development or proposal agents;</li><li>"Other" is neutral;</li><li>Arabic RTL;</li><li>390 px with no overflow.</li></ul> |
| `tests/signup-race.test.ts` | Now resets a pre-provisioned database through the guard (it used to `DROP/CREATE DATABASE`) |

## Not executed

- The scale suite before run #15. It ran in #15 and passed.
- COP Appendix A tests beyond PR-1.1 (PR-1.2 onward is not implemented). Route-level tests (PM8, AZ routes) are PR-1.5.
- Live provider tests.
- Anything against Vercel or Neon.
- The 14-scenario acceptance matrix (handover §11). The resolver and proposal path is covered for every capability, industry and function combination by parameterized tests. Browser scenarios cover HR, "Other", consulting, the cross-workspace switch and the workforce-change refresh. Individual and multi-function browser journeys wait for ONB-2 (approved, not built).
- GitHub Actions: the workflow is manual-only and has never been run remotely. Its reporter flags and failure-summary parser were verified locally.

## Screenshots

`onboarding-hr-en.png`, `onboarding-hr-ar.png` and `onboarding-hr-mobile.png`, generated by the Playwright spec with `QA_SCREENSHOTS` set.
