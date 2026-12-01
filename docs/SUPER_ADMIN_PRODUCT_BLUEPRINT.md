# Nexus Super Admin: product blueprint (Phase 0, for owner review)

**Status:** proposal; nothing is implemented.

**Baseline:** `main` at `84d4bef`. Current-state evidence is in `SUPER_ADMIN_REPOSITORY_GAP_ANALYSIS.md`. Data and API contracts are in `SUPER_ADMIN_DATABASE_AND_API_DESIGN.md`. Security rules are in `SUPER_ADMIN_SECURITY_AND_GOVERNANCE.md`.

## 0. Product definition

**Super Admin is the owner-only control plane of the Nexus AI platform.** It governs the platform itself:
- AI providers, models and routing;
- the agent catalogue and the skills library;
- internal tools and APIs;
- customers' account state;
- platform-wide operations, health, jobs, security and audit.

It does **not** operate inside customers' work. Conversations, files, knowledge, memory and task content stay in the customer workspace. Super Admin sees metadata and aggregates. Content is visible only through an explicit, time-boxed, audited support-access grant (module 16, decision D5).

It evolves from the existing `/admin-panel`. Same URL, same authentication and 2FA, same audit log, same visual system; there is no replacement and no second app. Billing, payments and financial modules are excluded.

### Personas

| Persona | Phase | Access |
|---|---|---|
| **Platform owner** | from phase 1 | Everything (the only persona initially). |
| Additional administrators (operations, support, read-only) | later, if approved (D2) | Scoped permissions; the model is ready from phase 1. |
| Customers | never | No access. Super Admin APIs return 401/404 to customer sessions. |

### Shared rules for every module

- **Server-side authorization:** every page loads data only through `/api/admin/*` routes guarded by `adminRoute` (session, 2FA verified, same origin, rate limit) plus a permission check (`admin.<module>.<action>`).
- **Reasons and audit:** every change requires a reason (3–1000 characters) and writes a hash-chained `platform_audit_log` entry in the same transaction as the change.
- **Destructive or wide-impact actions:** typed confirmation, a preview of the impact, and a staged apply where noted (see the security document).
- **Lists:** server-side paging (25 or 50 rows), search, filters and sort. URL query state, so views can be shared and reloaded.
- **States:** every view has loading (skeleton), empty, error (retry, request id) and success states. Errors use translated messages, never stack traces.
- **Languages and themes:** EN and AR with full RTL; light and dark; responsive down to 390 px (phone) and 820 px (tablet). The existing `responsive.spec.ts` pattern extends to every new page.
- **Secrets:** no provider key, token or customer secret is ever sent to the browser. Secrets show as presence plus a fingerprint, for example `sk-…a91f (set 2026-11-30)`.

---

## 1. Platform Overview

| Aspect | Specification |
|---|---|
| **Purpose** | The first screen: is the platform healthy, busy, costly, safe right now? |
| **Journeys** | Owner signs in → sees health status, alerts and today's activity at a glance → drills into any red item. |
| **Pages and components** | `/admin-panel`. Row 1: status banner (all systems / degraded / incident) and an active-alerts list. Row 2: KPI tiles (active customers, active workspaces, tasks today, AI spend today vs 7-day average, failure rate, stalled tasks). Row 3: 30-day trends (tasks, AI spend, errors). Row 4: subscription-state counts, latest audit entries, last cron run, provider status chips. |
| **Data sources** | `customer_accounts`, `workspaces`, `tasks`, `usage_records`, `api_request_logs`, `job_runs` (new), `platform_alerts` (new, derived), `platform_audit_log`, provider health. |
| **Backend / API** | `GET /api/admin/overview` (extended), `GET /api/admin/alerts`. |
| **Permissions** | `admin.overview.view` |
| **DB changes** | `job_runs`, `platform_alerts` (see the DB document). |
| **Validation and errors** | Each widget loads independently; one failing widget shows its own error, not a blank page. |
| **Security** | Aggregates only; no customer content. |
| **Acceptance** | Loads in under 2 s with 10k tasks/day of data (indexed queries). Every number links to the module that explains it. A failed critical cron job or an open provider circuit shows as an alert. |

