# Credit reservation & settlement — design for review (V2)

**Status:** Proposed. V2 — supersedes the V1 draft that previously occupied this file (reviewed at PR#42
commit `e552d7877f4de6a855dad7c885b792d08034a20d`). Still **not implemented**: no code in this repository
implements any part of this document. Submitted per the "NEXUS AI — CREDIT RESERVATION DESIGN V2" directive,
which accepted V1's reserve-before-execution *shape* in principle but found it underspecified against seven
named findings (CR-01–CR-07) before implementation can be authorized.

**Freeze acknowledged.** PR #41 (`4f4e1b870b372db3d99dc27fe8c8e4ceaa64fd5c`) and PR #42
(`e552d7877f4de6a855dad7c885b792d08034a20d`) are frozen at those revisions. This document changes no code on
either branch; it only revises the design of the not-yet-built reservation layer that would sit in front of
the unchanged `chargeAttempt`/ledger primitives both PRs already use. See §15 for the current regression
evidence, which is unchanged from the last integration report because no code moved this round.

## 0. What V1 got right, and what each finding changed

V1's core idea — authorize a worst-case hold before a billable call runs, settle to actual cost after, with a
backstop sweep for crashes — is kept. Seven things under it were not specified precisely enough to build on:

| V1 said | Finding | V2 answer |
|---|---|---|
| `settleReservation()` calls `chargeAttempt()`, which opens its *own* `transaction(...)` | CR-01 | One transaction boundary. `chargeAttempt`'s debit logic is split into an inlinable core; settlement runs it inside its *own* already-open transaction, never as a nested `transaction()` call. |
| "account-level... `available = spendable − held`" (a derived number, not a real hold) | CR-02 | Lot-level earmarking: a new `reserved` column on `credit_lots`, physically fenced off from expiry, admin deduction and subscription write-off — not just subtracted in one gate function. |
| idempotency keys reused from existing per-attempt/content-hash keys, but only to make the *charge* idempotent | CR-03 | The same durable, pre-dispatch keys now also gate *dispatch itself* (cache + in-flight join), closing the embedding double-dispatch gap named by the review. |
| statuses: `active` / `settled` / `released` / `expired` | CR-04 | Adds `dispatched` and `uncertain`. A reservation whose checkpoint is missing or unreadable is never auto-released — it is flagged, not resolved, until something affirmatively proves no cost was incurred. |
| estimate = `creditsFor(priceForTokens(model, promptTokens, maxOutputTokens))` | CR-05 | A per-provider bound table: input/output/reasoning tokens, cache writes, search fees, retry/fallback multiplicity, embedding batch count. Unknown/unpriced work is refused, never silently treated as free. |
| rate card / FX / settings versions: not addressed | CR-06 | Versions are read once and frozen on the reservation row at authorization time; settlement reuses those frozen versions, never "whatever is current now." |
| "does not turn `enforceTaskBudget` into a reservation... stays a separate, coarser guard" | CR-07 | The task-budget check moves inside `reserveForAttempt`'s own locked transaction and now counts outstanding reservations for the task, not only already-charged ledger entries. |

## 1. CR-01 — One transaction boundary, one lock order

### 1.1 The nesting bug in V1

`transaction()` (`src/lib/db.ts`) always calls `getPool().connect()` for a **new** connection and runs its own
`BEGIN`/`COMMIT`. It has no notion of "already inside a transaction." V1's `settleReservation()` wrapped its
own body in `transaction(c => { ...; await chargeAttempt({...}); ...})`, and `chargeAttempt()` itself opens a
*second*, independent `transaction(c2 => { await lockAccount(c2, ...); ... })`. Two consequences, both real:

* **Not atomic.** The outer transaction's `UPDATE credit_reservations SET status='settled'...` and the inner
  transaction's ledger debit are two separate commits. A crash between them leaves a reservation `active`
  with a ledger entry that already exists — recoverable only by the backstop sweep noticing the mismatch,
  which V1 never specified it would check for.
* **Lock-order risk.** Any future call site that locks the account *before* calling `settleReservation` (a
  very natural thing to want, e.g. "settle several attempts for one account in one request") would deadlock
  itself: connection A holds the `billing_accounts` row lock; connection B (opened by the nested
  `chargeAttempt`) tries to acquire the same row lock and blocks forever on a lock its own caller already
  holds, on a different connection, from the same logical operation.

### 1.2 Fix: split `chargeAttempt` into a lock-holding core and a lock-taking wrapper

```ts
// wallets.ts — unchanged public signature, now a thin wrapper:
export async function chargeAttempt(p: ChargeAttemptInput): Promise<{ charged: number; shortfall: number }> {
  return transaction(async (c) => { await lockAccount(c, p.accountId); return chargeAttemptInTx(c, p); });
}

// New: the actual debit logic, usable by a caller that already holds the account lock in `c`.
export async function chargeAttemptInTx(c: Queryable, p: ChargeAttemptInput): Promise<{ charged: number; shortfall: number }> {
  // exactly today's chargeAttempt body (idempotency check, clamp-and-debit, shortfall audit) — unchanged logic,
  // just no longer wrapped in its own transaction() or its own lockAccount() call.
}
```

`reserveForAttempt` and `settleReservation` both become **one** `transaction(...)` each: lock the account once,
do everything (reservation-row read/write, lot earmarking, and — for settlement — the inlined
`chargeAttemptInTx` debit) inside that one open connection, commit once. `chargeAttempt()` itself keeps its
current external callers (`chargeForUsage`, any code outside the reservation path) working unchanged.

### 1.3 One global lock order

Every function that touches more than one of `billing_accounts` / `credit_reservations` / `credit_lots` must
acquire them in this order, with no exception, including every function this document adds:

```
billing_accounts  (lockAccount, FOR UPDATE)
  → credit_reservations  (+ its credit_reservation_lots rows, §2.2)
    → credit_lots  (FOR UPDATE, as debitInTx already does)
```

