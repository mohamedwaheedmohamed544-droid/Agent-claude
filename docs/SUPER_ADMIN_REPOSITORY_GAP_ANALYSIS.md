# Nexus Super Admin: repository gap analysis (Phase 0)

**Baseline:** `main` at `84d4bef` (2026-12-01). This includes PR #20 (owner-only admin panel hardening) and PRs #21/#22 (Skills Intelligence Platform phases 2–3, from a parallel workstream).

**How it was verified:**
- Every statement below comes from reading the code at that commit, or from a fresh database migrated with all 34 migrations (`nexus_schema`, 77 tables).
- The combined `main` was verified in this session:
  - `tsc` clean; ESLint 0 errors;
  - Vitest **472/472**;
  - migrations 34/34 applied, then 0 on a second run;
  - `next build` passes;
  - Playwright **61/61**.

This document is the evidence base for the other five Super Admin documents.

---

## 1. Current architecture in one page

| Layer | What exists (file evidence) |
|---|---|
| Runtime | Next.js 16.4.6 App Router, React 19.3, TypeScript, single Vercel project, Node runtime. Request gate in `src/proxy.ts` (nonce CSP, session-cookie redirects, `/admin-panel` cookie gate). |
| Data | PostgreSQL (Neon in production) through `pg` (`src/lib/db.ts`: pool, `transaction`, `sslmode` normalized to `verify-full`). pgvector for embeddings. 34 raw-SQL migrations in `db/migrations`, applied by `scripts/migrate.ts` (keyed by filename) on every Vercel build. **No ORM, no Postgres RLS**: tenant isolation is enforced in application queries (`workspace_id = $1`). |
| Customer API | 125 route handlers under `src/app/api`. Every one is wrapped by `publicRoute` / `userRoute` / `workspaceRoute` (`src/lib/api.ts`: same-origin check, rate limit, request log, error mapping), or by a dedicated check (cron secret, public health probe). |
| Admin panel | `/admin-panel` pages (`src/app/admin-panel`), API under `/api/admin/*` (17 routes), auth in `src/lib/admin-panel/*`. |
| AI | `src/lib/ai/llm.ts` (`chat`, `chatJson`: emergency stop, account suspension, budgets, routing, fallback, cache, usage records); `router.ts` (candidates per call from workspace policy, platform policy, capability, health, eval quality); providers in `ai/providers/{anthropic,openai,google}.ts`, keyed by env vars; `models.ts` (defaults from code and env); `capabilities.ts`; `evaluation.ts` (per-workspace eval harness). |
| Agents | `src/lib/agents/*`: `catalog.ts` (code catalogue: departments, 22 instruction skills, templates, starter workforce), `registry.ts` (per-workspace agents and versions, `syncCatalog`, `ensureWorkspaceSeeded`), `runtime.ts` (compile the agent: prompt, tools, skills), `runner.ts` (step execution with tool rounds). |
| Orchestration | `src/lib/orchestrator/engine.ts` (durable task engine: leases, fenced checkpoints, retries, pause/cancel, `resumeStaleTasks`), `planner.ts`, `chat.ts`, `trace.ts`. |
| Tools | `src/lib/tools/*`: 33 code-defined tools (`builtin.ts` 22, `integration-tools.ts` 7, `hubspot-tools.ts` 4), each with a risk level 1–4; `executor.ts` (single choke point: agent allow-list, risk ceiling, integration scope, workspace `disabledTools`, platform `tool_registry.enabled`, approvals for risky actions, idempotency); `registry.ts` (code → `tool_registry` sync; hidden tools). |
| Skills | `src/lib/skills/*`: `store.ts` (run, test, publish executable skills), `library.ts` and `library-schema.ts` (NSIP phase 2: domains, lifecycle, resources), `discovery.ts` (NSIP phase 3: FTS plus vectors, permission filter, `find_skills` / `load_skill` / `use_skill`), `taxonomy.ts` (30 domains). Customer skill UI is hidden (`e2e/skills-hidden.spec.ts`). |
| Integrations | Per-workspace OAuth (Google, Microsoft) and API key (HubSpot); tokens encrypted (`integrations.encrypted_tokens`). App credentials in env vars. |
| Background | **One** Vercel cron (`vercel.json`: `0 3 * * *`, daily) → `/api/cron/tick` → `src/lib/cron.ts` (13 jobs, per-job outcome, HTTP 500 on a critical failure). Plus opportunistic work on user requests (stale-task resume in `GET /api/tasks`, schedules on approvals and schedule routes, `kickTask`). |
| Observability | `usage_records` (every model call: tokens, cost, latency, provider, route reason, fallback), `api_request_logs` (30-day retention), `tool_executions`, `agent_activity_events`, `optimizer_*`, `skill_runs`, `audit_logs` (workspace), `platform_audit_log` (platform, append-only, hash-chained). Structured JSON logs to Vercel. No external APM. |
| Security | scrypt passwords; sessions stored hashed; customer TOTP MFA plus lockout (`src/lib/auth/*`); AES-256-GCM secrets with key rotation (`security/crypto.ts`, `key-rotation.ts`); SSRF guard (`security/net.ts`); data classification and agent clearance (`security/classification.ts`); DB-backed rate limits (`rate_limits`); request-body caps; nonce CSP; secret redaction in logs and audit. |
| Tests | 55 Vitest files (472 tests, real PostgreSQL, mock AI and local provider fakes), 17 Playwright specs (61 tests, production build). |
| Deploy | Vercel Git integration; production on `main` push; preview per PR (Neon preview branches); migrations run in `vercel-build`. |