## 2. Customer and Organization Management

| Aspect | Specification |
|---|---|
| **Purpose** | One directory of customers (organizations, and workspaces with no organization) and their lifecycle. |
| **Journeys** | Search a customer → open the profile (owner, workspaces, members, usage, account state, limits, notes) → change the account state with a reason (existing) → add an internal note → export the customer list (CSV, no content). |
| **Pages and components** | `/admin-panel/customers` (existing: search, table). `/admin-panel/customers/:kind/:id` (existing, extended with tabs: Overview, Workspaces, Members, Usage, Account, Notes, Activity). |
| **Data sources** | `organizations`, `organization_members`, `workspaces`, `workspace_members`, `users` (name/email only), `customer_accounts`, `usage_records`, `customer_notes` (new), `platform_audit_log` filtered by `customer_ref`. |
| **Backend / API** | Existing `GET /customers`, `GET /customers/:kind/:id`, `PUT /customers/:kind/:id/status`. New: `GET/POST /customers/:kind/:id/notes`, `GET /customers/export`. |
| **Permissions** | `admin.customers.view`, `admin.customers.manage_state`, `admin.customers.notes`, `admin.customers.export` |
| **DB changes** | `customer_notes`. |
| **Validation and errors** | Kind ∈ {organization, workspace}, id is a UUID, else 404. A trial needs an end date (existing). Notes are 1–5000 characters. |
| **Security** | No task, message, file or memory content (an existing test plants a secret marker and checks it never appears). Each view of a detail page is audited (existing `platform.customer.viewed`). |
| **Acceptance** | A state change pauses or resumes work exactly as today (existing e2e lifecycle test stays green). Notes are audited. The export contains no content fields. |

## 3. Workspace Management

| Aspect | Specification |
|---|---|
| **Purpose** | Operate one workspace safely: see its configuration, limits and health, and apply platform-level controls. |
| **Journeys** | Open a workspace from a customer → see settings (budgets, autonomy, emergency stop, retention), members, agents count, integrations (provider and status only), deletion schedule → engage or release the emergency stop with a reason → set a per-workspace AI routing override (module 11) → view recent failures. |
| **Pages and components** | `/admin-panel/workspaces/:id` (tabs: Summary, Settings snapshot, Members, Agents, Integrations, AI policy, Limits, Activity). |
| **Data sources** | `workspaces`, `workspaces.settings` (parsed by `parseSettings`), `workspace_members`, `agents`, `integrations` (no tokens), `tasks`, `usage_records`, `budget_alerts`. |
| **Backend / API** | `GET /workspaces/:id`. `POST /workspaces/:id/emergency-stop` (reuses the existing emergency-stop service). `PUT /workspaces/:id/ai-override` (module 11). `GET /workspaces/:id/activity`. |
| **Permissions** | `admin.workspaces.view`, `admin.workspaces.emergency_stop`, `admin.routing.manage` |
| **DB changes** | None for viewing. Override table in module 11. |
| **Validation and errors** | Unknown workspace → 404. An emergency-stop change requires a reason and typed confirmation (the workspace name). |
| **Security** | Settings are shown without secrets. Integration rows show provider, status, account label and scopes only. No content. |
| **Acceptance** | An emergency stop from the admin pauses running tasks exactly as the customer button does (same service); the customer sees the banner; both audits are written. |

## 4. Agent Management

