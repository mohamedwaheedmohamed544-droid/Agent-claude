# Credit reservation & settlement — design for review (V3)

**Status:** Proposed. V3 — supersedes the V2 draft previously in this file (reviewed at commit `b6929ca`).
Still **not implemented**: no code in this repository implements any part of this document, no migration has
run, nothing has merged. Submitted per the "NEXUS AI — CREDIT RESERVATION FINAL IMPLEMENTATION CONDITIONS"
directive, which conditionally accepted V2's architecture and asked for five mandatory corrections (CR-01V3
style, numbered 1–5 below) plus a phased implementation sequence — explicitly gated ("subject to explicit
owner authorization") and explicitly not yet authorized to push, migrate or deploy. This round's actual work
is: the five corrections, and phase 1 of the sequence (read-only preflight), both below. Phases 2–8 are
described but not started.

**Retained, unchanged from V2, per the directive's own list** — none of this is touched by the corrections
below: PostgreSQL-only (no Redis, no new microservice, no new paid infrastructure); lot-level earmarking
(`credit_lots.reserved`) over a derived account-level number; one transaction boundary per operation with the
`billing_accounts → credit_reservations → credit_lots` lock order; the existing append-only, hash-chained
credit ledger, untouched in shape; rate-card/FX/settings versions frozen at authorization and reused at
settlement; the task-budget check living inside the reservation's own locked transaction; the existing 65%
target margin, SAR 0.01 credit value, and `creditsFor` rounding rules; the 300-credit/7-day trial, unchanged
in size or mechanism; Vercel/Neon as the only infrastructure.

## 0. Phase 1 — read-only preflight (done this round)

**Migration numbering.** Checked every remote branch's `db/migrations/` tree
(`git ls-tree -r origin/<branch> --name-only`, all ~60 branches, no exceptions) for any file numbered 047 or
higher: **none exists anywhere in the repository right now.** `main`, both PR branches, and every
`personalization/*` (COP) branch top out at `046_voyage_embedding_pricing.sql`; the COP branches are
themselves still behind `main` (stopped at `044_shadow_pricing.sql`, missing `045`/`046`), which is a
pre-existing staleness this document did not create and cannot fix by itself — it means COP's own next
migration, whenever written, is also likely to claim a low-50s number from its own stale base, independent of
this work. **047 is free today**, but because several lines of development (COP included) can each mint a
"next" migration number from their own branch tip without a shared reservation mechanism, this is a
point-in-time result, not a guarantee: re-run this same check (`git ls-tree` across remotes) immediately
before actually writing migration 047, not only once at design time, and expect to renumber if something else
has landed 047+ by then.

**What this preflight does not cover** (deliberately, per "do not produce another broad architecture
redesign"): it is not a general audit of COP's own schema plans, and does not propose a cross-branch migration
coordination process. If the owner wants one, that is a separate, infrastructure-process decision, not a
billing-design one.

## 1. Mandatory correction 1 — reservation-backed settlement must not go through the ordinary (expiry-filtered) debit path

### 1.1 The bug

V2's `settleReservation` released a lot's earmark (`reserved -= amount`) and then called the ordinary debit
logic (`chargeAttemptInTx` → the same lot-selection `debitInTx` uses), which filters candidate lots by
`remaining − reserved > 0 AND (expires_at IS NULL OR expires_at > now())`. §2.5's own expiry fix means a lot
backing a live reservation can have `expires_at` already in the past by the time settlement runs (that is the
*point* of holding it past expiry). The moment settlement releases that lot's earmark, the very next line's
debit query excludes that exact lot (`expires_at > now()` is false) — the money is sitting right there in
`remaining`, but the ordinary debit path's eligibility filter, correctly built to stop *new* spending from an
expired lot, also stops *this* settlement from reaching it. The practical failure: settlement either picks a
different, unrelated lot (wrong lot attribution, violates "lot ownership") or finds nothing and records a
shortfall for money that was never actually unavailable — reproducing the original incident's symptom through
a different mechanism.

### 1.2 Fix: settle directly against the earmarked lots, by id, bypassing eligibility filters entirely

A reservation's settlement never asks "which lots are eligible right now" — it already knows exactly which
lots it earmarked (`credit_reservation_lots`, written at reservation time) and consumes from exactly those, in
the order they were earmarked (which was consumption order at that time), regardless of what has happened to
those lots' `expires_at` since:

```ts
async function settleFromReservedLots(c: Queryable, reservationId: string, actualCredits: number, meta: SettleMeta): Promise<DebitResult> {
  const held = await query<{ lot_id: string; wallet_type: WalletType; amount: string }>(
    `SELECT crl.lot_id, cl.wallet_type, crl.amount FROM credit_reservation_lots crl
       JOIN credit_lots cl ON cl.id = crl.lot_id WHERE crl.reservation_id=$1 ORDER BY crl.created_at FOR UPDATE OF cl`,
    [reservationId], c);
  let left = actualCredits;
  const parts: DebitResult["parts"] = [];
  for (const h of held) {
    const take = Math.min(left, Number(h.amount));                       // never more than THIS reservation's own earmark on this lot
    if (take > 0) {
      await query(`UPDATE credit_lots SET remaining = remaining - $2, reserved = reserved - $2 WHERE id=$1`, [h.lot_id, take], c);
      await appendEntry(c, { /* entryType: 'consume', amount: -take, lotId: h.lot_id, walletType: h.wallet_type, ... */ });
      parts.push({ lotId: h.lot_id, walletType: h.wallet_type, credits: take });
      left -= take;
    }
    const leftover = Number(h.amount) - take;                            // unused portion of this lot's earmark
    if (leftover > 0) await query(`UPDATE credit_lots SET reserved = reserved - $2 WHERE id=$1`, [h.lot_id, leftover], c); // released, not charged
  }
  // Defensive only (should not happen if estimate >= actual, §2 below): if actualCredits somehow exceeds the
  // total ever earmarked, fall back to the ordinary, eligibility-filtered debitInTx for the residual — the
  // same clamp-and-record-shortfall behavior chargeAttempt already has today, now provably rare rather than
  // the routine path it would have been under V2.
  if (left > 0) { /* ordinary debitInTx(c, { amount: left, ... }), shortfall recorded if even that can't cover it */ }
  return { operationId: randomUUID(), duplicate: false, parts, balanceAfter: await spendableTotal(c, accountId) };
}
```

Each lot's full earmark (`amount`) is always released from `reserved` by the end of this loop, whether charged
in full, in part, or not at all — a lot never leaves this function still partially earmarked for a reservation
that has just resolved. The ledger entries this writes are identical in shape to what `debitInTx` writes today
(same `appendEntry` call, same hash chain, same per-lot ledger rows `verifyLedger` already knows how to read)
— only the *lot selection* changed, from "ask what's eligible now" to "use what was already promised then."

### 1.3 The same fix applies to every ordinary debit, not only settlement

"Ensure every debit uses `remaining` minus `reserved`, not merely a modified eligibility predicate" is a
second, separate bug V2 left in place: `debitInTx`'s `WHERE` clause was updated (§2.2 of V2) to *exclude* a
lot with no spendable headroom (`remaining − reserved > 0`), but the amount it then *takes* from a lot that
passes that filter was left as `Math.min(left, Number(l.remaining))` — the bare `remaining`, not
`remaining − reserved`. A **partially** earmarked lot (e.g. `remaining=100, reserved=40`) still passes the
`WHERE` filter (`60 > 0`) and would incorrectly let an ordinary debit (an admin deduction, a direct
`consumeCredits` call, anything outside the reservation path) take up to the full `100`, eating into another
live reservation's earmarked `40`. Fixed by changing `debitInTx`'s take computation to
`Math.min(left, Number(l.remaining) - Number(l.reserved))` — the same fix `reserveForAttempt`'s own lot
selection already had in V2, now applied to the pre-existing ordinary debit path too, which is what actually
makes CR-02's "every operation... must respect outstanding reservations" true for admin deduction and direct
consumption, not just for expiry (which V2 already handled correctly in §2.5).

### 1.4 Atomicity and ordering, restated

`settleFromReservedLots` runs inside the one transaction `settleReservation` opens (per V2 §1's lock order,
unchanged): lock the account, lock the reservation row and its `credit_reservation_lots` rows, then this
function's per-lot updates and ledger appends, then the reservation's own status write — one commit, no
nested `transaction()` call, exactly as V2's CR-01 fix already established; this correction only replaces
*what* runs inside that transaction, not the transaction boundary itself.

## 2. Mandatory correction 2 — incremental per-dispatch authorization, not one upfront estimate

### 2.1 The bug

V2 sized one estimate per *attempt* from a single call's worst case (`maxTokens` cap, one prompt). An agent
step's attempt is not one call — it is up to `MAX_ROUNDS` (8) round-trip calls plus a final-answer call
(`agent_step_final`), each able to use the full `maxTokens` cap again, plus however many retry/fallback
candidates `callModel()` tries per round. A single-call estimate is not a worst-case bound on the *attempt*;
it is a worst-case bound on *one dispatch*, silently reused as if it bounded up to nine. Multiplying it by
`MAX_ROUNDS` upfront would "fix" this by making every reservation absurdly large (starving concurrent
legitimate work on the same account — directly in tension with §13's free-tier concern), which is exactly the
over-correction the directive's "do not produce another broad architecture redesign" and the preserved
margin/UX goals argue against.

### 2.2 Fix: authorize per dispatch, extend the same reservation, round once at the end

One reservation still exists per *attempt* (`execution_id` = `attemptId`, unchanged) — it is opened with
`estimated_credits = 0` the moment the attempt begins, and **grown** by one small, atomic extension
immediately before each individual provider dispatch within that attempt (each round's call, the
`agent_step_final` call, and — see §3 — each retry/fallback candidate the round-loop actually sends):

```ts
async function extendReservation(p: { reservationId: string; accountId: string; additionalEstimate: number }): Promise<{ ok: true } | { insufficientBy: number }> {
  return transaction(async (c) => {
    await lockAccount(c, p.accountId);
    const held = await query(`SELECT id, status FROM credit_reservations WHERE id=$1 FOR UPDATE`, [p.reservationId], c);
    // same lot-selection shape as reserveForAttempt's initial grant (§2.3, V2) — just called again, for a smaller amount, on an existing row.
    const grant = await earmarkLots(c, p.accountId, p.additionalEstimate);             // reuses the exact function reserveForAttempt already needed
    if ("insufficientBy" in grant) return grant;                                        // nothing earmarked; caller must not dispatch this call
    await query(`UPDATE credit_reservations SET estimated_credits = estimated_credits + $2 WHERE id=$1`, [p.reservationId, p.additionalEstimate], c);
    await query(`INSERT INTO credit_reservation_lots(reservation_id, lot_id, amount) SELECT $1, lot_id, amount FROM UNNEST(...) ...`, [...], c); // merge into existing earmark rows per lot, same lot may appear across multiple extensions
    return { ok: true };
  });
}
```

If an extension is refused (the account genuinely cannot cover one more dispatch's worst case), the caller
must **not** send that dispatch — for the round loop, this means stopping the tool-use loop early and moving
straight to a final-answer attempt (or, if even that cannot be authorized, failing the step with
`insufficient_credits`, the same outcome `enforceCredits`'s existing coarse check already produces today, just
reached earlier and more precisely). This is a real, new control-flow branch in `runner.ts`'s round loop (not
yet written — implementation is phase 6), named here so the design is explicit that "can't authorize the next
call" is a first-class outcome the loop must handle, not an edge case.

**Rounding still happens exactly once per attempt.** Each extension's `additionalEstimate` is sized generously
(per §5's — now per-dispatch — bound, itself already a ceiling), but the *actual* charge at settlement is
still computed from the attempt's true summed SAR cost across every dispatch (`cp.attemptPriceSar`'s existing
accumulation, unchanged) and rounded through `creditsFor` **once**, at `settleFromReservedLots` time — exactly
as today. The incremental *holds* are a sequence of conservative reservations against the wallet; the *bill*
remains one rounded number per attempt, never a sum of several separately-rounded per-call minimums. This is
the reconciliation of "authorize incrementally" with "round once," asked for explicitly.

### 2.3 What each increment must cover (replaces V2 §5's single-call table)

Per dispatch (not per attempt), before sending it:

| Component | Bound | Note |
|---|---|---|
| Input tokens (incl. reasoning-visible context) | the exact prompt about to be sent | known before dispatch |
| Output tokens, including reasoning/thinking output | `req.maxTokens ?? 32_000` | same contractual cap as V2 |
| Cache write | whole prompt at the higher (1h) cache-write rate | strict over-estimate, unchanged from V2 |
| Server-side search fee | `perSearch` once per dispatch that offers the search tool | a dispatch, not an attempt — if the model can call search more than once inside one response, bound by the provider's own per-response tool-call cap, not `MAX_ROUNDS` |
| **Input cost on a failed or partial dispatch** | same input-token bound as a successful one | **changed from V2**: a dispatch that errors, times out, or is interrupted after the provider has already read the prompt is not assumed free — see §2.4 |
| Embedding batch | the whole call's text (all 128-item batches), as one dispatch-equivalent authorization, not per-batch | matches the existing one-charge-per-call rounding contract; embeddings are not multi-round, so this stays a single extension, not several |

### 2.4 "Do not assume failed requests are always free"

V2 reasoned that a retried candidate's failed call costs nothing because "providers do not charge for calls
that errored before producing billable output," and used that to justify not extending the reservation per
retry. That blanket assumption is dropped. A dispatch that fails is still authorized for its input-token cost
(§2.3) *before* being sent, same as a successful one; its *actual* cost, once known (zero if the provider
truly charged nothing, non-zero if it billed partial input/output before failing), is recorded via the
existing `recordUsage(..., success: false, ...)` call (already present at every provider-call site in
`llm.ts`/`embed()`) and folded into `cp.attemptPriceSar` exactly like a success, so a partially-billable
failure is never silently treated as costing nothing. Because the extension already covered the worst case
before dispatch, a failed call's real (possibly nonzero) cost is already within what was authorized — it
simply contributes less than the full extension to the final settled total, and the unused portion is
released at settlement exactly as any other unused per-dispatch headroom is (§1.2's "leftover" handling).

## 3. Mandatory correction 3 — four identities, kept distinct, with atomic dispatch claims

### 3.1 The four identities, restated precisely

1. **Execution attempt identity** — `attemptId` (agent steps) or a cache-generation-qualified content key
   (standalone calls, §3.3). Scope: the whole attempt. Used as: the reservation's own identity.
2. **Provider dispatch identity** — one per actual network call. Scope: one dispatch. Used as: the row key
   in the new `provider_dispatch_claims` table (§3.2), never reused across retries/rounds.
3. **Cache identity** — a pure content hash (`contentKey`, `searchKey`), with no attempt or time component.
   Scope: "would this exact request's *result* be reusable." Used as: a cache lookup key only — never as a
   billing or dispatch-claim key.
4. **Settlement identity** — the ledger idempotency key (`task_step_attempt:{stepId}:{attemptId}`,
   `settle:{idempotencyKey}`, or — for content-addressed calls — `{contentKey}:{generation}`, §3.3). Scope:
   the whole attempt. Used as: `chargeAttemptInTx`'s/`debitInTx`'s own existing idempotency check.

V2 conflated 1 and 4 for content-addressed calls (used the bare `contentKey` for both caching *and* billing),
which is exactly what causes §3.3's bug, and never had a concept of 2 at all, which is exactly what causes
§3.2's bug.

### 3.2 Atomic dispatch claims — a reservation ID alone does not authorize sending a call

A valid, open reservation proves the *account* can afford the call; it does not prove *this process* is the
only one about to send it. A former lease-holder that has not yet noticed it lost the lease (a slow network
call still in flight when a new runner takes over, per the existing `StepLeaseLostError` design) and the new
lease-holder resuming the same attempt could both reach "reservation looks fine, send the call" at the same
moment. Today's checkpoint-write fencing (`WHERE lease_owner=$3`) only catches this *after* the network call,
when saving its result — by which point, if both sent it, the provider has already been paid twice.

**Fix:** before every dispatch, atomically claim it in a dedicated table, independent of (and checked
in addition to) the reservation:

```sql
CREATE TABLE provider_dispatch_claims (
  id            uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  execution_id  text NOT NULL,                 -- attemptId or cache-generation-qualified content key
  dispatch_seq  int NOT NULL,                   -- 1, 2, 3... within this execution_id; monotonic per execution
  claimed_by    text NOT NULL,                  -- lease_owner (agent steps) or a per-call-site worker id (standalone calls)
  claimed_at    timestamptz NOT NULL DEFAULT now(),
  usage_record_id bigint,                        -- filled in once recordUsage() returns for this dispatch (§4.2)
  resolved_at   timestamptz,
  outcome       text CHECK (outcome IN ('succeeded','failed','unknown')),
  UNIQUE (execution_id, dispatch_seq)
);
```

```ts
async function claimDispatch(executionId: string, seq: number, claimedBy: string): Promise<boolean> {
  const r = await query(`INSERT INTO provider_dispatch_claims(execution_id, dispatch_seq, claimed_by) VALUES ($1,$2,$3)
                          ON CONFLICT (execution_id, dispatch_seq) DO NOTHING RETURNING id`, [executionId, seq, claimedBy]);
  return r.length > 0;   // false = someone else already claimed this exact dispatch; do not send it
}
```

A claim that returns `false` means stop — do not send the call, treat it the same way `StepLeaseLostError` is
treated today (the step is no longer this process's to drive). This is a plain insert with a unique
constraint, one more Postgres table, no new infrastructure — and it is the thing "an existing reservation ID
alone must not authorize duplicate provider execution" is asking for: the reservation answers "can we afford
it," the claim answers "is it safe for *me* to be the one sending it," and both must be true.

### 3.3 Cache expiry must mint a new billable identity

V2's `embedding:{contentKey}` idempotency key is pure content — stable forever for the same input. The first
time that content is embedded, it is cached and charged once, correctly. If the cache entry later expires and
is evicted, and the *same* content is requested again (a second, legitimately new execution, genuinely
re-dispatched to Voyage and genuinely re-costing Nexus money), reusing the identical `embedding:{contentKey}`
key would make `chargeAttemptInTx`'s own idempotency check (`priorOperation`, keyed on that string) find the
*original* operation and treat this brand-new, separately-incurred cost as "already charged" — silently
making every re-embed of the same content free after the first time, forever. This is the bug the directive's
"content-identical requests after cache expiration must receive a new billable execution identity" names.

**Fix:** the cache entry itself carries a `generation` (a fresh random token minted on every cache MISS →
dispatch → fresh PUT cycle, stored alongside the cached value, reused for as long as that entry lives). The
execution/settlement identity for a content-addressed call becomes `{contentKey}:{generation}`, not bare
`contentKey`. Two requests within the same cache generation still correctly dedupe to one dispatch and one
charge (§3.1's identity 1 = identity 4, as intended for genuine duplicates). A request that misses because the
previous generation's entry expired gets a new `generation`, hence a new execution identity, hence its own
independent reservation and its own independent charge — exactly matching what actually happened in reality
(the provider really was called again, really did cost money again).

## 4. Mandatory correction 4 — recovery: fix the contradictory expiry predicate, use durable evidence that already exists, never auto-repeat an unresolved dispatch

### 4.1 The contradiction in V2

V2 §2.2 proposed an availability query filtering held reservations by `AND expires_at > now()` (so an expired
row stops counting as "held" the instant the clock passes), while V2 §4.2 separately insisted a `dispatched`
reservation past `expires_at` must **not** be released automatically — it must become `uncertain` and stay
held until a human resolves it. These two statements contradict each other: the time-filtered availability
query would already stop counting that row's hold the moment `expires_at` passes, regardless of what the
sweep later decides, re-opening exactly the over-exposure window this whole design exists to close, just
delayed until the clock (not a human) says the hold is over.

**Fix:** drop the time predicate from the availability/held query entirely. Whether a reservation counts
against `activeReservationsTotal`/`held` is governed **only** by `status`:

```sql
-- held total for an account (replaces V2's expires_at-filtered version):
SELECT COALESCE(sum(estimated_credits), 0) FROM credit_reservations
 WHERE account_id = $1 AND status IN ('reserved', 'dispatched', 'uncertain');
```

`expires_at` is now used **only** by the backstop sweep as "when to go look at this row," never as a live gate
on availability. This makes invariant 7 ("never automatically moved to released/settled by a scheduled
process... only by explicit operator action") actually true for the availability math too, not only for the
status column in isolation.

### 4.2 Durable evidence already exists — connect it, rather than re-deriving it from the checkpoint

V2 §4.4 conceded "a crash strictly between provider success and checkpoint save" as an unrecoverable residual,
reasoning that nothing durable records that round's cost if the checkpoint save never happens. That reasoning
was wrong: `recordUsage()` (`llm.ts`) already writes a durable `usage_records` row for **every** provider
response — success or failure — in its own `query()` call, independent of and prior to any checkpoint write,
with its own `ON CONFLICT (workspace_id, provider, provider_request_id) ... DO NOTHING` guard against
double-recording a retried write of the same completed call. The evidence this correction asks to "persist
independently of the final checkpoint" already is persisted that way — the real gap is that nothing links a
`usage_records` row back to a dispatch claim or a reservation, and reconciliation never reads it.

**Fix:** `provider_dispatch_claims.usage_record_id` (§3.2) is filled in immediately after `recordUsage()`
returns for that dispatch — same request, same moment, just one more column write alongside a call that
already happens. The backstop sweep, when reconciling a `dispatched`/`uncertain` reservation whose checkpoint
is missing, unreadable, or simply doesn't show this attempt's full cost (e.g. the exact crash window V2 named),
now has a second, independent source of truth: sum `usage_records.cost_sar`/`price_sar` for every
`provider_dispatch_claims` row under this `execution_id` that has a `usage_record_id` filled in, and use *that*
sum as the attempt's actual cost for settlement — falling back to the checkpoint's `attemptPriceSar` only when
no dispatch claims exist at all (a call path not yet wired to claims). This closes the specific crash window
V2 left open: as long as the claim row and the usage row both landed (which happens *before* the checkpoint
save in the normal flow), reconciliation can settle correctly even if the checkpoint itself never caught up.

A dispatch whose claim exists but whose `usage_record_id` was never filled in (crash between claiming and
`recordUsage` returning — now a narrower window than before, but not zero) resolves to `outcome='unknown'`,
contributes nothing to the actual-cost sum, and is what makes the *reservation* `uncertain` rather than
cleanly `settled` when the sweep finds it — not silently assumed to be zero-cost, not silently assumed to be
full-cost.

### 4.3 Never auto-repeat a dispatch whose outcome is unknown

If a resuming process (new lease-holder, or a retried request) finds an existing `provider_dispatch_claims` row
for the next `dispatch_seq` it was about to send, with `resolved_at IS NULL` and `outcome` not yet set, it must
**not** assume the previous claim died cleanly and send the request again — doing so risks double-billing a
provider that actually did process the first one. It must instead treat this the same way §3.2 treats a failed
claim attempt: do not dispatch, surface the ambiguity (the reservation-level `uncertain` path, §4.2), and let
reconciliation — not a retry — resolve it once evidence (a `usage_records` row, or a confirmed timeout from the
provider's own side) exists one way or the other.

### 4.4 Reconciliation must exist before reservation-backed dispatch is turned on

This is a sequencing constraint on implementation, not a design change: phase 3 (atomic dispatch, settlement
and reconciliation, including the backstop sweep and the `usage_records` linkage above) must be built and
proven against the ten acceptance scenarios (§8) **before** phase 4 onward wires any real call site to
actually dispatch under a reservation. Wiring dispatch first and reconciliation later would mean real
reservations could enter `dispatched`/`uncertain` states with no sweep yet able to resolve them.

## 5. Mandatory correction 5 — constraints reaffirmed, nothing new introduced

No change proposed to: the 65% target gross margin, SAR 0.01 credit value, `creditsFor`'s rounding contract,
the 300-credit/7-day signup trial's size or mechanism, or the existing configurable per-task budget semantics
(§7 of the prior revision — the task-budget check now additionally counts outstanding reservations, which is
a correction already accepted in V2 and not revisited here). Infrastructure stays Postgres-on-Neon,
application code on Vercel, no Redis, no new microservice, no new paid service — every new table in this
document (`credit_reservations`, `credit_reservation_lots`, `provider_dispatch_claims`) is an ordinary
Postgres table reached through the same `db.ts` pool every other table already uses, and the backstop sweep
reuses this codebase's existing scheduled-task infrastructure. Migration numbering preflight: §0.

## 6. Updated invariants (supersedes the prior revision's §10; additions marked **new**)

1. For every `credit_lots` row, at every instant: `0 <= reserved <= remaining`.
2. For every account, at every instant: `spendableTotal(account) >= sum(reserved across that account's spendable lots)`.
3. A `credit_ledger_entries` row is written only for real, final, settled consumption — never for a reservation
   taken, extended or released.
4. `billing_accounts` is locked before `credit_reservations`/`credit_reservation_lots`, which are locked before
   `credit_lots`, in every function that touches more than one.
5. A reservation's identity (and every dispatch claim under it) is derived only from information available
   before dispatch — never from a provider request id.
6. **New:** whether a reservation counts toward an account's `held` total is governed solely by its `status`
   (`reserved`/`dispatched`/`uncertain`) — never by comparing `expires_at` to the current time. `expires_at`
   only schedules when the backstop sweep looks at a row.
7. A reservation in `uncertain` is never automatically moved to `released` or `settled` by a scheduled process
   — only by an explicit, audited operator action, or a later idempotent settlement that independently proves
   the actual cost from durable evidence (`usage_records` via `provider_dispatch_claims`, §4.2).
8. Settlement re-prices using the rate card / FX / settings versions frozen on the reservation at
   authorization time.
9. `enforceTaskBudget`'s "used" figure for a reservation-backed call includes charged ledger entries and
   outstanding reservations for that task.
10. **New:** for one execution, `dispatch_seq` is claimed strictly once each (`provider_dispatch_claims`'s
    unique constraint) — a given dispatch is never sent by more than one process, even under a lease handoff
    or a retried outer request.
11. **New:** for one execution, the sum of its dispatches' actual costs (via `usage_records`, where linked)
    never exceeds the sum of their individual authorizations (`extendReservation` calls) — i.e. the attempt's
    total `estimated_credits` is always `>=` its eventual `actualCredits`, by construction per §2, not by
    hope.
12. **New:** a content-addressed execution's settlement identity includes its cache generation; two
    executions of identical content across a cache-expiry boundary never share an idempotency key.

## 7. Updated state machine (reservation-level; dispatch-level claims are a separate, smaller state set)

Reservation states, transitions unchanged in name from the prior revision (`reserved → dispatched →
{settled|released|uncertain}`, plus `reserved → expired` for a never-dispatched row past its deadline) — only
the *trigger* for counting toward `held` changes (§6, invariant 6). Dispatch-claim states are new and simpler:
`claimed → {resolved: succeeded | resolved: failed | unknown}`. `unknown` is reached only by the backstop sweep
concluding a claim's owner is gone (lease/claim-holder presumed dead) with no `usage_record_id` ever filled in;
it feeds the owning reservation toward `uncertain`, never toward an automatic `released`/`settled` (§4.3).

## 8. Test specification — the ten scenarios, updated for incremental authorization and dispatch claims

| # | Scenario | What changed from the prior revision's test plan |
|---|---|---|
| 1–2 | Original 904/105-credit shortfalls | Unchanged: refused pre-dispatch (now: refused at the *first* `extendReservation` call, not a single upfront estimate). |
| 3 | Concurrent calls against one account | Unchanged in spirit; additionally assert `credit_reservation_lots` amounts never exceed `lot.remaining` even after several `extendReservation` calls land on the same lot across concurrent attempts. |
| 4 | Admin deduction while reserved | **New assertion**: run it against a *partially* earmarked lot specifically (not only a fully-earmarked one), to pin §1.3's `debitInTx` take-computation fix — the deduction must take at most `remaining − reserved`, never bare `remaining`. |
| 5 | Credit expiration during execution | **New assertion**: after the lot expires down to `reserved` and the reservation later settles, assert settlement succeeds via `settleFromReservedLots` reaching that exact (already past-expiry) lot by id — never via the ordinary, expiry-filtered debit path, which this correction proves would fail it. |
| 6 | Duplicate dispatch and settlement | **New**: additionally call `claimDispatch` twice for the same `(execution_id, dispatch_seq)` and assert the second returns `false` — the concrete fencing test the prior revision's "duplicate settlement" test did not cover (it only tested double-settlement, not double-*dispatch*). |
| 7 | Provider success followed by a crash | **New**: simulate the crash *before* the checkpoint save but *after* `recordUsage` commits and `usage_record_id` is written onto the claim row; assert the backstop sweep settles correctly from `usage_records` via the claim, with the checkpoint deliberately left stale/incomplete — proving §4.2's fix, not just asserting on the checkpoint-complete case the prior revision tested. |
| 8 | Pricing change during execution | Unchanged. |
| 9 | Partial provider failure and fallback | **Rewritten**: assert each candidate actually tried gets its own `claimDispatch` and its own `extendReservation` call (no longer "one estimate covers all candidates"); assert a failed candidate's nonzero recorded cost (§2.4) is folded into the attempt's total rather than assumed zero. |
| 10 | Zero/insufficient balance | Unchanged: refused before the first dispatch. |
| **New 11** | Cache expiry re-bills | Embed identical content twice with a forced cache eviction in between; assert two distinct settlement identities, two distinct ledger entries, both for the same `contentKey`. |
| **New 12** | Unknown-outcome dispatch is not retried blind | Leave a `provider_dispatch_claims` row `claimed`, unresolved, simulate the claimant as gone; assert a resuming process does not send `dispatch_seq` again and instead the reservation surfaces as `uncertain`. |

All twelve run against one isolated, disposable Postgres database with deterministic fake providers (this
repository's existing fake-HTTP-server pattern in `tests/claude-provider.test.ts`, extended as needed) — no
paid AI requests, consistent with the directive's instruction for every later implementation phase.

## 9. Implementation sequence (as given; not yet authorized beyond phase 1)

1. **Read-only repository preflight and migration inventory verification — done this round (§0).**
2. Reservation schema and wallet primitives (`credit_reservations`, `credit_reservation_lots`,
   `provider_dispatch_claims`; `earmarkLots`/`reserveForAttempt`/`extendReservation`/`settleFromReservedLots`;
   the §1.3 `debitInTx` fix) — not started.
3. Atomic dispatch, settlement and reconciliation (`claimDispatch`, the backstop sweep, the `usage_records`
   linkage of §4.2) — not started; per §4.4, must complete and pass §8's scenarios before phase 4.
4. Embedding integration (§3.3's cache-generation identity, the claim-before-dispatch wiring) — not started.
5. Web-search integration — not started.
6. Agent execution integration (the round-loop's "can't authorize next call" branch, §2.2) — not started.
7. Combined PR #41 and #42 regression, on one isolated disposable database, sequential test runs only — not
   started; the last such run (unrelated to this design, no code from this document involved) is the one
   already reported: 736/736 passing, `21098d5`, local-only, never pushed.
8. Commercial, concurrency and crash-recovery acceptance (§8's twelve scenarios as real, executed tests) — not
   started.

**No commit implementing any of phases 2–8 will be pushed, no migration will run, nothing will merge or
deploy, without separate, explicit authorization**, per the directive's closing instruction. This document's
own change (the design revision you are reading) is not itself an implementation commit — it changes no
application code, no schema, no running system.
