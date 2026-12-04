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
 *  2. a PostgreSQL session advisory lock, taken only by the head of that queue, on a connection from a small dedicated
 *     lock pool (never the application pool), so it also serializes across server instances without starving the
 *     application pool. A waiter gives up after LOCK_WAIT_MS and gets 409 `workforce_busy`.
 */
import { AsyncLocalStorage } from "node:async_hooks";
import { Pool, type PoolClient } from "pg";
import { normalizeSslMode } from "../db";
import { AppError } from "../errors";

declare global {
  var __nexusWorkforceLockPool: Pool | undefined;
}

const held = new AsyncLocalStorage<ReadonlySet<string>>();
const LOCK_WAIT_MS = 60_000;
const queues = new Map<string, Promise<void>>();

const busy = () => new AppError(409, "workforce_busy", "Your workforce is being updated right now. Try again in a moment.");

function lockPool(): Pool {
  if (!globalThis.__nexusWorkforceLockPool) {
    const raw = process.env.DATABASE_URL;
    if (!raw) throw new Error("DATABASE_URL is not configured");
    const pool = new Pool({
      connectionString: normalizeSslMode(raw),
      max: Number(process.env.DB_LOCK_POOL_MAX ?? 2),
      idleTimeoutMillis: 5_000,
      connectionTimeoutMillis: LOCK_WAIT_MS,
      statement_timeout: LOCK_WAIT_MS + 5_000,
    });
    pool.on("error", (err) => console.error("[db] idle lock client error", err.message));
    globalThis.__nexusWorkforceLockPool = pool;
  }
  return globalThis.__nexusWorkforceLockPool;
}

export function holdsWorkforceLock(workspaceId: string): boolean {
  return held.getStore()?.has(workspaceId) ?? false;
}

async function withAdvisoryLock<T>(workspaceId: string, fn: () => Promise<T>): Promise<T> {
  let client: PoolClient;
  try {
    client = await lockPool().connect();
  } catch (e) {
    if (/timeout/i.test((e as Error).message)) throw busy();
    throw e;
  }
  const key = `workforce:${workspaceId}`;
  let locked = false;
  let broken = false;
  try {
    await client.query(`SET lock_timeout = '${LOCK_WAIT_MS}ms'`);
    try {
      await client.query("SELECT pg_advisory_lock(hashtext($1))", [key]);
    } catch (e) {
      if ((e as { code?: string }).code === "55P03") throw busy();
      throw e;
    }
    locked = true;
    return await held.run(new Set([...(held.getStore() ?? []), workspaceId]), fn);
  } finally {
    // If the unlock fails the session may still hold the lock: destroy the connection so the server releases it.
    if (locked) await client.query("SELECT pg_advisory_unlock(hashtext($1))", [key]).catch(() => { broken = true; });
    if (!broken) await client.query("RESET lock_timeout").catch(() => { broken = true; });
    client.release(broken);
  }
}

export async function withWorkforceLock<T>(workspaceId: string, fn: () => Promise<T>): Promise<T> {
  if (holdsWorkforceLock(workspaceId)) return fn();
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
