# Admin panel (owner only, `/admin-panel`)

The platform's control panel is for the platform owner only, at **`https://<your platform>/admin-panel`** (e.g.
https://agent-claude-xi.vercel.app/admin-panel). It is **not part of the customer platform**:

- It has **its own sign-in**: a username and password set in the deployment's environment. Customer accounts never
  get any access to it: a customer session is not a panel session, and nothing in the customer app links to it. (The
  old platform roles and `NEXUS_PLATFORM_OWNER_EMAIL` bootstrap no longer grant anything; `platform_roles` is kept only
  so its history is not destroyed.) The old `/admin` address no longer exists.
- **Two-step verification is a mandatory layer inside the panel**, not a way to sign in: after the password, the panel
  shows nothing but the second-factor screen until it is passed.
- Every panel page and API call checks the panel's own session on the server; search engines are told not to index it.

## Setting it up (Vercel)

1. **Environment variables** (Vercel → the project → Settings → Environment Variables, environment *Production*):

   | Variable | Value |
   | --- | --- |
   | `ADMIN_PANEL_USERNAME` | your username for the panel |
   | `ADMIN_PANEL_PASSWORD` | a strong password, **at least 12 characters** (longer is better) |
   | `ADMIN_PANEL_SETUP_CODE` | a one-time setup code, **at least 16 random characters**. It is asked for once, before the first authenticator is enrolled, so that someone who learns the password cannot claim the panel's two-step verification first. |

   `NEXUS_ENCRYPTION_KEY` must already be set (it protects the authenticator secret). If either variable is missing, or
   the password is shorter than 12 characters, the panel stays closed (404); there is no default password.
2. **Redeploy** (Deployments → latest → Redeploy) so the variables apply.
3. Open `/admin-panel` and sign in with the username and password. Enter the setup code, then scan the QR code with an
   authenticator app (Google Authenticator, Microsoft Authenticator, 1Password, Authy), enter the 6-digit code, and save
   the 10 recovery codes somewhere safe. If two-step verification is already on, the setup code is not asked for.

To change the username or password later: change the variable in Vercel and redeploy. Every open panel session ends
automatically (sessions carry a keyed fingerprint of the credentials).

## Security

- **Sign-in:** constant-time comparison with the configured credentials. Wrong attempts are counted per IP address:
  5 within 15 minutes lock that address for 15 minutes (wrong second-factor codes count too, and a lock also ends the
  session). Every success, failure and lock is in the platform audit log with the IP address.
- **Claiming the second factor:** the first enrollment needs `ADMIN_PANEL_SETUP_CODE` (constant-time comparison; wrong
  codes count towards the per-address lock and are audited as `platform.admin.setup_code_failed`). Without a setup code
  configured, enrollment stays closed. A session must pass the setup code before it can create or confirm a secret, so
  a second session that only knows the password cannot finish someone else's set-up. After an in-panel reset, only the
  session that proved the old factor may enroll the new one without the setup code; after a command-line reset the
  setup code is required again.
- **Second factor:** TOTP (RFC 6238, 30 s, 6 digits) with replay protection; the secret is stored encrypted and
  included in key rotation; recovery codes are stored hashed and work once. From the Security page: new recovery codes
  (needs a current code) and "Set up on a new phone" (needs a code or a recovery code; the panel then shows a new QR
  code). Turning the second factor on ends every other panel session.
- **Sessions:** 12 hours, stored hashed, cookie `nexus_admin` (HttpOnly, Secure, SameSite=Strict), separate from the customer
  session cookie. State-changing calls must come from the same origin.
- **Lost phone and recovery codes:** from your own machine, with the production `DATABASE_URL`:
  `npx tsx scripts/admin-panel.ts reset-2fa --reason "lost phone"`. The next sign-in asks for the setup code, then shows a new QR code.

Command line (`scripts/admin-panel.ts`): `status`, `reset-2fa`, `end-sessions`, `unlock <ip>`, `unlock-user <email>`
(customer sign-in lock), `audit [limit]`. Each needs `--reason "<why>"` where it changes something, and is audited
with actor `cli`.

## Pages

- **Overview:** accounts, workspaces, organizations, active sessions; customers per subscription state; latest audit
  entries.
- **Customers**, **Platform health**, **Models & tools**, **Audit log** (with an integrity check), **Security** (two-step
  verification and encryption keys).

## Customers & Tenants (`/admin/customers`)

A read-only view of the customers.

- **A customer** is an organization (with its workspaces), or a workspace that belongs to no organization (shown as its
  own customer; no data is migrated).
- **List:** search by name or owner email, 25 per page. For each customer: type, owner, workspaces, distinct members,
  tasks, last activity (latest task update), and whether a workspace deletion is scheduled.
- **Detail:** workspaces (members, active agents, tasks by status, connected integrations as provider + status), the
  people with their role and how they have access (organization or workspace).
- **Usage and cost:** 30-day AI cost, tokens and requests per customer, per workspace and per provider.
- **Never returned:** task titles or text, conversations, messages, files, memory, integration account labels or tokens.
  A test plants a secret string in all of these and checks it appears in no response.
- Opening a customer's detail page is written to the platform audit log (`platform.customer.viewed`).
- Endpoints: `GET /api/admin/customers?q=&page=`, `GET /api/admin/customers/:kind/:id` (`kind` = organization | workspace).

## Subscriptions / account states (customer detail → Account state)

Phase 1 step 8. Each customer (organization, or workspace in no organization) has a state; no record means `active`,
so existing customers are unaffected (migration 029, `customer_accounts`). It is changed in the admin panel, always
with a reason; every change goes to the platform audit log (before/after, tasks paused) and to each of the customer's
workspace activity logs.