This is not a new rule — every existing wallet function already locks `billing_accounts` first
(`chargeAttempt`, `consumeCredits`, `grantCredits`, `deductCredits`, `subscribe`, `changePlan`,
`cancelSubscription`, `setPaymentState`, `processRenewals` all call `lockAccount(c, accountId)` as their first
statement). The reservation functions simply extend the same, already-established order by one link. Because
every account-scoped operation takes the *same first lock*, reservation, settlement, expiry, admin deduction
and subscription write-off against one account can never run concurrently with each other — they are fully
serialized by Postgres, which is what makes §2's lot-earmarking invariant provable rather than merely likely.

## 2. CR-02 — Lot-level earmarking, not a derived account-level number

### 2.1 The decision

V1 proposed a number computed at reservation time (`spendableTotal − activeReservationsTotal`) and never
revisited that computation against anything that might shrink `spendableTotal` out from under an *existing*
hold — an admin deduction, a subscription cancellation's write-off, or the expiry cron, all of which currently
touch `credit_lots.remaining` directly and know nothing about `credit_reservations`. CR-02 asks this to be a
real invariant ("every operation... must respect outstanding reservations"), not something that happens to
hold only because nobody has raced it yet.

**V2 answer: lot-level earmarking.** A reservation does not just subtract from a number — it marks exactly
which lots, and how much of each, it is holding, via a new `reserved` amount on `credit_lots` itself. Every
place in the codebase that currently asks "how much of this lot can a *new* consumer take" is updated to read
`remaining − reserved`, not bare `remaining`. Once that's true everywhere, CR-02's four named operations
(admin deduction, subscription changes, expiration, concurrent executions) are correct **for free** — none of
them needs reservation-aware special-case code, because they already go through the one shared lot-selection
and lot-zeroing logic this change updates.

### 2.2 Schema

```sql
-- Migration 047a: lot-level earmark tracking.
ALTER TABLE credit_lots ADD COLUMN reserved bigint NOT NULL DEFAULT 0
  CHECK (reserved >= 0 AND reserved <= remaining);

CREATE TABLE credit_reservations (
  id                uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  account_id        uuid NOT NULL REFERENCES billing_accounts(id),
  workspace_id      uuid NOT NULL,                      -- attribution; not a FK (orgs share an account)
  task_id           uuid,
  step_id           uuid,
  attempt_id        text,
  execution_id      text NOT NULL,                      -- CR-03: the durable pre-dispatch identity (see §3)
  ref_type          text NOT NULL,                       -- 'agent_step_attempt' | 'web_search' | 'embedding' | ...
  estimated_credits bigint NOT NULL CHECK (estimated_credits >= 0),
  settled_credits   bigint,                              -- null until settled
  status            text NOT NULL DEFAULT 'reserved'
                      CHECK (status IN ('reserved','dispatched','settled','released','expired','uncertain')),
  -- CR-06: the exact versions this estimate (and later this settlement) priced against.
  rate_card_id      uuid, rate_card_version int, fx_version int, billing_settings_version int NOT NULL,
  idempotency_key   text NOT NULL UNIQUE,
  created_at        timestamptz NOT NULL DEFAULT now(),
  dispatched_at     timestamptz,                          -- CR-04: first provider call sent for this execution
  expires_at        timestamptz NOT NULL,                  -- hard backstop; see §4.3
  resolved_at       timestamptz
);
CREATE INDEX credit_reservations_open_idx ON credit_reservations(account_id) WHERE status IN ('reserved','dispatched','uncertain');
CREATE INDEX credit_reservations_expiry_idx ON credit_reservations(expires_at) WHERE status IN ('reserved','dispatched');
CREATE INDEX credit_reservations_task_idx ON credit_reservations(task_id) WHERE status IN ('reserved','dispatched','uncertain');

-- Which lots back a reservation's hold, and how much of each (mirrors the per-lot "parts" debitInTx already
-- returns and records in ledger metadata — same granularity, just held instead of spent).
CREATE TABLE credit_reservation_lots (
  reservation_id uuid NOT NULL REFERENCES credit_reservations(id),
  lot_id         uuid NOT NULL REFERENCES credit_lots(id),
  amount         bigint NOT NULL CHECK (amount > 0),
  PRIMARY KEY (reservation_id, lot_id)
);
```

