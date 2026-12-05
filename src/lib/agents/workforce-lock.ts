/**
 * One workspace-level lock that serializes every change to a workspace's workforce (agents, departments, starter
 * team) with workforce approval (QA review: concurrency between impact-hash validation and mutation).
 *
 * Approval holds the lock while it re-validates the reviewed change set and applies it; a customer edit either commits
 * before approval takes the lock (then the impact hash no longer matches and approval is refused) or waits until the
 * approval finished (then it applies to the new state). Calls made by the lock holder itself (the approval's own
 * agent writes) re-enter without waiting, tracked per async context, so the holder can never deadlock on itself.
 *
 * Two layers, so waiting never consumes an application database connection:
 *  1. an in-process queue per workspace: waiters in this server instance hold no connection at all;
 *  2. a PostgreSQL **transaction-scoped** advisory lock (pg_advisory_xact_lock), taken by the head of that queue inside
 *     an open transaction on a connection from a small dedicated lock pool (never the application pool).
 *
 * Why transaction-scoped (lock validation, Neon/Vercel): behind a transaction-mode pooler (PgBouncer, Neon's pooled
 * endpoint) consecutive statements of one client may run on different server sessions, so a *session* advisory lock
 * gives no mutual exclusion and can leak. An open transaction stays on one server session until it ends, so a
 * transaction lock is held exactly while the transaction is open, on direct and pooled endpoints alike, and is
 * released by the server if the connection drops (process crash, function timeout).
 *
 * Every write made while the lock is held runs ON THE LOCK'S OWN SESSION, inside its open transaction (db.ts
 * withBoundSession: query() and transaction() without an explicit client are routed there; each statement or
 * transaction gets its own savepoint, so a failing step undoes only itself, as on its own connection). Consequences:
 *  - one COMMIT covers the lock and every write made under it: there is no gap between a fence and a commit;
 *  - standalone statements are protected exactly like transactions;
 *  - if the lock connection is lost, the server aborts that one transaction: nothing written under the lock commits,
 *    the holder fails with 503 `workforce_lock_lost`, and further writes in its context are refused;
 *  - the holder's result is returned only after that COMMIT succeeded.
 * Readers outside the holder see the changes only after the COMMIT (all at once).
 *
 * Bounded waiting: a waiter gives up after LOCK_WAIT_MS (pool checkout and lock wait) and gets 409 `workforce_busy`.
 * Connections: at most DB_LOCK_POOL_MAX (default 2) per server instance, only while a mutation runs; idle ones close
 * after 5 s.
 */
import { AsyncLocalStorage } from "node:async_hooks";
import { Pool, type PoolClient } from "pg";
import { normalizeSslMode, withBoundSession } from "../db";
import { runtimeDatabaseUrl } from "../db-env";
import { AppError } from "../errors";

declare global {
  var __nexusWorkforceLockPool: Pool | undefined;
}

interface Lease { workspaceId: string; lost: boolean; pid: number; key: string }
const held = new AsyncLocalStorage<ReadonlyMap<string, Lease>>();
const queues = new Map<string, Promise<void>>();

/** Same per-statement limit as the application pool (db.ts). */
const STATEMENT_TIMEOUT_MS = 30_000;
const lockWaitMs = () => Number(process.env.WORKFORCE_LOCK_WAIT_MS ?? 60_000);
/** Backstop: the server ends a lock transaction left idle this long (a hung holder cannot block a workspace forever). */
const IDLE_TX_TIMEOUT = "15min";

const busy = () => new AppError(409, "workforce_busy", "Your workforce is being updated right now. Try again in a moment.");
const lost = () => new AppError(503, "workforce_lock_lost", "The workforce update was interrupted. Nothing further was changed; please try again.");

function lockPool(): Pool {
  if (!globalThis.__nexusWorkforceLockPool) {
    const raw = runtimeDatabaseUrl(process.env); // same resolver as the application pool
    const pool = new Pool({
      connectionString: normalizeSslMode(raw),
      max: Number(process.env.DB_LOCK_POOL_MAX ?? 2),
      idleTimeoutMillis: 5_000,
      connectionTimeoutMillis: lockWaitMs(),
    });
    pool.on("error", (err) => console.error("[db] idle lock client error", err.message));
    globalThis.__nexusWorkforceLockPool = pool;
  }
  return globalThis.__nexusWorkforceLockPool;
}

/** Tests only: route the lock connections through another pool (e.g. a transaction-mode pooler). */
export function setWorkforceLockPoolForTesting(pool: Pool | undefined): void {
  if (process.env.NODE_ENV !== "test") throw new Error("test only");
  globalThis.__nexusWorkforceLockPool = pool;
}