| Aspect | Specification |
|---|---|
| **Purpose** | Cross-workspace visibility of agents, and control of platform-level agent policy. Customers keep managing their own agents. |
| **Journeys** | Search agents across workspaces (by slug, template, lifecycle, failure rate) → open an agent (config, version history, tools, skills offered, recent runs, quality) → compare with its template → (optional, D7) deactivate an agent platform-wide for safety, with a reason. |
| **Pages and components** | `/admin-panel/agents` (table: workspace, agent, template, lifecycle, model policy, 7-day runs, failure %). `/admin-panel/agents/:workspaceId/:slug` (read-only config, versions diff, runs, quality). |
| **Data sources** | `agents`, `agent_versions`, `agent_skills`, `task_steps`, `output_feedback`, `optimizer_observations`. |
| **Backend / API** | `GET /agents`, `GET /agents/:workspaceId/:slug`, `POST /agents/:workspaceId/:slug/lifecycle` (D7; reuses `setLifecycle`). |
| **Permissions** | `admin.agents.view`, `admin.agents.intervene` |
| **DB changes** | None (reuse). |
| **Validation and errors** | A lifecycle change goes through the existing state machine (no illegal transitions). An agent with running tasks shows the existing `activeTasksFor` warning. |
| **Security** | System prompts are shown (platform-authored or customer-authored config is not customer *content*). Agent memory and outputs are not shown without support access. |
| **Acceptance** | The inventory matches DB counts. An intervention is audited in both the platform and workspace logs. |

## 5. AI Modules and Agent Catalogue

| Aspect | Specification |
|---|---|
| **Purpose** | Manage the platform-provided agent templates, departments and starter workforce that customers instantiate. Today these are code only (`agents/catalog.ts`). |
| **Journeys** | Browse the catalogue → open a template (role, prompts EN/AR, default tools, risk ceiling, default tier, recommended skills) → create a new version as a draft → validate (existing `validateAgentConfig`) → publish → choose availability (all customers / selected customers) → deprecate an old template (existing agents keep running). |
| **Pages and components** | `/admin-panel/catalogue` (cards and table; filters: department, status). `/admin-panel/catalogue/:key` (editor with validation panel, version history, availability). |
| **Data sources** | `agent_templates` (supports `workspace_id NULL`), new `agent_template_versions`, `catalog.ts` as the seed and fallback. |
| **Backend / API** | `GET/POST /catalogue`, `GET/PUT /catalogue/:key`, `POST /catalogue/:key/publish`, `POST /catalogue/:key/deprecate`, `PUT /catalogue/:key/availability`. |
| **Permissions** | `admin.catalogue.view`, `admin.catalogue.manage`, `admin.catalogue.publish` |
| **DB changes** | `agent_template_versions`, `agent_template_availability`; `agent_templates` gains `status`, `published_version`. |
| **Validation and errors** | Every tool named must exist in the tool registry. The risk ceiling is 1–4. Prompts are 1–20k characters. Publishing is refused if validation fails. |
| **Security** | Templates can't grant tools beyond the registry, or bypass approvals. A published version is immutable. |
| **Acceptance** | A new published template appears in customers' agent creation for eligible customers only. Existing agents are untouched. Rollback to the previous version is one action. |

## 6. Central Skills Library

**This module is NSIP phase 6** (`docs/NSIP_ARCHITECTURE.md`), delivered by or in coordination with that workstream. Architecture details are in the technical document §7.

| Aspect | Specification |
|---|---|
| **Purpose** | One versioned, reviewed library of instruction and executable skills that platform agents can discover and use. |
| **Journeys** | Browse domains → open a skill (metadata, contract, dependencies, required tools and clearance, versions, tests, runs, cost) → create or import a draft → validate and test → submit for review → approve and publish → watch adoption and errors → roll back or deprecate. |
| **Pages and components** | `/admin-panel/skills` (tree of 30 domains plus table). `/admin-panel/skills/:key` (tabs: Definition, Versions, Tests, Runs, Analytics, Access). `/admin-panel/skills/reviews`, `/admin-panel/skills/gaps` (from `skill_gap_signals`). |
| **Data sources** | `skills`, `skill_versions`, `skill_resources`, `skill_domains`, `skill_runs`, `skill_gap_signals`, `agent_skills`, plus NSIP phase 4 cost columns. |
| **Backend / API** | `/api/admin/skills/*` wrapping `library.ts`, `store.ts` and `discovery.ts` (no new engine). |
| **Permissions** | `admin.skills.view`, `admin.skills.author`, `admin.skills.review`, `admin.skills.publish` |
| **DB changes** | Per the NSIP plan: a reviews table and cost columns (NSIP phase 4/6). Numbering coordinated (033+). |
| **Validation and errors** | The definition schema (`library-schema.ts`). Publishing requires every test to pass (existing `publishVersion`). |
| **Security** | Customers never see the registry. Agents get L1/L2 only through `find_skills` / `load_skill` under the permission filter. Skills never grant tools or clearance. Imported text is screened and requires human approval. |
| **Acceptance** | NSIP acceptance items. A published version is immutable. Rollback restores the previous active version instantly. Customer skill UI stays hidden (`skills-hidden.spec.ts`). |

