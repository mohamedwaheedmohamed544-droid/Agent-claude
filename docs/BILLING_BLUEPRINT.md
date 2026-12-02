# Nexus AI — Commercial Billing Engine: Repository Audit & Implementation Blueprint

Status: **for review. No code has been written.**
Spec: *Final Pricing and Credit Economy Specification V1.0*
Audited: `mohamedwaheedmohamed544-droid/Agent-claude` @ `7a966ad` (main, 183 commits, 38 migrations, 67 unit + 18 e2e test files)

---

## 1. Executive summary

Nexus already measures AI cost on **every model call** and enforces USD **budgets** at a single choke point
(`callModel()` in `src/lib/ai/llm.ts`). It has account states (`customer_accounts`), organizations, an append-only
hash-chained platform audit log, and a hardened lease/checkpoint task engine. These are the right foundations.

It has **no** billing system: no rate-card storage, no SAR conversion, no credits, wallets, ledger, reservations,
subscriptions, payments, invoices, or revenue reporting. Cost figures today are **estimates from a hard-coded USD
table**, some usage is recorded with the wrong provider or at $0, and a usage-write failure is silently swallowed.

The plan below **extends** the existing choke points (no parallel execution path, no second budget system, no second
audit log) and adds a new `src/lib/billing/` domain with its own append-only tables. Delivered as **9 independent PRs**,
each with tests for every financial operation.

---

## 2. Repository audit

### 2.1 Stack
Next.js 16 (App Router) · React 19 · TypeScript · PostgreSQL (Neon) + pgvector · `pg` pool (max 5, 30 s statement timeout) ·
Vercel (daily cron on Hobby) · Vitest against a real Postgres (`tests/global-setup.ts` resets a `*test*` DB and runs all
migrations) · Playwright e2e. Migrations: `scripts/migrate.ts`, transactional, advisory-locked, checksum-verified.

### 2.2 What exists and will be reused

| Area | Where | Reuse in billing |
|---|---|---|
| **Model-call choke point** | `src/lib/ai/llm.ts` → `callModel()` (all chat), `embed()`, `webSearch()` | Credit authorization + metering hook. Every model spend goes through these three functions. |
| Usage metering | `usage_records` (001, 015); `recordUsage()` in `llm.ts` | Kept as the *operational* usage log; billing adds an authoritative `execution_costs` record linked to it. |
| Cost estimate | `estimateCostUsd()` / `DEFAULT_PRICING` in `src/lib/ai/models.ts` (+ `NEXUS_MODEL_PRICING` env) | **Replaced** by DB rate cards; function kept as a thin adapter so callers don't change. |
| Provider adapters | `src/lib/ai/providers/{anthropic,openai,google}.ts` → `usage {input, output, cacheRead, cacheWrite}` | Extended with reasoning tokens, server-tool counts, cache-write TTL, request id. |
| Router & policy | `src/lib/ai/router.ts`, `platform/ai-policy.ts` (028) | Unchanged. Model access stays independent of credits (spec §6). |
| Budgets | `src/lib/budgets.ts`, `budget_alerts` (017), `settings.budgets` | Becomes the **customer spending-limit** feature (spec §6) by adding a credit unit; not duplicated. |
| Account state | `customer_accounts` (029), `platform/accounts.ts` `assertAccountActive()` | The billing account key is the same `(kind, customer_id)`. Subscription state **drives** this status (trial / active / past_due / suspended / cancelled). |
| Tenancy | `organizations` (018), `workspaces.organization_id` | Billing account = organization, or standalone workspace — same rule `customer_accounts` already uses. |
| Task engine | `orchestrator/engine.ts`: `createTaskFromPlan`, `runTask` (lease, fencing), `kickTask` (`after()`) | Execution-level authorization at creation; step checkpoints become billing checkpoints. |
| Step checkpoints | `task_steps.checkpoint` (runner `MAX_ROUNDS = 8`, `max_attempts` default 3) | Allows pausing a step on insufficient credits and resuming without re-spending. |
| Idempotency pattern | `tool_exec_idem_uniq`, approval claim `approved → executed` | Same pattern for settlement and payment webhooks. |
| Immutable audit | `platform_audit_log` (027): triggers reject UPDATE/DELETE/TRUNCATE + SHA-256 hash chain | Same mechanism for the credit ledger; all Super-Admin financial changes logged here. |
| Admin panel | `src/app/admin-panel/(panel)/*`, `src/lib/admin-panel/route.ts` (single owner, env credentials + TOTP, 030) | New **Billing** section (rate cards, FX, policies, packages, overrides, adjustments, reports). |
| Analytics | `/api/analytics`, `/api/admin/usage`, `platform/customers.ts` | Rebuilt on billing tables for revenue/margin; cost views keep working. |
| Cron | `src/lib/cron.ts` (`runCronJobs`, critical/non-critical) | New jobs: expiry, reservation sweeper, reconciliation, renewals. |

