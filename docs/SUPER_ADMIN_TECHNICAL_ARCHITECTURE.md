# Nexus Super Admin: technical architecture (Phase 0, for owner review)

**Baseline:** `main` at `84d4bef`. This document proposes the target. Current-state evidence is in `SUPER_ADMIN_REPOSITORY_GAP_ANALYSIS.md`.

## 1. Decision: keep the stack; build a modular monolith with a hard admin boundary

- **Same stack.** Next.js 16 App Router, React 19, TypeScript, PostgreSQL/Neon with pgvector, Vercel, the same deployment. Nothing in the repository argues for a change:
  - the admin load is tiny;
  - the platform services the admin governs (router, executor, engine, skills) live in this codebase;
  - a separate service would force duplicating them or exposing them over a network API, both explicitly undesirable.
- **Same app, separate boundary.** The Super Admin stays at `/admin-panel` and `/api/admin/*`. Separation comes from:
  - identity: its own users, sessions and 2FA, never customer sessions;
  - authorization: `adminRoute` plus an admin permission check, never workspace roles;
  - code: an admin service layer that is the only place allowed to run cross-tenant queries;
  - audit: `platform_audit_log` for every change.
- **No second runtime.** The admin configures the existing AI runtime, orchestrator, agent runner, tool executor and skills engine through data they already read (or will read). It never re-implements them.

## 2. Target layering

```
Browser (admin UI: src/app/admin-panel/**, src/components/admin/**)
   │  fetch /api/admin/*  (same-origin, SameSite=Strict cookie nexus_admin)
   ▼
Route handlers  src/app/api/admin/**/route.ts
   │  adminRoute(handler, { permission: "admin.<module>.<action>", rate, allowUnverified? })
   │     ├─ panel configured?           (404 otherwise)
   │     ├─ same origin (writes)        (403)
   │     ├─ admin session valid          (401)   ← admin_panel_sessions (+ admin_user_id)
   │     ├─ 2FA verified                 (403 mfa_required)
   │     ├─ permission granted           (403 forbidden)   ← admin_users.role → permission map
   │     └─ rate limit                   (429)
   ▼
Admin service layer  src/lib/admin/<module>.ts   (NEW; the only cross-tenant code, along with existing src/lib/platform/*)
   │  validates (Zod), enforces invariants, writes platformAudit in the same transaction
   ▼
Platform services (EXISTING, reused, never duplicated)
   ai/router.ts · ai/llm.ts · tools/executor.ts · orchestrator/engine.ts · agents/registry.ts
   skills/{library,discovery,store}.ts · platform/{accounts,customers,health,ai-policy}.ts · cron.ts
   │  read effective configuration via cached resolvers (§5)
   ▼
PostgreSQL (Neon)  existing tables + new admin tables (DB document)
```

**Boundary rules, enforced by review and a lint check (`no-restricted-imports`):**

1. `src/lib/admin/**` and `src/lib/platform/**` may query across workspaces. Customer route handlers (`src/app/api/**` except `api/admin`) and customer libraries must not import them, except the read-only resolvers in §5 (for example `getEffectiveRouting(workspaceId)`).
2. Admin route handlers may import only `src/lib/admin/**`, `src/lib/platform/**`, `src/lib/admin-panel/**` and the shared utilities (`db`, `errors`, `security/*`).
3. Customer handlers never accept an admin cookie, and admin handlers never accept a customer cookie. This is already true: different cookie names, different resolvers.

## 3. Administrative identity (evolution of today's single env identity)

| Today | Target (phase 1) |
|---|---|
| One identity from env (`ADMIN_PANEL_USERNAME` / `ADMIN_PANEL_PASSWORD`). Audit actor is `admin-panel`. | `admin_users` table. The owner row is bootstrapped from the env credentials at first sign-in after migration (same password check, same setup code and 2FA). The audit actor becomes `admin_users.id` plus the display name. |
| One TOTP secret (`admin_panel_mfa` id=1) | Per-admin TOTP and recovery codes (`admin_user_mfa`, `admin_user_recovery_codes`). The existing single row is migrated to the owner. |
| Sessions without an owner | `admin_panel_sessions.admin_user_id`, plus `last_seen_at`. Session list and revocation per admin. |
| Owner-only | Role `owner` only in phase 1. The permission map is built from day one, so additional roles (D2) need no refactor. |

**The env credentials stay as the break-glass path** (decision D1). If the DB identity is locked out, the env password plus the setup code can re-establish owner access, and that event is audited loudly (`platform.admin.break_glass`). Alternatively, D1 can retire env credentials after bootstrap.

**Password storage for DB admins:** scrypt (the existing `auth/password.ts`), ≥ 12 characters, checked against a breached-password list if available offline (optional).

## 4. Authorization model

- **Permission strings:** `admin.<module>.<action>`, for example `admin.routing.manage`. They are declared in `src/lib/admin/permissions.ts` (a code registry) and mapped to roles there:
  - `owner` → `*`;
  - future roles (D2): `operator`, `support`, `viewer`, each with an explicit list.
