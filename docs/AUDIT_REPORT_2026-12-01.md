# Nexus AI: platform audit, functional testing and remediation (2026-12-01)

**Scope:** the whole repository on branch `claude/new-session-jfvrsz-move-admin`, based on `main` at `a3def01`.

**Out of scope, per the brief:**
- moving the admin panel to its own domain (its routing at `/admin-panel` is unchanged);
- billing, payments and any financial module.

All tests ran against isolated local PostgreSQL databases (`nexus_test`, `nexus_e2e`, a throw-away `nexus_verify`) with the deterministic mock AI provider. No production data was read or changed, and no real AI, OAuth or payment calls were made.

## 1. Issues found and fixed

| # | Severity | Issue | Where | Fix | Evidence |
|---|---|---|---|---|---|
| 1 | **High** (in production before this work) | Saving any one workspace setting reset every other setting to its default. Zod 4 applies field defaults inside `.partial()`, so the parsed patch carried a value for every key. Saving the workspace name could switch off an active emergency stop and wipe the budgets, cost limit, retention, optimizer and disabled tools. | `src/app/api/settings/route.ts` (`PATCH`) | Only the keys the client sent are applied. | e2e `hardening.spec.ts` "saving one setting leaves the others untouched". The test was run against the old code and **failed**; it passes with the fix. |
| 2 | Medium | If one stored setting failed validation (for example after a rule change), *all* settings fell back to defaults. That silently turned off the emergency stop, budgets and disabled tools. | `src/lib/settings.ts` (`parseSettings`) | Only the invalid field falls back; it is logged as `settings.invalid_fields_reset`. | `tests/settings-parse.test.ts` (2) |
| 3 | Medium | Daily cron: an exception in an unguarded step (stale-task recovery, approval expiry, pruning) aborted every later step. | `src/app/api/cron/tick/route.ts` | Every job is isolated and logged on failure (`cron.job_failed`). Extended in section 7 (structured results, HTTP 500 on a critical failure). | `tests/cron.test.ts` (added in section 7) |
| 4 | Low | Expired admin panel sessions were only removed when someone signed in. | same | The cron now prunes them. | Code review |
| 5 | Low | `pg` logged a SECURITY WARNING on every cold start for Neon URLs (`sslmode=require`). The same URL would quietly get weaker libpq semantics in pg 9. | `src/lib/db.ts` | `sslmode=require/prefer/verify-ca` is normalized to `verify-full`, which is what pg already enforces, so behavior is identical. | `tests/db-ssl.test.ts` (3, including "no warning emitted") |
| 6 | Low (defense in depth) | "Run schedule now" updated `last_run_at` by id only. It was not exploitable, because ownership is checked first. | `src/lib/schedules/store.ts` (`runScheduleNow`) | The update is scoped to the workspace. | Cross-tenant e2e (below) |
| 7 | High (introduced and caught in this session, never deployed) | The admin panel's new Usage page crashed: the chart components required the customer session. | `src/components/analytics/charts.tsx`, `format.ts` | Switched to the session-independent translation hook. | e2e `admin-panel.spec.ts`, plus a page-error guard on every panel test |
| 8 | Medium | Responsive layout: grids with no explicit single column sized themselves to their widest content and scrolled sideways. | `/agents/new` (phone +703px, tablet +281px) in `src/components/agent-management/builder.tsx`; `/integrations` in Arabic on phone (+8px) in `src/app/(app)/integrations/page.tsx`; admin Platform health and Usage on phone (+123px) in `platform-health-view.tsx` and `usage-view.tsx` | `grid-cols-[minmax(0,1fr)]` on small screens. | New `e2e/responsive.spec.ts`: failed before the fix, 4/4 after |
| 10 | **Critical** (npm advisory) | `cross-spawn` 7.0.6: command injection when spawning batch files on Windows (GHSA-ghv9-86vm-4v8m). Pulled in transitively via eslint and cross-env. | `package-lock.json` | Upgraded to 7.1.2, a patch release; lockfile change only. | `npm audit --omit=dev`: no high or critical findings remain |
| 11 | Medium | On phones, any table with a screen-reader-only header label widened the whole page. The label is absolutely positioned and escaped the table's scroll box (scrollWidth 828px at 390px). Found on the admin Usage page once tool data existed. | `src/components/ui.tsx` (`Table`) | The table's scroll wrapper is `relative`, so these labels stay inside it. Applies to every table in the app. | `e2e/responsive.spec.ts` now seeds wide data; 4/4 pass |
| 9 | Owner request | Customers could change the AI models, providers and tools, and could see technical analytics (model usage, tool outcomes, API requests, system health). | `src/components/settings/*`, `analytics-dashboard.tsx` | Removed from the customer UI. `PATCH /api/settings` refuses `ai`, `models` and `disabledTools` (403 `managed_by_platform`). New admin page `/admin-panel/usage` (`GET /api/admin/usage`). | e2e `admin-panel.spec.ts` |