## 7. Internal Tools Registry

| Aspect | Specification |
|---|---|
| **Purpose** | Govern the 33 code-defined tools: availability, risk, scope and health. |
| **Journeys** | List tools (category, risk, integration, enabled, 7-day calls, failure %, blocked count) → open a tool (schema, risk, approvals required, usage, errors, which templates use it) → disable it platform-wide with a reason (existing) → (D8) raise its risk level so it needs approval → restrict it to selected customers. |
| **Pages and components** | `/admin-panel/tools`, `/admin-panel/tools/:name`. Replaces the tools half of today's Models & tools page. |
| **Data sources** | `tool_registry`, code definitions (`allTools()`), `tool_executions`, `approvals`, new `tool_policies`. |
| **Backend / API** | `GET /tools`, `GET /tools/:name`, `POST /tools/:name` (enable/disable, existing), `PUT /tools/:name/policy`. |
| **Permissions** | `admin.tools.view`, `admin.tools.manage` |
| **DB changes** | `tool_policies` (risk override ≥ code risk, customer allow/deny lists). |
| **Validation and errors** | A risk override may only **raise** risk, never lower it below the code value. Hidden tools (skills plumbing) can't be disabled while discovery is on (warning plus block). |
| **Security** | Enforcement stays in `executeTool` (the single choke point); the admin only feeds policy into it. |
| **Acceptance** | A disabled or raised-risk tool takes effect in the next tool call (cache ≤ 15 s), as today for `enabled`. An existing e2e test proves a customer sees the effect. |

## 8. API Management

