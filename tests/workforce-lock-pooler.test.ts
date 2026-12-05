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
import { getPool, query, transaction } from "@/lib/db";
import { createAgent, getAgentRecord, updateAgent } from "@/lib/agents/registry";
import { makeUser } from "./helpers";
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

  // ---- Commit boundaries when the lock connection is lost (owner item 4) ----
  const killLockSession = async (ws: string) => {
    const r = await query<{ pid: number }>(
      `SELECT pid FROM pg_locks WHERE locktype='advisory' AND granted
         AND classid = ((hashtext($1)::bigint >> 32) & 4294967295)::oid AND objid = (hashtext($1)::bigint & 4294967295)::oid`, [`workforce:${ws}`]);
    expect(r).toHaveLength(1);
    await query("SELECT pg_terminate_backend($1)", [r[0].pid]);
    await new Promise((res) => setTimeout(res, 300));
  };
  const marker = (ws: string, tag: string) => query("SELECT 1 FROM audit_logs WHERE workspace_id=$1 AND action=$2", [ws, tag]);

  it("a write transaction in flight when the lock is lost does not commit (fenced at the commit boundary)", async () => {
    lockPoolFor(url);
    const u = await makeUser("Lock fence in flight");
    let inside!: () => void; const reached = new Promise<void>((r) => { inside = r; });
    let resume!: () => void; const gate = new Promise<void>((r) => { resume = r; });
    const holder = withWorkforceLock(u.workspaceId, () => transaction(async (c) => {
      await c.query("INSERT INTO audit_logs(workspace_id, actor_type, action) VALUES ($1,'system','lockfence.inflight')", [u.workspaceId]);
      inside();
      await gate; // the lock is lost while this transaction is open and has written
    }));
    await reached;
    await killLockSession(u.workspaceId);
    resume();
    await expect(holder).rejects.toMatchObject({ code: "workforce_lock_lost" });
    expect(await marker(u.workspaceId, "lockfence.inflight")).toHaveLength(0); // rolled back
  }, 60_000);

  it("nothing written under a lost lock commits — including earlier finished steps and standalone statements", async () => {
    lockPoolFor(url);
    const u = await makeUser("Lock bound atomic");
    const original = (await getAgentRecord(u.workspaceId, "research"))!.description;
    let resume!: () => void; const gate = new Promise<void>((r) => { resume = r; });
    let ready!: () => void; const before = new Promise<void>((r) => { ready = r; });
    let second: unknown = "unset";
    const holder = withWorkforceLock(u.workspaceId, async () => {
      await updateAgent(u.workspaceId, u.userId, "research", { description: "finished step" }, "edit"); // a finished step
      await query("INSERT INTO audit_logs(workspace_id, actor_type, action) VALUES ($1,'system','lockbound.standalone')", [u.workspaceId]); // standalone
      ready();
      await gate;
      try { await updateAgent(u.workspaceId, u.userId, "research", { description: "after loss" }, "edit"); second = "applied"; }
      catch (e) { second = (e as { code?: string }).code; }
    });
    await before;
    await killLockSession(u.workspaceId);
    resume();
    await expect(holder).rejects.toMatchObject({ code: "workforce_lock_lost" });
    expect(second).toBe("workforce_lock_lost");
    expect((await getAgentRecord(u.workspaceId, "research"))!.description).toBe(original); // the finished step did not commit
    expect(await marker(u.workspaceId, "lockbound.standalone")).toHaveLength(0); // nor did the standalone statement
  }, 60_000);

  it("a successful holder commits everything at once; outside readers see nothing before, everything after", async () => {
    lockPoolFor(url);
    const u = await makeUser("Lock bound visibility");
    let resume!: () => void; const gate = new Promise<void>((r) => { resume = r; });
    let ready!: () => void; const written = new Promise<void>((r) => { ready = r; });
    const holder = withWorkforceLock(u.workspaceId, async () => {
      await updateAgent(u.workspaceId, u.userId, "research", { description: "atomic update" }, "edit");
      await query("INSERT INTO audit_logs(workspace_id, actor_type, action) VALUES ($1,'system','lockbound.visible')", [u.workspaceId]);
      expect((await getAgentRecord(u.workspaceId, "research"))!.description).toBe("atomic update"); // the holder sees its own writes
      ready();
      await gate;
      return "done";
    });
    await written;
    const outside = await getPool().query("SELECT count(*)::int AS n FROM audit_logs WHERE workspace_id=$1 AND action='lockbound.visible'", [u.workspaceId]);
    expect(outside.rows[0].n).toBe(0); // not visible before the commit
    resume();
    await expect(holder).resolves.toBe("done");
    expect(await marker(u.workspaceId, "lockbound.visible")).toHaveLength(1);
    expect((await getAgentRecord(u.workspaceId, "research"))!.description).toBe("atomic update");
  }, 60_000);

  it("a failing statement inside the holder undoes only itself (autocommit emulation), and the holder continues", async () => {
    lockPoolFor(url);
    const u = await makeUser("Lock bound savepoint");
    const r = await withWorkforceLock(u.workspaceId, async () => {
      await query("INSERT INTO audit_logs(workspace_id, actor_type, action) VALUES ($1,'system','lockbound.kept')", [u.workspaceId]);
      await expect(query("SELECT 1/0")).rejects.toThrow(/division by zero/);
      await expect(transaction(async (c) => {
        await c.query("INSERT INTO audit_logs(workspace_id, actor_type, action) VALUES ($1,'system','lockbound.undone')", [u.workspaceId]);
        throw new Error("step failed");
      })).rejects.toThrow("step failed");
      await query("INSERT INTO audit_logs(workspace_id, actor_type, action) VALUES ($1,'system','lockbound.after')", [u.workspaceId]);
      return "ok";
    });
    expect(r).toBe("ok");
    expect(await marker(u.workspaceId, "lockbound.kept")).toHaveLength(1);
    expect(await marker(u.workspaceId, "lockbound.undone")).toHaveLength(0);
    expect(await marker(u.workspaceId, "lockbound.after")).toHaveLength(1);
  }, 60_000);

  it("parallel writes inside one holder are serialized on the session and all commit", async () => {
    lockPoolFor(url);
    const u = await makeUser("Lock bound parallel");
    await withWorkforceLock(u.workspaceId, () => Promise.all(Array.from({ length: 10 }, (_, i) =>
      i % 2 ? query("INSERT INTO audit_logs(workspace_id, actor_type, action) VALUES ($1,'system','lockbound.par')", [u.workspaceId])
        : transaction((c) => c.query("INSERT INTO audit_logs(workspace_id, actor_type, action) VALUES ($1,'system','lockbound.par')", [u.workspaceId])))));
    expect(await marker(u.workspaceId, "lockbound.par")).toHaveLength(10);
  }, 60_000);

  it("a real agent creation in flight is rolled back as a whole when the lock is lost before it commits", async () => {
    lockPoolFor(url);
    const u = await makeUser("Lock fence create");
    const { defaultConfig } = await import("@/lib/agents/catalog");
    // Hold the agent creation's transaction open after its agent row is inserted: a test session takes the
    // per-department desk lock that createAgent's transaction acquires next, so the workforce lock can be lost while
    // that transaction is in flight.
    const dept = await query<{ id: string }>("SELECT id FROM departments WHERE workspace_id=$1 AND key='research'", [u.workspaceId]);
    const blocker = await getPool().connect();
    await blocker.query("SELECT pg_advisory_lock(hashtext($1))", [`desk:${dept[0].id}`]);
    const base = defaultConfig({ nameAr: "عميل", nameEn: "Fenced Agent" });
    const holder = withWorkforceLock(u.workspaceId, () => createAgent(u.workspaceId, u.userId, { ...base, office: { ...base.office, departmentKey: "research" } }));
    holder.catch(() => {}); // asserted below
    await new Promise((r) => setTimeout(r, 400)); // createAgent is now waiting inside its transaction, or before it
    await killLockSession(u.workspaceId);
    await blocker.query("SELECT pg_advisory_unlock(hashtext($1))", [`desk:${dept[0].id}`]); blocker.release();
    await expect(holder).rejects.toMatchObject({ code: "workforce_lock_lost" });
    expect(await query("SELECT 1 FROM agents WHERE workspace_id=$1 AND name='Fenced Agent'", [u.workspaceId])).toHaveLength(0);
  }, 60_000);
});

