# Nexus Super Admin: implementation roadmap (Phase 0, for owner review)

**Baseline:** `main` at `84d4bef`, with Vitest 472/472 and Playwright 61/61. **Nothing here starts until the owner approves the blueprint and the decisions in §3.**

## 1. Rules for every phase

- **One phase = one pull request into `main`,** reviewed and merged by the owner before the next phase starts. Each phase is independently deployable and leaves the platform working.
- **Additive migrations only** (rollback SQL in the header). Numbering starts at **033**; confirm the next free number with the NSIP workstream at rebase time.
- **Gate before every PR:**
  - `tsc`; ESLint with 0 errors; `next build`;
  - full Vitest; full Playwright (production build) including `tenancy`, `hardening`, `admin-panel` and `responsive`;
  - migrations on an empty DB, applied twice;
  - `npm audit` with no high or critical findings.

  Evidence is saved under `docs/audit-evidence/<phase>/`, tied to the commit SHA.
- **Every new admin route** has an `adminRoute` wrapper and a permission; unauthorized tests (customer cookie, unverified admin); an audit test; and an EN/AR page in the responsive spec.
- **No change to customer workspace behavior** unless the phase says so explicitly and a test proves the customer-visible result.
- **Rollback for every phase:**
  - code: revert the merge commit;
  - schema: new tables are unused after a revert; drop them only after one stable release.
- **Complexity scale:**
  - **S:** ≤ 2 days;
  - **M:** 3–6 days;
  - **L:** 1–2 weeks.

  Single engineer with an AI pair; includes tests.

## 2. Phases

### SA-1: Administrative identity and permission framework (M)

| | |
|---|---|
| **Modules** | 16 (sessions, my account), 17 (actor attribution) and the foundation for all modules |
| **Dependencies** | D1, D2 |
| **Database** | `033_admin_identity.sql`: `admin_users`, `admin_user_mfa`, `admin_user_recovery_codes`; `admin_panel_sessions.admin_user_id`, `last_seen_at`; audit expression index |
| **API** | `adminRoute({ permission })`. `src/lib/admin/permissions.ts`. `GET/DELETE /security/sessions[/:id]`. Owner bootstrap and MFA migration in `src/lib/admin/identity.ts`. `actorAdminId` in every `platformAudit` call. |
| **Frontend** | Security → Sessions tab; actor name in the audit table; menu items filtered by permission (owner sees all) |
| **Security checks** | Route-coverage test (every `api/admin` route has a permission); bootstrap can't create a second owner; break-glass path audited; existing 2FA and setup-code tests unchanged |
| **Tests** | Unit: identity bootstrap, MFA migration (old secret still verifies), permission map, session revoke. E2E: sign in after migration with an existing authenticator; revoke another session, then that session gets 401. |
| **Acceptance** | The existing owner signs in with the same credentials and authenticator, with no re-enrollment. Audit entries name the person. All 18 existing admin unit tests and 8 admin e2e tests pass. |
| **Risks and rollback** | MFA migration bug locks the owner out. Mitigation: old tables kept, fallback read path for one release, CLI `reset-2fa` still works. Rollback: revert; the old tables are still authoritative. |

### SA-2: Global platform settings and change control (M)

| | |
|---|---|
| **Modules** | 18 |
| **Dependencies** | SA-1 |
| **Database** | `034_platform_settings.sql`: `platform_settings`, `platform_settings_versions` (append-only trigger) |
| **API** | `GET/PUT /settings`, `GET /settings/history`, `POST /settings/rollback`. `getSetting()` resolver with a 15 s cache. Initial keys: signup gate (`NEXUS_DISABLE_SIGNUP`, `NEXUS_ALLOWED_SIGNUP_DOMAINS`), upload limit, skills discovery switch, maintenance banner, retention defaults. |
| **Frontend** | `/admin-panel/settings` (grouped forms, diff preview, history, rollback); shared `ConfirmDialog` |
| **Security checks** | Unknown keys refused; security floors enforced; secrets impossible (no secret-typed keys); optimistic concurrency |
| **Tests** | Unit: registry validation, precedence code → env → DB, rollback, version conflict. E2E: change the signup gate, then signup is refused; roll back, then signup works. |
| **Acceptance** | With an empty table, behavior is identical to today (env values honored). Every change is audited with before/after. |
| **Risks and rollback** | Precedence mistakes change behavior silently. Mitigation: a precedence unit test per key. Rollback: revert (env still drives behavior). |

### SA-3: AI providers, model catalogue, routing and fallback (L)

