# Nexus Super Admin: database and API design (Phase 0, for owner review)

**Baseline:** `main` at `84d4bef`, 34 migrations, 77 tables, inspected on a freshly migrated database. **No migration is created in this phase.**

The migration numbers below are **proposals starting at 033**:
- `031` is already used twice and `032` once;
- the NSIP workstream may take numbers too, so each PR confirms the next free number at rebase time (gap analysis F2).

## 1. Conventions

- **Migrations:** additive only, idempotent (`IF NOT EXISTS`), with a manual rollback in the header comment (the existing convention). Applied by `scripts/migrate.ts`, keyed by filename, on every Vercel build.
- **Columns:** UUID primary keys (`gen_random_uuid()`); `timestamptz` everywhere; `created_at` / `updated_at` defaults `now()`.
- **Global rows:** platform-wide rows use dedicated tables, or `workspace_id IS NULL` where the existing design already does (`skills`, `skill_versions`, `agent_templates`, `agents`).
- **No foreign keys from audit or history tables** to mutable entities (history must outlive deletions), as `platform_audit_log` does today.
- **Secrets:** stored only as `encryptSecret()` ciphertext (AES-256-GCM, key id embedded) and registered in `ENCRYPTED_COLUMNS` (`security/key-rotation.ts`) so rotation covers them.

## 2. Existing tables reused as-is (read by Super Admin)

| Table(s) | Used by modules |
|---|---|
| `organizations`, `organization_members`, `workspaces`, `workspace_members`, `users` (id, name, email only) | 2, 3 |
| `customer_accounts` | 1, 2 |
| `agents`, `agent_versions`, `agent_skills`, `agent_templates` | 4, 5 |
| `skills`, `skill_versions`, `skill_resources`, `skill_domains`, `skill_runs`, `skill_gap_signals` | 6 |
| `tool_registry`, `tool_executions`, `approvals` | 7, 13 |
| `api_request_logs`, `rate_limits`, `workflow_triggers` | 8 |
| `platform_ai_policy`, `usage_records`, `model_eval_runs`, `model_eval_results`, `llm_cache`, `optimizer_events`, `optimizer_observations` | 9–12 |
| `tasks`, `task_steps`, `task_dependencies`, `agent_activity_events`, `agent_runtime_sessions` | 13 |
| `scheduled_tasks` | 15 |
| `admin_panel_sessions`, `admin_panel_mfa`, `admin_panel_recovery_codes`, `user_mfa`, `login_failures` | 16 |
| `platform_audit_log` | 17 (all modules write it) |

**Legacy, never reused for authorization:** `platform_roles`, `users.is_platform_admin`.

## 3. New and changed entities

### 3.1 Identity (phase 1): migration `033_admin_identity.sql`

```sql
CREATE TABLE admin_users (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  username text NOT NULL UNIQUE,              -- lower-cased
  display_name text NOT NULL,
  password_hash text,                          -- scrypt; NULL = env/break-glass owner (D1)
  role text NOT NULL DEFAULT 'owner' CHECK (role IN ('owner','operator','support','viewer')),
  status text NOT NULL DEFAULT 'active' CHECK (status IN ('active','disabled')),
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  last_login_at timestamptz
);
CREATE TABLE admin_user_mfa (
  admin_user_id uuid PRIMARY KEY REFERENCES admin_users(id) ON DELETE CASCADE,
  secret_enc text NOT NULL, enabled_at timestamptz, last_used_step bigint, created_at timestamptz NOT NULL DEFAULT now()
);
CREATE TABLE admin_user_recovery_codes (
  admin_user_id uuid NOT NULL REFERENCES admin_users(id) ON DELETE CASCADE,
  code_hash text NOT NULL, used_at timestamptz, created_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (admin_user_id, code_hash)
);
ALTER TABLE admin_panel_sessions
  ADD COLUMN IF NOT EXISTS admin_user_id uuid,
  ADD COLUMN IF NOT EXISTS last_seen_at timestamptz;
CREATE INDEX IF NOT EXISTS admin_panel_sessions_user_idx ON admin_panel_sessions(admin_user_id, expires_at);
```

**Data migration (in code at first sign-in, not in SQL, so it can use the encryption key):**
1. Create the owner from the env username.
2. Move `admin_panel_mfa` (id=1) to `admin_user_mfa`.
3. Move `admin_panel_recovery_codes` (re-hashing is not needed; the hash format is kept) to `admin_user_recovery_codes`.
4. Assign existing sessions to the owner.

