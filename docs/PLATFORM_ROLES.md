# Platform roles

Super Admin blueprint, Phase 1 step 1. Platform roles control who can operate the platform itself. They are separate
from workspace roles: a workspace owner has no platform access, and a platform role gives no access to a customer's
workspace content.

| Role | Can |
| --- | --- |
| `owner` | Everything below, plus the audit log, platform roles, encryption keys and changing models & tools |
| `support` | Overview, customers (without money figures), platform health, models & tools (view only) |
| `finance` | Overview, customers with usage and cost, account states |
| `readonly` | Same views as `support`, no actions |

The exact permission matrix is in `src/lib/platform/roles.ts` (`PLATFORM_PERMISSIONS`). Server code checks permissions
with `requirePlatformPermission(user, "<permission>")`, never by comparing role names. A customer's `platformRole` is `null`.

## Granting the first owner

Signing up first no longer makes anyone an administrator. Use one of:

1. **Command line (recommended):** after the person has signed up,
   `DATABASE_URL=... npx tsx scripts/platform-role.ts grant <email> owner --reason "first owner"`.
2. **Bootstrap email:** set `NEXUS_PLATFORM_OWNER_EMAIL` before that person signs up. The account created with that exact
   email (case-insensitive) becomes owner, only while the platform has no owner. Sign-up has no email verification, so
   remove the variable once the owner exists, and prefer option 1 on a public deployment.

Other commands: `scripts/platform-role.ts list`, `scripts/platform-role.ts revoke <email> --reason "<why>"` and
`scripts/platform-role.ts audit`.

## Guarantees

- The platform always keeps at least one owner: demoting or revoking the last owner is refused (409). Role changes run under
  one advisory lock, so two owners revoking each other at once leave exactly one owner.
- Existing deployments: migration 025 turns every user with the old `is_platform_admin` flag into an `owner`, so nobody
  gains or loses access. The old column is no longer read or written; it stays for a safe rollback.
- `isPlatformAdmin` in the session and `/api/auth/me` now means "has the owner role".

## Platform console (`/admin`)

Phase 1 step 4. A separate interface for platform staff, visibly distinct from the customer workspace (dark sidebar,
"Platform console" title, role badge). Platform staff get a "Platform console" link in the workspace sidebar; customers
never see it.

| Who | What they get |
| --- | --- |
| Customer (no platform role) | 404 for every `/admin` page and 403 from `/api/admin/*`; nothing is recorded |
| Platform role, session without two-step verification | Only a notice asking them to turn it on and sign in again |
| `owner` | Overview, Customers (incl. account states), Platform health, Models & tools, Audit log, Platform roles, Encryption keys |
| `support`, `readonly` | Overview, Customers (no money figures), Platform health (no encryption keys), Models & tools (view only) |
| `finance` | Overview, Customers (with money figures), change account states |

- Every page and every `/api/admin/*` route checks the permission **on the server** (`page-guard.ts`, `guard.ts`). The
  menu only hides what the role cannot open; opening a page directly shows "Not available for your role".
- Refusals of platform staff (pages and API) are written to the platform audit log.
- Pages: **Overview** (accounts, workspaces, organizations, platform staff, active sessions; owners also see recent audit
  entries; the full integrity check runs on demand from the Audit log page, since it reads the whole log), **Audit log** (filter, paging, integrity check), **Platform roles** (holders and
  whether each has two-step verification on; grant, change or remove a role by email with a required reason),
  **Encryption keys** (key status and re-encryption, moved here from the API-only endpoint).
- New endpoints: `GET /api/admin/overview`, `GET/POST /api/admin/roles`, `DELETE /api/admin/roles/:userId`.
  The console shows totals only; it does not open customer content.

## Customers & Tenants (`/admin/customers`)

Phase 1 step 5. A read-only view of the customers, for every platform role.

- **A customer** is an organization (with its workspaces), or a workspace that belongs to no organization (shown as its
  own customer; no data is migrated).
- **List:** search by name or owner email, 25 per page. For each customer: type, owner, workspaces, distinct members,
  tasks, last activity (latest task update), and whether a workspace deletion is scheduled.
- **Detail:** workspaces (members, active agents, tasks by status, connected integrations as provider + status), the
  people with their role and how they have access (organization or workspace).
- **Money:** 30-day AI cost, tokens and requests (per customer, per workspace, per provider) are returned only to roles
  with `platform.usage.view` (owner, finance). Support and read-only get the same pages without these figures; the API
  omits them, not just the interface.
- **Never returned:** task titles or text, conversations, messages, files, memory, integration account labels or tokens.
  A test plants a secret string in all of these and checks it appears in no response.
- Opening a customer's detail page is written to the platform audit log (`platform.customer.viewed`).
- Endpoints: `GET /api/admin/customers?q=&page=`, `GET /api/admin/customers/:kind/:id` (`kind` = organization | workspace).

## Platform health (`/admin/health`)

Phase 1 step 6. Infrastructure and platform-wide signals, for `owner`, `support` and `readonly` (not `finance`).

- **Last 24 hours:** tasks completed and failed, AI calls, failed AI calls and AI cost, across all customers.
- **AI providers (platform keys):** for each provider, whether its key is present, whether it answers, and whether
  the default models are available, independent of any workspace's AI policy. "Re-check" bypasses the cache.
