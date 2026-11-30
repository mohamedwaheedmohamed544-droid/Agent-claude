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
| 0 | `021a_dedupe_live_approvals.sql` | Added during the PR #2 pre-merge review. Marks older duplicate `approved` approvals for the same step and parameters as `expired`, keeping the newest. | Status-only, idempotent, no deletions. Required because 022's unique index would fail on such duplicates, which the old code could create. |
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

---

## Final Hardening Continuation – November 2026

Branch `engineering/hardening-final-fixes`, created from `engineering/security-reliability-hardening` at `036837b`. It targets the hardening branch, not `main`. Nothing was deployed.

### A. Request body size enforcement — **verified fix**

| | |
|---|---|
| Original issue | `readJson()` (`src/lib/api.ts`) called `req.text()`, which buffers the **whole** body before checking size, then compared `text.length` (UTF-16 code units, not bytes) to the limit. A chunked or understated-`Content-Length` request could push an arbitrarily large body into memory, and multibyte text (e.g. Arabic, 2 bytes per character) was allowed up to twice the intended byte limit. |
| Root cause | Size check after full buffering, measured in characters. |
| Fix | New `readBodyText(req, maxBytes)`. A declared `Content-Length` above the limit returns 413 before any byte is read; a malformed one is a 400. The declared value is not trusted: the body is streamed and **bytes** are counted, and the stream is cancelled the moment the count passes the limit. Chunks are decoded once at the end, so a multibyte character split across chunks decodes correctly. A client disconnect or read error is a 400, not a 500. `readJson()` keeps its contract: empty body → `{}`, malformed JSON → `SyntaxError` (→ 400 `bad_request`), oversized → the existing 413 `payload_too_large`. All 64 call sites are unchanged. |
| Related fix | The workflow webhook (`api/hooks/workflows/[triggerId]`) swallowed **every** body error with `.catch(() => ({}))`, so an oversized body silently started the workflow with no inputs. Now only non-JSON bodies are treated as "no inputs" (the documented behaviour); oversized or unreadable bodies are refused. |
| Files | `src/lib/api.ts`, `src/app/api/hooks/workflows/[triggerId]/route.ts` |
| Tests | `tests/request-body.test.ts` (9): body exactly at the limit / one byte over; multibyte UTF-8 (88 bytes vs 48 characters, plus a character split across chunks); missing Content-Length with early stop (stream cancelled after fewer than 10 of 100 chunks); understated Content-Length; oversized declared Content-Length (0 chunks read); malformed Content-Length values; empty body; malformed JSON; stream failure; the standard 413/400 error format through the route wrapper. |
| Limitation | `api/files` (multipart upload) still uses `req.formData()`, which buffers the body. It pre-checks `Content-Length`, and Vercel caps request bodies at 4.5 MB, but a streaming multipart limit is not implemented. Out of scope here; listed as a follow-up. |

### B. AI cache classification and provider policy — **verified fix**

| | |
|---|---|
| Original issue | `llm_cache` stored a classification but `cacheGet()` never checked it, and the cache key ignored classification, the agent's model pin and the AI policy. An answer cached under one policy kept being served after an admin removed the provider, lowered its classification ceiling or changed the routing policy, and a pinned agent could receive another provider's answer. |
| Root cause | Cache identity and lookup were policy-blind. |
| Fix (reuses the existing policy system: `settings.ai` and `security/classification`) | (1) The key now also covers the normalised classification and the agent's provider/model pin. (2) Each entry stores `policy_hash`, a fingerprint of `settings.ai` and the Claude model settings (migration 024). (3) On lookup, an entry is served only if its classification matches, its policy fingerprint matches the current one, and the provider that produced it is still approved and still permitted for that classification (`permits(ceiling, level)`). (4) Anything else (missing or stale metadata, changed policy) is a miss and the entry is **deleted**, so the request goes through normal routing. (5) Unrecognised classification labels are never cached. Workspace scoping, TTLs (`planning` 7 days, `condition` 24 h), the "never cache calls with tools" rule and `cacheDrop` are unchanged. The cached content is never logged. |
| Files | `src/lib/optimizer/cache.ts`, `src/lib/ai/llm.ts`, `db/migrations/024_cache_policy.sql` |
| Tests | `tests/cache-governance.test.ts` (9): reuse under the same workspace, classification and policy; no reuse across workspaces; no reuse across classification levels; policy change → miss and the stale entry is replaced; pinned agent does not reuse another answer; unrecognised label not cached; pre-migration row (no fingerprint), stale fingerprint and missing classification → bypassed and deleted; a reason for every rejection; TTL and expiry unchanged; non-cacheable purposes not stored. **Negative check:** with validation disabled, 2 tests fail. The existing `optimizer.test.ts` cache tests still pass. |
| Migration | `024_cache_policy.sql`: adds a nullable `policy_hash` column. Existing entries become one-time misses and are re-created; nothing but reusable cache entries is lost. Rollback in the file header. |

