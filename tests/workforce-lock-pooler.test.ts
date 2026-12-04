/**
 * Workforce lock validation for Neon / Vercel (owner request): the lock must serialize across processes and instances,
 * through a direct endpoint AND through a transaction-mode pooler (PgBouncer, as behind Neon's pooled endpoint), fail
 * closed when its connection is lost, always release, bound its waits and use few connections.
 *
 * Targets: the guarded local test database (direct), and WORKFORCE_LOCK_POOLER_URL when set (a local PgBouncer in
 * transaction mode in front of the same database; see docs/personalization/WORKFORCE_LOCK_VALIDATION.md). Only
 * advisory locks are taken through the pooler; no table is read or written through it.
 */
import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import path from "node:path";
import { promisify } from "node:util";
import { Pool } from "pg";
import { afterAll, describe, expect, it } from "vitest";
import { getPool, query } from "@/lib/db";
import { holdsWorkforceLock, setWorkforceLockPoolForTesting, withWorkforceLock } from "@/lib/agents/workforce-lock";

const run = promisify(execFile);
const TSX = path.join(process.cwd(), "node_modules", ".bin", "tsx");
const CHILD = path.join(process.cwd(), "tests", "workforce-lock-child.ts");
const DIRECT = process.env.DATABASE_URL!;
const POOLER = process.env.WORKFORCE_LOCK_POOLER_URL;

const targets: Array<[string, string]> = [["direct", DIRECT]];
if (POOLER) targets.push(["pooler (transaction mode)", POOLER]);
else console.warn("[workforce-lock] WORKFORCE_LOCK_POOLER_URL not set: pooler cases not run");

type ChildResult = { ok: boolean; requested: number; start?: number; end?: number; failedAt?: number; code?: string };
async function child(url: string, ws: string, holdMs: number, env: Record<string, string> = {}): Promise<ChildResult> {
  const { stdout } = await run(TSX, [CHILD, ws, String(holdMs)], { env: { ...process.env, ...env, DATABASE_URL: url }, timeout: 120_000 });
  return JSON.parse(stdout.trim().split("\n").pop()!);
}

/** Advisory locks currently held for a workspace's workforce key (seen on the server, via the direct connection). */
async function heldLocks(ws: string): Promise<number> {
  const r = await query<{ n: number }>(
    `SELECT count(*)::int AS n FROM pg_locks WHERE locktype='advisory' AND granted
       AND classid = ((hashtext($1)::bigint >> 32) & 4294967295)::oid AND objid = (hashtext($1)::bigint & 4294967295)::oid`, [`workforce:${ws}`]);
  return r[0].n;
}

const pools: Pool[] = [];
function lockPoolFor(url: string, max = 2): Pool {
  const p = new Pool({ connectionString: url, max, idleTimeoutMillis: 5_000, connectionTimeoutMillis: 60_000 });
  pools.push(p);
  setWorkforceLockPoolForTesting(p);
  return p;
}
afterAll(async () => {
  setWorkforceLockPoolForTesting(undefined);
  await Promise.all(pools.map((p) => p.end().catch(() => {})));
});

const overlaps = (xs: ChildResult[]) => {
  const s = [...xs].sort((a, b) => a.start! - b.start!);
  return s.some((x, i) => i > 0 && x.start! < s[i - 1].end!);
};