## 2. The existing admin panel (what Super Admin starts from)

| Area | Current state | Evidence |
|---|---|---|
| Location | `/admin-panel` on the platform domain. The separate-domain variant was removed (owner decision). | `src/lib/admin-panel/paths.ts`, `src/proxy.ts` |
| Identity | **One** administrator. Username and password come from env (`ADMIN_PANEL_USERNAME`, `ADMIN_PANEL_PASSWORD` ≥ 12 characters). **No per-person identity**: audit actor is the literal `admin-panel`. | `admin-panel/config.ts`, `auth.ts` (`ADMIN_ACTOR`) |
| 2FA | Mandatory TOTP inside the panel. QR enrollment (server-generated PNG), 10 single-use hashed recovery codes. **The first enrollment is gated by `ADMIN_PANEL_SETUP_CODE`**, per session (`enroll_allowed`). | `auth.ts`, migrations 030/031 |
| Sessions | Hashed, 12 h, `SameSite=Strict`; credential-fingerprint invalidation; per-IP lockout (5 in 15 minutes); expired sessions pruned by cron. No session list or revocation UI (CLI only: `scripts/admin-panel.ts end-sessions`). | `auth.ts`, `scripts/admin-panel.ts` |
| API authorization | `adminRoute` / `adminPublicRoute`: configured, same-origin, session, 2FA-verified, per-IP rate limit. Independent of customer roles. | `admin-panel/route.ts` |
| Pages | Overview, Customers (+ detail with account state), Usage, Platform health, Models & tools (registry), Audit log, Security (2FA and encryption keys). | `src/app/admin-panel/(panel)/*` |
| APIs | `auth/*` (session, MFA setup/enable/verify/recovery/reset), `overview`, `customers`, `customers/:kind/:id`, `customers/:kind/:id/status`, `usage`, `platform-health`, `registry`, `registry/ai-policy`, `registry/tools/:name`, `audit`, `encryption`. | `src/app/api/admin/*` |
| Platform data | `platform_ai_policy` (disabled providers, blocked models), `tool_registry.enabled`, `customer_accounts` (trial / active / past_due / suspended / cancelled), `platform_audit_log`. `platform_roles` is legacy and unused. | migrations 025–031 |

## 3. Module-by-module gap matrix

Legend:
- **Reuse:** works as is.
- **Extend:** an existing module or table needs additions.
- **New:** no existing implementation.

