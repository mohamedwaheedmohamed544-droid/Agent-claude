# Credit reservation & settlement — design for review

**Status:** Proposed. Not implemented. No code in this repository implements any part of this
document; it is submitted for owner review per the "NEXUS AI — FINAL TARGETED REMEDIATION"
directive, which asked for "a minimal credit reservation and settlement design" to be presented
"before implementing structural billing changes."

## 1. Why the already-shipped P0 fix does not close this gap

The previous remediation round added `flushAbandonedAttemptCharge()` (`src/lib/orchestrator/engine.ts`):
when a step fails for a reason other than a "quality" failure, it flushes any `attemptPriceSar` that was
computed but never charged, because `runAgentStep()`'s catch block only charged on success or a
quality failure. That is a real bug and the fix is correct for what it covers — a charge that was
**computed but never attempted**.

The independent review's evidence shows a different failure mode:

* The 904-credit shortfall **was already recorded in the platform billing audit** — i.e. the system
  did attempt to charge it.
* `chargeAttempt()` (`src/lib/billing/wallets.ts`) is the function that produced that record. Read
  closely, it is not a bug in isolation — it is designed to never discard already-incurred provider
  spend: if the account's spendable balance can't cover the full amount, it charges whatever is
  available (down to zero) and writes a `billing.charge.shortfall` platform-audit entry for the gap.
  That is exactly a "Requested: 904. Charged: 0. Shortfall: 904" record.
* The new `tests/billing-shortfall.test.ts` tests use a workspace funded well above the attempt's
  cost, so they only exercise `flushAbandonedAttemptCharge()`'s own bug (an unattempted charge),
  never `chargeAttempt()`'s clamp-and-record-shortfall path (an attempted charge against an
  insufficient balance). They do not, and were never going to, reproduce the original incident.