describe.each(targets)("workforce lock through %s", (_name, url) => {
  it("serializes separate OS processes (as separate server instances)", async () => {
    const ws = randomUUID();
    const results = await Promise.all([1, 2, 3, 4].map(() => child(url, ws, 400)));
    expect(results.every((r) => r.ok)).toBe(true);
    expect(overlaps(results)).toBe(false);
  }, 120_000);

  it("serializes this process against another process", async () => {
    lockPoolFor(url);
    const ws = randomUUID();
    let mine = { start: 0, end: 0 };
    const local = withWorkforceLock(ws, async () => { const start = Date.now(); await new Promise((r) => setTimeout(r, 1_500)); mine = { start, end: Date.now() }; });
    await new Promise((r) => setTimeout(r, 200));
    const other = await child(url, ws, 100);
    await local;
    expect(other.ok).toBe(true);
    expect(other.start!).toBeGreaterThanOrEqual(mine.end);
  }, 120_000);

  it("is held on the server exactly while the holder runs, and released after success and after an error", async () => {
    lockPoolFor(url);
    const ws = randomUUID();
    let during = -1;
    await withWorkforceLock(ws, async () => { during = await heldLocks(ws); });
    expect(during).toBe(1);
    expect(await heldLocks(ws)).toBe(0);
    await expect(withWorkforceLock(ws, async () => { throw new Error("boom"); })).rejects.toThrow("boom");
    expect(await heldLocks(ws)).toBe(0);
    const after = await child(url, ws, 10);
    expect(after.ok).toBe(true);
  }, 60_000);

  it("bounds waiting: a waiter in another process gets workforce_busy after the configured wait", async () => {
    lockPoolFor(url);
    const ws = randomUUID();
    let release!: () => void;
    const holding = withWorkforceLock(ws, () => new Promise<void>((r) => { release = r; }));
    await new Promise((r) => setTimeout(r, 200));
    const waiter = await child(url, ws, 10, { WORKFORCE_LOCK_WAIT_MS: "800" });
    release(); await holding;
    expect(waiter).toMatchObject({ ok: false, code: "workforce_busy" });
    const waited = waiter.failedAt! - waiter.requested;
    expect(waited).toBeGreaterThanOrEqual(700);
    expect(waited).toBeLessThan(5_000);
  }, 60_000);

  it("fails closed when the lock connection is lost during a mutation, and the lock is free for others", async () => {
    lockPoolFor(url);
    const ws = randomUUID();
    let continueHolder!: () => void;
    let reentry: unknown = "unset";
    const holder = withWorkforceLock(ws, async () => {
      await new Promise<void>((r) => { continueHolder = r; });
      // A workforce write made by the holder after the loss: must not run without mutual exclusion.
      try { await withWorkforceLock(ws, async () => "wrote"); reentry = "wrote"; } catch (e) { reentry = (e as { code?: string }).code; }
    });
    await new Promise((r) => setTimeout(r, 300));
    // Kill the server session that holds the lock (as a dropped connection, pooler restart or compute restart would).
    const pid = await query<{ pid: number }>(
      `SELECT pid FROM pg_locks WHERE locktype='advisory' AND granted
         AND classid = ((hashtext($1)::bigint >> 32) & 4294967295)::oid AND objid = (hashtext($1)::bigint & 4294967295)::oid`, [`workforce:${ws}`]);
    expect(pid).toHaveLength(1);
    await query("SELECT pg_terminate_backend($1)", [pid[0].pid]);
    await new Promise((r) => setTimeout(r, 500));
    expect(await heldLocks(ws)).toBe(0); // the server released it
    const other = await child(url, ws, 10); // another instance may proceed
    expect(other.ok).toBe(true);
    continueHolder();
    await expect(holder).rejects.toMatchObject({ code: "workforce_lock_lost" });
    expect(reentry).toBe("workforce_lock_lost");
    expect(holdsWorkforceLock(ws)).toBe(false);
    // The next holder in this process gets a fresh connection and works.
    await expect(withWorkforceLock(ws, async () => "ok")).resolves.toBe("ok");
  }, 60_000);

  it("uses at most the lock pool's connections, never the application pool, under concurrent workspaces", async () => {
    const pool = lockPoolFor(url, 2);
    let peak = 0;
    const app = getPool();
    let appWaiting = 0;
    const jobs = Array.from({ length: 6 }, () => randomUUID()).map((ws) => withWorkforceLock(ws, async () => {
      peak = Math.max(peak, pool.totalCount);
      appWaiting = Math.max(appWaiting, app.waitingCount);
      await new Promise((r) => setTimeout(r, 150));
    }));
    await Promise.all(jobs);
    expect(peak).toBeLessThanOrEqual(2);
    expect(appWaiting).toBe(0);
  }, 60_000);
});