| State | Customer experience |
| --- | --- |
| `active` | Normal |
| `trial` (needs an end date) | Normal, with a banner showing the trial end date |
| `past_due` | Normal, with a warning banner |
| `suspended` / `cancelled` | Read-only: they can sign in, view and export data, request deletion, pause/cancel tasks and engage the emergency stop. Nothing new runs. Nothing is deleted. |

What "nothing new runs" covers: every workspace write API (except the ones above), task creation, resuming or retrying
tasks, every AI call (including cached answers and web search), every tool call, and scheduled runs (skipped with
"Skipped: this account is suspended.", keeping their timing). Suspending also asks every planned or running task to
pause; a step interrupted mid-way returns to pending, exactly like an emergency stop. Reactivating restores everything;
customers resume their paused tasks themselves.

The state is read through a 10-second cache per workspace, so a change applies within 10 seconds on other server
instances (immediately on the one that made it). Endpoint: `PUT /api/admin/customers/:kind/:id/status`.

**Billing note:** there is no payment provider integration yet. Subscription states are set by hand in the panel; no
plans, invoices or card payments are stored or charged.

## Models & tools (`/admin/registry`)

What every customer may use. Every change needs a reason and is recorded in the platform audit log.

- **Platform AI policy** (`platform_ai_policy`, migration 028): AI providers disabled for the platform, and blocked
  models (exact ids, or a prefix ending with `*`). It **narrows** each workspace's own AI policy and never widens it:
  customers' saved settings are not rewritten, so re-enabling a provider restores their earlier choices. Disabling
  every provider is refused (409).
  - Enforced in the router (a disabled provider is excluded; a blocked model is skipped for the provider's next tier;
    a provider whose models are all blocked is excluded; an agent pinned to a blocked model stops with
    `model_not_allowed`), in the response cache (an answer from a withdrawn provider or model is not served), in model
    evaluation, and in web search.
  - Read through a 15-second in-process cache, refreshed immediately on the instance that made the change; other
    instances pick it up within 15 seconds.
  - Customers see "Unavailable on this platform" on a disabled provider in Settings → AI models.
- **Default models:** the platform's default model per provider and tier, with tool-call and structured-output
  support, and whether each is blocked.
- **Tools:** every tool with its risk level, category, how many workspaces turned it off for themselves, and the
  platform switch. A tool turned off here is unavailable to every agent (the executor already enforced
  `tool_registry.enabled`; this step adds the API and screen to change it).
- Endpoints: `GET /api/admin/registry`, `PUT /api/admin/registry/ai-policy`, `POST /api/admin/registry/tools/:name`.

## Platform health (`/admin/health`)

Infrastructure and platform-wide signals.

- **Last 24 hours:** tasks completed and failed, AI calls, failed AI calls and AI cost, across all customers.
- **AI providers (platform keys):** for each provider, whether its key is present, whether it answers, and whether
  the default models are available, independent of any workspace's AI policy. "Re-check" bypasses the cache.
- **Task queue (all customers):** running, planned, waiting for approval, paused, stalled, and how many customers
  have stalled tasks.
- **Database:** latency, PostgreSQL and pgvector versions, migrations applied, size, open connections.
- **Server errors (24 hours):** by route and status, with how many customers were affected.
- **Configuration:** which deployment settings are present (never their values), plus runtime (Node.js, environment,
  region). **Encryption keys** summary.
- Endpoint: `GET /api/admin/platform-health` (`?refresh=1` re-checks providers).

**Moved out of the customer's workspace health** (`/api/health/workspace`, Analytics → System health): the database
server details, deployment configuration, runtime and encryption keys. Workspace admins keep what concerns their
workspace: whether the platform answers, their AI models and providers under their policy, their task queue, their
server errors and their reliability. The stalled-task hint no longer tells customers to check `CRON_SECRET`; that
advice is now shown in the admin panel.

## Platform audit log

Every platform-level action is recorded in `platform_audit_log`: who (`admin-panel`, `cli` or `system`), what, on which
customer, why (reason), when and from which IP address.

- Panel sign-in and security: `platform.admin.login`, `login_failed`, `locked`, `logout`, `mfa_enabled`,
  `mfa_verified`, `mfa_failed`, `recovery_codes_regenerated`, `mfa_reset`, `sessions_ended`, `unlocked`.
- Panel actions: `platform.customer.viewed`, `platform.account.status_changed`, `platform.ai_policy.changed`,
  `platform.tool.enabled` / `disabled`, `platform.encryption.reencrypted`.
- Older entries (platform roles, staff MFA) stay in the log unchanged.

Guarantees:

- **Append-only:** database triggers reject `UPDATE`, `DELETE` and `TRUNCATE` on the table.
- **Tamper-evident:** each entry stores a SHA-256 hash of its content chained to the previous entry. The integrity check
  (Audit log → Verify integrity, or the CLI) names the first entry that was edited, removed or forged, even if someone
  bypassed the triggers with superuser rights.
- **Atomic:** changes write their entry in the same transaction, so a refused change leaves no entry.
- No foreign keys: the history outlives deleted users and workspaces. Secrets in metadata are redacted.

Reading it: Audit log page (filter by action, paging), `GET /api/admin/audit?before=&action=&verify=1`, or
`npx tsx scripts/admin-panel.ts audit [limit]` (exit code 3 if the chain is broken).

## Local development and tests

Set `ADMIN_PANEL_USERNAME` and `ADMIN_PANEL_PASSWORD` and open http://localhost:3000/admin-panel. The end-to-end suite
does the same on port 3100 (`e2e/admin-panel.spec.ts`).