export function holdsWorkforceLock(workspaceId: string): boolean {
  return held.getStore()?.has(workspaceId) ?? false;
}

async function withAdvisoryLock<T>(workspaceId: string, fn: () => Promise<T>): Promise<T> {
  const started = Date.now();
  let client: PoolClient;
  try {
    client = await lockPool().connect();
  } catch (e) {
    if (/timeout/i.test((e as Error).message)) throw busy();
    throw e;
  }
  const lease: Lease = { workspaceId, lost: false, pid: 0, key: `workforce:${workspaceId}` };
  const onError = () => { lease.lost = true; };
  client.on("error", onError);
  let broken = false;
  let open = false;
  try {
    await client.query("BEGIN");
    open = true;
    const remaining = Math.max(1, lockWaitMs() - (Date.now() - started));
    await client.query(`SET LOCAL lock_timeout = '${remaining}ms'`);
    await client.query(`SET LOCAL statement_timeout = '${remaining + 5_000}ms'`);
    await client.query(`SET LOCAL idle_in_transaction_session_timeout = '${IDLE_TX_TIMEOUT}'`);
    try {
      await client.query("SELECT pg_advisory_xact_lock(hashtext($1))", [lease.key]);
    } catch (e) {
      if ((e as { code?: string }).code === "55P03") throw busy();
      throw e;
    }
    // The lock wait is over: from here the session runs the holder's writes, with the application's usual limits.
    await client.query(`SET LOCAL lock_timeout = 0`);
    await client.query(`SET LOCAL statement_timeout = '${STATEMENT_TIMEOUT_MS}ms'`);
    lease.pid = (await client.query<{ pid: number }>("SELECT pg_backend_pid() AS pid")).rows[0].pid;
    const leases = new Map(held.getStore() ?? []);
    leases.set(workspaceId, lease);
    const mapError = (e: unknown) => (lease.lost || isConnectionLoss(e) ? ((lease.lost = true), lost()) : e);
    const result = await held.run(leases, () => withBoundSession(client, fn, mapError));
    if (lease.lost) throw lost();
    // Commit the lock and every write made under it, as one unit. Only then is the result returned.
    try {
      await client.query("COMMIT");
    } catch (e) {
      broken = true;
      lease.lost = true;
      throw isConnectionLoss(e) ? lost() : e;
    }
    open = false;
    return result;
  } catch (e) {
    if (lease.lost && !(e instanceof AppError && e.code === "workforce_lock_lost")) {
      console.error(JSON.stringify({ event: "workforce.lock_lost", workspaceId }));
    }
    throw e;
  } finally {
    // COMMIT (or ROLLBACK after an error) ends the transaction and releases the lock. If that fails, the connection is
    // destroyed: the server then aborts the transaction, which releases the lock.
    // Any path that did not commit rolls back (releasing the lock); a broken connection is destroyed, and the server
    // then aborts the transaction, which also releases the lock.
    if (open) await client.query("ROLLBACK").catch(() => { broken = true; });
    client.off("error", onError);
    client.release(broken || lease.lost);
  }
}

/** Connection-level failures (terminated session, closed socket): the lock and its transaction are gone. */
function isConnectionLoss(e: unknown): boolean {
  const code = (e as { code?: string })?.code ?? "";
  const msg = (e as Error)?.message ?? "";
  return /^(57P0[1-3]|08\d{3})$/.test(code) || /Connection terminated|connection.*(closed|ended)|ECONNRESET|EPIPE|Client has encountered a connection error/i.test(msg);
}

/** Fails closed inside a holder whose lock connection was lost (called on every re-entrant workforce write). */
function assertLease(workspaceId: string): void {
  if (held.getStore()?.get(workspaceId)?.lost) throw lost();
}

export async function withWorkforceLock<T>(workspaceId: string, fn: () => Promise<T>): Promise<T> {
  if (holdsWorkforceLock(workspaceId)) {
    assertLease(workspaceId);
    return fn();
  }
  const previous = queues.get(workspaceId) ?? Promise.resolve();
  let release!: () => void;
  const mine = new Promise<void>((r) => { release = r; });
  const tail = previous.then(() => mine);
  queues.set(workspaceId, tail);
  try {
    await previous;
    return await withAdvisoryLock(workspaceId, fn);
  } finally {
    release();
    if (queues.get(workspaceId) === tail) queues.delete(workspaceId);
  }
}