| | |
|---|---|
| **Modules** | 9, 10, 11 |
| **Dependencies** | SA-1, SA-2, D3, D11 |
| **Database** | `035_ai_catalogue_routing.sql`: `platform_models` (seeded from `capabilities.ts` / `models.ts` / `NEXUS_MODEL_PRICING`), `platform_model_defaults`, `platform_routing_policy`, `customer_ai_overrides`, `provider_status_events`; optional `provider_credentials` (D3 = B) |
| **API** | `/ai/providers*`, `/ai/models*`, `/ai/defaults`, `/ai/routing*`, `/ai/routing/simulate`. `getModelCatalogue()`, `getEffectiveRouting()`. The router reads them, with code fallback. |
| **Frontend** | Providers, Models, Routing (with simulator). Splits today's "Models & tools" page. |
| **Security checks** | Keys never in responses (scan test); fallback can't violate a classification ceiling (existing router tests extended); impact preview before global changes; invariant "≥ 1 provider enabled" |
| **Tests** | Unit: resolver precedence (global / override / legacy / policy), router equivalence with an empty catalogue (snapshot of current candidates for a matrix of inputs), simulator. E2E: set a customer override, then that customer's settings show the effect; disable a provider, then routing excludes it (existing test kept). |
| **Acceptance** | **Router output is identical before any admin edit** (equivalence test). An override changes only the target workspace. The simulator explains every exclusion. |
| **Risks and rollback** | Highest-risk phase (touches `router.ts`). Mitigation: equivalence tests, feature flag `admin.routing.enabled` in `platform_settings` to fall back to legacy resolution. Rollback: flag off, then revert. |

### SA-4: Internal tools registry and API management (M)

| | |
|---|---|
| **Modules** | 7, 8 |
| **Dependencies** | SA-1, SA-2, D8, D9, D10 |
| **Database** | `036_tool_api_policies.sql`: `tool_policies`. Rate-limit keys in `platform_settings`. |
| **API** | `/tools*`, `/tools/:name/policy`; `/api/routes`, `/api/rate-limits`, `/api/webhooks*`. Build-time route manifest script (`scripts/gen-route-manifest.ts`, run in `vercel-build`). |
| **Frontend** | Tools list and detail; API (Routes, Rate limits, Webhooks, Outbound) |
| **Security checks** | Risk raise-only; security buckets can't be loosened; webhook revocation audited in both logs; enforcement stays in `executeTool` / `rateLimit` |
| **Tests** | Unit: effective risk = max(code, policy); deny list blocks in `executeTool`; bucket bounds. E2E: deny a tool for one customer, then that customer's agent gets `blocked` and another customer is unaffected; revoke a webhook, then firing returns 401. |
| **Acceptance** | Policies take effect within 15 s. The manifest lists 100% of `route.ts` files with their guard type. |
| **Risks and rollback** | A manifest drifting from the code. Mitigation: generated at build time, with a test comparing it to the filesystem. Rollback: revert; policies are ignored. |

### SA-5: Jobs, alerts, health v2 and overview v2 (M)

| | |
|---|---|
| **Modules** | 1, 14, 15 |
| **Dependencies** | SA-1, D12 |
| **Database** | `037_jobs_alerts_notes.sql`: `job_runs`, `job_run_items`, `alert_rules` (seeded defaults), `platform_alerts`, `customer_notes` |
| **API** | `runCronJobs` persistence hook; `/jobs*` (manual run with an advisory lock); `/alerts*`; extended `/overview` |
| **Frontend** | Jobs list and detail, Alerts tab in Health, Overview v2 (status banner, KPIs, trends) |
| **Security checks** | Manual runs use the same job functions; destructive job (purge) requires confirmation; errors redacted |
| **Tests** | Unit: run persistence (ok / partial / failed), lock prevents overlap, each alert rule fires and resolves. E2E: run `retention` manually, then a run row is visible; simulate a failing critical job, then an alert appears on the overview. |
| **Acceptance** | Every cron tick writes a run. An alert opens on a failure and resolves on recovery. The overview loads under 2 s on seeded data. |
| **Risks and rollback** | Persistence failure must not fail the cron. Mitigation: the persistence hook is itself a non-critical job. Rollback: revert. |

### SA-6: Customers and workspaces v2, agent inventory, execution monitoring (L)