### C. Capability-aware model routing — **verified fix, with documented limits**

| | |
|---|---|
| Original issue | `registry()` (`src/lib/ai/router.ts`) set `tools: true, structured: true` on every model, and `route()` accepted `needsTools` / `needsStructured` but never used them. A tool-using agent step or a structured-output call could be routed (first choice or fallback) to a model that cannot do it, failing at the provider or silently returning unusable output. |
| Fix | New capability registry `src/lib/ai/capabilities.ts`: prefix rules (longest match wins) with `true` / `false` / `null` (unknown) per capability, and a documented source for each family. Operators can correct or extend it without a code change through `NEXUS_MODEL_CAPABILITIES`; a malformed override is ignored and never widens capabilities. The router now: excludes providers with no capable model, recording the reason; uses the provider's nearest other tier when the tier's model lacks a capability, and says so in the routing reason; filters **every** candidate (same-provider fallbacks, the configured Claude fallback model and cross-provider fallbacks); returns a clear 422 `no_capable_model` when nothing qualifies; and refuses with 422 `model_capability_missing` when an agent is pinned to a model that lacks a required capability, rather than switching silently. When neither capability is required, ordering is unchanged (preference, cost or quality, health). |
| Capability sources | **Anthropic:** tool use on every Claude model; structured outputs only on the models in Anthropic's current documented list (Fable 5 / 5.1 / 5.2, Mythos 5.x, Opus 5.5, Opus 5, Opus 4.8, Sonnet 5.5, Sonnet 5, Haiku 5.5, Haiku 4.5, legacy Opus 4.5 / 4.1). **OpenAI / Google:** support as published by those providers for the listed families. Models not covered are **unknown**, so they are usable for plain text but never chosen for tool or structured work. |
| Files | `src/lib/ai/capabilities.ts` (new), `src/lib/ai/router.ts`; test environments declare the mock LLM's capabilities (`tests/setup-env.ts`, `playwright.config.ts`); `.env.example` documents the override. |
| Tests | `tests/model-capabilities.test.ts` (12): real registry entries (both / tools only / neither / unknown); unknown means unavailable when required; operator override, including a malformed one; no requirement → existing order preserved; `needsTools`; `needsStructured`; both requirements; same-provider tier substitution with the reason recorded; fallback candidates filtered; no compatible model → 422; pinned incapable model → 422; unknown-capability model excluded only when a capability is required. Existing router tests (`multi-provider.test.ts`, 24) still pass. |
| Remaining risk | The capability table is maintained by hand. The OpenAI and Gemini entries were not checked against live accounts in this environment (no keys here). The Claude entries follow Anthropic's documented structured-outputs list, which omits some models that may in fact support it (e.g. Sonnet 4.6 / 4.5, Opus 4.7 / 4.6). Those are marked unknown, so a workspace that pins one of them for structured work gets a clear 422 instead of a silent failure, and can declare support with `NEXUS_MODEL_CAPABILITIES`. A follow-up could read capabilities live from each provider's models API. |

### Validation (executed in this environment)

| Check | Result |
|---|---|
| `tsc --noEmit` | ✅ exit 0 |
| `eslint src tests` | ✅ exit 0 |
| Vitest (full) | ✅ **318 / 318**, 37 files (288 before this continuation; +30 new). One earlier full run had 1 failure in `optimizer.test.ts` "stops using a cheaper tier…": a **pre-existing** probabilistic test (15% exploration chosen by hashing a random step id), not touched by these changes. It passed 3/3 alone and the full suite then passed. Logged as a separate follow-up. |
| `next build` | ✅ exit 0 |
| Playwright (full, production build) | ✅ **42 / 42** passed (7.6 min, exit 0), including tenancy, hardening (the webhook and body limits run through `api`/`workflows`) and the 3D office acceptance specs |