| Aspect | Specification |
|---|---|
| **Purpose** | Govern the platform's API surface: inbound customer APIs, inbound webhooks and outbound provider/integration calls. |
| **Journeys** | View the route inventory (route, method, guard type, rate-limit bucket, 24 h volume, p95, 4xx/5xx) → adjust a rate-limit bucket with a reason → view and revoke a customer's workflow webhook triggers (abuse) → view outbound call health per integration provider. |
| **Pages and components** | `/admin-panel/api` (tabs: Routes, Rate limits, Webhooks, Outbound). |
| **Data sources** | Build-time route manifest (generated from `src/app/api/**/route.ts`), `api_request_logs`, `rate_limits`, `workflow_triggers`, `integrations` (status only), `platform_settings` (rate-limit values). |
| **Backend / API** | `GET /api/admin/api/routes`, `GET/PUT /api/admin/api/rate-limits`, `GET /api/admin/api/webhooks`, `POST /api/admin/api/webhooks/:id/revoke`. |
| **Permissions** | `admin.api.view`, `admin.api.manage` |
| **DB changes** | Rate-limit values stored in `platform_settings` (module 18). |
| **Validation and errors** | Rate limits have bounds (for example login 5–100/5 min), with code defaults as the floor for security buckets (login, MFA, admin login can't be loosened beyond defaults without D9). |
| **Security** | Webhook secrets are never shown (hash only). Revocation is audited in both logs. Customer API keys are **not** introduced (out of scope unless D10). |
| **Acceptance** | The inventory lists all routes with their guard type. A changed bucket takes effect within one cache interval. A revoked trigger returns 401 to the caller. |

## 9. AI Provider Management

| Aspect | Specification |
|---|---|
| **Purpose** | Operate the Anthropic, OpenAI and Google providers: availability, keys, health, cost. |
| **Journeys** | Provider list (configured, key fingerprint, answering, 24 h calls, failures, spend, circuit state) → disable or enable a provider with a reason (existing) → run a key check (read-only model list) → see status history → (D3) rotate a key stored in the DB. |
| **Pages and components** | `/admin-panel/ai/providers`, `/admin-panel/ai/providers/:id`. |
| **Data sources** | Provider adapters (`configured()`, `listModels()`), `platform_ai_policy`, `usage_records`, `provider_status_events` (new), optional `provider_credentials` (D3). |
| **Backend / API** | `GET /ai/providers`, `POST /ai/providers/:id/check`, `PUT /ai/providers/:id` (enable/disable), (D3) `PUT /ai/providers/:id/credential`. |
| **Permissions** | `admin.ai.view`, `admin.ai.manage`, `admin.ai.secrets` |
| **DB changes** | `provider_status_events`; optional `provider_credentials` (encrypted). |
| **Validation and errors** | At least one provider must stay enabled (existing rule). A credential is write-only: it can be set or replaced, never read back. |
| **Security** | Keys never reach the browser. Fingerprint only. Key checks redact errors (existing `verify-integrations` behavior). |
| **Acceptance** | Disabling a provider removes it from every customer's routing within 15 s (existing behavior and test). A key check shows PASS/FAIL without exposing the key. |

## 10. Model Catalogue and Configuration

| Aspect | Specification |
|---|---|
| **Purpose** | A single source of truth for models: identity, tier, capabilities, context, pricing and lifecycle. It replaces scattered code and env defaults. |
| **Journeys** | List models by provider → edit price, context size and capabilities → set the platform default per provider and tier → mark a model deprecated (with a replacement) → block a model (existing). |
| **Pages and components** | `/admin-panel/ai/models`, `/admin-panel/ai/models/:provider/:model`. |
| **Data sources** | New `platform_models`, `capabilities.ts` and `models.ts` as code fallback, `NEXUS_MODEL_PRICING`, `usage_records`, `model_eval_results`. |
| **Backend / API** | `GET/POST /ai/models`, `PUT /ai/models/:id`, `PUT /ai/defaults`. |
| **Permissions** | `admin.ai.view`, `admin.ai.manage` |
| **DB changes** | `platform_models`, `platform_model_defaults`. |
| **Validation and errors** | Model id pattern (existing `MODEL_RE`). Prices ≥ 0. A model can't be a default and blocked at the same time. Deprecating a default requires choosing a replacement. |
| **Security** | Model changes are global, so they get a staged apply with a preview of affected workspaces and agents pinned to that model. |
| **Acceptance** | The router reads the catalogue (cached), with code fallback when the table is empty, so behavior is identical before any row exists. Cost estimates in `usage_records` use catalogue prices. |

## 11. AI Routing and Fallback Policies

| Aspect | Specification |
|---|---|
| **Purpose** | Define how calls are routed (quality / balanced / cost), the fallback scope and data-classification ceilings: globally, with per-customer overrides. |
| **Journeys** | Edit the global default policy → see the impact preview (workspaces affected) → apply with a reason → set an override for one customer (for example "Anthropic only, confidential ceiling") → use the simulator: pick workspace, tier, classification, needs-tools → see the candidate list and why each provider was included or excluded (from `route()`'s existing `explanation` and `excluded`). |
| **Pages and components** | `/admin-panel/ai/routing` (global policy, overrides table, simulator). |
| **Data sources** | `platform_routing_policy` (new), `customer_ai_overrides` (new), `workspaces.settings.ai` (legacy per-workspace values, migrated on first edit), `router.ts`. |
| **Backend / API** | `GET/PUT /ai/routing`, `GET/PUT/DELETE /ai/routing/overrides/:workspaceId`, `POST /ai/routing/simulate`. |
| **Permissions** | `admin.routing.view`, `admin.routing.manage` |
| **DB changes** | `platform_routing_policy`, `customer_ai_overrides`. |
| **Validation and errors** | The same schema as today's `settings.ai` (`AiPatch`). At least one approved provider. A ceiling can't exceed `restricted`. |
| **Security** | The fallback can never route data to a provider not approved for its classification (the existing router guarantee is preserved). Every change is audited, with before/after. |
| **Acceptance** | Resolution order: global → customer override → (legacy workspace value) → platform policy narrowing. Tested by unit tests on `route()` and an e2e simulator check. No change for customers until the owner edits something. |

## 12. Platform-wide Usage and Token Analytics

| Aspect | Specification |
|---|---|
| **Purpose** | Understand AI consumption and cost across the platform (technical analytics; not billing). |
| **Journeys** | Pick a period (7/30/90 days) → spend and tokens over time → breakdown by provider, model, customer, agent, purpose, skill → optimizer savings → cache hit rate → export CSV. |
| **Pages and components** | `/admin-panel/usage` (existing; extended with time series, top customers, by purpose, by skill, savings). |
| **Data sources** | `usage_records`, `optimizer_events`, `llm_cache`, `skill_runs` (cost after NSIP phase 4), `tool_executions`, `api_request_logs`. |
| **Backend / API** | `GET /usage` (extended: `group_by`, `days`, `workspace`), `GET /usage/export`. |
| **Permissions** | `admin.usage.view`, `admin.usage.export` |
| **DB changes** | Index `usage_records (created_at, workspace_id)` (verify the plan first); an optional daily rollup table `usage_daily` if queries exceed 1 s at scale. |
| **Validation and errors** | `days` 1–365; `group_by` from an allow-list. |
| **Security** | No prompts or outputs, only counts and cost. |
| **Acceptance** | Totals reconcile with the sum of `usage_records` for the period (unit test). The page renders under 2 s for 1M records (rollup if needed). |

## 13. Agent Execution Monitoring

| Aspect | Specification |
|---|---|
| **Purpose** | See and safely act on running work across all tenants. |
| **Journeys** | Live board: running / waiting approval / stalled / failed tasks across customers (metadata only) → open a task: plan, steps, agents, tools, durations, errors (redacted), cost → pause, cancel or resume with a reason (reuses `controlTask`) → bulk-resume stalled tasks. |
| **Pages and components** | `/admin-panel/execution` (board with filters by customer, status, agent, age). `/admin-panel/execution/:taskId` (timeline). |
| **Data sources** | `tasks`, `task_steps`, `tool_executions`, `approvals`, `agent_activity_events`, `usage_records`. |
| **Backend / API** | `GET /execution/tasks`, `GET /execution/tasks/:id`, `POST /execution/tasks/:id/control`, `POST /execution/resume-stalled`. |
| **Permissions** | `admin.execution.view`, `admin.execution.intervene` |
| **DB changes** | Index `tasks (status, updated_at)` if not covered. |
| **Validation and errors** | Actions limited to {pause, cancel, resume}; illegal transitions are refused by the engine. |
| **Security** | Step outputs, objectives and messages are hidden by default (they are customer content). Titles are shown truncated. Full content needs support access (module 16). Interventions are logged in both audit logs. |
| **Acceptance** | An admin pause takes effect at the next checkpoint, exactly as a customer pause does. No content is exposed without a grant (e2e secret-marker check). |

## 14. System Health and Observability

| Aspect | Specification |
|---|---|
| **Purpose** | Infrastructure and platform signals, with history and alerts. |
| **Journeys** | Health page (DB latency and connections, migrations, providers, queue, 24 h errors by route, config presence, encryption) → alert rules (thresholds) → acknowledge an alert → open logs (link to Vercel). |
| **Pages and components** | `/admin-panel/health` (existing, extended with an Alerts tab and a 7-day history sparkline). |
| **Data sources** | `platformHealth()`, `api_request_logs`, `usage_records`, `job_runs`, `platform_alerts`, `alert_rules`. |
| **Backend / API** | `GET /platform-health` (existing), `GET/PUT /alerts/rules`, `POST /alerts/:id/acknowledge`. |
| **Permissions** | `admin.health.view`, `admin.alerts.manage` |
| **DB changes** | `platform_alerts`, `alert_rules`. |
| **Validation and errors** | Thresholds are numeric with bounds. |
| **Security** | Config shows presence only (existing). No values. |
| **Acceptance** | An injected failure (failed critical job, 5xx burst, open circuit) raises an alert visible on the overview. |

## 15. Scheduled Jobs and Background Operations

| Aspect | Specification |
|---|---|
| **Purpose** | Visibility and control of the cron tick's 13 jobs and of the platform's background work. |
| **Journeys** | Jobs list (name, critical, last run, status, duration, next run) → run history with per-job outcome → run one job now with a reason (for example `retention`, `reencryption`) → see customer schedules health (overdue, failing) across tenants. |
| **Pages and components** | `/admin-panel/jobs`, `/admin-panel/jobs/:name`. |
| **Data sources** | `job_runs` and `job_run_items` (new, written by `runCronJobs`), `scheduled_tasks` (metadata). |
| **Backend / API** | `GET /jobs`, `GET /jobs/:name/runs`, `POST /jobs/:name/run`. |
| **Permissions** | `admin.jobs.view`, `admin.jobs.run` |
| **DB changes** | `job_runs`, `job_run_items`. |
| **Validation and errors** | Job name from an allow-list. One manual run at a time per job (advisory lock). |
| **Security** | Manual runs use the same functions as the cron. Destructive jobs (workspace purge) require typed confirmation. |
| **Acceptance** | Every cron tick persists its summary. A manual run shows its outcome. A failed critical job raises an alert. |

## 16. Security and Access Management

| Aspect | Specification |
|---|---|
| **Purpose** | Administrative identity, sessions, 2FA, keys, support access, and the customer-security posture. |
| **Journeys** | My account (2FA status, recovery codes, reset; existing) → active admin sessions (device, IP, created, last seen) → revoke one or all → encryption keys (existing) → support-access grants (D5): request access to one workspace's content for N minutes with a reason → view → auto-expire → customer-security overview (MFA adoption, lockouts, suspicious logins). |
| **Pages and components** | `/admin-panel/security` (tabs: My account, Sessions, Keys, Support access, Customer security, Admins (D2)). |
| **Data sources** | `admin_users` (new), `admin_panel_sessions` (+ `admin_user_id`, `last_seen_at`), `admin_panel_mfa`, `support_access_grants` (new), `user_mfa`, `login_failures`, `audit_logs` (auth events). |
| **Backend / API** | `GET /security/sessions`, `DELETE /security/sessions/:id`, `DELETE /security/sessions`, existing MFA endpoints, `POST /security/support-access`, `DELETE /security/support-access/:id`, `GET /security/customers`. |
| **Permissions** | `admin.security.view`, `admin.security.manage`, `admin.support_access` (owner only). |
| **DB changes** | `admin_users`, `support_access_grants`, session columns. |
| **Validation and errors** | A grant lasts 15–240 minutes, needs a reason ≥ 10 characters, and covers one workspace. |
| **Security** | See the security document. Revoking your own current session signs you out. |
| **Acceptance** | A revoked session gets 401 on its next call. An expired grant blocks content immediately. Every grant and every content view is audited. |

## 17. Admin Audit Logs

| Aspect | Specification |
|---|---|
| **Purpose** | A tamper-evident record of every platform action. |
| **Journeys** | Filter by actor, action, target, customer and date range → verify chain integrity (existing) → export (CSV/JSON with hashes). |
| **Pages and components** | `/admin-panel/audit` (existing, extended). |
| **Data sources** | `platform_audit_log` (+ `actor_admin_id`). |
| **Backend / API** | `GET /audit` (extended filters), `GET /audit/export`. |
| **Permissions** | `admin.audit.view`, `admin.audit.export` |
| **DB changes** | `platform_audit_log.actor_admin_id` (nullable; included in the hash only for new rows, see the DB document). |
| **Validation and errors** | Date range ≤ 366 days per export. |
| **Security** | Append-only triggers stay in place. The export includes hashes so it can be verified offline. |
| **Acceptance** | Every new admin endpoint has an audit test. The chain still verifies after the column is added (migration test). |

## 18. Global Platform Settings

| Aspect | Specification |
|---|---|
| **Purpose** | Replace scattered env flags with validated, versioned, audited platform settings, while keeping env as the bootstrap layer and for secrets. |
| **Journeys** | Settings grouped by area (Signup and access, AI defaults, Limits and rate limits, Data retention defaults, Discovery and skills, Maintenance) → edit → preview the diff and its impact → apply (staged for "critical" keys) → view history → roll back to a previous version. |
| **Pages and components** | `/admin-panel/settings` (grouped forms), `/admin-panel/settings/history`. |
| **Data sources** | `platform_settings`, `platform_settings_versions` (new); env as default and fallback. |
| **Backend / API** | `GET /settings`, `PUT /settings` (key set plus reason plus `expectedVersion`), `GET /settings/history`, `POST /settings/rollback`. |
| **Permissions** | `admin.settings.view`, `admin.settings.manage` |
| **DB changes** | `platform_settings`, `platform_settings_versions`. |
| **Validation and errors** | Every key has a Zod schema and bounds in a code registry. Unknown keys are refused. Optimistic concurrency (`expectedVersion`) gives 409 on conflict. |
| **Security** | Secrets are never stored here. Security floors can't be weakened (for example the minimum password length). A maintenance-mode switch requires typed confirmation. |
| **Acceptance** | Effective value resolution is code default → env → DB, documented per key. A change takes effect within the cache interval. Rollback restores the previous version and is audited. |

---

## UI / UX specification

### Navigation (left rail, grouped; collapses to a top drawer below 1024 px)

```
OVERVIEW        Overview · Alerts
CUSTOMERS       Customers · Workspaces
AI PLATFORM     Providers · Models · Routing · Agent catalogue · Skills library · Tools
OPERATIONS      Execution · Jobs · Health · Usage · API
GOVERNANCE      Security · Audit log · Settings
```

The current flat menu (Overview, Customers, Usage, Health, Models & tools, Audit, Security) maps one-to-one into these groups. "Models & tools" splits into Providers, Models and Tools.

### Visual language

- **Base:** the existing admin identity (dark navy rail `#0d0c1d`, amber→rose mark, Inter / IBM Plex Sans Arabic) and the shared `ui.tsx` components.
- **Density:** compact tables (36 px rows), 12–13 px secondary text, tabular numerals for all metrics.
- **Status semantics, the same everywhere:**
  - Operational: green dot.
  - Degraded: amber.
  - Down / critical: red.
  - Disabled by owner: grey with a lock icon.
  - Draft: outline badge.
- **No decorative charts:** every chart answers a question and links to its rows. Line charts for trends, stacked bars for breakdowns, one donut at most (spend share).
- **Page anatomy:** a header (title, one-line purpose, primary action, period selector); a KPI strip (3–6 tiles); content (table or tabs); a right-side drawer for detail previews, so the list context stays.

### Tables, search and filters

- Server-side search (debounced 300 ms), filter chips, column sort, sticky header.
- Row click opens a detail drawer; "Open full page" is available.
- Bulk actions only where safe (resume stalled tasks, acknowledge alerts).
- Empty states explain *why* and *what next*.

### Detail views

- A header with identity and status, tabs, and an audit trail of that object at the bottom.
- Every destructive or global action uses the same confirmation dialog: impact preview, reason field, typed confirmation for critical actions.

### Responsive

- **≥ 1280 px:** rail plus content plus drawer.
- **820–1279 px:** rail collapses to icons.
- **< 820 px:** top bar plus drawer navigation. Tables scroll inside their cards (the `Table` wrapper is already `relative overflow-x-auto`). KPI tiles stack in 2 columns, then 1.

### Arabic RTL / English LTR

- All strings come from `src/i18n/messages/admin.ts` (EN/AR parity required).
- `dir` is set on `<html>`. Logical CSS properties (`ms-`, `me-`, `start`/`end`). Icons mirror where directional.
- Numbers and model ids use `dir="ltr"` spans. Dates use `Intl` with the locale.

### Light and dark

Both themes use the existing tokens. Charts use theme-aware palettes validated for contrast (WCAG AA for text, 3:1 for chart marks).

### Accessibility

- Keyboard-navigable tables and dialogs, visible focus, `aria-live` for async results.
- Status is always conveyed by text as well as color.