| | |
|---|---|
| **Modules** | 2, 3, 4, 13 |
| **Dependencies** | SA-1, SA-5 (notes table), D7 |
| **Database** | No new tables (notes exist from SA-5). Indexes on `tasks(status, updated_at)` after `EXPLAIN`. |
| **API** | `/customers/*/notes`, `/customers/export`, `/workspaces/:id`, `/workspaces/:id/emergency-stop`, `/agents*`, `/execution/*` |
| **Frontend** | Customer tabs, workspace page, agents inventory and detail, execution board and timeline |
| **Security checks** | Metadata-only DTOs (explicit column lists); secret-marker test extended to workspaces, agents and execution; interventions via `controlTask` / emergency-stop services, audited in both logs |
| **Tests** | Unit: DTOs exclude content; intervention transitions. E2E: admin pauses a customer task, then the customer sees it paused; emergency stop from admin, then the customer banner appears; marker never visible. Tenancy gate unchanged. |
| **Acceptance** | No customer content reachable without a grant. Interventions are behaviorally identical to the customer paths. |
| **Risks and rollback** | Content leakage via a careless query. Mitigation: DTO review checklist, marker tests per endpoint. Rollback: revert. |

### SA-7: AI modules and agent catalogue (M)

| | |
|---|---|
| **Modules** | 5 |
| **Dependencies** | SA-1, SA-3 (models), SA-4 (tools) |
| **Database** | `038_agent_catalogue.sql`: `agent_templates.status` and `published_version`, `agent_template_versions`, `agent_template_availability`; seed rows from `catalog.ts` |
| **API** | `/catalogue*` (draft, validate via `validateAgentConfig`, publish, deprecate, availability). `getCatalogue()` used by agent creation and the starter workforce. |
| **Frontend** | Catalogue grid, template editor with validation panel, version diff |
| **Security checks** | Templates can't reference unknown tools or exceed the risk ceiling; published versions immutable; availability enforced server-side |
| **Tests** | Unit: catalogue equivalence with `catalog.ts` before edits; publish and rollback; availability filter. E2E: publish a template for one customer, then only that customer sees it in agent creation; existing agents unchanged. |
| **Acceptance** | Without admin edits, onboarding and agent creation behave exactly as today (existing onboarding and agents e2e tests stay green). |
| **Risks and rollback** | Seeding conflicts with `syncCatalog`. Mitigation: a single owner of seeding (catalogue service), idempotent. Rollback: revert; the code catalogue is authoritative again. |

### SA-8: Central skills library admin (L, coordinated with NSIP)

| | |
|---|---|
| **Modules** | 6 |
| **Dependencies** | **NSIP phases 4 (execution and token/cost) and 6 (governance and admin)**, SA-1 (permissions and identity). D20 (who builds it). |
| **Database** | Per the NSIP plan (reviews, access rules, cost columns). Not duplicated. |
| **API** | `/api/admin/skills/*`, wrapping `library.ts`, `store.ts`, `discovery.ts` and NSIP governance |
| **Frontend** | Skills domains tree, skill detail tabs, reviews queue, gaps, analytics |
| **Security checks** | Registry admin-only; customer skill UI stays hidden (`skills-hidden.spec.ts`); skills never grant tools or clearance; screening and human review for imported or generated text |
| **Tests** | NSIP acceptance suite, plus admin permission and route-coverage tests, plus responsive EN/AR |
| **Acceptance** | A skill goes draft → review → publish → rollback entirely from the admin UI, and every step is audited. |
| **Risks and rollback** | Two workstreams editing `skills/*`, `runtime.ts` and `runner.ts`. Mitigation: one owner per file per phase, agreed in advance (D20). |

### SA-9: Security center, support access, audit export (M)

| | |
|---|---|
| **Modules** | 16 (support access, customer security, admins if D2), 17 (export and filters) |
| **Dependencies** | SA-1, SA-6, D2, D5, D6 |
| **Database** | `039_support_access.sql` (if D5 is approved) |
| **API** | `/security/support-access*`, `/security/customers`, `/security/admins*` (D2), `/audit/export` |
| **Frontend** | Security tabs: Support access, Customer security, Admins; audit filters and export |
| **Security checks** | Grants time-boxed, one workspace, reason required, owner-only; every content view audited; optional customer notification; export includes hashes |
| **Tests** | Unit: grant expiry and revocation, `requireSupportGrant`. E2E: with no grant, content endpoints return 403; with a grant, content is visible and audited; after expiry, 403 again. Audit export verifies offline. |
| **Acceptance** | Content access is impossible without a live grant, and every access is attributable. |
| **Risks and rollback** | Grant check missing on one content endpoint. Mitigation: content endpoints live in one module, with a coverage test. Rollback: revert (no content access at all, as today). |

### SA-10: Usage analytics v2, performance and release hardening (M)

