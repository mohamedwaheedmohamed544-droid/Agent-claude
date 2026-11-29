# Nexus AI — Engineering Hardening Report

Branch: `engineering/security-reliability-hardening` (base `39c9e48`, the production `main` at the time of the audit).
Commits: `cf42339` (security), `1b0c013` (execution reliability), `db71acd` (AI providers, observability), plus the validation commit.
Production `main` was **not** modified.

Every issue below was checked against the current code before it was changed. Each one lists what the code did, the fix, and the test that now covers it. "Verified" means a test was run and its result was read. Two fixes were also negative-checked: the fix was removed, the test failed, and the fix was restored.

---

## 1. Findings and fixes

### Critical

| # | Issue | File(s) | Root cause | Fix | Test / validation |
|---|---|---|---|---|---|
| C1 | **First-admin race.** Concurrent sign-ups on an empty platform could each become platform admin. | `src/app/api/auth/signup/route.ts` → `src/lib/auth/accounts.ts` | The "is this the first user?" check and the insert were separate, unlocked statements. | Account creation now runs in one transaction under `pg_advisory_xact_lock('nexus:first-platform-admin')`. The first-user check, `NEXUS_DISABLE_SIGNUP`, the insert and the workspace/invitation step all run inside the lock. Duplicate email returns 409. | `tests/signup-race.test.ts` uses a fresh database and 25 concurrent sign-ups plus 10 with the same email. Result: exactly 1 admin and 1 duplicate success (9 conflicts). **Negative check:** with the lock removed, 5 admins were created. e2e `hardening.spec.ts` confirms an `is_platform_admin` field in the sign-up body has no effect. |
| C2 | **Approved action could run twice, or run after a crash and look complete.** | `src/lib/tools/executor.ts`, migration 022 | The approval was marked `executed` *before* the external call. There was no claim step, so concurrent workers could both run it, and a crash mid-call left `executed` with no result. | New lifecycle: `pending → approved → executing (claimed_at) → executed`, or `failed`. The claim happens under a per-step advisory lock with `FOR UPDATE`. `executed` is set only after the tool succeeds. Unique indexes allow one pending approval per step and one live approval per exact action. | `tests/approval-lifecycle.test.ts` (10 tests): 5 concurrent workers produce 1 external effect; 6 concurrent identical requests produce 1 approval; changed parameters need a new approval; rejected and expired approvals never run; approval from another workspace returns 404. |
| C3 | **Uncertain outcomes were retried automatically.** A timeout or 5xx on a non-repeatable action (e.g. sending email) released the approval for retry, risking a duplicate send. | `src/lib/tools/executor.ts` | All errors were treated the same. | Outcomes are now classified. A non-`ToolUserError`, or a `ToolUserError` with status ≥500 or 408, is **uncertain**. For non-repeat-safe tools at risk ≥3, the result is recorded as `unknown`, the approval becomes `failed`, the event is audited as `tool.outcome_unknown`, and the agent is told not to retry. A person must approve again, and the new approval carries a warning that the earlier attempt may have happened. Definite rejections (4xx) release the approval for a corrected retry. Tools whose provider deduplicates (`repeatSafe`) retry with the same idempotency key. | Tests in the same file cover timeout, 5xx, a definite 400, crash recovery for both tool kinds, and "another worker is executing right now". We do **not** claim exactly-once delivery: for email and webhooks the provider gives no deduplication, so the platform stops and asks a person. |
| C4 | **Worker lease could expire mid-step,** letting a second runner run the same steps, with the stale runner overwriting results. | `src/lib/orchestrator/engine.ts` | The lease (120 s) was renewed only between batches, while one LLM or tool step can take longer. Step writes did not check ownership. | The lease is renewed every 30 s while a batch runs. A lost lease stops further scheduling. Steps record `lease_owner`, and all step result writes require `lease_owner = owner`. Orphan recovery clears the owner and is audited (`task.recovered`). | `tests/worker-lease.test.ts`: the lease is renewed during a long step; a second runner gets `locked`; after a forced takeover the late result from the stale runner is discarded. **Negative check:** without the owner guard, the stale result overwrote the new one. |

### High