Diff review: the changes are limited to the three areas plus the webhook body-handling fix, test environment declarations and documentation. No changes to orchestration, the 3D office, agent management, integrations or user-facing UI.

### Review follow-up (PR #3 review findings) — **verified fixes**

| # | Finding | Root cause | Fix | Regression tests |
|---|---|---|---|---|
| R1 | An agent with an explicit `agentModel` but no `agentProvider` (the legacy model-only pin, applied to Anthropic) could be silently switched to another Claude tier when the pinned model lacked a required capability. | The 422 check ran only when a provider was pinned; tier substitution then replaced the incapable pinned model. | `router.ts`: a model pin is detected whether or not a provider is pinned. It is in force when its provider is pinned, or (legacy) when Anthropic is allowed for the request, which preserves the old association. An incapable pinned model always returns 422 `model_capability_missing`, and a pinned model is never substituted (`resolveModel` returns the pin as is). When Anthropic is not approved or allowed, a model-only pin does not apply, exactly as before. Tier substitution and fallbacks for unpinned requests, and the approval and classification filtering that runs earlier, are unchanged. | `model-capabilities.test.ts`: explicit provider + model without tools → 422; model-only pin without tools → 422 (also with `agentProvider: "auto"`), even though a capable Claude tier existed; pinned model without structured output (and with *unknown* structured support) → 422; a fully capable pin is used as chosen (legacy and explicit); a model-only pin is ignored when Anthropic is not allowed (unchanged); no pin → tier substitution still works. **Negative check:** with the old condition, 2 tests fail. |
| R2 | An empty prefix in `NEXUS_MODEL_CAPABILITIES` (`{"": {...}}`) matched every model and could grant capabilities to unknown models. | Override keys and values were not validated. | `capabilities.ts`: new `parseCapabilityOverrides()`. Prefixes must be 3–100 characters, start with a letter or digit, and contain only letters, digits and `. _ - : / @`, so empty, whitespace-only and wildcard-like keys are rejected. Values must be objects whose keys are limited to `tools` / `structured`, each a boolean or null, with at least one key. Invalid entries are dropped individually; malformed JSON or a non-object root drops all of them. Nothing invalid can widen capabilities. A one-time warning reports how many entries were ignored, without echoing values. Longest-prefix matching and "unknown = unavailable when required" are unchanged. | Empty and whitespace prefixes (`""`, `" "`, tab); invalid formats (`*`, too short, leading space or dash, spaces, `?`, over 100 characters); invalid value objects (wrong types, extra keys, empty object, non-object, array, null) dropped while a valid entry beside them is kept; malformed JSON and an array root; an unknown model stays unknown when validation fails; a valid model-specific override applies; a specific prefix overrides the broader built-in `claude-` family rule without affecting siblings. **Negative check:** with a permissive prefix pattern, the test fails. |
| R3 | `readBodyText()` was documented as "never holding more than `maxBytes`", but it kept every chunk and then concatenated them into one Buffer (about 2 × `maxBytes` of raw bytes at peak, plus the decoded string). | Accumulate-then-decode design. | *(Historical: superseded by R4 and R5 below. The current implementation collects bytes in one capped buffer and decodes once.)* Each chunk is now decoded incrementally (`TextDecoder` with `stream: true`) and released, so raw request bytes are not accumulated: at most one runtime-sized chunk (typically 16–64 KB) is held at a time, and the chunk that crosses the limit is discarded without being decoded. The documentation now states the real bound: input is capped at `maxBytes` UTF-8 bytes, and the returned JavaScript string can occupy up to 2 × `maxBytes` bytes (UTF-16), which is inherent to returning a string. The streaming byte limit, early `Content-Length` rejection, cancellation and the public API are unchanged. | Existing 9 body tests still pass (limit, multibyte, chunk-split characters, cancellation, Content-Length cases, read failure). New: invalid and truncated UTF-8 split across chunks decodes exactly like `Request.text()`. |

Files changed in this follow-up: `src/lib/ai/router.ts`, `src/lib/ai/capabilities.ts`, `src/lib/api.ts`, `tests/model-capabilities.test.ts`, `tests/request-body.test.ts`, this report. No migrations.