Old tables stay for one release as a rollback path, then a later migration drops them (D13).

**Audit attribution without changing the hash format:**
- the admin id goes into `metadata.actorAdminId` (already covered by the hash);
- `actor_label` holds the display name;
- an expression index serves filters: `CREATE INDEX platform_audit_actor_admin_idx ON platform_audit_log ((metadata->>'actorAdminId'), id)`.
- No column is added to `platform_audit_log`, so the chain verifier is unchanged.

### 3.2 Global settings (phase 2): migration `034_platform_settings.sql`

```sql
CREATE TABLE platform_settings (
  key text PRIMARY KEY,                        -- must exist in the code registry (src/lib/admin/settings-registry.ts)
  value jsonb NOT NULL,
  version int NOT NULL DEFAULT 1,
  updated_by uuid, updated_at timestamptz NOT NULL DEFAULT now()
);
CREATE TABLE platform_settings_versions (       -- append-only history (trigger like platform_audit_log)
  id bigserial PRIMARY KEY,
  key text NOT NULL, version int NOT NULL, value jsonb NOT NULL,
  changed_by uuid, reason text NOT NULL, created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (key, version)
);
```

### 3.3 Model catalogue and routing (phase 3): migration `035_ai_catalogue_routing.sql`

```sql
CREATE TABLE platform_models (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  provider text NOT NULL CHECK (provider IN ('anthropic','openai','google')),
  model text NOT NULL,                          -- MODEL_RE
  display_name text,
  tools boolean, structured boolean,            -- NULL = unknown (as capabilities.ts)
  context_tokens int CHECK (context_tokens > 0),
  price_in_per_mtok numeric(12,4) CHECK (price_in_per_mtok >= 0),
  price_out_per_mtok numeric(12,4) CHECK (price_out_per_mtok >= 0),
  status text NOT NULL DEFAULT 'active' CHECK (status IN ('active','deprecated','retired')),
  replacement_model_id uuid,
  updated_by uuid, updated_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (provider, model)
);
CREATE TABLE platform_model_defaults (
  provider text NOT NULL, tier text NOT NULL CHECK (tier IN ('fast','standard','advanced')),
  model_id uuid NOT NULL REFERENCES platform_models(id),
  updated_by uuid, updated_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (provider, tier)
);
CREATE TABLE platform_routing_policy (           -- single row, like platform_ai_policy
  id smallint PRIMARY KEY DEFAULT 1 CHECK (id = 1),
  policy jsonb NOT NULL,                         -- same schema as settings.ai (approvedProviders, classificationCeiling, routing, fallback, preferredProvider)
  version int NOT NULL DEFAULT 1, updated_by uuid, updated_at timestamptz NOT NULL DEFAULT now()
);
CREATE TABLE customer_ai_overrides (
  workspace_id uuid PRIMARY KEY,                 -- per workspace (an org applies to each of its workspaces in the UI)
  policy jsonb NOT NULL, reason text NOT NULL,
  updated_by uuid, updated_at timestamptz NOT NULL DEFAULT now()
);
CREATE TABLE provider_status_events (
  id bigserial PRIMARY KEY, provider text NOT NULL, status text NOT NULL, detail text,
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX provider_status_events_idx ON provider_status_events(provider, created_at DESC);
-- Optional (D3): DB-held provider keys
CREATE TABLE provider_credentials (
  provider text PRIMARY KEY, secret_enc text NOT NULL, fingerprint text NOT NULL,
  set_by uuid, set_at timestamptz NOT NULL DEFAULT now()
);
```

### 3.4 Tools and API (phase 4): migration `036_tool_api_policies.sql`

```sql
CREATE TABLE tool_policies (
  tool_name text PRIMARY KEY,                    -- must exist in tool_registry
  min_risk_level smallint CHECK (min_risk_level BETWEEN 1 AND 4),  -- raise-only; effective = max(code, this)
  allow_workspaces uuid[],                       -- NULL = all
  deny_workspaces uuid[] NOT NULL DEFAULT '{}',
  reason text NOT NULL, updated_by uuid, updated_at timestamptz NOT NULL DEFAULT now()
);
```

