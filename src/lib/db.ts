import { Pool, type PoolClient, type QueryResultRow } from "pg";
import { ensureVerified } from "./db-identity";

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
  const raw = process.env.DATABASE_URL;
  if (!raw) throw new Error("DATABASE_URL is not configured");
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
 * Checks out a connection and runs the server-side identity verification barrier (src/lib/db-identity.ts) before
 * handing it back. A connection that fails verification is destroyed (release(err)), never returned to the idle
 * pool. This is the only place the pool is checked out from in this file — query()/queryOne()/transaction() both
 * go through it, so there is one gate, not two to keep in sync.
 *
 * Exact ordering, documented precisely (Phase 3B.1 correction — this was previously only described loosely):
 *  1. `getPool().connect()` — the real, credential-based TCP/TLS connection to whatever DATABASE_URL names, and
 *     Postgres's own password/role authentication, already happen HERE, using the pg driver directly. Everything
 *     below is an additional, in-application check layered on top of an already-established, already-authenticated
 *     connection — this module does not gate who can open a socket to the database, only whether a socket that
 *     already opened successfully is then allowed to be used for a query.
 *  2. `ensureVerified()` → `authorization()` — the pre-connection, pure, no-I/O config check (fingerprint lookup
 *     against the committed config/migration-targets.json). Despite running syntactically inside step 2, this is
 *     computed and cached ONCE per process (on the first acquisition only, via the module-level `cachedAuthorization`
 *     in db-identity.ts); every later acquisition in the same process reuses the cached verdict instantly, with no
 *     repeat config read.
 *  3. `ensureVerified()` → `verifyLiveConnection()` — one bounded-timeout SQL round-trip on THIS acquisition's
 *     connection (not cached, not skipped, every time), comparing what the server itself reports
 *     (`current_database()`/`current_user`/`session_user`) against step 2's cached expectation. This is the only
 *     step that re-runs on every single acquisition.
 * A connection is only ever handed back to a caller after step 3 has passed for that specific acquisition.
 */
async function acquireVerified(): Promise<PoolClient> {
  const client = await getPool().connect();
  try {
    await ensureVerified(client);
    return client;
  } catch (e) {
    client.release(e as Error);
    throw e;
  }
}

export async function query<T extends QueryResultRow = QueryResultRow>(
  text: string,
  params: unknown[] = [],
  client?: Queryable,
): Promise<T[]> {
  if (client) {
    const res = await client.query<T>(text, params as unknown[]);
    return res.rows;
  }
  const c = await acquireVerified();
  try {
    const res = await c.query<T>(text, params as unknown[]);
    return res.rows;
  } finally {
    c.release();
  }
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
  const client = await acquireVerified();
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