| # | Issue | File(s) | Fix | Test |
|---|---|---|---|---|
| H1 | Secret redaction missed common formats: Bearer/Basic headers, `api_key=`/`password=` pairs, private keys, Google, HubSpot and Stripe keys, database URLs with passwords. | `src/lib/security/crypto.ts` | Extended `SECRET_PATTERNS`. Ordinary business text is not altered. | `tests/redaction.test.ts` (16, including false-positive checks) |
| H2 | CSP allowed `'unsafe-inline'` scripts. | `src/middleware.ts`, `next.config.ts`, `src/app/layout.tsx` | Per-request nonce with `'strict-dynamic'`; API responses get `default-src 'none'`. | Browser check: no violations, unique nonce per request, hydration works. e2e `hardening.spec.ts`. |
| H3 | No way to change the password or sign out other devices. Sessions survived a compromised password. | `src/lib/auth/credentials.ts`, `api/auth/password`, `api/auth/sessions`, `settings/security-card.tsx` | Password change requires the current password, applies the password policy and revokes all other sessions in one transaction (audited). Users can also sign out other devices without changing the password. | `tests/auth-sessions.test.ts` (3), e2e `hardening.spec.ts` |
| H4 | `NEXUS_RATE_LIMIT_SCALE` (a test convenience) could weaken rate limits in production. | `src/lib/security/rate-limit.ts` | Ignored in production, with a one-time warning. | `tests/rate-limit.test.ts` (3) |
| H5 | AI provider calls had a 10-minute timeout while functions are killed at 300 s, so a hung provider killed the task runner with no recorded error and no fallback. | `src/lib/ai/providers/*`, `src/lib/ai/llm.ts` | Per-attempt limit `NEXUS_LLM_TIMEOUT_MS` (default 240 s). A hang becomes a recorded, retryable error and falls back to the next *approved* provider. | `tests/multi-provider.test.ts` — "ends a hung call at the time limit and falls back" |
| H6 | An OpenAI tool call with malformed JSON arguments was executed with `{}` (guessed input). | `src/lib/ai/providers/openai.ts` | Treated as a provider fault; the tool is never run. | "never runs a tool call whose arguments are malformed" |
| H7 | Approved-but-unused approvals never expired. | `src/app/api/cron/tick/route.ts` | Cron now expires both `pending` and `approved` past `expires_at`; the executor also refuses expired approvals. | `approval-lifecycle` "never executes an expired approval" |

### Medium

