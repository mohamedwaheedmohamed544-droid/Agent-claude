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

## 3a. Commit boundaries: one commit for the lock and every write under it

**Earlier version** (`6afd4c1`). Writes under the lock used their own pool connections, fenced by a check just before each `COMMIT`. Two gaps remained:
- the moment between the check and the `COMMIT`;
- standalone statements outside `transaction()`.

**Now.** Every write made while the lock is held runs **on the lock's own session, inside its open transaction**. `query()` and `transaction()` without an explicit client are routed there (`withBoundSession` in `src/lib/db.ts`).

- **Autocommit emulation.** Each standalone statement and each `transaction()` gets its own savepoint, so a failing step undoes only itself, as it would on its own connection. Statements on the session are serialized.
- **The lock's `COMMIT` commits everything at once.** The holder's result is returned only after that `COMMIT` succeeded.
- **Loss of the lock connection.** The server aborts that single transaction, so **nothing written under the lock commits**: no finished step, no standalone statement, no in-flight write. The holder gets `workforce_lock_lost`, and further writes in its context are refused.
- **Gaps closed by construction.** There is no fence-to-commit gap and no unprotected standalone statement. The fence check is removed.
- **Behaviour change.** An approval is now all-or-nothing. Before, steps committed one by one and a failure could leave it half applied. Outside readers see an approval's changes only after its commit, all at once.

| Case | Expected | Direct / pooler |
|---|---|---|
| A finished step and a standalone statement, then the lock is lost | Neither committed | pass / pass |
| An open transaction that already wrote, then the lock is lost | Not committed | pass / pass |
| A real `createAgent` waiting inside its transaction, then the lock is lost | No agent row | pass / pass |
| Successful holder | Outside readers see nothing before the commit and everything after; the holder sees its own writes | pass / pass |
| A failing statement and a failing `transaction()` inside the holder | Each undoes only itself; earlier and later writes commit | pass / pass |
| 10 parallel writes inside one holder | Serialized on the session; all commit | pass / pass |

- **Totals:** `tests/workforce-lock-pooler.test.ts` has 24 tests (12 cases × 2 targets). With `qa4-concurrency`, `qa3-workforce-safety`, `agent-management`, `up4-evolution`, `wf1-workforce` and `onboarding-universal`: **129 passed**.
- **Residual:** a long approval holds one database connection, and the rows it changed, until its single commit. Other writers to those rows wait.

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
