# Nexus Super Admin: security and governance (Phase 0, for owner review)

**Baseline:** `main` at `84d4bef`.

Controls marked **[exists]** are implemented and tested today. Controls marked **[new]** are proposed. Nothing in this document weakens an existing control.

## 1. Threat model (what the design defends against)

| # | Threat | Primary controls |
|---|---|---|
| T1 | An outsider guesses or steals the admin password | 2FA mandatory [exists]; per-IP lockout [exists]; setup code for first enrollment [exists]; session list and revocation [new]; failed-login alert [new] |
| T2 | Someone who learned the password claims 2FA first | `ADMIN_PANEL_SETUP_CODE` gate, per session [exists] |
| T3 | Customer escalates into administration | Separate identity and cookie [exists]; legacy roles unused [exists]; route coverage test requiring `adminRoute` plus a permission on every admin route [new]; customer cookie → 401 on admin APIs [exists, e2e] |
| T4 | Admin action leaks customer content | Metadata-only services [exists for customers, new for execution and workspaces]; support-access grants (D5) [new]; content-marker e2e tests [exists, extended] |
| T5 | Provider or integration secrets exposed | Env-only keys today [exists]; never serialized to the browser [exists]; fingerprints only [new]; write-only credential endpoint if D3 [new]; `redactSecrets` in logs and audit [exists] |
| T6 | A global misconfiguration breaks every tenant | Validation registry, staged apply, impact preview, typed confirmation, versioned rollback [new]; "at least one provider" invariants [exists] |
| T7 | Audit tampering or repudiation | Append-only triggers plus hash chain [exists]; per-person actor [new]; signed export [new] |
| T8 | CSRF, XSS, clickjacking on the admin UI | Same-origin check on writes [exists]; `SameSite=Strict` admin cookie [exists]; nonce CSP and `frame-ancestors 'none'` [exists]; no `dangerouslySetInnerHTML` except the nonce'd theme script [exists] |
| T9 | Brute force or abuse of admin APIs | Per-IP rate limits [exists]; stricter write buckets [new]; lockout shared across password, setup code and TOTP [exists] |
| T10 | Cross-tenant data mixing in admin queries | Cross-tenant queries only in `src/lib/{admin,platform}`, behind the import boundary lint [new]; tenancy release gate [exists] |

## 2. Owner authentication and mandatory 2FA

- **[exists]** Credentials come from the deployment environment only. There are no defaults; the panel stays closed if they are missing or the password is shorter than 12 characters. Comparison is constant-time.
- **[exists]** TOTP (RFC 6238) is mandatory. The panel renders only the 2FA screen until it passes. QR enrollment uses a server-rendered PNG data URL. The secret is AES-256-GCM-encrypted and covered by key rotation. Codes have replay protection.
- **[exists]** **The first enrollment needs `ADMIN_PANEL_SETUP_CODE`** (≥ 16 characters), checked per session (`enroll_allowed`). A second password-only session can't confirm a pending secret. After an in-panel reset, only the resetting session may re-enroll. A command-line reset requires the setup code again.
- **[exists]** Ten recovery codes, shown once, stored as SHA-256 hashes, single-use. Replacing them requires a current TOTP code.
- **[new]** Per-admin identity (`admin_users`): owner bootstrapped from env (D1 decides whether env stays as break-glass). Per-admin TOTP and recovery codes. Every audit entry names the person.
- **[new, optional]** WebAuthn/passkey as an additional second factor (D15), not a replacement for TOTP.

## 3. Administrative API protection

Every `/api/admin/*` handler goes through `adminRoute` [exists]:
1. the panel is configured, else 404;
2. same origin for writes, else 403;
3. the session is valid, else 401;
4. 2FA is verified, else 403;
5. the per-IP rate limit, else 429.

**[new]** additions:
- `permission` required on every route, checked against the admin's role.
- A route-coverage unit test fails if any handler is unwrapped or has no permission.
- Write buckets: 30/10 min for global changes, 10/10 min for secrets and support access.
- Request bodies capped (the existing `readJson` limits).
- Strict Zod schemas (`.strict()`) for every body.

## 4. Tenant isolation and customer data boundaries

