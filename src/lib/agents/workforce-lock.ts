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
 * Loss of the lock connection during a mutation fails the holder closed, at three points:
 *  - before a write: every further workforce write in the holder's context gets 503 `workforce_lock_lost`;
 *  - at the commit boundary: every transaction started under the lock re-checks, inside that transaction and
 *    immediately before COMMIT, that the lock's server session still holds the lock (pg_locks). If not, it rolls back,
 *    so a write that was in flight when the lock was lost does not commit;
 *  - after the holder: the holder fails with `workforce_lock_lost`.
 * Writes that committed before the loss stay committed (each was individually checked). Residual window: a loss
 * between the in-transaction check and COMMIT itself (one round trip) is not fenced; single statements outside
 * transaction() are fenced only by the before-write check.
 *
 * Bounded waiting: a waiter gives up after LOCK_WAIT_MS (pool checkout and lock wait) and gets 409 `workforce_busy`.
 * Connections: at most DB_LOCK_POOL_MAX (default 2) per server instance, only while a mutation runs; idle ones close
 * after 5 s.
 */
import { AsyncLocalStorage } from "node:async_hooks";
import { Pool, type PoolClient } from "pg";
import { normalizeSslMode, withPreCommitCheck } from "../db";
import { AppError } from "../errors";

declare global {
  var __nexusWorkforceLockPool: Pool | undefined;
}

interface Lease { workspaceId: string; lost: boolean; pid: number; key: string }
const held = new AsyncLocalStorage<ReadonlyMap<string, Lease>>();
const queues = new Map<string, Promise<void>>();

const lockWaitMs = () => Number(process.env.WORKFORCE_LOCK_WAIT_MS ?? 60_000);
/** Backstop: the server ends a lock transaction left idle this long (a hung holder cannot block a workspace forever). */
const IDLE_TX_TIMEOUT = "15min";

const busy = () => new AppError(409, "workforce_busy", "Your workforce is being updated right now. Try again in a moment.");
const lost = () => new AppError(503, "workforce_lock_lost", "The workforce update was interrupted. Nothing further was changed; please try again.");

function lockPool(): Pool {
  if (!globalThis.__nexusWorkforceLockPool) {
    const raw = process.env.DATABASE_URL;
    if (!raw) throw new Error("DATABASE_URL is not configured");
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
    // The server session holding the lock (stable for the open transaction, also behind a transaction pooler).
    lease.pid = (await client.query<{ pid: number }>("SELECT pg_backend_pid() AS pid")).rows[0].pid;
    const leases = new Map(held.getStore() ?? []);
    leases.set(workspaceId, lease);
    const result = await held.run(leases, () => withPreCommitCheck((c) => fenceAtCommit(lease, c), fn));
    if (lease.lost) throw lost();
    return result;
  } catch (e) {
    if (lease.lost && !(e instanceof AppError && e.code === "workforce_lock_lost")) {
      console.error(JSON.stringify({ event: "workforce.lock_lost", workspaceId }));
    }
    throw e;
  } finally {
    // COMMIT (or ROLLBACK after an error) ends the transaction and releases the lock. If that fails, the connection is
    // destroyed: the server then aborts the transaction, which releases the lock.
    if (open) await client.query(lease.lost ? "ROLLBACK" : "COMMIT").catch(() => { broken = true; });
    client.off("error", onError);
    client.release(broken || lease.lost);
  }
}

/** Commit-boundary fence: inside the write transaction, the lock must still be held by the lock's server session. */
async function fenceAtCommit(lease: Lease, c: { query: PoolClient["query"] }): Promise<void> {
  if (lease.lost) throw lost();
  const r = await c.query(
    `SELECT 1 FROM pg_locks WHERE locktype='advisory' AND granted AND pid=$1
        AND classid = ((hashtext($2)::bigint >> 32) & 4294967295)::oid AND objid = (hashtext($2)::bigint & 4294967295)::oid`,
    [lease.pid, lease.key]);
  if (!r.rowCount) {
    lease.lost = true;
    throw lost();
  }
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
