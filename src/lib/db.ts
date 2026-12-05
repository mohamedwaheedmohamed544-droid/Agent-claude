import { AsyncLocalStorage } from "node:async_hooks";
import { Pool, type PoolClient, type QueryResultRow } from "pg";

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

export async function query<T extends QueryResultRow = QueryResultRow>(
  text: string,
  params: unknown[] = [],
  client?: Queryable,
): Promise<T[]> {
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

/**
 * Checks that must pass inside a transaction immediately before it commits, for every transaction started in the
 * current async context (e.g. the workforce lock's fence: the lock must still be held). A failing check throws, and
 * the transaction is rolled back. Outside such a context nothing runs.
 */
type PreCommitCheck = (client: PoolClient) => Promise<void>;
const preCommitChecks = new AsyncLocalStorage<readonly PreCommitCheck[]>();
export function withPreCommitCheck<T>(check: PreCommitCheck, fn: () => Promise<T>): Promise<T> {
  return preCommitChecks.run([...(preCommitChecks.getStore() ?? []), check], fn);
}

export async function transaction<T>(fn: (client: PoolClient) => Promise<T>): Promise<T> {
  const client = await getPool().connect();
  try {
    await client.query("BEGIN");
    const result = await fn(client);
    for (const check of preCommitChecks.getStore() ?? []) await check(client);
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
