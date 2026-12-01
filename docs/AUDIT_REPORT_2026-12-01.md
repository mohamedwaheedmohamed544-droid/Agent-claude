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
| 3 | Medium | Daily cron: an exception in an unguarded step (stale-task recovery, approval expiry, pruning) aborted every later step. | `src/app/api/cron/tick/route.ts` | Every job is isolated and logged on failure (`cron.job_failed`). | Code review; typecheck and build |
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
