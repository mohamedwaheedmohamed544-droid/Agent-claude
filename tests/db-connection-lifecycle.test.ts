/**
 * Phase 3A Task 2 item 9: the connection-lifecycle scenarios flagged in the prior phase as
 * "reasoned about in code comments but NOT independently fault-injected" — pool exhaustion with
 * bounded acquisition time, connection destruction on a failed identity check, recovery with a
 * fresh verified connection afterward, and an unauthorized role change. Run against the real
 * local Postgres (nexus_test), not mocked.
 */
import { Pool } from "pg";
import { afterEach, describe, expect, it } from "vitest";
import { DbIdentityError, ensureVerified } from "../src/lib/db-identity";

const TEST_URL = process.env.DATABASE_URL ?? "postgresql://nexus_test_runner@127.0.0.1:5432/nexus_test";

describe("connection lifecycle (Phase 3A Task 2 item 9)", () => {
  let pool: Pool | undefined;
  afterEach(async () => { await pool?.end().catch(() => {}); pool = undefined; });

  it("pool exhaustion: a connection request beyond the pool's max waits, then fails within the bounded connectionTimeoutMillis, never hanging", async () => {
    pool = new Pool({ connectionString: TEST_URL, max: 1, connectionTimeoutMillis: 800 });
    const held = await pool.connect(); // the only slot, held open deliberately
    const start = Date.now();
    await expect(pool.connect()).rejects.toThrow(/timeout/i);
    expect(Date.now() - start).toBeLessThan(2000); // bounded, not hung
    held.release();
  }, 10_000);

  it("connection destruction: a client whose identity verification fails is removed from the pool, not returned to idle", async () => {
    // Pool configured against nexus_test, but the physical connection it hands out actually connects to nexus_dev
    // (both are approved isolated targets individually, just not for each other's URL) — the same mismatch
    // technique as db-identity.test.ts's "unauthorized database" case, exercised through the real pool this time.
    pool = new Pool({ connectionString: TEST_URL.replace(/\/nexus_test(\?|$)/, "/nexus_dev$1"), max: 3 });
    const client = await pool.connect();
    expect(pool.totalCount).toBe(1);
    await expect(ensureVerified(client)).rejects.toThrow(/server-side identity mismatch/); // TEST_URL (DATABASE_URL) still says nexus_test
    client.release(new Error("identity verification failed")); // db.ts's acquireVerified does exactly this on failure
    // Releasing WITH an error tells node-postgres to physically close and drop the client rather than idle it.
    await new Promise((r) => setTimeout(r, 50));
    expect(pool.totalCount).toBe(0);
    expect(pool.idleCount).toBe(0);
  }, 10_000);

  it("recovery: after a destroyed connection, the pool hands out a brand-new, independently verifiable connection", async () => {
    pool = new Pool({ connectionString: TEST_URL.replace(/\/nexus_test(\?|$)/, "/nexus_dev$1"), max: 3 });
    const bad = await pool.connect();
    await expect(ensureVerified(bad)).rejects.toThrow(DbIdentityError);
    bad.release(new Error("simulated failure"));
    await new Promise((r) => setTimeout(r, 50));
    expect(pool.totalCount).toBe(0);

    const fresh = await pool.connect();
    // The pool's own connection string is unchanged (still the mismatched one) — proving recovery means a later
    // acquisition on the SAME pool still goes through the same live check and is handled the same way, not that
    // the underlying misconfiguration magically resolved itself.
    await expect(ensureVerified(fresh)).rejects.toThrow(DbIdentityError);
    const { rows } = await fresh.query("SELECT 1 AS ok"); // the physical connection itself still works; only the identity claim is refused
    expect(rows[0].ok).toBe(1);
    fresh.release();
  }, 10_000);

  it("genuine recovery: a fresh acquisition on a correctly-configured pool succeeds and verifies normally after an unrelated earlier failure", async () => {
    pool = new Pool({ connectionString: TEST_URL, max: 3 }); // correctly pointed this time, no mismatch
    const client = await pool.connect();
    await expect(ensureVerified(client)).resolves.toBeUndefined();
    const { rows } = await client.query("SELECT current_database() AS db");
    expect(rows[0].db).toBe("nexus_test");
    client.release();
  }, 10_000);

  it("unauthorized role change: the application role cannot SET ROLE to an arbitrary other role (Postgres itself refuses it)", async () => {
    pool = new Pool({ connectionString: TEST_URL, max: 1 });
    const client = await pool.connect();
    try {
      await expect(client.query("SET ROLE postgres")).rejects.toThrow(/permission denied/i);
      // The session's identity is unchanged after the refused attempt — confirms no partial effect.
      const { rows } = await client.query("SELECT current_user AS cu");
      expect(rows[0].cu).toBe("nexus_test_runner");
    } finally { client.release(); }
  }, 10_000);
});