Validation for this follow-up (executed): `tsc` exit 0 · `eslint` exit 0 · Vitest **330 / 330** (37 files, exit 0; +12 tests) · `next build` exit 0 · Playwright (full, production build) **42 / 42** passed (6.5 min, exit 0)

Remaining limitations (unchanged): `api/files` multipart buffering (bounded by Vercel's 4.5 MB cap); the capability table is maintained by hand and has not been checked against live provider accounts; a model-only pin whose Claude model is not in Anthropic's documented structured-outputs list will now fail structured requests with a clear 422 until an operator declares support through `NEXUS_MODEL_CAPABILITIES`.

### Review follow-up 2 — request body memory accounting (R4) — **verified fix; bound documented, not guaranteed**

| | |
|---|---|
| Finding | After R3, `readBodyText()` decoded each chunk and kept the decoded fragments in `parts: string[]`, then called `parts.join("")`. The documentation implied that only one chunk and the final string were held. In fact all fragments stay referenced until the join, and the join allocates a second full-size string, so for non-Latin text both copies coexist (up to ≈ 4 × `maxBytes` bytes as UTF-16). |
| Analysis | A JavaScript function cannot return a string without the runtime holding that string, and the garbage collector decides when released buffers are actually reclaimed. A strict peak-memory *guarantee* is therefore not demonstrable from application code. What the code can control is how many full-size copies it creates and how long it keeps references to them. |
| Fix | Raw bytes are appended to a single `CappedByteBuffer` (exported for tests). Its capacity **never exceeds `maxBytes`**. It starts at min(`BODY_INITIAL_BYTES` = 16 KB, `maxBytes`) and grows only as received bytes require: to max(needed, 2 × current, 1 KB), capped at `maxBytes`. *(Corrected by R5: the R4 commit first sized the initial buffer from a valid declared Content-Length. R5 removed that, and Content-Length is now used only for early 400 / 413 validation, never for allocation.)* The text is then decoded **once** from a view of that buffer (`TextDecoder.decode`, no copy, no fragments, no join). Streaming byte counting, early Content-Length rejection, cancellation on overflow, the 400 / 413 semantics and the public API are unchanged. Malformed UTF-8 handling matches `Request.text()`, since both decode the whole body once. |
| Realistic upper bound (documented in the code; current after R5 / R6) | While reading: the buffer (≤ `maxBytes`); during a growth step the old and new buffers coexist, and since old < new ≤ `maxBytes` that overlap is < 2 × `maxBytes` (an earlier version of this row said ≤ 1.5 ×, which R6 corrected). Plus the one chunk in flight (runtime-sized, typically 16–64 KB). During decode: the buffer (≤ `maxBytes`) plus the string (≤ `maxBytes` UTF-16 code units: ≤ `maxBytes` bytes for Latin-1, ≤ 2 × `maxBytes` otherwise). Peak of the allocations this function makes: **≤ 3 × `maxBytes` plus one chunk** (the decode step dominates the growth overlap), down from about 4 × with fragments + join (and about 2 × raw plus the string before R3). After return, only the string is referenced. These are allocation bounds from the code, not measured heap peaks. |
| Files | `src/lib/api.ts`, `tests/request-body.test.ts`, this report |
| Tests | Existing 10 body tests unchanged and passing. New: the buffer never allocates beyond the cap through 97 appends, preserves byte order while growing, reaches the cap exactly, refuses to pass it, and does not over-allocate from a huge declared length; many 7-byte chunks (splitting Arabic multibyte characters) reassemble into the original JSON; an overstated (but within-limit) Content-Length still decodes correctly. |
| Validation (executed) | `tsc` exit 0 · `eslint` exit 0 · Vitest **332 / 332** (37 files, exit 0) · `next build` exit 0 · Playwright (full, production build) **42 / 42** passed (7.2 min, exit 0) |
| Remaining limitation | The bound above is an allocation analysis of what this code allocates, not a runtime-enforced memory cap or a measurement of heap usage. When freed buffers are actually reclaimed is up to V8's garbage collector, and heap use for a request also includes memory outside this function (the runtime's own request and stream buffers, the object `JSON.parse` builds, framework overhead). **For the current call sites only:** routes pass `maxBytes` between 16,000 and 200,000 bytes, and calls without an explicit limit use the `readJson` default of 262,144 bytes (256 KiB). For the largest of these, the bound is ≤ 3 × 262,144 = 786,432 bytes plus one runtime-sized chunk, i.e. roughly 0.8–0.85 MB with typical 16–64 KB chunks. This is not a universal guarantee: a route given a larger `maxBytes` raises the bound proportionally, and chunk size depends on the runtime. |