- **`adminRoute` gains `permission`**, which is required for every route. A unit test enumerates `src/app/api/admin/**/route.ts` and fails if any handler lacks a permission, mirroring the existing "every route is wrapped" checks.
- **Support access (D5)** is an additional runtime check (`requireSupportGrant(adminId, workspaceId)`) used only by endpoints that return customer content.
- **Customer roles** (`workspace_members.role`, `organization_members.role`) are never consulted for admin decisions. Legacy `platform_roles` and `users.is_platform_admin` stay unused (F9).

## 5. Configuration resolution (how the admin's choices reach the runtime)

Every platform setting the runtime consumes is read through one cached resolver per domain, with a deterministic precedence and a code fallback, so behavior is unchanged until the owner edits something:

| Domain | Resolver (new or existing) | Precedence (low → high) | Consumers |
|---|---|---|---|
| AI provider availability, blocked models | `getPlatformAiPolicy()` (existing, 15 s cache) | code → `platform_ai_policy` | `router.ts`, cache, evaluation, web search |
| Model catalogue and defaults | `getModelCatalogue()` (new, 15 s cache, invalidated on write) | `capabilities.ts` / `models.ts` / env → `platform_models` / `platform_model_defaults` | `router.ts:platformModels`, `estimateCostUsd`, capabilities |
| Routing policy | `getEffectiveRouting(workspaceId)` (new) | schema defaults → `platform_routing_policy` → legacy `workspaces.settings.ai` (until the first admin edit) → `customer_ai_overrides` → narrowed by `platform_ai_policy` | `router.ts:route` (replaces direct `settings.ai` reads) |
| Tool policy | `getToolPolicy()` (new) plus the existing `globallyEnabledTools()` | code risk → `tool_registry.enabled` → `tool_policies` (raise-only risk, customer allow/deny) | `tools/executor.ts` |
| Global settings | `getSetting(key)` (new, typed registry) | code default → env → `platform_settings` | signup gate, limits, rate-limit buckets, retention defaults, discovery switch, maintenance mode |
| Agent catalogue | `getCatalogue()` (new) | `catalog.ts` → published `agent_template_versions` (filtered by availability) | agent creation, starter workforce |
| Skills | NSIP `library.ts` / `discovery.ts` (existing) | global (`workspace_id NULL`) plus workspace rows, by lifecycle | runner, `find_skills` / `load_skill` / `use_skill` |

**Caching:**
- Per-instance memory caches with a short TTL (15 s, matching the existing AI-policy cache) and immediate invalidation on the instance that wrote.
- Cross-instance consistency is eventual, within the TTL. This is documented in each page's "takes effect within 15 s" note, as the Models & tools page does today.

## 6. Reuse of the AI runtime (no second runtime)

| Admin capability | Implemented by |
|---|---|
| Provider key check | `ADAPTERS[p].listModels()` (read-only, no tokens), the same as `scripts/verify-integrations.ts` |
| Routing simulator | Calls the existing `route()` with a synthetic request and returns `candidates`, `excluded` and `explanation`. **It does not call any provider.** |
| Model evaluation | The existing `ai/evaluation.ts` harness, run against a dedicated internal "platform evaluation" workspace (created at bootstrap, never customer-visible), so results feed router quality signals without touching customer data (D11). |
| Execution interventions | `controlTask()` / `resumeStaleTasks()` from `orchestrator/engine.ts` |
| Skill tests | `runTests()` / `publishVersion()` from `skills/store.ts` |
| Account state | `setCustomerAccountStatus()` |
| Emergency stop | The existing workspace emergency-stop service (the same code as `/api/settings/emergency-stop`) |

## 7. Central skills library architecture (aligned with NSIP)

The NSIP workstream already implements the data model and discovery (phases 2–3). The Super Admin adopts it as module 6.

- **Identity:**
  - `skills.key` is unique per scope; global skills have `workspace_id NULL`.
  - Versions are `skill_versions(skill_key, version)`.
  - Content is integrity-hashed (`content_hash`).