So the two fixes address two different bugs that happen to produce the same symptom ("credits
requested but not collected"):

| | Charge attempted? | Balance at charge time | Current behavior | Covered by |
|---|---|---|---|---|
| Bug A (shipped fix) | No — never called | irrelevant | silently lost forever | `flushAbandonedAttemptCharge` |
| Bug B (this design) | Yes | Insufficient | clamped to available, shortfall recorded, **execution already happened** | not yet fixed |

Bug B is the real root cause of the 904-credit incident: the execution that incurred the cost was
allowed to run and consume real provider spend **before** anything checked whether the wallet could
actually cover it. `enforceCredits()` (the current pre-flight check) only asks "is the balance above
zero", not "can the balance cover what this specific call is about to cost" — and it is a point-in-time
check with nothing holding the balance between the check and the eventual charge, so concurrent
spenders can each pass it against the same money.

## 2. Proposed shape: reserve before executing, settle after

A thin **authorize → capture** layer in front of the existing, unchanged ledger — the same shape a
card processor uses for a pre-authorization and its later capture:

1. **Reserve.** Before a billable call runs, atomically prove the account can cover a computed
   worst-case cost for that one call, and record a hold for that amount. If it can't, refuse — the
   call never happens.
2. **Settle.** After the call finishes (success or failure), charge the *actual* incurred cost against
   the lots exactly as today, and release the difference between the hold and the actual charge.
3. **Reconcile.** A backstop sweep resolves any reservation left dangling by a crash, so nothing is
   held forever and nothing escapes being either charged or released.

The existing `credit_lots` / `credit_ledger_entries` tables and their hash-chained append-only
semantics are **not changed**: a ledger entry still only ever represents a real, final, settled charge,
exactly as it does today. The reservation is bookkeeping for *not yet settled* liability, held in a new
table, subtracted from what `enforceCredits` and the UI call "available."

### 2.1 New table (additive; one migration, no destructive change)

```sql
CREATE TABLE credit_reservations (
  id               uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  account_id       uuid NOT NULL REFERENCES billing_accounts(id),
  workspace_id     uuid NOT NULL,                 -- attribution; not a FK (organizations share an account)
  task_id          uuid,
  step_id          uuid,
  attempt_id       text,
  ref_type         text NOT NULL,                 -- 'agent_step_attempt' | 'web_search' | 'embedding' | ...
  estimated_credits bigint NOT NULL CHECK (estimated_credits >= 0),
  settled_credits  bigint,                        -- null until settled
  status           text NOT NULL DEFAULT 'active' CHECK (status IN ('active','settled','released','expired')),
  idempotency_key  text NOT NULL UNIQUE,
  created_at       timestamptz NOT NULL DEFAULT now(),
  expires_at       timestamptz NOT NULL,           -- hard backstop; see §2.4
  resolved_at      timestamptz
);
CREATE INDEX credit_reservations_active_idx ON credit_reservations(account_id) WHERE status = 'active';
CREATE INDEX credit_reservations_expiry_idx ON credit_reservations(expires_at) WHERE status = 'active';
```

`idempotency_key` is the same granularity already used elsewhere in this codebase
(`` `${stepId}:${attemptId}` `` for an agent step attempt, a content hash for embeddings, the
provider's own request id for web search) — reusing, not inventing, an identity scheme.

### 2.2 Reserve (atomic authorization; answers "concurrent agent spending" and "insufficient balance before execution")

```ts
async function reserveForAttempt(p: {
  accountId: string; estimatedCredits: number; refType: string; idempotencyKey: string;
  usage: UsageAttribution; expiresInMs: number;
}): Promise<{ reservationId: string } | { insufficientBy: number }> {
  return transaction(async (c) => {
    await lockAccount(c, p.accountId);           // same row lock chargeAttempt already uses — serializes
                                                   // concurrent reservations exactly like concurrent charges today
    const existing = await queryOne(`SELECT id, status FROM credit_reservations WHERE idempotency_key=$1`, [p.idempotencyKey], c);
    if (existing) return { reservationId: existing.id };   // idempotent retry (see §2.4)
    const spendable = await spendableTotal(c, p.accountId);
    const held = await activeReservationsTotal(c, p.accountId);
    const available = spendable - held;
    if (available < p.estimatedCredits) return { insufficientBy: p.estimatedCredits - available };
    const row = await queryOne(
      `INSERT INTO credit_reservations(account_id, workspace_id, task_id, step_id, attempt_id, ref_type,
          estimated_credits, idempotency_key, expires_at)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8, now() + ($9 || ' milliseconds')::interval) RETURNING id`,
      [p.accountId, p.usage.workspaceId, p.usage.taskId, p.usage.stepId, p.usage.attemptId, p.refType,
       p.estimatedCredits, p.idempotencyKey, p.expiresInMs], c);
    return { reservationId: row!.id };
  });
}
```

Because this runs inside the same `lockAccount`-first transaction pattern `chargeAttempt`/`debitInTx`
already use, two concurrent attempts against the same account are serialized by Postgres's row lock —
the second one's `spendableTotal - activeReservationsTotal` computation genuinely sees the first one's
hold. This is the direct fix for "904 requested, 0 charged": nothing runs without first proving the
wallet can cover it, and "proving" is a real atomic check against a real lock, not a racy read.

`enforceCredits()` is kept as-is and called first, as a cheap short-circuit (balance ≤ 0 refuses
immediately without even computing an estimate); `reserveForAttempt` becomes the real gate.

### 2.3 Sizing the hold: "per-provider output limits"

The estimate must be a genuine upper bound, not a guess, or the whole mechanism either under-protects
(estimate too low, same bug recurs) or over-refuses (estimate too high, workspaces get blocked that
could actually afford the call). Each provider call already carries a hard `maxTokens` cap
(`callModel()` passes `req.maxTokens ?? 32_000`; `webSearch()`/`embed()` have their own fixed ceilings).
The estimate is:

```
estimate = creditsFor(priceForTokens(model, inputTokensEstimate, maxOutputTokens), billingSettings)
```

where `inputTokensEstimate` is the request's actual prompt size (known before the call — the messages
are already built) and `maxOutputTokens` is the request's own configured cap. This is a true ceiling:
the provider is contractually unable to bill more output than `maxOutputTokens`, and the input is
exactly what is about to be sent, so `estimate >= actual` always holds except for genuinely
provider-side pricing anomalies (cache-write multipliers, etc.), which is exactly the gap the shortfall
audit in §2.5 exists to catch rather than silently absorb.

### 2.4 Settle (answers "actual-cost settlement and unused-credit release", "crash recovery and idempotency")

```ts
async function settleReservation(p: { reservationId: string; actualCredits: number; refId: string }): Promise<{ charged: number; shortfall: number }> {
  return transaction(async (c) => {
    const r = await queryOne(`SELECT * FROM credit_reservations WHERE id=$1 FOR UPDATE`, [p.reservationId], c);
    if (!r || r.status !== 'active') return { charged: 0, shortfall: 0 };   // already settled/released/expired: idempotent no-op
    const { charged, shortfall } = await chargeAttempt({ accountId: r.account_id, amount: p.actualCredits, refType: r.ref_type, refId: p.refId,
      idempotencyKey: `settle:${r.idempotency_key}`, usage: { workspaceId: r.workspace_id, taskId: r.task_id, stepId: r.step_id } });
    await query(`UPDATE credit_reservations SET status='settled', settled_credits=$2, resolved_at=now() WHERE id=$1`, [p.reservationId, p.actualCredits], c);
    return { charged, shortfall };   // shortfall here should be ~0 in the overwhelming case, because the hold already proved
                                      // the balance could cover the estimate, and actual <= estimate by construction (§2.3)
  });
}
```

Because the account's balance was already proven, at reservation time, to cover the *ceiling* for this
call, and the actual charge is always `<= ceiling`, `chargeAttempt`'s own clamp branch should in
practice never fire again for a call that went through reservation — it remains in place purely as a
defensive backstop (e.g. a pricing-table change between reservation and settlement), and any shortfall
it does record now means "our worst-case estimate was wrong," a signal worth alerting on, not a
routine occurrence.