### 2.3 Execution entry points (all must pass the credit gateway)

| Entry | File | Background? |
|---|---|---|
| Chat → planning → task | `app/api/chat/route.ts` → `orchestrator/chat.ts` → `planner.ts`, `createTaskFromPlan` | planning is interactive; task runs via `kickTask` → `after()` |
| Task run / resume / retry | `orchestrator/engine.ts` `runTask` (poll, approval decision, cron tick) | yes |
| Agent step tool loop | `agents/runner.ts` (purposes `agent_step`, `agent_step_final`) | yes |
| Consolidation / conditions | `engine.ts` (`consolidation`, `condition`, cached) | yes |
| Workflows | `workflows/store.ts` `runWorkflow`, `app/api/workflows/[id]/run` | yes |
| Webhook triggers | `workflows/triggers.ts` `fireTrigger` | yes, unauthenticated caller (secret URL) |
| Schedules | `schedules/store.ts` `runDueSchedules` (cron + 20 s client poll) | yes |
| Skills | `skills/store.ts` `runSkill`, `skills/execution.ts` `runSkillPlan`, `use_skill` tool | yes |
| Meetings | `office/meetings.ts` `runMeeting`, `api/office/{assign,meetings}` | yes |
| Agent design | `agents/draft.ts` (`agent_draft`) | interactive |
| Knowledge ingest / search | `knowledge/ingest.ts`, `knowledge/search.ts` (embeddings) | ingest is background |
| Memory | `memory/store.ts` (embeddings) | yes |
| Web search | `tools/builtin.ts` → `webSearch()` (Claude server tool, $/search) | yes |
| Compaction | `optimizer/compaction.ts` | yes |
| Platform-paid calls | skill generation / judgement / improvement, model eval → billed to `NEXUS_PLATFORM_WORKSPACE_ID` (`skills/settings.ts billingWorkspace()`) | admin |

Because every one of these reaches `callModel` / `embed` / `webSearch`, a gate there guarantees **no unauthorized
model spend**. Execution-level authorization (reserve before start, reject new work) is added at the 6 *start*
points: `createTaskFromPlan`, `runSkill`, `runMeeting`, `fireTrigger`, `runDueSchedules`, and interactive single calls.

### 2.4 "NSIP" and Agent Engine integration points
- **NSIP** = Nexus Skills Intelligence Platform (`docs/NSIP_ARCHITECTURE.md`, `src/lib/skills/*`, migrations 031–038).
  `skill_runs` already stores `input_tokens`, `output_tokens`, `cost_usd`, `start_tier`; `skills/tokens.ts` chooses
  cheaper tiers. Billing attaches skill runs to an execution so **skill-level profitability** is real.
- **Agent Engine** = `agents/runner.ts` + `agents/runtime.ts` + `orchestrator/engine.ts`. Agent slug is already on every
  `usage_records` row → **agent-level profitability**.

---

## 3. Defects and gaps found that matter for billing