- **Task queue (all customers):** running, planned, waiting for approval, paused, stalled, and how many customers
  have stalled tasks.
- **Database:** latency, PostgreSQL and pgvector versions, migrations applied, size, open connections.
- **Server errors (24 hours):** by route and status, with how many customers were affected.
- **Configuration:** which deployment settings are present (never their values), plus runtime (Node.js, environment,
  region). **Encryption keys** summary for owners only (the API omits it for other roles).
- Endpoint: `GET /api/admin/platform-health` (`?refresh=1` re-checks providers).

**Moved out of the customer's workspace health** (`/api/admin/health`, Analytics → System health): the database
server details, deployment configuration, runtime and encryption keys. Workspace admins keep what concerns their
workspace: whether the platform answers, their AI models and providers under their policy, their task queue, their
server errors and their reliability. The stalled-task hint no longer tells customers to check `CRON_SECRET`; that
advice is now shown to platform staff.

## Models & tools (`/admin/registry`)

Phase 1 step 7. What every customer may use. Viewable by `owner`, `support`, `readonly`; changed by `owner` only, always
with a reason, recorded in the platform audit log.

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

## Account states (customer detail → Account state)

Phase 1 step 8. Each customer (organization, or workspace in no organization) has a state; no record means `active`,
so existing customers are unaffected (migration 029, `customer_accounts`). `owner` and `finance` change it, always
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

## Two-step verification (required for platform roles)

Phase 1 step 2. Any user can turn on two-step verification in Settings → Profile (an authenticator app such as Google
Authenticator, Microsoft Authenticator or 1Password, plus 10 one-time recovery codes). For platform roles it is mandatory:

- Platform permissions are usable only from a session that completed the second factor (`canUsePlatform` /
  `requirePlatformPermission` return 403 `mfa_required` otherwise). A platform user without MFA can still use their
  own workspace normally; only platform administration is blocked until they turn it on.
- MFA cannot be turned off while the user holds a platform role.
- Sessions of platform-role users last 12 hours (customers: 30 days).

**After deploying:** the existing owner must open Settings → Profile → Two-step verification and turn it on. Until then
`/api/admin/encryption` returns 403 `mfa_required` for them. Nothing else changes.

How it works:

- A correct password on an account with MFA returns `{ mfaRequired, challenge }` instead of a session. The challenge
  lasts 5 minutes and allows 5 attempts; `POST /api/auth/mfa/verify` with a code (or recovery code) creates the session.
- Codes are 6-digit TOTP (RFC 6238, 30-second steps, one step of drift allowed). A code cannot be reused: a step at or
  below the last accepted one is refused.
- Secrets are stored encrypted (`user_mfa.secret_enc`, included in key rotation). Recovery codes are stored as hashes.
- Turning MFA on signs out every other session. Turning it off needs the password and a current code.

## Sign-in lockout

Five consecutive failed attempts for one email (wrong password or wrong MFA code) within 15 minutes lock that email for
15 minutes (429 `account_locked`), even for the correct password. Failures are tracked for unknown emails in the same way,
so the lockout does not reveal which accounts exist. A successful sign-in clears the counter. Each lock is audited
(`auth.account_locked`). The earlier per-email and per-IP rate limits still apply.

## Platform audit log

Phase 1 step 3. Every platform-level action is recorded in `platform_audit_log`: who (user and email at the time, or
`cli` / `bootstrap` / `system`), what, on which user or customer, why (reason), when and from which IP.

| Action | Recorded when |
| --- | --- |
| `platform.role.granted` / `changed` / `revoked` | A platform role changes (API code, CLI or sign-up bootstrap), with before/after |
| `platform.encryption.reencrypted` | An owner runs key re-encryption |
| `platform.access.denied` | A user **with** a platform role is refused a platform endpoint (wrong role, or no MFA). Customers are not logged here |
| `platform.mfa.enabled` / `recovery_codes_regenerated` | A platform user changes two-step verification |
| `platform.session.started` | A platform user signs in with two-step verification |
| `platform.account.locked` | A platform user's email is locked after failed sign-ins |

Guarantees:

- **Append-only:** database triggers reject `UPDATE`, `DELETE` and `TRUNCATE` on the table.
- **Tamper-evident:** each entry stores a SHA-256 hash of its content chained to the previous entry. `verifyPlatformAudit`
  recomputes the chain and names the first entry that was edited, removed or forged, even if someone bypassed the
  triggers with superuser rights.
- **Atomic:** role changes write their entry in the same transaction, so a refused change leaves no entry and a recorded
  change cannot be lost. Entries are serialized under an advisory lock to keep the chain linear.
- No foreign keys: the history outlives deleted users and workspaces. Secrets in metadata are redacted.

Reading it:

- `GET /api/admin/audit` (owner role + MFA-verified session): newest first, `?before=<id>` for paging,
  `?action=`, `?actor=<user id>`, `?verify=1` to include the integrity check.
- CLI: `npx tsx scripts/platform-role.ts audit [limit]` prints the latest entries and the integrity result
  (exit code 3 if the chain is broken).
- The CLI now requires `--reason "<why>"` for `grant` and `revoke`.
- `scripts/platform-role.ts unlock <email> --reason "<why>"` lifts a sign-in lockout at once (recorded as
  `platform.account.unlocked`). Use it when someone keeps an account locked by guessing its password.