- **[exists]** Every customer query filters on `workspace_id`. The tenancy release gate (`e2e/tenancy.spec.ts`, 2 tests over every id-based route) must stay green.
- **[exists]** Admin customer views are content-free (counts, metadata, usage). An existing test plants a secret marker in tasks, messages, files and memory and asserts it never appears in admin responses.
- **[new]** Execution monitoring and workspace pages are also metadata-only:
  - titles truncated to 80 characters;
  - objectives, outputs, messages, files and memory omitted;
  - error strings redacted.
  The same marker test is extended to them.
- **[new] Support access (D5),** the only way an admin sees customer content:
  - a grant names one workspace, a reason (≥ 10 characters) and a duration (15–240 minutes);
  - content endpoints call `requireSupportGrant`;
  - each content view writes `platform.support_access.content_viewed`;
  - grants expire automatically and can be revoked;
  - optional customer notification (D6): a banner in the workspace and an entry in the workspace audit log.
- **[new]** An import-boundary lint stops customer code from importing admin and platform services.

## 5. Provider secret encryption and masking

- **Today [exists]:** provider keys (`ANTHROPIC_API_KEY`, `OPENAI_API_KEY`, `GEMINI_API_KEY`, `VOYAGE_API_KEY`) and OAuth app secrets live only in Vercel env vars. They are read server-side by the adapters, never stored in the DB and never serialized. Health shows presence only.
- **Option A (recommended for phase 3, D3):** keep env-only. Show a fingerprint (last 4 characters of the SHA-256 of the key, plus the date seen). Rotation happens in Vercel, followed by a redeploy. Zero new secret surface.
- **Option B:** DB-held keys in `provider_credentials`.
  - Storage: `secret_enc` encrypted with `NEXUS_ENCRYPTION_KEY`, listed in `ENCRYPTED_COLUMNS` so it is re-encrypted on key rotation.
  - Endpoint: a write-only `PUT` returns only the fingerprint, with typed confirmation and an audit entry.
  - Precedence: the DB value overrides env when present.
  - Read path: decrypted only inside the adapter, never logged (`redactSecrets` patterns already cover `sk-…`, `sk-ant-…`, `AIza…`).
  - Risk: a DB compromise plus the encryption key compromise exposes the keys. Hence D3.
- **Masking rule (both options):** no API response, page, log line or audit metadata ever contains a full secret. A unit test scans admin responses for known secret patterns.

## 6. Audit logging

- **[exists]** `platform_audit_log` is append-only:
  - triggers reject UPDATE, DELETE and TRUNCATE;
  - a SHA-256 hash chain is verified by `verifyPlatformAudit`, from the UI or the CLI;
  - entries are written in the same transaction as the change;
  - secrets in metadata are redacted.
- **[new]**
  - The actor admin id goes in `metadata.actorAdminId`, so the hash format is unchanged.
  - Before/after values on every configuration change.
  - Filters by actor, target, customer and date.
  - Export with hashes for offline verification.
  - An alert on chain verification failure (daily, in the cron).
- **Retention:** the platform audit log is never pruned by retention jobs. Documented explicitly in `data-lifecycle.ts`.

## 7. Destructive-operation safeguards

| Operation class | Safeguards |
|---|---|
| Account suspension or cancellation [exists] | Reason; preview text ("pauses running tasks…"); nothing deleted; reversible |
| Emergency stop on a workspace [new admin path] | Reason, typed workspace name, same service as the customer button, reversible |
| Workspace purge (job) | Typed confirmation; only workspaces already past their customer-requested grace period (existing `purgeDueWorkspaces` rules); no admin-initiated deletion of customer data in this blueprint (D16) |
| Global AI changes (provider disable, default model, routing policy) | Impact preview (workspaces/agents affected), reason, typed confirmation, versioned rollback |
| Secrets (D3) | Write-only, typed confirmation, separate permission, strict rate limit |
| Support access | Owner-only permission, reason, time box, per-view audit |
| Bulk actions | Only non-destructive (acknowledge, resume stalled); capped at 100 items per request |

## 8. Global configuration change controls

- **Typed key registry** (`settings-registry.ts`): each key has a schema, bounds, a default, a "critical" flag, a description and a security floor where relevant.
- **Optimistic concurrency:** every key is versioned; a stale `expectedVersion` returns 409.
- **Staged apply for critical keys:** save as pending, review the diff and impact, confirm with typed text, then apply. Optionally, a delayed apply (D17).
- **Rollback:** any previous version in `platform_settings_versions` (append-only) can be restored. The rollback is itself audited.
- **Security floors can't be lowered:** for example, admin password minimum length, MFA requirement, login rate limits below code defaults (D9 to change).