Releasing unused credit needs no separate step in this design: the reservation's `estimated_credits`
was never actually debited from the lots (§2.1 is pure bookkeeping, not a real transfer), so the moment
`status` flips away from `'active'`, `activeReservationsTotal` stops counting it and the difference is
simply, immediately available again — nothing to "give back."

**Idempotency** falls out of the unique `idempotency_key` (reserve) and `chargeAttempt`'s own existing
idempotency (settle): a retried reservation request finds the existing row and returns it; a retried
settlement finds `status != 'active'` and no-ops. A crash between reserve and settle leaves the
reservation `active` — handled by reconciliation (§2.5), never by a second, uncoordinated charge.

### 2.5 Reconciliation (answers "outstanding execution liabilities" and "settlement failures after terminal step status is persisted")

Two layers, cheapest first:

1. **Synchronous, in the existing failure path.** `flushAbandonedAttemptCharge()` (already shipped)
   is extended to also look up the step's reservation (by the same `stepId:attemptId` idempotency key)
   and call `settleReservation()` with the step's own recorded `attemptPriceSar`, immediately after
   writing the step's terminal status — the same place it already flushes the raw charge today. This
   covers the ordinary failure path with no new scheduled job.
2. **Backstop sweep, for a crash between "terminal status persisted" and "settlement run."** A
   scheduled task (reusing this codebase's existing scheduled-task infrastructure, the same category of
   job as the existing expiry/cleanup sweeps) periodically selects `credit_reservations` where
   `status='active'` and the referenced `task_steps.status` is already terminal (`completed`/`failed`),
   and settles each using that step's own final checkpoint-recorded cost (or, if the step/checkpoint
   itself is gone, releases the reservation outright by setting `status='released'`). This is the
   answer to "settlement failures after terminal step status is persisted": the step's own status
   write and the reservation's resolution are allowed to be two separate commits, and this sweep is
   what guarantees the second one eventually happens even if the process that should have run it died
   in between.
3. **Hard backstop: expiry.** `expires_at` (set generously past the step's own timeout at reservation
   time) bounds the platform's downside even if a step row itself is lost or a sweep is disabled: an
   `active` reservation past its `expires_at` is excluded from `activeReservationsTotal` from that
   moment on (the query in §2.2 adds `AND (status != 'active' OR expires_at > now())`), and the sweep
   also flips it to `'released'` so no credits are forever double-counted as "held."

`SELECT sum(estimated_credits) FROM credit_reservations WHERE status='active' AND expires_at > now()`
is, directly, the "outstanding execution liabilities" figure the directive asks for — expose it
alongside `balancesOf()`'s existing `total` as a `held` field, so a wallet's true availability
(`total - held`) is visible wherever balance is shown today (billing dashboard, admin panel), not just
enforced internally.

## 3. What calls this

`reserveForAttempt`/`settleReservation` are called from the same three sites that currently call
`enforceCredits` + charge directly: `callModel()` and `webSearch()`/`embed()` in `src/lib/ai/llm.ts`,
and `chargeStepAttempt`/`flushAbandonedAttemptCharge` in `runner.ts`/`engine.ts`. None of their
existing signatures need to change shape — `enforceCredits` stays; a reservation is acquired right
after it and before the provider call, and settlement replaces the direct `chargeAttempt`/
`chargeForUsage` call at the end, using the reservation id instead of a bare account id. This is
additive at every call site: nothing about *what* gets computed (priceSar, credits, usage attribution)
changes, only *when* the balance is proven sufficient.

## 4. What this does not do

* It does not change commercial pricing, rate cards, or `creditsFor`'s rounding — untouched, per the
  directive's own constraint.
* It does not turn the per-task 500-credit threshold (`enforceTaskBudget`) into a reservation; that
  threshold is a separate, coarser guard (total spend across a task) and stays exactly as documented —
  a pre-call check against already-charged ledger entries, not a guaranteed ceiling. This design adds a
  *per-call* hold, which is what actually prevents a single call from running unfunded; it does not
  claim to make the task-level threshold a hard ceiling too, which would be a larger, separate change.
* It does not retroactively reconstruct what happened in the original 904-credit incident — there is no
  way to recover spend already clamped and audited as a shortfall under the old behavior. It only
  prevents the same incident shape from recurring.

## 5. Rollout

Additive migration (`NNN_credit_reservations.sql`), then land `reserveForAttempt`/`settleReservation`
in `wallets.ts` with their own unit tests (atomic reserve under concurrency, settle idempotency,
expiry/sweep), then wire the three call sites one at a time behind the existing test suite, each wiring
change verified against the full regression suite before the next. Not started; awaiting owner
sign-off on this design before any of it is implemented, per the directive.