| # | Finding | Evidence | Impact |
|---|---|---|---|
| D1 | Model prices are hard-coded USD estimates (`DEFAULT_PRICING`), overridable only by an env var. Several entries look unverified (e.g. `claude-haiku-5-5` at $0.1/$0.5). | `ai/models.ts:31` | Spec forbids hardcoding; wrong rates = wrong credits. |
| D2 | Cache-write multiplier fixed at 1.25× (1-hour cache writes bill higher); no long-context price tiers; web search fee hard-coded `0.01`. | `models.ts estimateCostUsd`, `llm.ts:218` | Under-measured cost. |
| D3 | Server-tool usage (web searches) inside agent loops is not captured by the Anthropic adapter; only the standalone `webSearch()` counts it. | `providers/anthropic.ts:70` | Unbilled cost. |
| D4 | Voyage embedding usage is recorded with **provider = `anthropic`** (default), unknown models cost $0. | `llm.ts recordUsage` default, `embed()` | Wrong provider cost attribution. |
| D5 | `recordUsage` failures are swallowed (`.catch(console.error)`). | `llm.ts:115` | A billing write must never be lossy. |
| D6 | Failed attempts are recorded at $0 even when the provider may bill partial streams; refusals are billed by providers. | `llm.ts:248` | Cost leakage; needs policy. |
| D7 | Runtime-cache hits record $0 (no model call). | `llm.ts:174` | Commercial decision: charge minimum or nothing. |
| D8 | **Workspace deletion cascades `usage_records`** (and would cascade any FK'd billing table). Retention purges `audit_logs`. | `001_init.sql` FKs, `data-lifecycle.ts:148,183` | Financial records would be destroyed. Billing tables must not cascade. |
| D9 | Budget sums use `::float`. | `budgets.ts` | Acceptable for alerts, not for money. Billing uses `numeric` / integer credits. |
| D10 | Admin panel is a single env-credential owner (030 removed platform roles from the panel). | `docs/ADMIN_PANEL.md`, 030 | Spec §11 requires role-based financial permissions. Decision needed. |
| D11 | Cron runs once a day (Hobby). | `vercel.json` | Expiry cannot depend on cron; must be correct at read time. |
| D12 | Budgets check runs ~2 queries per model call. | `budgets.ts measure()` | Adding credit checks must avoid N extra round-trips per call. |
| D13 | No payment provider, invoices, VAT, or webhook ingestion exists. | grep: none | Full build required. |

---

## 4. Target architecture

```
src/lib/billing/
  rates/        rate-card store (versioned), FX store, unit catalog, resolver(provider, model, at)
  pricing/      cost calculator (usage → SAR direct cost), price engine (cost/(1-margin) → credits), overrides, audit record
  wallets/      wallet + lot store, balance view, consumption order
  ledger/       append-only ledger, posting service (double-entry style), idempotency
  authz/        CreditGateway: authorizeExecution / guardCall / settle / release
  subscriptions/ plans, subscriptions, cycles, allocations, upgrades/downgrades, trials, cancellation
  payments/     gateway adapter interface, webhook verifier, payment events, refunds
  revenue/      recognition schedules, deferred revenue, breakage
  reports/      revenue, cost, margin, profitability, utilization, churn
  jobs/         expiry, reservation sweeper, renewals, dunning, reconciliation, anomaly alerts
```

### 4.1 Request flow (per spec §5)

```
start point (task / skill / meeting / trigger / schedule / interactive)
  └─ CreditGateway.authorizeExecution(billingAccount, estimate)          ← reject 402 insufficient_credits
        resolve billing account (org | standalone workspace; internal/platform accounts exempt but metered)
        estimate  = policy-based estimate (see 4.3) in credits
        check spending limits (existing budgets, credit unit)
        reserve   = lock wallets → create reservation hold (ledger: available → held)
  └─ runTask … each model call:
        callModel() → CreditGateway.guardCall(execution, worstCaseOfThisCall)
              if hold remaining < worst case → try extendHold(); if wallet can't cover →
              step pauses at its checkpoint with reason insufficient_credits (no provider call made)
        provider call → authoritative usage → pricing engine → execution_cost row (immutable)
  └─ step completed (checkpoint) → CreditGateway.capture(execution)   ← incremental settlement
  └─ task terminal → settle(): final credits = CEIL(Σ price / denomination) − already captured,
        capture, release remaining hold, write execution_financials
```

- **One rounding per execution.** Exact SAR prices accumulate per call (`numeric(20,8)`); credits are computed with a
  single `CEILING` on the cumulative price; incremental captures at checkpoints use
  `ceil(cumulative) − captured`, so long workflows never pay per-call rounding inflation.
- **Minimum charge** (configurable, per policy) applied once per execution at settlement.
- **Idempotency**: `settle`/`capture` keyed by `(execution_id, checkpoint_seq)`; provider usage keyed by
  `(provider, provider_request_id)`.

### 4.2 Pricing equations (all parameters from DB, versioned)

```
provider_cost_ccy = Σ_components units × unit_rate     (tiers by context size; per provider currency)
provider_cost_sar = provider_cost_ccy × fx_rate(ccy→SAR, at execution time, version recorded)
total_direct_cost = provider_cost_sar + tool_cost_sar + infra_allocation_sar + other_variable_sar
target_price_sar  = total_direct_cost / (1 − target_margin)          # 0.65 → /0.35
credits           = max(min_charge, CEILING(target_price_sar / credit_value_sar))   # credit_value 0.01
```

Billing-unit catalog: `input_token`, `output_token`, `cache_read_token`, `cache_write_5m_token`, `cache_write_1h_token`,
`reasoning_token` (when billed separately), `image`, `audio_second`, `video_second`, `embedding_token`, `search_request`,
`tool_call`, `api_request`. Rate cards may define context-size tiers.

**Worked example** (illustrative; uses the repo's *unverified* Opus 5.5 estimate of $4 / $20 per M tokens and FX 3.75):
10,000 input + 2,000 output tokens → $0.04 + $0.04 = $0.08 → SAR 0.30 → ÷ 0.35 = SAR 0.857 → **86 credits**.

**Enterprise overrides** never touch cost: override rows can change `target_margin`, `credit_value`, `min_charge`, or a
per-model multiplier for a billing account; the audit record stores *both* the standard and the overridden price.

### 4.3 Reservation estimate policy
True worst case of a task is bounded but large (steps × attempts × 8 rounds × 32k max output). Reserving it would
block most customers. Proposal (configurable):
- **Execution hold** = max(policy floor, p90 historical credits for the same agent/skill/workflow version, else
  planner-based estimate per step).
- **Per-call guard** = this call's worst case (counted input + `max_tokens` output at the resolved rate card) must fit
  in the remaining hold; otherwise extend the hold from the wallet; if the wallet can't cover, pause at checkpoint.
This satisfies "reject when cannot cover estimate", "never exceed balance", and "checkpoints for long-running work".

### 4.4 Wallets and ledger
- **Wallet** per `(billing_account, type)`: `subscription`, `purchased`, `promotional`, `enterprise`.
- **Lots** inside a wallet: each grant is a lot with `granted`, `remaining`, `expires_at`, `source_ref`. Expiry is
  evaluated **at read time** (expired lots are not spendable even before the expiry job posts them) — fixes D11.
- **Consumption order** (proposed, configurable): soonest-expiring first → subscription → promotional → purchased →
  enterprise.
- **Ledger** `credit_ledger_entries`: append-only (UPDATE/DELETE/TRUNCATE rejected by trigger + hash chain, same as 027),
  integer credits, entry types: `grant, purchase, reserve, extend, capture, release, refund, adjustment, expire,
  reversal`. Balances are derived; `wallet_lots.remaining` / `held` are a cached projection updated in the **same
  transaction** and verified by reconciliation.
- **Concurrency**: one transaction per balance change; `SELECT … FOR UPDATE` on the billing account's lot rows in
  deterministic order (by id) to avoid deadlocks; conditional `UPDATE … WHERE remaining >= $n`; `SERIALIZABLE` not
  required. Unique idempotency keys on every posting.

### 4.5 Subscriptions, top-ups, payments
- `billing_plans` (versioned: price, interval monthly/annual, credit allocation per cycle, trial days),
  `subscriptions` (state machine: `trialing → active → past_due → cancelled/expired`, `cancel_at_period_end`),
  `subscription_cycles` (each cycle grants a subscription lot expiring at cycle end).
- Annual plans: proposed **monthly** credit allocation (limits liability; decision needed).
- Upgrade: immediate, prorated charge, top-up of the cycle's allocation difference. Downgrade: at period end.
- Top-up packages: price independent of denomination; admin validation shows **effective revenue per credit**
  (`price_ex_vat / credits`) and the **implied margin** at expected consumption mix; blocks publishing a package whose
  effective revenue per credit would push margin below a configured floor.
- Payment gateway behind an adapter interface; webhook endpoint verifies signature, stores raw event in
  `payment_events` (unique on provider event id), processes idempotently. Failed payment → `past_due` with dunning
  schedule → `suspended` via existing `customer_accounts` (which already pauses work and blocks AI calls).
- Refunds: payment refund + ledger reversal of unconsumed credits from that purchase (consumed credits not reversible
  unless admin adjustment).

### 4.6 Revenue & reporting (spec §9)
- **Subscription fee**: recognized ratably over the service period.
- **Purchased credits**: recorded as **deferred revenue** at purchase; recognized on consumption at the lot's
  *effective revenue per credit*; unused credits recognized as breakage at expiry. **Requires your finance team's
  approved accounting treatment (IFRS 15)** — see decisions.
- **Promotional credits**: zero revenue; their consumption is reported as cost (promotional expense).
- Reports from real tables: gross revenue, recognized revenue, top-up revenue, provider cost, total direct cost,
  gross profit/margin; by customer, model, agent, skill; credit utilization; ARPA; churn. All amounts ex-VAT.

### 4.7 Admin (Super Admin) controls
New admin-panel section **Billing**: credit denomination, target margin, rate cards (draft → publish, effective-dated,
never edited after publish), FX rates, minimum charges, pricing policies, plans, allocations, expiry rules, top-up
packages (with economics check), enterprise overrides, spending limits, refunds, manual adjustments (reason required).
Every change → `platform_audit_log` (existing, hash-chained) + versioned config row.

### 4.8 Security (spec §11)
Server-side authorization only (no client-trusted amounts) · usage taken only from provider responses, never the
model's text · signed webhooks + replay window + idempotent event store · integer credits & `numeric` money · DB-level
immutability on ledger, cost and audit tables · financial tables **without cascading FKs** (D8) and excluded from
retention purges · billing permissions: customer `owner` (and org `owner`/`admin`) for purchases/plan changes, others
read-only · daily reconciliation: ledger vs projections, execution costs vs `usage_records`, our metered cost vs provider
usage/cost APIs, payments vs gateway settlements → anomaly alerts (margin below floor, negative balance, orphaned holds,
unpriced model used, cost spike).

---

## 5. Database migration plan (additive only; next number 039)

| Migration | Tables / changes |
|---|---|
| 039_billing_config | `billing_settings` (versioned: credit_value_sar, target_margin, default_min_charge, consumption order), `fx_rates` (ccy, rate, effective_from, version), `billing_units` |
| 040_rate_cards | `provider_rate_cards` (provider, version, effective_from, status draft/published/retired, published_by), `provider_rate_card_items` (model pattern, unit, rate, currency, tier_min/max). Immutable after publish (trigger). Seeded from current `DEFAULT_PRICING` as **draft**, to be verified before publish. |
| 041_billing_accounts | `billing_accounts` (kind org/workspace/internal, customer_id, currency SAR, status, spending limits), `pricing_overrides` (account, fields, effective range, approved_by) |
| 042_credit_ledger | `credit_wallets`, `credit_lots`, `credit_ledger_entries` (append-only + hash chain), `credit_reservations` |
| 043_execution_costs | `executions` (kind task/skill/meeting/interactive, ref ids, account, status, hold, captured), `execution_costs` (per provider call: usage components, rate card version, fx version, cost ccy, cost SAR — immutable), `execution_financials` (final credits, price, override applied, audit JSON); `usage_records` + `execution_cost_id` column |
| 044_subscriptions | `billing_plans`, `plan_versions`, `subscriptions`, `subscription_cycles`, `topup_packages` |
| 045_payments | `payment_customers`, `payments`, `payment_events` (unique provider event id), `refunds`, `invoices` (+ VAT fields) |
| 046_revenue | `revenue_schedules`, `revenue_entries` (append-only) |
| 047_billing_lifecycle | change `data-lifecycle.ts` exclusions; RESTRICT/no-FK on financial tables; billing tables in export |

Rollback notes per migration, following the repo's existing convention.

---

## 6. Pull-request plan (each independent, each with tests)

| PR | Scope | Key tests |
|---|---|---|
| 1 | Metering fixes D3–D6: correct provider on embeddings, server-tool counts, reasoning/cache-TTL fields, request ids, non-lossy usage write | adapter usage parsing per provider; embed recorded as voyage |
| 2 | Rate cards + FX + pricing engine (pure functions + store), `estimateCostUsd` delegates to it | equation golden tests, CEIL edge cases, tiers, FX versioning, override never mutates cost, audit record content |
| 3 | Billing accounts, wallets, lots, ledger, posting service | grant/consume order, expiry at read time, immutability triggers, hash chain, **concurrent double-spend test** (N parallel reservations > balance) |
| 4 | Credit gateway in `callModel/embed/webSearch` + start points; reservation, guard, capture, settle, release, sweeper | insufficient → 402 and no provider call; pause/resume at checkpoint; idempotent settle; crash between capture and settle; background (schedule/trigger) rejected without credits |
| 5 | Spending limits: extend `budgets.ts` to credit units | limit enforcement, alerts |
| 6 | Plans, subscriptions, cycles, allocations, trials, upgrade/downgrade, cancellation, expiry job | cycle boundary expiry, proration, cancel at period end, trial end |
| 7 | Payment adapter + webhooks + top-ups + refunds + dunning → `customer_accounts` | signature rejection, replayed event idempotent, failed payment → past_due → suspended, refund reversal |
| 8 | Revenue recognition + financial reports + customer billing UI | recognition schedules, breakage, margin reports reconcile to ledger |
| 9 | Admin Billing section + reconciliation & anomaly alerts | every change audited, publish locks rate card, reconciliation detects tampering/mismatch |

Order: 1 → 2 → 3 → 4 are the critical path (Definition of Done items for cost, conversion, margin, blocking,
double-spend). 5–9 can partially parallelize after 3.

---

## 7. Risks

**Financial**
- Unverified provider prices in code (D1) → mis-priced credits. Rates must be verified against current provider price
  lists before the first rate card is published.
- Subscription/top-up discounts lower effective revenue per credit below SAR 0.01 → real margin < 65% even though the
  per-execution equation is "enforced". Package economics validation and margin reporting on *effective* revenue mitigate.
- FX: provider costs in USD; SAR peg is stable but must still be versioned per execution.
- Under-reservation on long tasks → mitigated by per-call guard + pause at checkpoint.
- Breakage/deferred revenue mis-stated without an approved accounting policy.
- Cache hits, failed attempts, refusals: cost/charge policy undecided (D6, D7).
- Platform-paid calls (skill factory, model eval) must be metered as internal cost, never charged to customers.

**Security / integrity**
- Double-spend under parallel steps (maxParallelSteps) + concurrent tasks + schedules → row locking + tests.
- Lossy usage writes (D5) and cascading deletes (D8) → fixed before money flows.
- Webhook spoofing/replay → signature + idempotent event store.
- Single admin credential for all financial powers (D10).
- Trigger webhooks are callable by anyone with the URL → they can spend the customer's credits; per-trigger spending
  caps recommended.

**Technical**
- Pool of 5 connections + 30 s statement timeout: keep wallet transactions short; lock ordering.
- Extra queries per model call (D12): one combined gateway query; cache rate cards in-process with version check.
- Daily cron: correctness must not rely on it (read-time expiry, lazy sweeper on authorization).

**Compliance (outside spec, but required in KSA)**
- 15% VAT on sales; prices shown ex/inc VAT decision.
- ZATCA e-invoicing (FATOORA) for tax invoices — likely needs an e-invoicing provider integration.
- Record-retention periods for financial records.

---

## 8. Decisions needed before coding

1. **Payment gateway** (must support mada + cards in KSA): e.g. Moyasar, HyperPay, Tap, Checkout.com.
2. **Accounting treatment**: deferred revenue on purchased credits, breakage method, how subscription fee splits
   between platform access and included credits.
3. **Annual plans**: credits allocated monthly (recommended) or upfront.
4. **Wallet consumption order** (proposed in 4.4) and per-wallet expiry defaults (purchased: e.g. 12 months?).
5. **Charge policy** for cache hits, failed calls, refusals, and the default minimum execution charge.
6. **Infrastructure allocation** method (fixed SAR per execution, % of provider cost, or per unit).
7. **Admin roles**: reintroduce named operators with roles (owner / finance / support) in the admin panel, or keep the
   single owner and add dual-control thresholds for adjustments/refunds.
8. **VAT and ZATCA** e-invoicing scope for this project.
9. **Who pays**: organization-level wallet shared by all its workspaces (recommended, matches `customer_accounts`),
   with optional per-workspace sub-limits.
10. **Reservation policy** defaults (4.3).

---

*Evidence basis: static review of the repository; tests were not run in this session (no test database available).*