Rate-limit values live in `platform_settings` keys (`ratelimit.<bucket>`), so no table is needed.

### 3.5 Jobs, alerts and notes (phase 5): migration `037_jobs_alerts_notes.sql`

```sql
CREATE TABLE job_runs (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  trigger text NOT NULL CHECK (trigger IN ('cron','manual')),
  triggered_by uuid,                             -- admin id for manual runs
  status text NOT NULL CHECK (status IN ('ok','partial','failed')),
  started_at timestamptz NOT NULL, ended_at timestamptz NOT NULL
);
CREATE TABLE job_run_items (
  run_id uuid NOT NULL REFERENCES job_runs(id) ON DELETE CASCADE,
  job text NOT NULL, critical boolean NOT NULL, ok boolean NOT NULL, duration_ms int NOT NULL, error text,
  PRIMARY KEY (run_id, job)
);
CREATE INDEX job_runs_started_idx ON job_runs(started_at DESC);
CREATE INDEX job_run_items_job_idx ON job_run_items(job, run_id);
CREATE TABLE alert_rules (
  key text PRIMARY KEY, enabled boolean NOT NULL DEFAULT true, threshold numeric NOT NULL, window_minutes int NOT NULL,
  updated_by uuid, updated_at timestamptz NOT NULL DEFAULT now()
);
CREATE TABLE platform_alerts (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  rule_key text NOT NULL, severity text NOT NULL CHECK (severity IN ('warning','critical')),
  summary text NOT NULL, detail jsonb NOT NULL DEFAULT '{}',
  opened_at timestamptz NOT NULL DEFAULT now(), resolved_at timestamptz,
  acknowledged_by uuid, acknowledged_at timestamptz
);
CREATE UNIQUE INDEX platform_alerts_open_uq ON platform_alerts(rule_key) WHERE resolved_at IS NULL;
CREATE TABLE customer_notes (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  kind text NOT NULL CHECK (kind IN ('organization','workspace')), customer_id uuid NOT NULL,
  body text NOT NULL CHECK (char_length(body) BETWEEN 1 AND 5000),
  author_id uuid, created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX customer_notes_idx ON customer_notes(kind, customer_id, created_at DESC);
```

Job error text is passed through `redactSecrets` and truncated to 300 characters (as `lib/cron.ts` does today).

### 3.6 Agent catalogue (phase 6): migration `038_agent_catalogue.sql`

```sql
ALTER TABLE agent_templates
  ADD COLUMN IF NOT EXISTS status text NOT NULL DEFAULT 'active' CHECK (status IN ('draft','active','deprecated')),
  ADD COLUMN IF NOT EXISTS published_version int;
CREATE TABLE agent_template_versions (
  template_id uuid NOT NULL REFERENCES agent_templates(id) ON DELETE CASCADE,
  version int NOT NULL, config jsonb NOT NULL, change_note text,
  created_by uuid, created_at timestamptz NOT NULL DEFAULT now(),
  published_at timestamptz, PRIMARY KEY (template_id, version)
);
CREATE TABLE agent_template_availability (
  template_id uuid NOT NULL REFERENCES agent_templates(id) ON DELETE CASCADE,
  scope text NOT NULL CHECK (scope IN ('all','workspace')), workspace_id uuid,
  PRIMARY KEY (template_id, scope, workspace_id)
);
```

### 3.7 Support access (phase 7, if D5 is approved): migration `039_support_access.sql`

```sql
CREATE TABLE support_access_grants (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  admin_user_id uuid NOT NULL, workspace_id uuid NOT NULL,
  reason text NOT NULL CHECK (char_length(reason) >= 10),
  starts_at timestamptz NOT NULL DEFAULT now(), expires_at timestamptz NOT NULL,
  revoked_at timestamptz, customer_notified_at timestamptz,
  CHECK (expires_at > starts_at AND expires_at <= starts_at + interval '4 hours')
);
CREATE INDEX support_access_active_idx ON support_access_grants(admin_user_id, workspace_id, expires_at) WHERE revoked_at IS NULL;
```

### 3.8 Skills (NSIP-owned, coordinated)

The reviews table, access rules and per-skill token/cost columns follow `docs/NSIP_ARCHITECTURE.md` (phases 4 and 6). They are **not** duplicated here. Super Admin consumes them.

### 3.9 Indexes on existing tables (verify with `EXPLAIN` before adding)