| # | Super Admin module | What exists | Gap | Verdict |
|---|---|---|---|---|
| 1 | Platform Overview | `/admin-panel` overview: counts, subscription-state counts, recent audit (`api/admin/overview`) | No KPIs over time, no health or alert summary, no job status, no AI spend trend | **Extend** |
| 2 | Customer & Organization Management | Customer list and detail (`platform/customers.ts`): org or unattached workspace, members, usage, account state changes with reason and audit | No org membership edits, no notes, no customer limits view, no export, no support-access flow | **Extend** |
| 3 | Workspace Management | Workspace rows inside customer detail; data export and deletion exist for customers (`data-lifecycle.ts`) | No admin workspace page: settings snapshot, emergency stop, deletion schedule, member list, limits, per-workspace AI overrides | **New page / extend services** |
| 4 | Agent Management | Per-workspace agents (`agents/registry.ts`), versions, lifecycle; code catalogue (`catalog.ts`) | No cross-workspace agent inventory, no platform-level agent defaults beyond code, no admin view of an agent's config and versions | **New (read-mostly) on existing registry** |
| 5 | AI Modules & Agent Catalogue | Code catalogue (`BUILTIN_TEMPLATES`, `starterWorkforce`, `SEED_DEPARTMENTS`), `agent_templates` (supports `workspace_id NULL`, currently empty), `syncCatalog` | No DB-managed global catalogue, no publish/version flow for templates, no availability per customer | **New on existing tables** |
| 6 | Central Skills Library | NSIP phases 2–3: domains, lifecycle, versions, resources, discovery, hidden tools. NSIP phase 6 (admin UI, reviews, rollback) is **planned in `docs/NSIP_ARCHITECTURE.md` but not built** (no `/api/admin/skills`) | Admin UI, review and approval, rollback, per-skill analytics UI, token/cost per skill (NSIP phase 4) | **Extend: coordinate with NSIP** |
| 7 | Internal Tools Registry | 33 code tools; `tool_registry` mirror with a platform `enabled` switch; Models & tools page toggles | No per-tool analytics page, no risk-level override, no per-customer allow/deny, no schema viewer, no maintenance flag with reason history (audit only) | **Extend** |
| 8 | API Management | 125 internal routes; workflow webhook triggers (`workflow_triggers`); `api_request_logs`; DB rate limits (constants in code) | No route inventory, no rate-limit configuration, no webhook oversight, no external API keys (customers authenticate by session or bearer session token only) | **New** |
| 9 | AI Provider Management | 3 adapters; keys in env; `platform_ai_policy.disabled_providers`; platform health shows configured/answering | Keys only in env (no rotation UI), no per-provider limits or quotas, no status history | **Extend** (secrets: owner decision D3) |
| 10 | Model Catalogue & Configuration | Defaults in code (`models.ts`, `router.ts:platformModels`) and env (`ANTHROPIC_*_MODEL`, `OPENAI_MODELS`, `GEMINI_MODELS`, `NEXUS_MODEL_PRICING`); `capabilities.ts`; `blocked_models` | No DB catalogue (pricing, context, capabilities, lifecycle), no admin edit, no deprecation workflow | **New** |
| 11 | AI Routing & Fallback Policies | Router uses **per-workspace** `settings.ai` (approved providers, classification ceiling, routing preference, fallback scope) narrowed by the platform policy. Customers can no longer edit these (PR #20 returns 403 `managed_by_platform`) | No global default routing policy, no per-customer override UI, no policy simulation | **New on existing router** |
| 12 | Platform-wide Usage & Token Analytics | `/admin-panel/usage` (models, tools, API, filter by workspace), customer cost and usage | No time series, no per-customer ranking, no optimizer savings, no export | **Extend** |
| 13 | Agent Execution Monitoring | Tasks, steps, tool executions, trace (`orchestrator/trace.ts`), activity events, all per workspace | No cross-tenant live view (running / stalled / failed), no admin task detail, no safe intervention (pause/cancel) from admin | **New on existing engine** |
| 14 | System Health & Observability | `/admin-panel/health`: DB, providers, queue, errors, config presence, encryption | No incident or alert list, no history, no external log link | **Extend** |
| 15 | Scheduled Jobs & Background Operations | Cron tick with structured per-job results (`lib/cron.ts`); `scheduled_tasks` (customer schedules) | **No run history** (the result exists only in the HTTP response and logs), no manual trigger, no per-job status page, daily cadence only | **New** |
| 16 | Security & Access Management | Admin 2FA, recovery codes, reset; encryption key status and re-encrypt; CLI for sessions and unlock | No admin session list or revocation UI, no admin identity table, no IP allow-list, no lockout view, no customer-security overview (MFA adoption, lockouts) | **Extend / new** |
| 17 | Admin Audit Logs | `platform_audit_log` (append-only, hash chain, verify, filter by action, paging) | No per-person actor, no export, no filter by target or date range | **Extend** |
| 18 | Global Platform Settings | Only env vars (≈40 names), `platform_ai_policy`, `tool_registry.enabled`; workspace settings JSON per workspace | No DB-backed, versioned, validated global settings with change control | **New** |

## 4. Reusable components (do not rebuild)

| Component | Use it for |
|---|---|
| `adminRoute` / `adminPublicRoute` (`admin-panel/route.ts`) | Every Super Admin API. Extend it with per-admin identity and permissions; don't fork it. |
| `platformAudit` / `verifyPlatformAudit` (`platform/audit.ts`) | Every administrative change (already transactional and hash-chained). |
| `chat` / `chatJson` (`ai/llm.ts`), `route` (`ai/router.ts`) | All AI calls. Super Admin configures them and never calls providers directly (except read-only key/health checks via adapters). |
| `executeTool` (`tools/executor.ts`) | The only tool-execution path. Admin settings feed its checks. |
| Orchestrator engine (`orchestrator/engine.ts`): `controlTask`, `resumeStaleTasks` | Admin interventions (pause/cancel/resume) through the same functions customers use. |
| Skills (`skills/library.ts`, `discovery.ts`, `store.ts`) | The central skills library: the admin UI and APIs wrap these. |
| `setCustomerAccountStatus` (`platform/accounts.ts`) | The account lifecycle (already pauses work and audits). |
| `listCustomers` / `getCustomer` (`platform/customers.ts`) | The customer directory (already content-free). |
| `platformHealth` (`platform/health.ts`), `providerHealth`, `verifyModelAccess` | Health pages. |
| `runCronJobs` (`lib/cron.ts`) | The job runner. Add persistence of its summary. |
| `keyStatus` / `reencryptBatch` (`security/key-rotation.ts`), `encryptSecret` | Secret storage and rotation. |
| `rateLimit` (`security/rate-limit.ts`) | All admin endpoints, plus configurable buckets. |
| `redactSecrets`, `containsSecret`, `safeFetch`, `classification` | Redaction, SSRF, data clearance. |
| Admin UI shell and components (`components/admin/*`, `components/ui.tsx`, `useT` i18n, RTL, themes) | All new pages, following the same visual system. |

## 5. Missing capabilities (new)

1. **Per-person administrative identity** (`admin_users`), so the audit names a person and sessions can be listed and revoked. Today: one env identity.
2. **DB-backed global settings** with validation, versioning, staged apply and rollback.
3. **Model catalogue table** with pricing, capabilities and lifecycle, and **global routing policy** plus per-customer overrides.
4. **Job run history** and manual job triggers.
5. **Cross-tenant execution monitoring** (metadata-only by default) with audited intervention.
6. **Support (break-glass) access** to customer content: time-boxed, reason-bound and audited. Today the admin panel deliberately has no content access.
7. **API management:** a route inventory, rate-limit configuration and webhook oversight.
8. **Skills admin UI** (NSIP phase 6) and per-skill token/cost (NSIP phase 4).
9. **Provider secret management in DB**: optional, owner decision D3; env-only today.
10. **Alerting**: thresholds on error rate, spend, stalled tasks and failed jobs, surfaced in the overview.

## 6. Findings that affect the design

| # | Finding | Impact | Evidence |
|---|---|---|---|
| F1 | **Single shared admin identity.** The audit actor is `admin-panel`, so there is no attribution if more than one person ever has the credentials. | Blocks multi-admin later; weakens forensics now. | `admin-panel/auth.ts` `ADMIN_ACTOR` |
| F2 | **Two migrations share the prefix 031** (`031_admin_panel_enroll_gate.sql`, `031_skills_library.sql`). They are applied correctly because the runner keys by full filename, but ordering by prefix is ambiguous. | New migrations must use **033+**, and the number must be agreed with the NSIP workstream before each PR. | `db/migrations`, `scripts/migrate.ts` |
| F3 | **A parallel workstream (NSIP) owns `src/lib/skills/*`, `agents/runtime.ts` and `runner.ts`**, and plans an admin Skills section (its phase 6). | The Super Admin Skills module must *be* NSIP phase 6, not a second implementation. | `docs/NSIP_ARCHITECTURE.md` §11 |
| F4 | **Routing is per-workspace, and customers can no longer edit it.** Each workspace keeps whatever `settings.ai` it had when PR #20 shipped, and new workspaces get schema defaults. | A global default plus per-customer override is needed; otherwise policy is frozen per workspace with no admin UI. | `api/settings/route.ts` (`managed_by_platform`), `router.ts` |
| F5 | **Model defaults are spread across code and env.** | Changing a model means a redeploy. A catalogue table with code fallback removes that. | `models.ts`, `router.ts:platformModels` |
| F6 | **The cron runs daily** (Vercel plan). Job history isn't persisted. | Jobs page needs a `job_runs` table. Cadence is a plan/infrastructure decision. | `vercel.json`, `lib/cron.ts` |
| F7 | **No RLS.** Isolation depends on every query filtering by workspace. | Cross-tenant admin queries must live only in `src/lib/platform/*` / `src/lib/admin/*`, behind `adminRoute`, and be reviewed as such. | `src/lib/db.ts`, `docs/ARCHITECTURE.md` |
| F8 | **Provider keys are env-only.** They never reach the browser, which is good, but rotation means a Vercel change and a redeploy. | Decide whether DB-encrypted keys are worth the added risk surface (D3). | `ai/providers/*.ts` |
| F9 | **`platform_roles` and `users.is_platform_admin` are legacy and unused.** | They must not be revived as Super Admin authorization (the brief forbids reusing customer identities). | migrations 025, 001; `auth/session.ts` |
| F10 | **Real external integrations have never been verified** with production credentials in this environment. | Provider and model management features need a live check after deploy. | `docs/INTEGRATION_VERIFICATION.md` |
| F11 | **Admin pages fetch through client components** with server-side session checks in the layout. Every API is independently guarded. | Pattern to keep: no server action may bypass `adminRoute`. | `src/app/admin-panel/(panel)/layout.tsx` |

## 7. Customer / platform separation: current state

| Customer keeps (verified present) | Platform-controlled today | Still customer-editable but should be platform-controlled |
|---|---|---|
| Agents and the 3D office, conversations, tasks, workflows, approvals, knowledge bases, files, integrations, memory, productivity analytics, customer usage and budgets | Providers on/off, blocked models, tools on/off, AI models/providers/tools settings (customer writes refused), technical analytics (moved to admin Usage), skills authoring (UI hidden) | None found. Customer `/api/skills*` write endpoints are retired per NSIP 3.1 (`skills-hidden.spec.ts`). Workspace budgets remain customer-owned by design. |

## 8. Test and deployment baseline to preserve

- **Unit:** 472 tests covering, among others, admin panel (18), cron (6), tenant security, MFA, platform customers/accounts/AI policy/health/audit, skills library and discovery.
- **E2E:** admin-panel (8), tenancy (2), api (12), hardening (5), responsive (4, phone and tablet, EN/AR), skills-hidden, office (4), workflows, onboarding, organizations, data, learning, mobile, desktop.
- **Every Super Admin phase must keep this suite green** and add its own tests (see the roadmap).