| # | Issue | Fix | Test |
|---|---|---|---|
| M1 | A non-JSON provider body (e.g. an HTML gateway error) threw a raw `SyntaxError`. | `readJson()` turns it into a retryable provider error, which falls back. | "treats a non-JSON success body as a provider fault" |
| M2 | No request correlation: a user's "something went wrong" could not be matched to a log line. | Every API response has `x-request-id`. It is stored in `api_request_logs.request_id` (migration 023) and returned in 500 bodies without internal details. Unhandled errors are logged as one structured, redacted JSON line. | `tests/observability.test.ts` |
| M3 | No reliability metrics. | `src/lib/observability.ts`, surfaced in `GET /api/admin/health` → `reliability`: approval wait (median, oldest pending), executions succeeded/failed/**unknown**, retried steps, worker recoveries, and per-provider calls, failures, fallbacks, p50/p95 latency, tokens and cost. Counts only, no content. Scoped to one workspace. | `tests/observability.test.ts` (includes a cross-workspace leak check) |
| M4 | Foreign keys used by cascading deletes and approval lookups had no index. | Migration 023 adds 5 indexes. | DB integrity query (see §4) |
| M5 | Key status did not report a weak (passphrase) encryption key. | `keyStatus().keyIsRandom256` | key-rotation tests |

### Verified as already correct (no change)

- **Tenant isolation:** all 145 route handlers reviewed. Workspace routes resolve membership server-side. `params.id` routes all filter on `workspace_id`. Existing e2e `tenancy.spec.ts` (release gate) exercises cross-workspace read, update, delete, approve, forged workspace header and list leaks. It passes.
- **Fallback policy:** fallback never leaves the approved provider list and respects the data-classification ceiling. Refusals are not shopped to another provider (existing tests).
- **3D office:** driven only by backend roster, presence and activity events. The only behaviour not driven by events is the documented "ambient lounge" idle setting.
- **Provider usage errors are redacted** before storage (now asserted by a test).

---

## 2. Migrations and deployment order

| Order | File | Contents | Data impact |
|---|---|---|---|
| 1 | `022_execution_reliability.sql` | Approval states `executing`/`failed`, `claimed_at`, `attempts`; unique indexes (one pending per step, one live per action); `tool_executions` status `unknown`; `task_steps.lease_owner` | Additive. Pre-existing duplicate pending approvals (if any) are marked `superseded` before the unique index is built. |
| 2 | `023_observability.sql` | `api_request_logs.request_id` + index; 5 foreign-key indexes | Additive. Index builds briefly block writes per table; deploy during low traffic. |

Rollback SQL is in each file's header. The code must be rolled back **before** migration 022 is reverted, because the new code writes the new statuses.

`npm run vercel-build` runs `scripts/migrate.ts` (applies pending migrations in order, each in a transaction) and then `next build`. No manual step is needed on Vercel. To apply manually: `DATABASE_URL=… npx tsx scripts/migrate.ts`.

## 3. Deployment instructions

**Environment variables** (names only; set the values in Vercel → Settings → Environment Variables):

- Required: `DATABASE_URL`, `NEXUS_ENCRYPTION_KEY` (32 random bytes, base64), `CRON_SECRET`, `NEXUS_APP_URL`, at least one AI key (`ANTHROPIC_API_KEY` / `OPENAI_API_KEY` / `GEMINI_API_KEY`).
- Key rotation: `NEXUS_ENCRYPTION_KEYS_PREVIOUS` (see `docs/KEY_ROTATION.md`).
- New and optional: `NEXUS_LLM_TIMEOUT_MS` (default 240000), `NEXUS_LEASE_HEARTBEAT_MS` (default 30000).
- Must **not** be set in production: `NEXUS_LLM_PROVIDER=mock`, `NEXUS_ALLOW_MOCK`, `NEXUS_RATE_LIMIT_SCALE` (ignored there anyway), `NEXUS_DISABLE_KICK`.

**Steps:**
1. Merge the PR into `main` after review. Vercel builds and runs migrations 022 → 023.
2. Check `GET /api/health`: `migrationsApplied` should increase by 2 and `database: ok`.
3. As an admin, open Settings → System health (`/api/admin/health`) and confirm `reliability` is present.
4. Cron: `vercel.json` schedules `/api/cron/tick` daily (03:00 UTC). It resumes stalled tasks and expires approvals. If the Vercel plan allows, a more frequent schedule shortens recovery of a task whose runner died. Interactive use resumes tasks immediately (poll, approval decision).

**Rollback:** in Vercel, promote the previous production deployment (instant). Migrations 022 and 023 are additive, and the previous code ignores the new columns. One exception: rows already in state `executing` or `failed` would be invisible to old filters. If a full revert is needed, run the rollback SQL in the 022 header, which maps those rows to `executed` and `expired`.

## 4. Test report

All results below were executed in this environment and their output was read. Exit codes were captured directly, not through a pipe.

| Check | Result |
|---|---|
| `tsc --noEmit` | ✅ exit 0 |
| `eslint src tests` | ✅ exit 0 |
| Unit/integration (Vitest, real PostgreSQL 16 + pgvector, mock LLM) | ✅ **288 / 288** passed, 34 files (baseline before hardening: 245) |
| `next build` | ✅ exit 0 |
| Playwright e2e (production build, real DB) | ✅ **42 / 42** passed, exit 0 |
| Signup race (25 concurrent, fresh DB) | ✅ 1 admin; ❌ without the fix: 5 admins |
| Lease takeover | ✅ stale result discarded; ❌ without the guard: overwritten |
| CSP in a real browser | ✅ no violations, hydration OK |
| DB integrity: workspace tables without FK | only `api_request_logs` (by design: logs outlive deletions) |

### 4.1 Playwright

✅ **42 / 42 passed** (7.6 min, exit 0) against the production build: 39 earlier specs, including the `tenancy` release gate, plus 3 new `hardening` specs (sign-up cannot grant admin; password change revokes other sessions; CSP nonce and correlation id).

**Not executed / requires live credentials:**
- Real Anthropic, OpenAI and Gemini accounts. Adapters are tested against local fakes of each API; these fakes prove translation and error handling, not that a given account works.
- Real Google, Microsoft and HubSpot side effects, including whether the provider actually deduplicates on retry (documented provider behaviour is the basis for `repeatSafe`).
- Vercel production behaviour of the 300 s limit (simulated with a short `NEXUS_LLM_TIMEOUT_MS`).

**Requires manual verification after deploy:** the health page shows `reliability`; a password change on a phone signs out the laptop; the Security card renders in Arabic and English.

## 5. Production readiness assessment

**Ready to merge, subject to review.** The critical issues found (C1–C4) are fixed and tested, two of them with negative checks. No existing functionality was removed. Provider abstractions and integrations are unchanged apart from stricter error handling.

### Remaining risks (documented, not fixed here)

1. **Row-level security is not enabled.** Isolation relies on application code (reviewed route by route and tested end to end). Adding Postgres RLS needs a per-request transaction carrying the workspace id. That is an architectural change and is recommended as a separate project.
2. **Unknown outcomes need a human.** By design, a send that timed out is never auto-retried. Operators should watch `reliability.executions.unknownOutcome`.
3. **Agent checkpoints** (`runner.ts`) are not owner-guarded. A stale runner could overwrite a checkpoint, but tool side effects remain protected by the approval claim and idempotency keys. Low impact.
4. **Daily cron**: recovery of a crashed runner waits for the next poll, approval or the daily tick.
5. **Dependencies:** `postcss` (bundled in Next) has a high-severity advisory. It is build-time only, and the fix requires Next 16, which should be a separate upgrade. A `uuid` advisory (moderate, via `exceljs`): the suggested fix is a downgrade and was not applied.
6. **Anthropic SDK retries** (2) apply per attempt; in the worst case a timeout plus retries can still reach the function limit, in which case lease recovery resumes the task.
