import { execFile } from "node:child_process";
import path from "node:path";
import { promisify } from "node:util";
import { Client } from "pg";
import { describe, expect, it } from "vitest";

/**
 * Phase 3B.1 (final corrections) Task 3: demonstrates actual environment-specific permission
 * differences, not just the generic restricted-role probes in runtime-role-restriction.test.ts.
 *
 * Needs the same operator-created fixtures as that file (nexus_app_runtime — "Production runtime"
 * pattern) PLUS a read-only shared-Preview role, created once via:
 *   sudo -u postgres psql -d <disposable db, already migrated> \
 *     -v runtime_role=nexus_preview_shared_runtime -v runtime_password="'<local-only>'" \
 *     -v owner_role=nexus_test_runner -v DBNAME=<disposable db> \
 *     -f scripts/test-db/shared-preview-readonly-role.sql
 * Skipped (not failed) when the env vars are unset.
 */
const RUNTIME_URL = process.env.RUNTIME_ROLE_TEST_DATABASE_URL;
const PREVIEW_URL = process.env.PREVIEW_SHARED_ROLE_TEST_DATABASE_URL;
const OWNER_URL = process.env.RUNTIME_ROLE_TEST_OWNER_URL; // the migration/owner role, same database
const exec = promisify(execFile);
const TSX = path.join(process.cwd(), "node_modules", ".bin", "tsx");

describe.skipIf(!RUNTIME_URL)("Production-pattern runtime role: DML without DDL or ownership", () => {
  it("required application DML works", async () => {
    const c = new Client({ connectionString: RUNTIME_URL });
    await c.connect();
    try {
      const email = `env-priv-${Date.now()}@example.com`;
      await c.query("INSERT INTO users (email, name, password_hash) VALUES ($1, $2, $3)", [email, "n", "x"]);
      await c.query("UPDATE users SET name = 'n2' WHERE email = $1", [email]);
      await c.query("DELETE FROM users WHERE email = $1", [email]);
    } finally {
      await c.end();
    }
  });

  it.runIf(OWNER_URL)("default privileges grant DML — never DDL or ownership — on a table the migration role creates AFTER the fixture is applied", async () => {
    const owner = new Client({ connectionString: OWNER_URL });
    await owner.connect();
    const table = `_dp_dml_${Date.now()}`;
    try {
      await owner.query(`CREATE TABLE ${table} (id int primary key)`);
    } finally {
      await owner.end();
    }
    const runtime = new Client({ connectionString: RUNTIME_URL });
    await runtime.connect();
    try {
      await runtime.query(`INSERT INTO ${table} VALUES (1)`); // DML: must work automatically, no manual GRANT
      await expect(runtime.query(`ALTER TABLE ${table} ADD COLUMN evil text`)).rejects.toThrow(); // DDL: must not
    } finally {
      await runtime.end();
    }
  });
});

describe.skipIf(!PREVIEW_URL)("shared-Preview runtime role: read-only, restricted-write enforced", () => {
  const connect = () => new Client({ connectionString: PREVIEW_URL });

  it("ordinary SELECT-based smoke checks work", async () => {
    const c = connect();
    await c.connect();
    try {
      await expect(c.query("SELECT count(*) FROM users")).resolves.toBeDefined();
    } finally {
      await c.end();
    }
  });

  it("DELETE is rejected (no unauthorized shared-Preview write)", async () => {
    const c = connect();
    await c.connect();
    try {
      await expect(c.query("DELETE FROM users")).rejects.toMatchObject({ code: "42501" });
    } finally {
      await c.end();
    }
  });

  it("INSERT is rejected (no uncontrolled seeding on a shared target)", async () => {
    const c = connect();
    await c.connect();
    try {
      await expect(c.query("INSERT INTO users (email, name, password_hash) VALUES ('x@example.com','x','x')")).rejects.toMatchObject({ code: "42501" });
    } finally {
      await c.end();
    }
  });

  it("schema mutation is rejected", async () => {
    const c = connect();
    await c.connect();
    try {
      await expect(c.query("ALTER TABLE users ADD COLUMN evil text")).rejects.toThrow();
    } finally {
      await c.end();
    }
  });

  it("cannot escalate to the migration/owner role", async () => {
    const c = connect();
    await c.connect();
    try {
      await expect(c.query("SET ROLE nexus_test_runner")).rejects.toMatchObject({ code: "42501" });
    } finally {
      await c.end();
    }
  });
});

describe.skipIf(!RUNTIME_URL)("migration guard: a runtime role is rejected before any migration or destructive operation runs", () => {
  async function run(script: string, url: string) {
    try {
      const r = await exec(TSX, [path.join(process.cwd(), "scripts", script)], {
        env: { ...process.env, DATABASE_URL: url, MIGRATION_CONTEXT: "local", MIGRATE_ALLOW_NON_PRODUCTION: "1", NODE_ENV: "test" } as NodeJS.ProcessEnv,
        timeout: 15_000,
      });
      return { code: 0, out: r.stdout + r.stderr };
    } catch (e) {
      const x = e as { code: number; stdout: string; stderr: string };
      return { code: x.code, out: x.stdout + x.stderr };
    }
  }

  it("scripts/migrate.ts refuses the restricted runtime role at the guard, before connecting to migrate (GD12)", async () => {
    const r = await run("migrate.ts", RUNTIME_URL!);
    expect(r.code).not.toBe(0);
    expect(r.out).toMatch(/GD12.*not migrations/i);
  }, 20_000);

  it("scripts/reset-accounts.ts refuses the restricted runtime role at the guard, before connecting to delete anything (GD12)", async () => {
    const r = await run("reset-accounts.ts", RUNTIME_URL!);
    expect(r.code).not.toBe(0);
    expect(r.out).toMatch(/GD12.*not destructive operations/i);
  }, 20_000);
});