### Review follow-up 3 — allocation from untrusted Content-Length, growth bound (R5, R6) — **verified fixes**

| # | Finding | Fix | Test |
|---|---|---|---|
| R5 | `readBodyText()` sized its initial buffer from the declared `Content-Length`. A client could declare a length just under the limit and send a few bytes, making the server allocate up to `maxBytes` per request at no cost to itself. | The initial capacity is now always `min(BODY_INITIAL_BYTES = 16 KB, maxBytes)`, never derived from `Content-Length`. The declared length is used only for the early 413 / 400 rejection. Growth follows bytes actually received, and capacity never exceeds `maxBytes`. Streaming byte counting, cancellation and error semantics are unchanged. | `request-body.test.ts`: a request declaring 4 MB and sending 7 bytes allocates no byte buffer larger than 16 KB (recorded by instrumenting `Uint8Array` allocations during the call); a 200,000-byte body grows only as bytes arrive and never allocates beyond the limit. **Negative check:** sizing the buffer from `Content-Length` makes the test fail. |
| R6 | The report and code comment claimed the old and new buffers coexist within 1.5 × `maxBytes` while growing. With "double, then cap", a nearly full buffer (e.g. 99,000 of a 100,000 cap, reached through one large chunk) grows to the cap, so the overlap approaches 2 × `maxBytes`. | Documentation corrected. Growth is to max(needed, 2 × current, 1 KB) capped at `maxBytes`; during a step old < new ≤ `maxBytes`, so the overlap is **below 2 × `maxBytes`**. The overall allocation peak is unchanged at ≤ 3 × `maxBytes` plus one chunk, because the decode step (buffer ≤ `maxBytes` + string ≤ 2 × `maxBytes`) dominates. As before, this is a bound on allocations made by this code, not a heap guarantee: reclamation is up to the garbage collector. | `request-body.test.ts`: the worst-case growth step (99,000 → 100,000 cap) is checked to stay below 2 × cap and shown to exceed 1.5 × cap, which documents why the earlier claim was wrong. |

Files: `src/lib/api.ts`, `tests/request-body.test.ts`, this report.

Validation (executed): `tsc` exit 0 · `eslint` exit 0 · Vitest **335 / 335** (37 files, exit 0) · `next build` exit 0 · Playwright (full, production build) **42 / 42** passed (7.1 min, exit 0)

### Pre-merge review of PR #2 (migration safety on existing data) — **verified fix**

| | |
|---|---|
| Finding | Migration 022 deduplicated *pending* approvals before creating `approvals_one_pending_per_step`, but not *approved* ones before creating the unique index `approvals_one_live_per_action (step_id, params_hash) WHERE status IN ('approved','executing')`. The old code allowed several approvals for the same step and exact parameters, and marked an approval `executed` before running it, so duplicate `approved` rows can exist in production. Each migration runs in a transaction, so data is safe, but the migration would fail and with it `npm run vercel-build`, blocking the production deployment. |
| Reproduction | A database built from `main`'s migrations (001–021), seeded with two `approved` approvals for the same step and parameter hash: applying the branch's migrations failed with `could not create unique index "approvals_one_live_per_action"` (exit 1). |
| Fix | New migration `021a_dedupe_live_approvals.sql`, which sorts before 022. It keeps the newest `approved` row per (step, parameters) and marks older duplicates `expired`, a status the pre-022 schema allows, so none can be executed later. Status-only, idempotent, no deletions. 022 itself is unchanged, so no checksum conflict arises for any database that may already have applied it; in that case 021a runs afterwards as a no-op. |
| Verification | Same seeded database: 021a, 022, 023 and 024 applied (exit 0). The older duplicate became `expired`, the newest stayed `approved`, and an approval for different parameters was untouched. A second run applied nothing (idempotent). |
| Validation (executed) | `tsc` exit 0 · `eslint` exit 0 · Vitest **335 / 335** (exit 0; the test database applied 021a after 022–024 as a no-op) · `next build` exit 0 · Playwright (full, production build) **42 / 42** passed (7.1 min, exit 0) |
