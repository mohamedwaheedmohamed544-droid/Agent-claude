# Workforce lock: Neon / Vercel compatibility validation

- **Scope:** the owner's targeted request, item 4 of "COP IMPLEMENTATION AUTHORIZATION".
- **Code under review:** `src/lib/agents/workforce-lock.ts`.
- **Evidence:** isolated local infrastructure only. No production database and no customer data were used.

## 1. Finding: the reviewed lock did not work behind a transaction pooler

The reviewed version (`b8bd3a1`) took a **session** advisory lock (`pg_advisory_lock`) on a dedicated connection.

**Why that fails.** In a transaction-mode pooler (PgBouncer, which serves Neon's `-pooler` endpoint), each statement outside a transaction may run on a different server session. A session lock is held by whichever server session ran the `SELECT pg_advisory_lock`. That session then goes back to the pool and can serve another client, which then acquires the "same" lock immediately, because advisory locks are re-entrant within a session.

**Measured** with `scripts/test-db/pooler-lock-probe.mjs` through local PgBouncer 1.22.0 in transaction mode:

| Lock type | Direct PostgreSQL 16 | PgBouncer, transaction mode |
|---|---|---|
| Session lock: other clients that acquired it while it was held | 0 of 5 | **5 of 5 (no mutual exclusion)** |
| Transaction lock: other clients that acquired it while it was held | 0 of 5 | 0 of 5 |
| Transaction lock: acquirable after `COMMIT` | yes | yes |

**Consequence.** If production `DATABASE_URL` points at a pooled endpoint, the reviewed lock does not serialize approval and customer edits. The fourth-review guarantee would not hold. Which endpoint production uses is unknown from here (BLK-13).

## 2. Change

**The lock.** The lock is now a **transaction-scoped** advisory lock: `BEGIN; SET LOCAL …; SELECT pg_advisory_xact_lock(…)`, kept inside an open transaction on a dedicated lock connection while the mutation runs, and ended with `COMMIT`.

- An open transaction stays on one server session, on direct and pooled endpoints alike.
- The lock is held exactly while that transaction is open.
- The server releases it if the connection drops.

**Unchanged:**
- the in-process queue: waiters hold no connection;
- re-entrancy for the approval's own writes;
- the separate small lock pool;
- every caller.

**Added:**
- **Fail closed on connection loss.** A connection error marks the lease as lost. Every further workforce write in that holder's context gets **503 `workforce_lock_lost`**, so nothing more is written without mutual exclusion. The holder itself fails with the same error, and the broken connection is destroyed, never reused.
- **Bounded waiting, total.** `WORKFORCE_LOCK_WAIT_MS` (default 60 s) bounds pool checkout plus lock wait together; the remaining budget is applied as `SET LOCAL lock_timeout`. A timeout gives **409 `workforce_busy`**.
- **Hang backstop.** `SET LOCAL idle_in_transaction_session_timeout = 15min`: a frozen holder cannot block a workspace forever.
- **Disposal.** `COMMIT` (or `ROLLBACK` after a loss) in `finally`. If ending the transaction fails, the connection is destroyed and the server aborts the transaction, which releases the lock.

## 3. Validation (`tests/workforce-lock-pooler.test.ts`, 6 cases × 2 targets)

Targets:
- **direct:** the guarded local test database, 127.0.0.1:5432;
- **pooler:** local PgBouncer in transaction mode, 127.0.0.1:6433 (`scripts/test-db/pooler-local.sh`), set via `WORKFORCE_LOCK_POOLER_URL`.

Separate instances are simulated by separate **OS processes** (`tests/workforce-lock-child.ts`).

| # | Property | Check | New lock (direct / pooler) | Reviewed lock (direct / pooler) |
|---|---|---|---|---|
| 1 | Cross-process serialization | 4 processes, same workspace: hold intervals never overlap | pass / pass | pass / **fail** |
| 2 | Process vs process | A holder here; another process starts only after it ends | pass / pass | pass / **fail** |
| 3 | Reliable unlock | Held on the server exactly during the holder (`pg_locks`); 0 after success; 0 after an error; another process then acquires | pass / pass | pass / pass |
| 4 | Bounded wait | A waiter in another process gets `workforce_busy` after the configured 0.8 s (< 5 s) | pass / pass | **fail / fail** (it ignored the configured wait) |
| 5 | Connection loss during a mutation | The server session holding the lock is terminated mid-mutation:<ul><li>the server releases the lock;</li><li>another process proceeds;</li><li>the holder's next workforce write is refused (`workforce_lock_lost`);</li><li>the holder fails;</li><li>the next holder works.</li></ul> | pass / pass | **fail / fail** (writes continued without the lock) |
| 6 | Connection consumption | 6 workspaces at once with a 2-connection lock pool: at most 2 lock connections; the application pool never waits | pass / pass | pass / pass |

**Counts (section 3 cases):** new lock, 12/12 passed; reviewed lock, 6/12 failed (log `lockval/lock-tests-old.log` in the QA package).

**Regression:** the existing suites `qa4-concurrency`, `qa3-workforce-safety` and `agent-management` pass with the new lock (45 tests together with the validation suite).

## 3a. Commit boundaries when the lock connection is lost (checkpoint item 4)

**Fence.** Every transaction started under the workforce lock (`transaction()` in `src/lib/db.ts`) runs a check **inside that transaction, immediately before `COMMIT`**:
- the lock's server session (its `pg_backend_pid()`, recorded when the lock was taken) must still hold the lock in `pg_locks`;
- if it does not, the transaction rolls back and the holder gets `workforce_lock_lost`.

| State of a write when the lock connection is lost | Outcome | Test (direct / pooler) |
|---|---|---|
| Committed before the loss | Stays committed (it was individually checked) | "writes committed before the loss stay…": pass / pass |
| In flight: open transaction that has already written | **Rolled back** at its commit boundary | "a write transaction in flight…": pass / pass |
| In flight: real `createAgent` waiting inside its transaction after inserting the agent row | **Rolled back as a whole**: no agent row, no version | "a real agent creation in flight…": pass / pass |
| Not started (next workforce write in the holder) | Refused before it starts | "writes committed before the loss stay…": pass / pass |

- **Negative check:** with the fence disabled, both in-flight cases commit (2 failures), so the tests depend on the fence.
- **Totals:** `tests/workforce-lock-pooler.test.ts` now has 18 tests, all passing (9 cases × 2 targets).

**Residual windows (accepted, documented):**
1. A loss between the in-transaction check and the `COMMIT` round trip itself is not fenced.
2. Single statements issued outside `transaction()` are fenced only by the before-write check.
3. After a loss, another instance may start; the steps already committed remain, the same as any partial failure mid-approval (section 5).

## 4. Connection consumption

| Pool | Per server instance | When |
|---|---|---|
| Application pool (unchanged) | `DB_POOL_MAX`, default 5 | Always |
| Lock pool | `DB_LOCK_POOL_MAX`, default 2 | Only while a workforce mutation runs. Idle connections close after 5 s. |

- **Pooled endpoint:** each held lock pins **one server connection** for the duration of the mutation. That is the transaction's own connection; there is no extra session pinning.
- **Direct endpoint:** at most 2 extra connections per active instance, and normally 0.
- **Waiters** in the same instance use no connection. A third workspace mutating at the same moment in one instance waits for a lock-pool slot, within the same bounded wait.

## 5. What this does not prove (remaining evidence)

1. **Neon itself.** Local PgBouncer reproduces transaction pooling, not Neon's proxy, its PgBouncer configuration (for example `idle_transaction_timeout`), compute suspend or restarts. The owner asked that local PostgreSQL not be treated as pooler evidence, and **this local PgBouncer run is not Neon evidence either**.
   - **Required:** run `tests/workforce-lock-pooler.test.ts` once against an **isolated** Neon branch, with both its direct and its `-pooler` URL. That needs the owner to provide an isolated branch connection string through the environment's credential settings, never production.
   - No purchase is needed if the existing Neon project allows a branch.
2. **Vercel function lifecycle.**
   - When a function is frozen or stopped at `maxDuration` while holding the lock, the TCP connection closes and the server releases the lock.
   - A frozen function whose socket stays open is bounded by the 15-minute idle-in-transaction backstop (and by Neon's pooler timeout, if any).
   - Not testable here.
3. **Partial application on loss.** If the connection is lost in the middle of an approval, steps already committed stay committed. Each committed step was individually checked (customization re-check, and department removal under `FOR UPDATE`); the remaining steps are refused. This is the same partial-failure behaviour as any error mid-approval. The approval can be retried; the impact hash then reflects the new state.