## 9. Session revocation

- **[exists]**
  - 12-hour sessions, stored hashed, host-only `SameSite=Strict` cookie;
  - all sessions end when the credentials change (fingerprint);
  - enabling 2FA ends other sessions;
  - a lockout ends the session;
  - a CLI command ends all sessions;
  - the cron prunes expired sessions.
- **[new]**
  - Session list (device, IP, created, last seen) with revoke-one and revoke-all.
  - Optional idle timeout of 60 minutes (D18).
  - Disabling an admin user revokes their sessions immediately.

## 10. Key rotation

- **[exists]** `NEXUS_ENCRYPTION_KEY` plus `NEXUS_ENCRYPTION_KEYS_PREVIOUS`:
  - the key id is embedded in each ciphertext;
  - batch re-encryption runs in the cron and on demand from Security (existing button and audit);
  - `ENCRYPTED_COLUMNS` covers integration tokens, customer MFA and admin MFA.
- **[new]** New encrypted columns (`admin_user_mfa.secret_enc`, `provider_credentials.secret_enc`) are added to `ENCRYPTED_COLUMNS`. The existing coverage test fails if a ciphertext appears in an unlisted column. Documented runbook: `docs/KEY_ROTATION.md` (exists).

## 11. Rate limiting and abuse protection

- **[exists]** DB-backed `rateLimit(key, limit, window)`, used on every customer and admin route class. Pruned daily.
- **[new]**
  - Buckets become configurable through `platform_settings` within bounds; security buckets can't be loosened below code defaults (D9).
  - Admin API rate-limit hits feed the failed-access alert.

## 12. Backup and recovery

| Concern | Current state | Recommendation |
|---|---|---|
| Database backups | Neon point-in-time restore (provider feature; retention depends on plan) | Confirm the PITR window on the Neon plan (D19). Document the restore procedure in a runbook. Test a restore into a branch quarterly. |
| Configuration recovery | env in Vercel; `platform_ai_policy` and `tool_registry` in the DB | `platform_settings_versions` and catalogue versions allow logical rollback without a DB restore. |
| Audit integrity after restore | Hash chain | After any restore, run `verifyPlatformAudit` and record the result as an audit entry. |
| Admin lockout | CLI `scripts/admin-panel.ts reset-2fa`, `end-sessions`, `unlock` [exists] | Keep the break-glass path (D1). Document it in the runbook. |
| Encryption key loss | Data encrypted with a lost key is unrecoverable | Store `NEXUS_ENCRYPTION_KEY` in a second secure location (owner responsibility). Never rotate without keeping the previous key in `NEXUS_ENCRYPTION_KEYS_PREVIOUS` until re-encryption shows 0 pending. |

## 13. Critical security risks (current and during the build)

1. **Single shared admin identity (F1).** Forensics can't tell who acted. Highest-priority structural fix (phase 1).
2. **No RLS (F7).** A single missing `workspace_id` filter in a new cross-tenant query is a data leak. Mitigation: confine cross-tenant code, review it, extend the tenancy and marker tests per module.
3. **Content access creep.** New monitoring views could accidentally return content. Mitigation: metadata-only DTOs (explicit column lists, never `SELECT *`) and marker tests.
4. **DB-held provider keys (if D3 = B).** They add a high-value target. Mitigation: write-only API, encryption, rotation, alerting on any read path change.
5. **Global configuration blast radius.** One wrong routing or model default affects every tenant. Mitigation: staged apply, impact preview, rollback, short cache TTL.
6. **Parallel workstream collisions (F2/F3).** Migration numbering and shared files (`runtime.ts`, `runner.ts`, `builtin.ts`). Mitigation: coordinate numbering, rebase and re-run the full suite before each PR.
7. **Daily-only cron (F6).** Stalled-work recovery and alert evaluation lag up to 24 hours unless there is user activity. Infrastructure decision D12.
8. **Unverified real integrations (F10).** Provider management features must be validated live after deploy (`docs/INTEGRATION_VERIFICATION.md`).