- `usage_records (created_at)` and `(workspace_id, created_at)`;
- `tasks (status, updated_at)`;
- `api_request_logs (created_at)`, `(route, created_at)`;
- `tool_executions (tool_name, created_at)`.

Use `CREATE INDEX CONCURRENTLY` in a dedicated migration if the tables are large in production (D14: the migration runner currently wraps each file in a transaction, and `CONCURRENTLY` cannot run inside one, so that migration must opt out).

## 4. Entity relationships (summary)

```
admin_users 1─* admin_panel_sessions        admin_users 1─1 admin_user_mfa        admin_users 1─* admin_user_recovery_codes
admin_users 1─* support_access_grants *─1 workspaces
platform_models 1─* platform_model_defaults (provider,tier)     platform_routing_policy (1 row)   customer_ai_overrides *─1 workspaces
tool_registry 1─0..1 tool_policies          job_runs 1─* job_run_items        alert_rules 1─* platform_alerts
agent_templates 1─* agent_template_versions  agent_templates 1─* agent_template_availability
organizations / workspaces 1─* customer_notes (by kind, customer_id)
platform_settings 1─* platform_settings_versions (by key)
(every write) ──> platform_audit_log (append-only, hash chain; actorAdminId in metadata)
```

## 5. API inventory

**Common behavior for every route:**
- Wrapper: `adminRoute(handler, { permission, rate? })`.
- Responses are JSON.
- Errors are `{ error: { code, message, details? } }` with HTTP codes: 400 validation, 401 no session, 403 `mfa_required` / `forbidden` / `support_access_required`, 404 unknown, 409 conflict (version mismatch, invariant), 429 rate limited.
- Writes take `{ reason: string(3..1000) }`; critical writes also take `{ confirm: string }` (typed confirmation) and `expectedVersion` where versioned.
- Lists take `?q=&page=&pageSize=&sort=&order=` and return `{ items, page, pageSize, total }`.

### 5.1 Existing endpoints (kept; permission added)

| Method and path | Permission |
|---|---|
| `GET/POST/DELETE /api/admin/auth/session`, `POST /auth/mfa/{setup,enable,verify,recovery-codes,reset}` | n/a (pre-auth / self) |
| `GET /api/admin/overview` | `admin.overview.view` |
| `GET /api/admin/customers`, `GET /customers/:kind/:id` | `admin.customers.view` |
| `PUT /api/admin/customers/:kind/:id/status` | `admin.customers.manage_state` |
| `GET /api/admin/usage` | `admin.usage.view` |
| `GET /api/admin/platform-health` | `admin.health.view` |
| `GET /api/admin/registry`, `PUT /registry/ai-policy`, `POST /registry/tools/:name` | `admin.ai.view` / `admin.ai.manage` / `admin.tools.manage` |
| `GET /api/admin/audit` | `admin.audit.view` |
| `GET/POST /api/admin/encryption` | `admin.security.view` / `admin.security.manage` |

### 5.2 New endpoints

