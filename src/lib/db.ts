import { AsyncLocalStorage } from "node:async_hooks";
import { Pool, type PoolClient, type QueryResultRow } from "pg";
import { runtimeDatabaseUrl } from "./db-env";

declare global {
  var __nexusPool: Pool | undefined;
}

/**
 * pg 8 treats sslmode=prefer/require/verify-ca as verify-full and logs a SECURITY WARNING on every cold start (Neon URLs
 * use sslmode=require). Spell out verify-full: identical behaviour today, no warning, and no silent downgrade when pg 9
 * gives those modes their weaker libpq meaning. Other modes (disable, verify-full, libpq-compat) are left as they are.
 */
export function normalizeSslMode(url: string): string {
  if (/[?&]uselibpqcompat=true/i.test(url)) return url;
  return url.replace(/([?&]sslmode=)(prefer|require|verify-ca)(?=&|$)/i, "$1verify-full");
}

function createPool(): Pool {
  // The shared resolver decides which variable applies (dedicated Preview variables on the authorized Preview branch).
  const raw = runtimeDatabaseUrl(process.env);
  const connectionString = normalizeSslMode(raw);
  const pool = new Pool({
    connectionString,
    max: Number(process.env.DB_POOL_MAX ?? 5),
    idleTimeoutMillis: 10_000,
    connectionTimeoutMillis: 10_000,
    statement_timeout: 30_000,
  });
  pool.on("error", (err) => console.error("[db] idle client error", err.message));
  return pool;
}

export function getPool(): Pool {
  if (!globalThis.__nexusPool) globalThis.__nexusPool = createPool();
  return globalThis.__nexusPool;
}

export type Queryable = Pick<PoolClient, "query">;

/**
 * Bound session: inside withBoundSession(client, …), every query() and transaction() that does not pass its own client
 * runs on `client` — one server session, inside the transaction that client has open — instead of a pool connection.
 * The workforce lock uses it so that every write made under the lock commits or rolls back with the lock itself
 * (one COMMIT, no gap between a fence and the commit; standalone statements included).
 *
 * Autocommit is emulated with savepoints, so a failing statement or transaction() behaves as it would on its own
 * connection: only its own work is undone, and the caller sees the same error. Statements on the bound session are
 * serialized (a mutex), because savepoints on one session must not interleave; code inside a transaction() callback
 * runs within that savepoint, as it would inside a normal transaction.
 */
interface Binding { client: PoolClient; tail: Promise<void>; seq: number; mapError: (e: unknown) => unknown }
const bound = new AsyncLocalStorage<{ b: Binding; inTx: boolean }>();

export function withBoundSession<T>(client: PoolClient, fn: () => Promise<T>, mapError: (e: unknown) => unknown = (e) => e): Promise<T> {
  return bound.run({ b: { client, tail: Promise.resolve(), seq: 0, mapError }, inTx: false }, fn);
}

async function serialized<T>(b: Binding, work: () => Promise<T>): Promise<T> {
  const previous = b.tail;
  let release!: () => void;
  b.tail = new Promise<void>((r) => { release = r; });
  await previous;
  try { return await work(); } finally { release(); }
}

/** Runs work inside a fresh savepoint on the bound session; rolls back to it on error. */
async function inSavepoint<T>(b: Binding, work: () => Promise<T>): Promise<T> {
  const sp = `nexus_sp_${++b.seq}`;
  try {
    await b.client.query(`SAVEPOINT ${sp}`);
  } catch (e) {
    throw b.mapError(e);
  }
  try {
    const r = await work();
    await b.client.query(`RELEASE SAVEPOINT ${sp}`);
    return r;
  } catch (e) {
    await b.client.query(`ROLLBACK TO SAVEPOINT ${sp}`).then(() => b.client.query(`RELEASE SAVEPOINT ${sp}`)).catch(() => {});
    throw b.mapError(e);
  }
}

export async function query<T extends QueryResultRow = QueryResultRow>(
  text: string,
  params: unknown[] = [],
  client?: Queryable,
): Promise<T[]> {
  if (!client) {
    const ctx = bound.getStore();
    if (ctx) {
      const { b } = ctx;
      if (ctx.inTx) return (await b.client.query<T>(text, params as unknown[]).catch((e) => { throw b.mapError(e); })).rows;
      return serialized(b, () => inSavepoint(b, async () => (await b.client.query<T>(text, params as unknown[])).rows));
    }
  }
  const res = await (client ?? getPool()).query<T>(text, params as unknown[]);
  return res.rows;
}

export async function queryOne<T extends QueryResultRow = QueryResultRow>(
  text: string,
  params: unknown[] = [],
  client?: Queryable,
): Promise<T | null> {
  const rows = await query<T>(text, params, client);
  return rows[0] ?? null;
}

export async function transaction<T>(fn: (client: PoolClient) => Promise<T>): Promise<T> {
  const ctx = bound.getStore();
  if (ctx) {
    const { b } = ctx;
    const run = () => inSavepoint(b, () => bound.run({ b, inTx: true }, () => fn(b.client)));
    return ctx.inTx ? run() : serialized(b, run);
  }
  const client = await getPool().connect();
  try {
    await client.query("BEGIN");
    const result = await fn(client);
    await client.query("COMMIT");
    return result;
  } catch (e) {
    await client.query("ROLLBACK").catch(() => {});
    throw e;
  } finally {
    client.release();
  }
}

/** Format a JS number[] as a pgvector literal. */
export function toVector(v: number[]): string {
  return `[${v.map((x) => (Number.isFinite(x) ? x : 0)).join(",")}]`;
}
