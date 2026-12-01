/**
 * Platform audit log (Super Admin blueprint, Phase 1 step 3): append-only in the database, tamper-evident hash chain,
 * entries committed atomically with the action, and the events that must be recorded. Real PostgreSQL.
 */
import { describe, expect, it } from "vitest";
import { query, queryOne, transaction } from "@/lib/db";
import { listPlatformAudit, platformAudit, verifyPlatformAudit } from "@/lib/platform/audit";
import { confirmEnrollment, startEnrollment } from "@/lib/auth/mfa";
import { MAX_FAILURES, recordLoginFailure } from "@/lib/auth/lockout";
import { timeStep, totpAt } from "@/lib/auth/totp";
import { makeUser } from "./helpers";

const entriesFor = async (targetId: string) =>
  (await query<{ action: string; actor_label: string; actor_user_id: string | null; reason: string | null; metadata: Record<string, unknown> }>(
    "SELECT action, actor_label, actor_user_id, reason, metadata FROM platform_audit_log WHERE target_id=$1 ORDER BY id", [targetId]));
class Rollback extends Error {}
const inRolledBackTx = async (fn: (c: import("pg").PoolClient) => Promise<void>) => {
  await transaction(async (c) => { await fn(c); throw new Rollback(); }).catch((e) => { if (!(e instanceof Rollback)) throw e; });
};

describe("Recording", () => {
  it("secrets in metadata are redacted", async () => {
    const id = `t-${Date.now()}`;
    await platformAudit({ actorLabel: "system", action: "test.redaction", targetId: id, metadata: { note: "key sk-ant-api03-abcdefghijklmnopqrstuvwxyz0123456789" } });
    expect(JSON.stringify((await entriesFor(id))[0].metadata)).not.toContain("abcdefghijklmnopqrstuvwxyz0123456789");
  });
});

describe("Immutability and integrity", () => {
  it("UPDATE, DELETE and TRUNCATE are rejected by the database", async () => {
    await platformAudit({ actorLabel: "system", action: "test.immutable" });
    await expect(query("UPDATE platform_audit_log SET reason='edited'")).rejects.toThrow(/append-only/);
    await expect(query("DELETE FROM platform_audit_log")).rejects.toThrow(/append-only/);
    await expect(query("TRUNCATE platform_audit_log")).rejects.toThrow(/append-only/);
  });

  it("the hash chain verifies, and detects edited, deleted and forged entries even with the triggers bypassed", async () => {
    for (let i = 0; i < 3; i++) await platformAudit({ actorLabel: "system", action: "test.chain", metadata: { i } });
    expect(await verifyPlatformAudit()).toMatchObject({ ok: true, firstBadId: null });
    const ids = (await query<{ id: string }>("SELECT id FROM platform_audit_log ORDER BY id DESC LIMIT 3")).map((r) => String(r.id)).reverse();

    await inRolledBackTx(async (c) => {
      await c.query("ALTER TABLE platform_audit_log DISABLE TRIGGER USER");
      await c.query("UPDATE platform_audit_log SET reason='rewritten' WHERE id=$1", [ids[1]]);
      expect(await verifyPlatformAudit(c)).toMatchObject({ ok: false, firstBadId: ids[1], problem: expect.stringMatching(/hash/) });
    });
    await inRolledBackTx(async (c) => {
      await c.query("ALTER TABLE platform_audit_log DISABLE TRIGGER USER");
      await c.query("DELETE FROM platform_audit_log WHERE id=$1", [ids[1]]);
      expect(await verifyPlatformAudit(c)).toMatchObject({ ok: false, firstBadId: ids[2], problem: expect.stringMatching(/chain/) });
    });
    await inRolledBackTx(async (c) => {
      // A forged row with a self-consistent hash still breaks the chain for the entry after it.
      const last = await c.query("SELECT hash FROM platform_audit_log WHERE id=$1", [ids[0]]);
      await c.query(`INSERT INTO platform_audit_log(occurred_at, actor_label, action, prev_hash, hash) VALUES (now(), 'x', 'forged', $1, $2)`,
        [last.rows[0].hash, "f".repeat(64)]);
      expect((await verifyPlatformAudit(c)).ok).toBe(false);
    });
    expect((await verifyPlatformAudit()).ok).toBe(true); // nothing above was committed
  });

  it("concurrent appends keep a single valid chain", async () => {
    await Promise.all(Array.from({ length: 20 }, (_, i) => platformAudit({ actorLabel: "system", action: "test.concurrent", metadata: { i } })));
    expect((await verifyPlatformAudit()).ok).toBe(true);
    const dupPrev = await queryOne<{ n: number }>("SELECT count(*)::int AS n FROM (SELECT prev_hash FROM platform_audit_log GROUP BY prev_hash HAVING count(*) > 1) d");
    expect(dupPrev!.n).toBe(0);
  });
});

describe("Security events", () => {
  it("customers' MFA and lockouts do not go to the platform log", async () => {
    const u = await makeUser("Customer");
    const { secret } = await startEnrollment(u.userId, u.email, "password12345");
    await confirmEnrollment(u.userId, totpAt(secret, timeStep() - 1), null);
    for (let i = 0; i < MAX_FAILURES; i++) await recordLoginFailure(u.email);
    expect(await entriesFor(u.userId)).toHaveLength(0);
  });

  it("lists newest first with paging and filters", async () => {
    for (let i = 0; i < 3; i++) await platformAudit({ actorLabel: "system", action: "test.paging", metadata: { i } });
    const page1 = await listPlatformAudit({ action: "test.paging", limit: 2 });
    expect(page1.map((e) => e.metadata.i)).toEqual([2, 1]);
    const page2 = await listPlatformAudit({ action: "test.paging", limit: 2, before: page1[1].id });
    expect(page2[0].metadata.i).toBe(0);
  });
});