- **Metadata:** name/`name_ar`, summary, keywords, domain (`skill_domains`, 30 seeded), classification, required clearance, required capabilities, required tools, depends-on, lifecycle, enabled.
- **Contracts:** `definition` jsonb validated by `library-schema.ts`: typed inputs/outputs, procedure, test cases. Executable skills run through `runSkill` (input validation, then a structured-output call via `chatJson`, then output validation).
- **Dependencies and tools:** `depends_on[]` is resolved by the NSIP phase 4 execution planner. `required_tools[]` is never granted by the skill. An agent can use a skill only if it **already** holds the tools and clearance (permission filter in `discovery.ts`).
- **Agent compatibility:** the discovery filter checks tools, clearance and classification, and excludes the orchestrator. Admin allow/deny/require rules come in NSIP phase 6 (`skill_access_rules`).
- **Validation and tests:** schema validation and test cases. Publishing is refused unless every test passes (existing). Imported or generated text is screened (`looksLikeInjection`, `containsSecret`) and requires human review (NSIP factory).
- **Lifecycle:** `draft → in_review → approved → active → deprecated → retired`, with `superseded` versions. Rollback re-activates the previous version atomically and is audited.
- **Monitoring and analytics:** `skill_runs` (status, issues, duration), plus NSIP phase 4 token/cost columns and `usage_records.purpose` (`skill_*`). Per-skill dashboards in module 6.
- **How customers consume skills without seeing the registry:**
  - agents receive only an L1 index (name, summary) and L2 instructions through hidden tools;
  - customer APIs expose no skill registry endpoints (customer `/api/skills*` writes are retired; `skills-hidden.spec.ts`);
  - traces and activity show generic labels;
  - every run is recorded against the consuming workspace (tenant isolation preserved);
  - admin endpoints (`/api/admin/skills/*`) sit behind `adminRoute` and permissions.

## 8. Background jobs

- **Runner:** the existing `runCronJobs` gains a persistence hook. After each run it writes `job_runs` (one row: trigger, started/ended, status) and `job_run_items` (one row per job: name, critical, ok, duration, redacted error).
- **Manual runs:** `POST /api/admin/jobs/:name/run` calls the same job function under a Postgres advisory lock (`pg_try_advisory_lock(hashtext('job:'||name))`), so a manual run and the cron can't overlap.
- **Cadence:** the cron is daily today (`vercel.json`). If more frequent cadence is wanted (stalled-task recovery, schedules), that needs a Vercel plan allowing it or Vercel Schedules (decision D12). The job page shows the configured cadence honestly.

## 9. Observability and alerts

- **Alert evaluation** runs inside the cron tick (one more non-critical job) and on admin overview load (cheap queries, at most once a minute). The derived alert rows go to `platform_alerts`, open until resolved or acknowledged.
- **Default rules (bounded, editable in module 14):**
  - a critical job failed in the last run;
  - 5xx share over 2% in 1 h;
  - provider failure share over 20% in 15 minutes (or an open circuit);
  - stalled tasks over 0 for 30 minutes;
  - daily AI spend over 2× the 7-day average;
  - failed admin logins over 10 per hour.
- **Logs:** the structured JSON logs that already exist (`cron.summary`, `cron.job_failed`, `api.unhandled_error`). The health page links to the Vercel log view, and no log content is copied into the DB beyond what exists.

## 10. Frontend architecture

- **Pages** under `src/app/admin-panel/(panel)/<module>/…`. The server layout keeps the existing session and 2FA gate. Pages are thin server components rendering client views.
- **Views** in `src/components/admin/<module>/*`, using the existing `useApi` and `api` helpers, `useT` i18n and `ui.tsx` primitives. No client-side secrets. No direct DB access from server components (all data through `/api/admin/*`, so the API is the single authorization point).
- **Shared admin components (new):**
  - `AdminTable` (server paging, filters, sort, URL state);
  - `ConfirmDialog` (impact preview, reason, typed confirmation);
  - `StatusDot`;
  - `KpiTile`;
  - `TimeSeries` (built on the existing `charts.tsx`);
  - `DetailDrawer`;
  - `AuditTrail` (object history).
- **i18n:** keys under `adm.*` in `src/i18n/messages/admin.ts`. A test enforces EN/AR key parity.

## 11. Performance and scale

| Hot path | Approach |
|---|---|
| Usage analytics | Indexed range scans on `usage_records(created_at)`. Add `usage_daily` rollups (written by a non-critical cron job) if p95 exceeds 1 s. |
| Execution board | `tasks(status, updated_at)` index; page size 50; metadata columns only. |
| Audit log | Paging by id (existing); export streams in batches of 1000. |
| Config resolvers | Memory cache (15 s); one small query on a miss. |
| Admin API | Rate limited per IP (`admin-default` 600/min) plus stricter buckets for writes. |

## 12. Testing strategy

- **Unit and integration (Vitest, real PostgreSQL):**
  - every service in `src/lib/admin/*`;
  - permission-map completeness;
  - resolver precedence;
  - audit writes;
  - migration tests (the audit hash chain still verifies).
- **Route coverage test:** every `api/admin` route declares a permission and uses `adminRoute`.
- **E2E (Playwright):**
  - per module: happy path, invalid input, unauthorized (customer cookie → 401/404, unverified admin → 403);
  - plus the responsive phone/tablet EN/AR check (`responsive.spec.ts` lists every admin page).
- **Security regression:** the tenant-isolation release gate (`tenancy.spec.ts`) stays mandatory; a new "admin cannot see content without a grant" spec.
- **Gate:** each roadmap phase must leave the whole suite green (472 unit and 61 e2e today).