| # | Method and path | Request → response (abridged) | Permission | Audit action |
|---|---|---|---|---|
| 1 | `GET /alerts` | → `{ items: Alert[] }` | `admin.overview.view` | — |
| 1 | `POST /alerts/:id/acknowledge` | `{reason}` → `{ok}` | `admin.alerts.manage` | `platform.alert.acknowledged` |
| 2 | `GET/POST /customers/:kind/:id/notes` | `{body}` → `{note}` | `admin.customers.notes` | `platform.customer.note_added` |
| 2 | `GET /customers/export` | `?format=csv` → stream | `admin.customers.export` | `platform.customer.exported` |
| 3 | `GET /workspaces/:id` | → `{workspace, settings(redacted), members, counts, integrations(status)}` | `admin.workspaces.view` | `platform.workspace.viewed` |
| 3 | `POST /workspaces/:id/emergency-stop` | `{active, reason, confirm}` → `{tasksPaused}` | `admin.workspaces.emergency_stop` | `platform.workspace.emergency_stop` |
| 4 | `GET /agents` | `?q&workspace&lifecycle&template` → list | `admin.agents.view` | — |
| 4 | `GET /agents/:workspaceId/:slug` | → `{agent, versions, runs7d, quality}` | `admin.agents.view` | — |
| 4 | `POST /agents/:workspaceId/:slug/lifecycle` | `{lifecycle, reason}` → `{agent}` | `admin.agents.intervene` | `platform.agent.lifecycle_changed` |
| 5 | `GET/POST /catalogue`, `GET/PUT /catalogue/:key` | `{config}` → `{template, validation}` | `admin.catalogue.view` / `.manage` | `platform.catalogue.draft_saved` |
| 5 | `POST /catalogue/:key/publish` | `{version, reason}` → `{template}` | `admin.catalogue.publish` | `platform.catalogue.published` |
| 5 | `POST /catalogue/:key/deprecate`, `PUT /catalogue/:key/availability` | `{reason, …}` | `admin.catalogue.publish` | `platform.catalogue.deprecated` / `.availability_changed` |
| 6 | `/skills/*` | Defined by NSIP phase 6 (wraps `library.ts`, `store.ts`, `discovery.ts`) | `admin.skills.*` | `platform.skill.*` |
| 7 | `GET /tools`, `GET /tools/:name` | → `{tool, policy, usage7d, errors}` | `admin.tools.view` | — |
| 7 | `PUT /tools/:name/policy` | `{minRiskLevel?, allowWorkspaces?, denyWorkspaces, reason}` | `admin.tools.manage` | `platform.tool.policy_changed` |
| 8 | `GET /api/routes` | → `{routes: [{path, methods, guard, bucket, volume24h, p95, err4xx, err5xx}]}` | `admin.api.view` | — |
| 8 | `GET/PUT /api/rate-limits` | `{bucket, limit, windowSec, reason}` | `admin.api.manage` | `platform.api.rate_limit_changed` |
| 8 | `GET /api/webhooks`, `POST /api/webhooks/:id/revoke` | `{reason}` | `admin.api.view` / `.manage` | `platform.api.webhook_revoked` |
| 9 | `GET /ai/providers`, `POST /ai/providers/:id/check` | → `{ok, latencyMs, models, error?}` (redacted) | `admin.ai.view` | `platform.ai.provider_checked` |
| 9 | `PUT /ai/providers/:id` | `{enabled, reason}` | `admin.ai.manage` | `platform.ai_policy.changed` (existing) |
| 9 | `PUT /ai/providers/:id/credential` (D3) | `{secret, reason, confirm}` → `{fingerprint}` (write-only) | `admin.ai.secrets` | `platform.ai.credential_rotated` |
| 10 | `GET/POST /ai/models`, `PUT /ai/models/:id` | model fields | `admin.ai.view` / `.manage` | `platform.ai.model_changed` |
| 10 | `PUT /ai/defaults` | `{provider, tier, modelId, reason, confirm}` → `{impact}` | `admin.ai.manage` | `platform.ai.default_changed` |
| 11 | `GET/PUT /ai/routing` | `{policy, reason, expectedVersion}` → `{policy, impact}` | `admin.routing.view` / `.manage` | `platform.routing.changed` |
| 11 | `GET/PUT/DELETE /ai/routing/overrides/:workspaceId` | `{policy, reason}` | `admin.routing.manage` | `platform.routing.override_set` / `_removed` |
| 11 | `POST /ai/routing/simulate` | `{workspaceId, tier, classification, needsTools, needsStructured}` → `{candidates, excluded, explanation}` | `admin.routing.view` | — |
| 12 | `GET /usage` (extended), `GET /usage/export` | `?days&groupBy&workspace` | `admin.usage.view` / `.export` | `platform.usage.exported` |
| 13 | `GET /execution/tasks`, `GET /execution/tasks/:id` | metadata only (titles truncated, outputs omitted) | `admin.execution.view` | — |
| 13 | `POST /execution/tasks/:id/control` | `{action: pause\|cancel\|resume, reason}` | `admin.execution.intervene` | `platform.execution.task_controlled` |
| 13 | `POST /execution/resume-stalled` | `{reason}` → `{resumed}` | `admin.execution.intervene` | `platform.execution.stalled_resumed` |
| 14 | `GET/PUT /alerts/rules` | `{key, enabled, threshold, windowMinutes, reason}` | `admin.alerts.manage` | `platform.alert.rule_changed` |
| 15 | `GET /jobs`, `GET /jobs/:name/runs` | → runs with items | `admin.jobs.view` | — |
| 15 | `POST /jobs/:name/run` | `{reason, confirm?}` → `{run}` | `admin.jobs.run` | `platform.job.manual_run` |
| 16 | `GET /security/sessions`, `DELETE /security/sessions/:id`, `DELETE /security/sessions` | `{reason}` | `admin.security.view` / `.manage` | `platform.admin.session_revoked` / `.sessions_ended` |
| 16 | `POST /security/support-access`, `DELETE /security/support-access/:id` (D5) | `{workspaceId, minutes, reason}` → `{grant}` | `admin.support_access` | `platform.support_access.granted` / `.revoked` / `.content_viewed` |
| 16 | `GET /security/customers` | → MFA adoption, lockouts, failed logins (aggregates) | `admin.security.view` | — |
| 16 | `GET/POST/PUT /security/admins` (D2) | admin user management | `admin.security.manage` (owner) | `platform.admin.user_*` |
| 17 | `GET /audit` (extended), `GET /audit/export` | `?actor&action&target&customer&from&to` | `admin.audit.view` / `.export` | `platform.audit.exported` |
| 18 | `GET /settings`, `PUT /settings`, `GET /settings/history`, `POST /settings/rollback` | `{changes: {key: value}, reason, expectedVersions, confirm?}` → `{settings, impact}` | `admin.settings.view` / `.manage` | `platform.settings.changed` / `.rolled_back` |