| | |
|---|---|
| **Modules** | 12, plus cross-cutting |
| **Dependencies** | All previous phases |
| **Database** | Optional `usage_daily` rollup and indexes (verified with `EXPLAIN` on production-sized data, `CONCURRENTLY` opt-out per D14) |
| **API** | `/usage` with `groupBy`, time series, savings, per-skill cost; `/usage/export` |
| **Frontend** | Usage v2 (trends, top customers, by purpose, by skill, optimizer savings); final navigation regrouping |
| **Security checks** | Full threat-model review (security document §1), secret-pattern scan of every admin response, permission coverage at 100% |
| **Tests** | Totals reconcile with raw records; load test of the analytics queries on 1M seeded rows; full regression; live integration verification run by the owner (`docs/INTEGRATION_VERIFICATION.md`) |
| **Acceptance** | p95 under 2 s for analytics pages at 1M records. Full suite green. Release report with evidence. |
| **Risks and rollback** | Rollup drift. Mitigation: reconciliation test. Rollback: query raw tables. |

### Dependency graph and recommended order

```
SA-1 ──► SA-2 ──► SA-3 ──► SA-7
  │        │        └────► SA-4 ──► SA-7
  │        └──────────────────────────────┐
  ├──► SA-5 ──► SA-6 ──► SA-9             │
  │                                        ▼
  └──► (NSIP 4 + 6) ──► SA-8 ──────────► SA-10
```

**Recommended order:**

| Order | Phase | Size |
|---|---|---|
| 1 | SA-1 Identity | M |
| 2 | SA-2 Settings | M |
| 3 | SA-5 Jobs and alerts | M |
| 4 | SA-3 AI catalogue and routing | L |
| 5 | SA-4 Tools and API | M |
| 6 | SA-6 Customers, workspaces, agents, execution | L |
| 7 | SA-7 Agent catalogue | M |
| 8 | SA-9 Security center and support access | M |
| 9 | SA-8 Skills admin (when NSIP 4 and 6 are ready) | L |
| 10 | SA-10 Analytics and hardening | M |

**Rationale:**
- identity and settings first (everything depends on them);
- jobs and alerts early (cheap, immediate operational value, and they close the daily-cron visibility gap);
- routing (highest risk) once the change-control machinery exists;
- skills last, so they follow the NSIP workstream instead of colliding with it.

**Estimated total:** about 10–14 weeks of focused work for one engineer with an AI pair, excluding owner review time.

## 3. Decisions requiring owner approval

| # | Decision | Options | Recommendation |
|---|---|---|---|
| D1 | Env credentials after the identity table exists | Keep as break-glass / retire after bootstrap | **Keep as break-glass**, loudly audited |
| D2 | Additional administrators and roles | Owner only / owner plus scoped roles later | **Owner only now**; the model is ready for roles |
| D3 | Provider API keys | Env only (A) / DB-encrypted, write-only (B) | **A (env only)** for now; revisit if rotation frequency demands it |
| D4 | Admin URL | Stay at `/admin-panel` (current) | **Stay** (the domain migration is out of scope by instruction) |
| D5 | Support (break-glass) access to customer content | None (today) / time-boxed audited grants | **Grants**, owner-only, 15–240 minutes |
| D6 | Notify customers of support access | No / workspace banner and workspace audit entry | **Notify** (trust and compliance) |
| D7 | Admin may change customer agents' lifecycle | No / yes, with reason | **Yes**, safety only (deactivate), audited in both logs |
| D8 | Admin may raise tool risk or restrict tools per customer | No / yes | **Yes**, raise-only |
| D9 | Allow loosening security rate limits below code defaults | No / yes | **No** |
| D10 | Introduce customer API keys (programmatic access) | No (today) / yes, later phase | **No** in this programme |
| D11 | Internal platform-evaluation workspace for model evals | No / yes | **Yes** (never customer-visible) |
| D12 | Cron cadence | Daily (current plan) / hourly or Vercel Schedules | **More frequent** if the plan allows (stalled-task recovery, alerts) |
| D13 | Drop the old single-admin MFA tables | After one stable release / keep | **After one stable release** |
| D14 | Large-table indexes | Normal migration / `CONCURRENTLY` with a runner opt-out | **Decide per table** after checking production sizes |
| D15 | Passkeys (WebAuthn) as an extra factor | No / later | **Later** (optional) |
| D16 | Admin-initiated deletion of customer data | No / with grace period | **No**; customers keep deletion control |
| D17 | Delayed apply for critical settings | Immediate after confirmation / scheduled delay | **Immediate**, with rollback |
| D18 | Admin idle timeout | None (12 h absolute) / 60 minutes idle | **60 minutes idle** |
| D19 | Backup window | Confirm the Neon PITR retention on the current plan | Owner to confirm the plan level |
| D20 | Skills admin ownership | NSIP workstream builds it / Super Admin builds it on NSIP services | **NSIP builds it** to the Super Admin UI standards; Super Admin integrates navigation and permissions |