## 2. Reviewed, no defect found

- **Authorization surface:** all 125 API routes are wrapped. They use `publicRoute`, `userRoute`, `workspaceRoute`, `adminRoute` or `adminPublicRoute`, or a timing-safe `CRON_SECRET` check (cron), or are the public health probe. Every public route is rate-limited.
- **Tenant isolation:** the lookups by id use already-scoped ids. The existing cross-tenant test was extended to schedules, workflows, triggers, invitations, work items, task trace and feedback. No leak was found and tenant A's data stayed intact.
- **CSRF:** same-origin check on writes, `SameSite` cookies. The admin cookie is `Strict`.
- **XSS:** markdown links are restricted to http(s) and app paths. No other raw HTML rendering exists apart from the nonce'd theme script. The CSP uses a per-request nonce and `strict-dynamic`; API responses carry `default-src 'none'`.
- **Files:**
  - downloads are sent as attachments with `nosniff`;
  - uploads use an extension allowlist and a size limit;
  - OOXML files pass a zip-bomb guard;
  - files are scoped to the workspace.
- **SSRF:** outbound fetches go through `src/lib/security/net.ts`, which checks every redirect hop. Integration calls are allow-listed to the providers' hosts.
- **Secrets:** webhook trigger secrets are compared in constant time against hashes. The client bundles were scanned: only variable *names* appear, in help texts.
- **Admin panel:**
  - environment credentials with constant-time comparison;
  - per-IP lockout;
  - mandatory TOTP with a QR code, replay protection, an encrypted secret and hashed one-time recovery codes;
  - sessions end when the credentials change;
  - hash-chained, append-only audit log.
- **Code health:** no TODO/FIXME markers and no unreferenced modules.

## 3. Tests actually executed (final run on this branch)

| Check | Result |
|---|---|
| `tsc --noEmit` | pass |
| `eslint` | 0 errors; 10 warnings: in-app navigation via `window.location` (intentional full reloads) |
| `next build` (Next.js 16.4.6, Turbopack) | pass |
| Migrations on an empty database, run twice | 31 applied, then 0 (idempotent) |
| Vitest (unit + integration on real PostgreSQL) | **433 / 433** passed, 52 files |
| Playwright end-to-end, full suite (production build) | **60 / 60** passed in 9.4 minutes (final run, after all fixes) |
| `npm audit --omit=dev` | after the fix: 2 moderate (`uuid` via `exceljs`, buffer-argument edge case); no high or critical |

Suites covered by Playwright:
- API: auth, CSRF, roles, emergency stop, approvals bound to parameters, cron secret;
- tenancy (2 tests), hardening (6);
- MFA for customers;
- admin panel (8), covering:
  - sign-in, QR set-up, recovery codes and reset;
  - customers;
  - the full subscription-state lifecycle as the customer sees it;
  - models & tools, usage, health, audit integrity and lockout;
- organizations, data export/deletion, learning, workflows, onboarding;
- desktop UI in EN/AR, light and dark;
- mobile drawer;
- responsive (4, phone and tablet, EN/AR, with seeded data);
- agents and the 3D office.

## 4. Not verified, and why

- **Vercel runtime logs:** the Vercel connection's team access had expired and the re-authorization link was not used; the production URL is not reachable from this sandbox. Production errors after deploy were not reviewed.
- **Real AI providers** (Anthropic, OpenAI, Gemini), **real OAuth integrations** (Google, Microsoft, HubSpot) and **real e-mail**: these were not exercised. Tests use the mock provider and no third-party credentials.
- **Admin panel modules named in the brief that do not exist:** agent management, API configuration/access, and global system settings beyond AI policy and tools. They were not built, to keep the scope.
- **Billing / payments:** out of scope.

## 5. Remaining risks and recommendations

1. **Background execution cadence:** scheduled tasks and stalled-task recovery run on the daily cron (`vercel.json`: `0 3 * * *`) and opportunistically on user activity. An idle workspace's schedules can run late. Recommendation: a more frequent Vercel schedule if the plan allows it.
2. **Admin panel first sign-in:** until two-step verification is set up, the password alone opens the panel, and whoever sets up 2FA first controls it. It should be set up immediately after configuring the credentials (documented in `docs/ADMIN_PANEL.md`).
3. **Dependency advisory:** 2 moderate advisories (`uuid` via `exceljs`). Upgrade when `exceljs` ships a fix.
4. **Production log review:** re-authorize the Vercel connection so runtime errors can be reviewed after the next deploy.

## 6. Build and deployment status