## 6. Service boundaries (new code)

| Service (`src/lib/admin/…`) | Owns | Calls (existing) |
|---|---|---|
| `identity.ts` | admin users, sessions, MFA migration, break-glass | `auth/password.ts`, `auth/totp.ts`, `admin-panel/auth.ts` |
| `permissions.ts` | permission registry, role map, `requirePermission` | — |
| `settings.ts` + `settings-registry.ts` | typed keys, versions, rollback, `getSetting` | `platformAudit` |
| `ai-catalogue.ts` | models, defaults, `getModelCatalogue` | `ai/models.ts`, `ai/capabilities.ts` |
| `routing.ts` | global policy, overrides, `getEffectiveRouting`, simulator | `ai/router.ts` |
| `providers.ts` | provider status, checks, credentials (D3) | `ai/providers/*`, `security/crypto.ts` |
| `tools.ts` | tool policies, `getToolPolicy` | `tools/registry.ts`, `tools/executor.ts` |
| `api-surface.ts` | route manifest, rate-limit settings, webhook oversight | `security/rate-limit.ts`, `workflows/triggers.ts` |
| `execution.ts` | cross-tenant task queries, interventions | `orchestrator/engine.ts` |
| `jobs.ts` | job registry, run persistence, manual runs | `lib/cron.ts` |
| `alerts.ts` | rules, evaluation, alerts | queries over existing tables |
| `catalogue.ts` | agent template versions and availability, `getCatalogue` | `agents/registry.ts`, `agents/catalog.ts` |
| `support-access.ts` (D5) | grants, `requireSupportGrant` | — |
| Skills (NSIP) | `skills/governance.ts` etc. (NSIP plan) | `skills/*` |

## 7. Audit event catalogue (new)

Every action is in the `platform.*` namespace. Each entry stores the actor (admin display name in `actor_label`; `actorAdminId` in metadata), the target, `customer_ref` where applicable, the reason, before/after in metadata (secrets redacted) and the IP.

```
platform.admin.{login,logout,login_failed,locked,mfa_*,setup_code_*,break_glass,session_revoked,sessions_ended,user_created,user_disabled,role_changed}
platform.settings.{changed,rolled_back}
platform.ai.{provider_checked,credential_rotated,model_changed,default_changed}   platform.ai_policy.changed (existing)
platform.routing.{changed,override_set,override_removed}
platform.tool.{enabled,disabled (existing),policy_changed}
platform.api.{rate_limit_changed,webhook_revoked}
platform.catalogue.{draft_saved,published,deprecated,availability_changed}
platform.skill.* (NSIP)
platform.customer.{viewed (existing),note_added,exported}   platform.account.status_changed (existing)
platform.workspace.{viewed,emergency_stop}
platform.agent.lifecycle_changed
platform.execution.{task_controlled,stalled_resumed}
platform.job.manual_run
platform.alert.{acknowledged,rule_changed}
platform.support_access.{granted,revoked,expired,content_viewed}
platform.audit.exported   platform.usage.exported   platform.encryption.reencrypted (existing)
```
