import { Client } from "pg";
import { describe, expect, it } from "vitest";

/**
 * Phase 3B.1 Task 4: proves the restricted application runtime role (distinct from the
 * migration/owner role) can do ordinary business-data work but nothing else.
 *
 * The role itself is NOT created by this test (creating a role needs CREATEROLE/superuser,
 * which the test-running role intentionally lacks). An operator creates it once, locally, via:
 *   sudo -u postgres psql -d <disposable db, already migrated> \
 *     -v runtime_role=nexus_app_runtime -v runtime_password="'<local-only>'" \
 *     -v owner_role=nexus_test_runner -v DBNAME=<disposable db> \
 *     -f scripts/test-db/restricted-runtime-role.sql
 * then points RUNTIME_ROLE_TEST_DATABASE_URL at it. Skipped (not failed) when that var is unset,
 * the same convention WORKFORCE_LOCK_POOLER_URL already uses for the pooler-only tests.
 */
const RUNTIME_URL = process.env.RUNTIME_ROLE_TEST_DATABASE_URL;

describe.skipIf(!RUNTIME_URL)("restricted application runtime role", () => {
  const connect = () => new Client({ connectionString: RUNTIME_URL, connectionTimeoutMillis: 5000 });

  it("can read and write ordinary business data", async () => {
    const c = connect();
    await c.connect();
    try {
      const email = `role-test-${Date.now()}@example.com`;
      await c.query("INSERT INTO users (email, name, password_hash) VALUES ($1, $2, $3)", [email, "Role Test", "x"]);
      const r = await c.query("SELECT email FROM users WHERE email = $1", [email]);
      expect(r.rows).toHaveLength(1);
      await c.query("UPDATE users SET name = $1 WHERE email = $2", ["Role Test Updated", email]);
      await c.query("DELETE FROM users WHERE email = $1", [email]);
    } finally {
      await c.end();
    }
  });

  it("cannot create a table (no schema-level CREATE)", async () => {
    const c = connect();
    await c.connect();
    try {
      await expect(c.query("CREATE TABLE evil_table (id int)")).rejects.toMatchObject({ code: "42501" });
    } finally {
      await c.end();
    }
  });

  it("cannot alter a protected application table (not its owner)", async () => {
    const c = connect();
    await c.connect();
    try {
      await expect(c.query("ALTER TABLE users ADD COLUMN evil text")).rejects.toThrow();
    } finally {
      await c.end();
    }
  });

  it("cannot drop a protected application table (not its owner)", async () => {
    const c = connect();
    await c.connect();
    try {
      await expect(c.query("DROP TABLE users")).rejects.toThrow();
    } finally {
      await c.end();
    }
  });

  it("cannot create an extension (no schema-level CREATE)", async () => {
    const c = connect();
    await c.connect();
    try {
      await expect(c.query("CREATE EXTENSION hstore")).rejects.toMatchObject({ code: "42501" });
    } finally {
      await c.end();
    }
  });

  it("cannot escalate to the migration/owner role via SET ROLE", async () => {
    const c = connect();
    await c.connect();
    try {
      await expect(c.query("SET ROLE nexus_test_runner")).rejects.toMatchObject({ code: "42501" });
      const r = await c.query("SELECT current_user AS u");
      expect(r.rows[0].u).toBe("nexus_app_runtime");
    } finally {
      await c.end();
    }
  });

  it("is not a superuser and cannot create roles or databases", async () => {
    const c = connect();
    await c.connect();
    try {
      const r = await c.query<{ rolsuper: boolean; rolcreaterole: boolean; rolcreatedb: boolean }>(
        "SELECT rolsuper, rolcreaterole, rolcreatedb FROM pg_roles WHERE rolname = current_user",
      );
      expect(r.rows[0]).toEqual({ rolsuper: false, rolcreaterole: false, rolcreatedb: false });
    } finally {
      await c.end();
    }
  });
});