- The production build passes locally.
- This branch is **not merged and not deployed**. Merging deploys to production, so it waits for the owner's go-ahead.
- Earlier full runs during this audit failed on three things: the Usage-page crash (#7), phone overflow (#8, #11) and once the known 3D-office timing test under CPU load. Each failure was fixed or re-run alone before the final 60/60 run.

---

## 7. Final independent review (PR #20): corrections and evidence

This review covered four areas: cron failure visibility, a complete dependency audit, verifiable test evidence, and external integrations. Everything below was produced on this branch.
- Code commit: `d12466d`.
- Evidence files: `docs/audit-evidence/`. Each one starts with its commit, UTC timestamp and exact command. Their output is unedited, apart from removed terminal colour codes.

### 7.1 Additional finding and correction: cron failure visibility (Medium)

**Finding.** After finding #3, cron jobs ran independently. But the endpoint still answered HTTP 200 with counts only, so a failed job was visible only in the logs. Vercel's cron monitoring (non-2xx = failed run) and anyone reading the response would see a successful run.

**Correction** (`src/lib/cron.ts`, `src/app/api/cron/tick/route.ts`):
- Every job still runs, in order, whatever happened before it.
- Each job records its name, whether it is critical, `ok`, its duration, and an error message (secrets redacted, at most 300 characters).
- The response reports `status`, `failedJobs`, `failedCriticalJobs` and `jobs[]`, plus the previous counts:
  - `ok`: HTTP 200;
  - `partial`: only housekeeping failed; HTTP 200, with the failures listed;
  - `failed`: a critical job failed; **HTTP 500**, so the cron run is marked failed.
- Critical jobs: stale-task recovery, schedules, approval expiry, workspace purge, retention. Non-critical: integration health, re-encryption, cache and row pruning.
- Logs: one `cron.job_failed` line per failure and one `cron.summary` line per run (error level when failed, warn when partial).

**Tests:**
- `tests/cron.test.ts` (6):
  - runner: all ok; non-critical failure gives `partial`/200 and later jobs still run; critical failure gives `failed`/500, logged, with secrets redacted;
  - real route on PostgreSQL: 401 without the secret, 200 with every job ok, and 500 with a simulated outage of a critical job while the other 12 jobs still ran.
- The e2e `api.spec.ts` cron check now asserts the structured summary.

### 7.2 Complete dependency audit

Raw output: `npm-audit-full.txt` (all dependencies, dev included) and `npm-audit-production.txt` (`--omit=dev`).

| Package | Severity | Path | Status |
|---|---|---|---|
| `cross-spawn` | Critical (GHSA-ghv9-86vm-4v8m) | eslint, @react-three/drei → cross-env | **Resolved**: every copy is now 7.1.2 (`npm ls cross-spawn`) |
| `uuid` < 11.1.1 | Moderate (GHSA-w5hq-g745-h8pq) | `exceljs` | **Open, not exploitable here.** The advisory concerns v3/v5/v6 called with a `buf` argument. `exceljs` only calls `uuid` v4 without a buffer (`node_modules/exceljs/lib/xlsx/xform/sheet/cf-ext/cf-rule-ext-xform.js`). npm's only fix is downgrading `exceljs` to 3.4.0, a breaking change, so it was not applied. |
| `exceljs` | Moderate | transitive, via `uuid` | same |

Totals: full audit **2 moderate, 0 high, 0 critical**; production-only audit the same. No speculative upgrades were made.

### 7.3 Test evidence (executed, not reported from memory)

| Check | Evidence file | Result |
|---|---|---|
| TypeScript | `tsc.txt` | exit 0, no errors |
| ESLint | `eslint.txt` | exit 0: 0 errors, 10 warnings (`window.location` navigation, intentional) |
| Production build | `build.txt` | Next.js 16.4.6: compiled successfully, exit 0 |
| Vitest, all files | `vitest.txt` (verbose, one line per test) | **439 / 439** passed, 53 files, exit 0 |
| Database migrations | `migrations.txt` | empty database: 31 applied, then 0 on the second run; 74 tables, 3 admin-panel tables, 2 audit-log immutability triggers |
| Playwright, full suite | `playwright.txt` | **57 passed, 1 failed, 2 not run** (exit 1). See below. |
| Playwright `office`, run alone ×3 | `playwright-office-reruns.txt` | 4/4, 4/4, 4/4 |
| Tenant isolation | inside `playwright.txt` (`[tenancy]` 2/2, `[api]` workspace isolation) and `vitest.txt` (`security.test.ts`, organization and memory permission tests) | all passed |
| Security tests | `playwright.txt`: `[api]` 12/12 (auth, CSRF, security headers, roles, approval binding, cron secret), `[hardening]` 5/5, `[mfa]` 3/3, `[admin-panel]` 7/7. `vitest.txt`: `admin-panel`, `mfa`, `auth-sessions`, `rate-limit`, `redaction`, `security`, `platform-audit`, `key-rotation`, `cron` | all passed |

**The Playwright failure.**
- What failed: the 3D-office acceptance test "A + B + C" timed out waiting for the research agent's transient "working" animation (`office.spec.ts`, 60 s polling window). The two later tests in that serial file did not run.
- Run alone, the whole office suite passed three times out of three.
- Across the full-suite runs in this session, this test failed in 3 of about 7. No other test failed in the final runs.
- Classification: an **intermittent, timing-sensitive acceptance test**. It polls the live 3D scene for a short-lived state late in a long suite. There is no evidence of a functional defect: the same flow passes alone, and the task completes.
- It was **not changed** in this review, to avoid weakening a test without evidence. It is listed as an open item.

Previously reported results (earlier sections: 433 Vitest, 60/60 Playwright) came from earlier commits of this branch. The numbers above are from commit `d12466d`.

### 7.4 External integrations

The procedure and the mocked-versus-real split are in `docs/INTEGRATION_VERIFICATION.md`. The tool is `scripts/verify-integrations.ts`: read-only by default, never prints secrets, sends one e-mail only with explicit flags.

| Integration | Mocked tests (executed, passing) | Real verification |
|---|---|---|
| Anthropic | `claude-provider.test.ts` (local fake of the API) | **Not performed.** No key in this sandbox. A fake-key run reached the real endpoint and was rejected with 401, as expected. |
| OpenAI | `multi-provider.test.ts` | **Not performed.** No key; the host is also unreachable from this sandbox. |
| Gemini | `multi-provider.test.ts` | **Not performed.** No key. A fake-key run was rejected by the real endpoint. |
| Google OAuth | `integrations.test.ts` | **Not performed.** No app credentials here; consent requires a browser. |
| Microsoft OAuth | `integrations.test.ts` | **Not performed.** Same reason. |
| HubSpot | `hubspot-connector.test.ts` | **Not performed.** It needs a connected workspace. |
| E-mail delivery (Gmail / Outlook, approval-gated) | `integrations.test.ts` (idempotent send against fakes) | **Not performed.** Opt-in only; the platform sends no transactional e-mail. |

Evidence: `integrations-verification.txt` (all checks SKIPPED, exit 0) and `integrations-verification-fake-keys.txt` (negative path, exit 1, no secret in the output). All of the platform's real credentials are in the Vercel project. They have to be verified by the owner with the documented procedure.

### 7.5 Remaining security and operational risks

1. **No real external integration has been verified.** Production behavior with the live AI providers, OAuth apps, HubSpot and e-mail is unconfirmed.
2. **Flaky 3D-office acceptance test** (section 7.3). Until it is stabilized, a full run can fail for reasons unrelated to the change being tested.
3. **Background cadence:** the cron runs daily (`0 3 * * *`). Schedules and stalled-task recovery otherwise depend on user activity.
4. **Admin panel first sign-in:** until 2FA is set up, the password alone grants access.
5. **`uuid` moderate advisory:** present but not exploitable through this code path (section 7.2).
6. **Production logs not reviewed:** the Vercel connector's team access has expired.

### 7.6 Merge-readiness assessment

| Acceptance criterion | Status |
|---|---|
| Successful production build | **Met**: `build.txt` |
| No unresolved critical or high-severity security issues | **Met**: no code findings open; npm audit 0 high, 0 critical |
| Verified tenant isolation | **Met** with mocked AI: 2 cross-tenant e2e tests plus unit tests |
| Core user journeys succeed | **Met** with mocked AI, except the intermittent office test, which passes alone (3/3) |
| Essential admin panel workflows succeed | **Met**: `[admin-panel]` 7/7 |
| Regression tests pass | **Partly met**: Vitest 439/439; Playwright 57/60 in the recorded full run (1 intermittent failure, 2 not run), 100% of the rest |
| No known critical runtime failures | **Met** for what could be tested; production logs not reviewed |
| Remaining limitations documented | **Met**: this section |

**Assessment:**
- **PR #20 is ready for review and merge as a code change.** It fixes a production bug (settings reset), removes a critical advisory, adds monitoring visibility, and changes no admin-domain or billing architecture.
- **The platform is not declared production-validated.** Real external integrations are unverified, the full end-to-end suite is not reliably green because of one intermittent test, and production logs have not been reviewed.
- Before calling it validated:
  1. run `docs/INTEGRATION_VERIFICATION.md` with the real credentials;
  2. stabilize or quarantine-with-tracking the office acceptance test and obtain a clean full run;
  3. after deploying, check that the next cron run returns `status: ok` and that the runtime logs are clean.

Per the instructions, PR #20 is **not merged** and nothing was deployed.