`SPENDABLE` (`wallets.ts`) changes from `remaining > 0 AND (expires_at IS NULL OR expires_at > now())` to
`remaining - reserved > 0 AND (expires_at IS NULL OR expires_at > now())` everywhere it gates what a *new*
consumer may take (`debitInTx`'s lot selection, the new `reserveForAttempt`'s own lot selection). A separate,
unchanged `remaining > 0` keeps meaning "this lot still has money in it at all" for display/existence checks
(`listLots`, `balancesOf`'s raw total) — `balancesOf` additionally gains a `held` field
(`sum(reserved)` across spendable lots) so `total − held` is the true available-to-spend figure shown anywhere
balance is shown today (billing dashboard, admin panel), matching what V1 wanted to expose but now backed by a
real column instead of a derived cross-table sum.

### 2.3 Reserve (lot selection mirrors `debitInTx`, but earmarks instead of debits)

```ts
async function reserveForAttempt(p: ReserveInput): Promise<ReserveResult> {
  return transaction(async (c) => {
    await lockAccount(c, p.accountId);                               // §1.3 order: account first
    const existing = await queryOne(`SELECT id, status FROM credit_reservations WHERE idempotency_key=$1`, [p.idempotencyKey], c);
    if (existing) return { reservationId: existing.id, status: existing.status };   // idempotent retry
    // CR-07: this account's outstanding task liability counts toward the task budget inside the SAME lock —
    // see §7 for why this must happen here, not in enforceTaskBudget's separate, unlocked pre-check.
    await assertWithinTaskBudget(c, p);
    const lots = await query(
      `SELECT id, wallet_type, remaining, reserved FROM credit_lots
        WHERE account_id=$1 AND wallet_type = ANY($2::text[]) AND remaining - reserved > 0
              AND (expires_at IS NULL OR expires_at > now())
        ORDER BY array_position($2::text[], wallet_type), expires_at ASC NULLS LAST, created_at, id
        FOR UPDATE`, [p.accountId, consumptionOrder], c);               // same order debitInTx already uses
    const available = lots.reduce((s, l) => s + (Number(l.remaining) - Number(l.reserved)), 0);
    if (available < p.estimatedCredits) return { insufficientBy: p.estimatedCredits - available };
    const row = await queryOne(`INSERT INTO credit_reservations(...) VALUES (...) RETURNING id`, [...], c);
    let left = p.estimatedCredits;
    for (const l of lots) {
      if (left === 0) break;
      const take = Math.min(left, Number(l.remaining) - Number(l.reserved));
      await query(`UPDATE credit_lots SET reserved = reserved + $2 WHERE id=$1`, [l.id, take], c);
      await query(`INSERT INTO credit_reservation_lots(reservation_id, lot_id, amount) VALUES ($1,$2,$3)`, [row.id, l.id, take], c);
      left -= take;
    }
    return { reservationId: row.id, status: "reserved" };
  });
}
```

Note what did *not* change: no ledger entry is written here. The hash-chained, append-only
`credit_ledger_entries` table keeps meaning exactly what it means today — a real, final, settled consume —
because `reserved` lives only on `credit_lots`, a mutable bookkeeping column, never in the ledger. This was
V1's stated principle and nothing in CR-02 asks to change it; lot-level earmarking satisfies CR-02 without
touching it.

### 2.4 Settle (one transaction; release-then-charge against the now-unprotected lots)

```ts
async function settleReservation(p: { reservationId: string; actualCredits: number; refId: string }): Promise<SettleResult> {
  return transaction(async (c) => {
    const r = await queryOne(`SELECT cr.*, ba.id AS account_id FROM credit_reservations cr
                               JOIN billing_accounts ba ON ba.id = cr.account_id WHERE cr.id=$1 FOR UPDATE OF ba, cr`, [p.reservationId], c);
    // lockAccount is folded into this one FOR UPDATE OF ba — same row, same order (account, then reservation).
    if (!r || !["reserved", "dispatched"].includes(r.status)) return { charged: 0, shortfall: 0, noop: true }; // idempotent
    const held = await query(`SELECT lot_id, amount FROM credit_reservation_lots WHERE reservation_id=$1 FOR UPDATE`, [p.reservationId], c);
    for (const h of held) await query(`UPDATE credit_lots SET reserved = reserved - $2 WHERE id=$1`, [h.lot_id, h.amount], c);
    // The lots are now unearmarked; chargeAttemptInTx's normal consumption-order debit runs exactly as today,
    // against the SAME still-held account lock — no window where the money is neither held nor charged.
    const { charged, shortfall } = await chargeAttemptInTx(c, {
      accountId: r.account_id, amount: p.actualCredits, refType: r.ref_type, refId: p.refId,
      idempotencyKey: `settle:${r.idempotency_key}`, usage: { workspaceId: r.workspace_id, taskId: r.task_id },
    });
    await query(`UPDATE credit_reservations SET status='settled', settled_credits=$2, resolved_at=now() WHERE id=$1`, [p.reservationId, p.actualCredits], c);
    return { charged, shortfall };
  });
}
```

Because `p.actualCredits <= estimated_credits` by construction (§5's bound), and the lots that just released
`estimated_credits` worth of `reserved` are the same lots `chargeAttemptInTx` debits from in the same
transaction, the debit can only fail to fully cover `actualCredits` if something *other* than this reservation
also consumed from the account in between — impossible, because the account lock has been held continuously
since the top of this function and nothing else can touch these rows meanwhile. `chargeAttempt`'s clamp
branch stays in place purely as a defensive check against a logic error elsewhere (e.g. a pricing-table race
within the same settlement, see §6); it should never actually fire for a reservation-backed settlement, and if
it does, that is itself a signal worth alerting on, not routine.

Admin deduction and subscription write-off need **no reservation-aware code of their own** under this design:
`deductCredits` → `debitInTx` and `expireAccountLotsInTx` both already go through the lot-selection and
lot-zeroing logic this section updates (§2.5), so they automatically cannot touch a lot's earmarked share.

### 2.5 Expiry must zero down to `reserved`, never below it

```sql
-- expireAccountLotsInTx, today:          UPDATE credit_lots SET remaining = 0, expired_at = now() WHERE id=$1
-- expireAccountLotsInTx, V2:              UPDATE credit_lots SET remaining = reserved, expired_at = (CASE WHEN reserved = 0 THEN now() END) WHERE id=$1
```

A lot with an outstanding earmark expires down to exactly its held amount, not to zero, and is only marked
fully `expired_at` once nothing is held against it — the write-off amount recorded in the ledger's `expire`
entry is `old_remaining − reserved`, not the full `old_remaining`. The lot becomes unspendable to *new*
consumers immediately (`remaining − reserved` is now `0`), but the money a live reservation is counting on is
still physically present when that reservation settles, however long after the expiry sweep that happens —
this is the concrete fix for "credit expiration during execution" (acceptance scenario 5, §12). Once the
reservation resolves (settled or released), the ordinary `expireDueLots` cron picks up the now-fully-unheld,
already-expired-by-date lot on its next pass and finishes writing off whatever is left.

### 2.6 Subscription cancellation

`cancelSubscription`'s immediate-cancel write-off calls the same `expireAccountLotsInTx` with `onlyLots` —
already covered by §2.5's fix, no separate change needed. A scheduled (`atPeriodEnd`) cancellation or a
downgrade (`changePlan`) only stops *future* grants; neither touches an existing lot's `remaining`/`reserved`,
so neither interacts with open reservations at all.

## 3. CR-03 — Execution identity: durable, pre-dispatch, and distinct from a provider request id

### 3.1 Why a provider request id cannot be the identity

A provider request id is returned only once the provider has already accepted and is processing the call — by
definition unavailable at the moment the system must decide *whether to dispatch at all*. Any identity used to
gate dispatch (cache lookup, in-flight join, reservation idempotency) must exist **before** the network call,
built only from what is already known: the account, the logical unit of work, and (for content-addressable
work) the content itself.

This codebase already has exactly that, in two different shapes that this design reuses rather than replacing:

* **Agent step attempts** (`runner.ts`): `cp.attemptId` — a `randomUUID()` minted once per attempt and reused
  across every round and every retry of that same attempt (`task_step_attempt:{stepId}:{attemptId}` is already
  the idempotency key `chargeStepAttempt` charges against).
* **Content-addressed calls** (`llm.ts`): a SHA-256 of the exact request content — `embed()`'s `contentKey`
  (`workspaceId:purpose:inputType:texts`) and `webSearch()`'s `searchKey`/`searchPolicyHash`-qualified cache
  key (PR#42's own fix). Both are computed before any network call.

**V2 answer:** these *are* the durable execution id for CR-03's purposes — `execution_id` on
`credit_reservations` is exactly one of these two strings, never a provider request id. A provider request id
is recorded only as observability metadata on the eventual usage record, after the fact, and never used to
decide anything.

### 3.2 Distinguishing a provider call, a step attempt, a retry, and a cache hit

* **Step attempt** = one `execution_id` (`attemptId`), spanning however many rounds/provider calls it takes.
  One reservation per attempt; its estimate (§5) must bound the *whole* attempt, not one round.
* **Provider call** = one network dispatch within an attempt. Zero or more per attempt (an attempt that fails
  before any model call never dispatches). Not separately reserved or settled — the attempt's own reservation
  already covers the worst case of every round it might take, which is why `maxTokens`/`MAX_ROUNDS` bound the
  estimate (§5) rather than per-call accounting.
* **Retry** = a provider call repeated for the *same* logical attempt after a transient failure
  (`callModel()`'s own candidate-fallback loop, or a step resumed after a crash with the same `attemptId`).
  Reuses the same `execution_id`/reservation — never mints a new one, which is exactly why `attemptId` is
  reset only when a *new* attempt genuinely starts (tier reselection after a quality failure), not on every
  retry.
* **Cache hit** = the request never reaches the provider at all (`cacheGet`, or — new in this design — an
  embedding cache, §3.3). No dispatch, so no reservation is needed; the (near-zero) cost of a cache read is
  charged, if at all, through the existing cache-governance path PR#42 already covers, unaffected by this
  document.

### 3.3 Closing the embedding gap the review named directly

`tests/claude-provider.test.ts`'s own existing test ("batches Voyage calls... and never charges a repeated
identical call twice") proves, in its own assertion, the exact problem: a second, content-identical `embed()`
call still dispatches to Voyage (`voyageCalls` is `2` again, not `0`) — Nexus pays Voyage a second time for
work it has already paid for once, even though the *customer* is correctly charged only once. Today `embed()`
has no persistent cache and no in-flight dedup at all (unlike `webSearch()`, which already has both via
`cacheGet`/`cachePut` and `dedupeInFlightSearch`).

**Fix (additive to `embed()`, no change to its public contract):**

1. Before dispatching, compute the same `contentKey` already computed today (just moved earlier, before the
   provider loop instead of only in the `finally` block).
2. Check a small persistent cache keyed by `contentKey` (reuse the `llm_cache` table PR#42's search cache
   already uses, with `kind='embedding'`) for a prior successful result; return it directly on a hit — no
   dispatch, no new reservation.
3. On a miss, join `dedupeInFlightSearch`'s existing in-flight map (already generic enough to key on any
   string, not only web-search keys) under `contentKey`, so two concurrent identical `embed()` calls for the
   same workspace/purpose/content share one Voyage dispatch rather than both paying for it.
4. Only a genuine miss reserves (§2.3) and dispatches.

This is the one place V2 asks for a small behavioral change beyond "design the reservation layer" — because
CR-03 explicitly asked to review this test, and the gap it exposes (Nexus absorbing a real, unbounded,
repeatable provider cost with no cache at all) is a cost leak the reservation mechanism alone does not fix:
reservation bounds what a *customer* can be shortchanged on, not what Nexus pays a provider for duplicate
work. It is called out here for the owner's review alongside the reservation design, not implemented yet,
consistent with "no implementation... without separate authorization."

## 4. CR-04 — Lifecycle, lease ownership, fencing, recovery

### 4.1 States and transitions

```
                reserveForAttempt
                      │
                      ▼
                 ┌─────────┐   first provider call sent    ┌────────────┐
                 │ reserved │ ─────────────────────────────▶ │ dispatched │
                 └────┬────┘                                 └─────┬──────┘
                      │ settleReservation (no dispatch occurred:   │ settleReservation
                      │ attempt failed before any call)            │ (normal path)
                      ▼                                            ▼
                 ┌──────────┐                                 ┌─────────┐
                 │ released │ ◀─── backstop sweep, step        │ settled │
                 └──────────┘      genuinely abandoned ──┐     └─────────┘
                      ▲                                   │
                      │ expires_at passed, status          │
                      │ was 'reserved' (never dispatched)   │
                 ┌─────────┐                               │
                 │ expired │                                │
                 └─────────┘                               │
                                                             │
                 dispatched, expires_at passed or           │
                 checkpoint missing/unreadable ─────────────▶ ┌────────────┐
                                                               │ uncertain  │ (terminal until a human resolves it)
                                                               └────────────┘
```

| From | To | Trigger | Who |
|---|---|---|---|
| `reserved` | `dispatched` | First provider call for this `execution_id` is about to be sent | the calling code (`callModel`/`webSearch`/`embed`), same transaction-adjacent write as today's checkpoint save |
| `reserved` | `released` | Settlement runs and finds `actualCredits = 0` (attempt never dispatched, e.g. failed a pre-call check) | `settleReservation` |
| `reserved` | `expired` | `expires_at` passed, status still `reserved` (never dispatched — safe: nothing was spent) | backstop sweep |
| `dispatched` | `settled` | Settlement runs with the step's actual recorded cost | `settleReservation` (synchronous flush path, §4.2) or backstop sweep (§4.3) |
| `dispatched` | `uncertain` | `expires_at` passed (or the step/checkpoint is gone) **while still `dispatched`**, and no settlement has run | backstop sweep — **never** auto-resolved to `released`, per CR-04's own instruction |
| `uncertain` | `settled` / `released` | A human (or a later successful settlement call that still matches the idempotency key) resolves it, using whatever evidence exists (provider billing dashboard, platform audit) | operator action, audited |

`reserved`/`dispatched` are the only states counted in `activeReservationsTotal`/`held` (§2.2) for *new*
reservations' availability math and for the task-budget check (§7) — intentionally including `uncertain`,
because an `uncertain` reservation might represent real spend; releasing it from the "held" total before a
human confirms otherwise would under-protect the account exactly the way the original incident over-exposed
it, just in the opposite direction.

### 4.2 Reconciliation, three layers (unchanged shape from V1, states updated)

1. **Synchronous, in the existing failure path.** `flushAbandonedAttemptCharge()` (`engine.ts`, already
   shipped on PR#42 as of `94aefc4`) already re-reads the step's live checkpoint and flushes
   `chargeStepAttempt` right before a step's terminal, non-recoverable failure is written. It is extended to
   also look up the open reservation by the same `task_step_attempt:{stepId}:{attemptId}` key and call
   `settleReservation` with whatever `attemptPriceSar` the checkpoint shows — same call site, same ordering,
   no new scheduled job for the ordinary failure path.
2. **Backstop sweep.** A scheduled task selects `credit_reservations` where `status IN ('reserved','dispatched')`
   and either (a) its `task_steps` row is already terminal (`completed`/`failed`) — settle normally using that
   step's final checkpoint-recorded cost, exactly as layer 1 would have; or (b) `expires_at` has passed.
   For (b): if `status = 'reserved'` (never dispatched), release outright — nothing was ever spent. If
   `status = 'dispatched'`, do **not** release or settle automatically — flip to `uncertain` and raise a
   platform-audit alert (`billing.reservation.uncertain`) naming the account, task/step, and estimated amount,
   for operator review. This is the direct answer to CR-04's "an expired or missing checkpoint must not
   automatically release potentially spent credits."
3. **Hard backstop: expiry.** Same role as V1 — bounds how long a `reserved`/`dispatched` row can keep money
   out of `activeReservationsTotal`'s "available" math even if the sweep itself is disabled, by being a time
   predicate the availability query itself can check (`AND expires_at > now()`) independent of the sweep ever
   running. It does **not** bound how long an `uncertain` row stays `uncertain` — that is a human decision,
   not a timer, precisely because resolving it automatically is the thing CR-04 forbids.

### 4.3 Lease ownership and fencing — reused, not reinvented

The runner already has a lease/fencing mechanism for exactly this class of problem:
`task_steps.lease_owner`, `StepLeaseLostError`, and `heartbeat`/`confirmLease` (`engine.ts`) ensure a step's
side effects (checkpoint writes, completion writes) only ever land while the runner that produced them still
holds the step. **A reservation never needs its own, separate lease** — it piggybacks on the step's existing
one: `reserveForAttempt` is called by the same runner that holds the step's lease, under the same
`stepId:attemptId` identity the lease-fenced checkpoint already uses, and `dispatched_at` is set by that same
runner right before its first provider call. If the lease is lost mid-attempt (another runner takes the step
over via `StepLeaseLostError`), the *reservation* is untouched — it is keyed by `stepId:attemptId`, not by
runner identity, so whichever runner (the original one resuming, or a new one that took the lease over) next
reaches a terminal outcome for that same attempt settles the same reservation, idempotently, by the same key.
This is why CR-04's "lease ownership" and "fencing" need no new mechanism: the existing step lease already
fences who may write the checkpoint that reservation settlement reads, and the reservation's own idempotency
key already makes a second, redundant settlement attempt (from a confused former lease-holder) a safe no-op.

### 4.4 Recovery after provider success followed by a process crash

There are two distinct crash windows, and they get different, honestly-stated treatment:

* **Crash after a provider call returns, before that round's cost is folded into `cp.attemptPriceSar` and
  `saveCheckpoint` commits it.** This is a pre-existing gap in the checkpoint mechanism itself, not something
  reservations introduce or can close: the cost genuinely happened and was genuinely paid to the provider, but
  Nexus's own record of it (the checkpoint) never durably captured it, so there is nothing for *any*
  reconciliation layer to find — not even an "uncertain" marker, because the system has no record that this
  specific round occurred at all. On resume, the step continues from the last *successfully saved* checkpoint,
  which does not include this round's cost; it is never charged to the customer. This is a cost absorbed by
  Nexus, in the safe direction (under-billing, not over-billing), and strictly smaller in scope than before
  this design (bounded to "the one round whose result landed in between two checkpoint saves," not the
  previously-unbounded "the account's balance couldn't cover any part of this attempt"). Closing it fully
  would mean checkpointing synchronously after every single provider response before doing anything else with
  it, which is a larger change to the step-execution loop than this document's remit; it is named here as a
  known, bounded, documented residual, not silently left out.
* **Crash after the attempt's reservation is `dispatched`, before settlement runs, and the step/checkpoint
  itself is later found to be unreadable or gone (e.g. a task deleted mid-flight).** This is the case §4.2's
  backstop sweep routes to `uncertain` rather than releasing — the money stays "held" and an operator is
  alerted, rather than the system guessing in either direction.

## 5. CR-05 — Cost authorization bounds, per provider, never silently free

V1's estimate (`creditsFor(priceForTokens(model, promptTokens, maxOutputTokens))`) only bounded a single
chat-completion call's input/output tokens. The estimate function is generalized to a per-`ref_type`,
per-provider bound, each component a genuine, contractually-true ceiling known before dispatch:

| Component | Bound used | Why it's a true ceiling |
|---|---|---|
| Input tokens | The request's actual, already-built prompt size | Known exactly before the call — the messages are already constructed. |
| Output tokens | `req.maxTokens ?? 32_000` (the request's own hard cap, `llm.ts`) | The provider is contractually unable to bill more output tokens than the cap it was given. |
| Reasoning/thinking tokens | Counted as output tokens against the same `maxTokens` cap | Anthropic bills thinking output at the same output rate and under the same token budget; no separate line is needed because the cap already bounds the combined total. |
| Cache writes | `inputTokens × cacheWritePerMtok` (the more expensive of the 5-minute/1-hour rate, from the rate card frozen at authorization — §6) | A cache write is, at most, the whole prompt; pricing the whole prompt at the higher cache-write rate is a strict over-estimate of the true (usually much smaller) incremental write. |
| Server-side search fees | `perSearch × (1 + maxExtraSearchesAllowed)` for a chat call that permits the search tool; `perSearch` flat for `webSearch()`'s own direct call | Bounds the worst case of however many searches one call's tool-use loop could trigger before `MAX_ROUNDS`/the provider's own per-call search cap stops it. |
| Provider retries / fallback | The estimate is **not** multiplied by the number of candidates `route()` might try. Each retried/fallback dispatch within one attempt reuses the *same* reservation (§3.2) and is bounded by the *same* worst-case single-call estimate, because a retry/fallback sends an equivalent request, not an additional one on top. | A retry replaces a failed call; it does not add to the bill for the one that failed (providers do not charge for calls that errored before producing billable output), so the per-attempt ceiling does not need to be multiplied by candidate count. |
| Embedding batches | `Σ` over all batches of `texts.length × inputPerMtok`-equivalent, i.e. the whole call's text, not per-128-item batch | Matches the existing "charged once for the whole call" rounding contract (§3.3, `embed()`'s own doc comment) — the reservation covers the *execution*, exactly like the charge it stands in for. |

**Unpriced work is refused, not silently free.** If `cardInForce`/`pickItem` finds no published rate-card item
for the model about to be called, `reserveForAttempt` refuses with a distinct error
(`insufficient_pricing_data`, not `insufficient_credits`) rather than treating the call as free — mirroring
`publishCard`'s own existing refusal to publish a card with an unpriced model, extended to the call path. This
closes the one way V1's estimate formula could silently under-protect: a model actually dispatched with no
rate card in force for it (today, `priceCall`/`quote` already handle this by returning `status: 'unpriced'`
and charging nothing after the fact — the gap CR-05 is pointing at is that *today* nothing stops the call from
happening at all in that case; after this change, it cannot even be reserved).

## 6. CR-06 — Pricing consistency: freeze versions at authorization, reuse at settlement

`reserveForAttempt` reads `cardInForce(provider, now())`, `currentFx()`, and `getBillingSettings()` exactly
once, at authorization time, and writes their `id`/`version` onto the reservation row (§2.2's
`rate_card_id`/`rate_card_version`/`fx_version`/`billing_settings_version` columns) — the same three version
numbers `priceCall`/`quote` already stamp onto every priced call today, just captured earlier and held
immutably on the hold itself rather than only on the eventual usage record.

**Settlement uses the frozen versions, not whatever is current by then.** `settleReservation`'s actual-cost
computation re-derives `priceSar` from the recorded usage using the rate card/FX/settings versions stored on
the reservation, never `currentFx()`/`getBillingSettings()`'s live values. This is the direct answer to "a
pricing change during execution" (acceptance scenario 8, §12): a rate card published or an FX rate changed
between reservation and settlement changes what the *next* reservation's estimate looks like, never what an
*already-reserved* attempt is charged. The owner's target margin and the credit-value/rounding contract
(`creditsFor`, `targetPriceSar`) are untouched — this section only pins *which version* of those untouched
functions' inputs apply to one already-authorized execution, exactly as the existing audited,
append-only-settings-history model (`billing_settings`'s own version column, `fx_rates`' own version column,
`rate_cards`' own `published`/`effective_from`) already intends for every other priced call.

## 7. CR-07 — Task budget shares reservations, and is checked inside the account lock

`enforceTaskBudget`'s own doc comment already names its gap precisely: *"Making this atomic would need a
reservation/lock around charging, which is a larger change deliberately left out of this PR."* This design is
that larger change, scoped to exactly the task-level threshold CR-07 names (the general workspace/department/
agent daily/monthly budgets in `enforceBudgets` have the identical, pre-existing concurrent-overshoot
characteristic and are **not** touched here — CR-07 names the task threshold specifically, and widening the
fix to the other budgets would be exactly the kind of unrelated expansion the directive asks not to do).

**Fix:** `assertWithinTaskBudget(c, p)` (called from inside `reserveForAttempt`'s already-open,
account-locked transaction — see the pseudocode in §2.3) sums two things, not one:

```sql
SELECT
  (SELECT -COALESCE(sum(amount),0)::bigint FROM credit_ledger_entries
    WHERE entry_type='consume' AND metadata->>'workspaceId'=$1 AND metadata->>'taskId'=$2) AS charged,
  (SELECT COALESCE(sum(estimated_credits),0)::bigint FROM credit_reservations
    WHERE task_id=$2 AND status IN ('reserved','dispatched','uncertain')) AS reserved
```

`used = charged + reserved`; refused the same way `enforceTaskBudget` refuses today (`402
task_budget_exceeded`) if `used + thisEstimate > limit`. Because this now runs *inside* the account lock that
every reservation already takes, and `credit_reservations.task_id` already exists (§2.2), this needs no new
table and no change to `enforceTaskBudget`'s existing call sites outside the reservation path — only the
reservation path itself gains the stricter, lock-serialized check; a call that for some reason bypasses
reservation entirely keeps today's weaker, unlocked `enforceTaskBudget` as a fallback, so nothing regresses
for a path this phase of the rollout (§14) hasn't wired yet.

**How parallel agents share the remaining task budget:** first-come-first-served under the account lock, with
no starvation beyond ordinary lock queuing. Two steps of the same task, reserving concurrently, are serialized
by the same `lockAccount` call both already make; whichever reaches the lock first sees the task's
then-current `charged + reserved` and, if it fits, immediately adds its own `estimated_credits` to that total
(by inserting its reservation row) before releasing the lock — so the second concurrent reserver, now blocked
until the first commits, sees the *updated* total and is correctly refused if the two together would exceed
the limit. This is exactly the same fairness/correctness model the account-level credit check already has for
concurrent spenders (the whole point of CR-07, generalized from "this account's balance" to "this task's
budget").

## 8. What calls this (updated from V1)

Unchanged from V1: `callModel()` and `webSearch()`/`embed()` in `llm.ts`, and `chargeStepAttempt`/
`flushAbandonedAttemptCharge` in `runner.ts`/`engine.ts`, call `reserveForAttempt` right after their existing
`enforceCredits`/`enforceBudgets` checks and before the provider call, and call `settleReservation` where they
call `chargeAttempt`/`chargeForUsage` today, passing the reservation id instead of a bare account id. New in
V2: `embed()` additionally checks the persistent embedding cache and joins the in-flight map (§3.3) *before*
deciding whether a reservation is even needed; `reserveForAttempt` itself now also enforces the task budget
(§7), so `enforceTaskBudget`'s own separate pre-call invocation becomes redundant (but harmless, and left in
place as a fallback — see §7) for any call site that has been wired to reservations.

## 9. What this still does not do

* No commercial pricing, rate-card, or `creditsFor` rounding change — untouched, per the directive's own
  constraint, in both V1 and V2.
* No change to the general workspace/department/agent daily/monthly budgets (`enforceBudgets`) — only the
  per-task threshold CR-07 named.
* No retroactive reconstruction of the original 904-credit or 105-credit incidents — there is no way to
  recover spend already clamped and audited as a shortfall under the old behavior (both are now reproducible
  and preventable going forward — see §12 scenarios 1–2 — not undone).
* No fix for the "crash strictly between provider success and checkpoint save" window (§4.4, first bullet) —
  named and bounded, not closed, because closing it is a change to the step-execution loop's checkpointing
  granularity, outside this document's remit.
* No Redis, no new paid infrastructure, no new microservice — the backstop sweep reuses this codebase's
  existing scheduled-task infrastructure (the same category of job as the existing expiry/cleanup sweeps); the
  in-flight dedup for `embed()` reuses the existing in-process map `dedupeInFlightSearch` already uses for
  `webSearch()`.

## 10. Invariants

1. For every `credit_lots` row, at every instant: `0 <= reserved <= remaining`.
2. For every account, at every instant: `spendableTotal(account) >= sum(reserved across that account's spendable lots)`.
   (Follows from 1, summed.)
3. A `credit_ledger_entries` row is written only for real, final, settled consumption — never for a reservation
   taken or released. (Unchanged from V1/today.)
4. `billing_accounts` is locked before `credit_reservations`/`credit_reservation_lots`, which are locked before
   `credit_lots`, in every function that touches more than one — no exceptions (§1.3).
5. A reservation's `idempotency_key` is unique and derived only from information available before dispatch
   (§3.1) — never from a provider request id.
6. `actualCredits <= estimated_credits` for every settlement that follows a bound computed per §5, except a
   logic error elsewhere in pricing (defensive case only, never expected in normal operation).
7. A reservation in `uncertain` is never automatically moved to `released` or `settled` by a scheduled process
   (§4.2) — only by an explicit, audited operator action, or by a later idempotent settlement call that
   independently proves the actual cost.
8. Settlement re-prices using the rate card / FX / settings versions frozen on the reservation at
   authorization time, never versions current as of settlement (§6).
9. `enforceTaskBudget`'s notion of "used" for a reservation-backed call includes both charged ledger entries
   and outstanding (`reserved`/`dispatched`/`uncertain`) reservations for that task (§7).

## 11. Migration and rollback plan

**Migration 047** (one file, fully additive, no destructive statement):
`ALTER TABLE credit_lots ADD COLUMN reserved ...` (default `0`, so every existing row is immediately valid and
every existing query that never mentions `reserved` is unaffected), `CREATE TABLE credit_reservations`,
`CREATE TABLE credit_reservation_lots`, plus the three indexes in §2.2. No existing table is altered in a way
that changes its existing columns' meaning; no existing row is rewritten beyond the single new
default-`0` column.

**Rollback:** `DROP TABLE credit_reservation_lots; DROP TABLE credit_reservations; ALTER TABLE credit_lots DROP COLUMN reserved;`
is safe at any point *before* any call site is wired to call `reserveForAttempt`/`settleReservation` (phase 1
of §14) — nothing yet depends on the new objects. Once a call site is wired (phase 2+), rollback instead means
reverting that call site's code to call `enforceCredits`/`chargeAttempt` directly (as it does today) before
reverting the migration, so no in-flight reservation is ever stranded by a schema rollback out from under live
traffic. The migration itself is never rolled back while any row in `credit_reservations` has
`status IN ('reserved','dispatched','uncertain')` — the same discipline this codebase already applies to any
additive table with live foreign-key referents.

## 12. Test specification — the ten acceptance scenarios

| # | Scenario | Test approach | Pass condition |
|---|---|---|---|
| 1 | Original 904-credit agent shortfall | Fund a workspace with fewer credits than one step attempt's true cost; run the step to completion for real (not mocked-cheap). | `reserveForAttempt` refuses *before* the provider is ever called (`insufficient_credits`-shaped rejection naming the gap); zero provider dispatch; zero shortfall ever recorded, because nothing ran unfunded. |
| 2 | Original 105-credit web-search shortfall | Same shape, for `webSearch()`'s own reservation path. | Same: refused pre-dispatch, no `billing.charge.shortfall` audit entry. |
| 3 | Concurrent calls against one shared account | N parallel `reserveForAttempt` calls, each estimate large enough that not all N can fit; assert via the route-handler-level pattern already used in `tests/platform-ai-policy.test.ts`. | Exactly `floor(balance / estimate)` succeed; the rest get a clean `insufficientBy` result; sum of `reserved` across granted ones never exceeds the account's spendable total; no two reservations' lot earmarks double-count the same credits (assert via `credit_reservation_lots` sums per lot `<= lot.remaining`). |
| 4 | Administrative deduction while credits are reserved | Reserve, then call `deductCredits` for an amount that would otherwise exceed `remaining − reserved`. | `deductCredits` is refused (`insufficient_credits`) for the portion that would eat into the hold; the reservation settles later at its originally-estimated ceiling without a shortfall. |
| 5 | Credit expiration during execution | Reserve against a lot with `expires_at` in the near future; advance time past it (test clock / direct `expires_at` backdating as other tests in this repo already do); run `expireDueLots`. | The lot's `remaining` drops to exactly `reserved` (not `0`); the open reservation still settles successfully afterward; only once settled does the lot finish expiring to `0` on the next sweep pass. |
| 6 | Duplicate dispatch and settlement | Call `reserveForAttempt` twice with the same `idempotencyKey` (simulating a retried request); call `settleReservation` twice for the same reservation (simulating a retried settlement, e.g. a flaky network response whose caller doesn't know if it landed). | Second `reserveForAttempt` returns the same `reservationId`, no second earmark. Second `settleReservation` is a no-op (`{ noop: true }`), no second ledger entry, no second `reserved` release. |
| 7 | Provider success followed by a crash | Reserve, mark `dispatched`, simulate a crash (kill the process / throw before settlement runs) with the step's checkpoint already durably showing the round's cost. | Backstop sweep (layer 2, §4.2) finds the terminal step and settles using the checkpoint's recorded cost — same result as the synchronous flush path would have given. A second variant where the checkpoint does *not* show the cost (crash before that round's own checkpoint save) is asserted separately to land in §4.4's documented residual, not silently miscounted as something reservations claim to fix. |
| 8 | Pricing change during execution | Reserve against rate-card version N; publish a new rate card (version N+1) or change the FX rate before settlement runs. | Settlement reprices using version N (the frozen versions on the reservation row), verified by asserting the settled amount matches a manual computation against version N's rates, not N+1's. |
| 9 | Partial provider failure and fallback | An attempt's first candidate fails mid-call (reusing the existing `tests/multi-provider.test.ts`/`tests/claude-provider.test.ts` fake-server fault-injection patterns); a same-provider fallback (or, for a non-sticky call, a cross-provider one) completes the attempt. | Exactly one reservation is opened and exactly one settlement happens for the whole attempt (not one per candidate tried); the estimate was sized correctly per §5's "retries are not multiplied" rule — settlement never reports a shortfall caused by under-sizing for the retried call. |
| 10 | Zero-balance and insufficient-balance rejection | (a) An account with `total = 0`; (b) an account with `total > 0` but less than one call's worst-case estimate. | Both refused by `reserveForAttempt` before dispatch, both report the correct `insufficientBy` gap, neither produces a provider call or a shortfall audit entry. |

Each test is written against a real, isolated test database (this repository's existing `vitest` + Postgres
harness — `TEST_DATABASE_URL`, one schema per run, never two `vitest run` invocations against the same test DB
concurrently, per this session's own established practice), not mocked at the database layer, so the lock
ordering and earmarking invariants in §10 are exercised against real Postgres row locks, not an in-memory
approximation of them.

## 13. Free-tier resource implications

The only "free tier" this codebase has today is the 7-day, 300-credit signup trial
(`TRIAL_CREDITS`/`TRIAL_DAYS`, promotional wallet, `grantSignupTrial`) — there is no separate unmetered mode.
Two consequences specific to a small, short-lived balance:

* **A single large-estimate reservation can hold a disproportionate share of a 300-credit balance.** Because
  §5's bounds are deliberately conservative (worst case, not expected case), a trial workspace's first call
  against a tier whose `maxTokens` is large could reserve a large fraction of its whole trial grant, briefly
  blocking a second, smaller call that would have fit once the first settles at its much smaller actual cost.
  This is a real UX cost of correctness (the same trade-off every authorize/capture system makes), worth
  surfacing to the owner rather than silently accepting: a trial-specific, lower `maxTokens`/tier ceiling (a
  product decision, not a billing one) would shrink the worst-case estimate and reduce this effect, but is out
  of scope for this document to decide on its own.
* **Reservation expiry must stay inside the trial's own 7-day horizon.** `expires_at` (set per-reservation,
  generously past that call's own step timeout — §2.2) must never be allowed to exceed the trial lot's own
  `expires_at`; `reserveForAttempt`'s estimate-sizing step should clamp a new reservation's `expires_at` to
  `min(defaultLease, backingLot.expires_at)` for a trial-funded reservation specifically, so a reservation
  against trial credits cannot outlive the trial lot it is holding — otherwise §2.5's "expire down to
  `reserved`, not to zero" rule would, correctly but surprisingly, keep a sliver of an already-ended trial's
  credits alive indefinitely waiting for a reservation that should have resolved days earlier. This is a small
  addition to §2.3's reservation logic, named here because it only matters for a balance this short-lived.

No change is proposed to the trial's size, length, or grant mechanism itself — both points above are about how
the reservation layer must behave *given* the existing 300-credit/7-day trial, not a proposal to change it.

## 14. Rollout (unchanged in shape from V1; not started)

1. Migration 047 (additive; §11).
2. `reserveForAttempt`/`settleReservation`/`assertWithinTaskBudget` land in `wallets.ts`, with their own unit
   tests (§12's ten scenarios, plus the lock-order and earmarking invariants of §10) — no call site wired yet.
3. `embed()`'s cache + in-flight dedup (§3.3) lands and is verified against the existing
   `tests/claude-provider.test.ts` test it fixes, independently of the reservation wiring.
4. Call sites wired one at a time (`embed()` first — smallest blast radius, already has the content-hash
   identity; then `webSearch()`; then `callModel()`/`chargeStepAttempt`), each verified against the full
   regression suite before the next.
5. The backstop sweep (§4.2 layer 2) and the `billing.reservation.uncertain` alert land last, once there are
   real reservations in flight for it to reconcile.

**Status: not started; awaiting owner sign-off on this revised design before any of it is implemented**, per
both the original and this directive's own instruction.

## 15. Exact combined revision and regression evidence

No code changed in this round — this document is a design revision only, per the directive's own instruction
("No implementation, migration, merge or Production deployment... until the revised design is reviewed").
The evidence already delivered for the frozen, verified revisions stands unchanged:

* PR #41 tip: `4f4e1b870b372db3d99dc27fe8c8e4ceaa64fd5c` (branch `claude/traffic-split-179682098410130`).
* PR #42 tip: `e552d7877f4de6a855dad7c885b792d08034a20d` (branch `claude/consumption-reduction-1796841952`,
  this document's own branch — this revision is a new commit on top of that tip, so PR #42's tip moves to
  this commit; its code is identical to `e552d78`).
* Local-only integration of the two (`integration-test-pr41-pr42-v2`, never pushed, merge commit `21098d5`,
  parents `4f4e1b870b372db3d99dc27fe8c8e4ceaa64fd5c` and `e552d7877f4de6a855dad7c885b792d08034a20d`): clean
  merge, zero conflicts; `tsc --noEmit` clean; `eslint` 0 errors (12 pre-existing, unrelated warnings); full
  `vitest` regression 736/736 passing across 73 files, 48 migrations applied, against one isolated,
  disposable database, run strictly sequentially (never two `vitest` invocations against the same test DB at
  once).

Once this V2 design is reviewed and implementation is separately authorized, the next integration report will
cover the actual `reserveForAttempt`/`settleReservation` code, migration 047, and the ten §12 scenarios as
real, executed tests with their own pass/fail evidence — none of that exists yet, and this document does not
claim otherwise.
