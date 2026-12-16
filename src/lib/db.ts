import type { PoolClient, QueryResultRow } from "pg";
import { acquireVerified, normalizeSslMode } from "./db-identity";

export { normalizeSslMode };

export type Queryable = Pick<PoolClient, "query">;

/**
 * Pool creation, binding, and the live-verification gate all live in src/lib/db-identity.ts now (Phase 3B.1
 * C-01..C-04): no raw Pool is created, held, or exported from this file. acquireVerified() there is the only way
 * to obtain a connected, live-verified client — query()/queryOne()/transaction() below are unchanged in behavior
 * and contract, just now delegating the connect+verify step instead of doing it locally.
 */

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
