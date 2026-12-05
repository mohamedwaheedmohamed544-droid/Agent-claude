/**
 * PR-0.0b: the destructive-reset guard refuses every unsafe target, before connecting where possible and on the
 * live connection otherwise. Live checks use the local disposable server from scripts/test-db/provision-local.sh.
 */
import { spawn } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { Client } from "pg";
import {
  acquireRunLock, assertDisposableConnection, checkResetTarget, DANGEROUS_PG_ENV, HOSTED_ENV, resetAndMigrate, sanitizedChildEnv,
  UNIT_TEST_DATABASES,
} from "./db-reset-guard";

const OK_URL = "postgres://nexus_test_runner@127.0.0.1:5432/nexus_test";
const ENV = { NEXUS_ALLOW_TEST_DB_RESET: "1" };
const check = (url: string | undefined, env: Record<string, string | undefined> = ENV, dbs: readonly string[] = UNIT_TEST_DATABASES) =>
  checkResetTarget(url, env, dbs);

describe("checkResetTarget (before any connection)", () => {
  it("accepts exactly the allowlisted local target", () => {
    const r = check(OK_URL);
    expect(r).toMatchObject({ ok: true, target: { host: "127.0.0.1", port: 5432, database: "nexus_test", user: "nexus_test_runner" } });
    expect(check("postgresql://nexus_test_runner@localhost/nexus_test").ok).toBe(true);
    expect(check("postgres://nexus_test_runner@[::1]:5432/nexus_test").ok).toBe(true);
  });

  it("requires the explicit opt-in", () => {
    expect(check(OK_URL, {})).toMatchObject({ ok: false, reason: expect.stringMatching(/NEXUS_ALLOW_TEST_DB_RESET/) });
    expect(check(OK_URL, { NEXUS_ALLOW_TEST_DB_RESET: "true" }).ok).toBe(false);
  });

  it.each(HOSTED_ENV)("refuses when the hosted indicator %s is set", (k) => {
    expect(check(OK_URL, { ...ENV, [k]: "1" })).toMatchObject({ ok: false, reason: expect.stringMatching(/hosted/) });
  });

  it.each(DANGEROUS_PG_ENV)("refuses when the libpq override %s is set", (k) => {
    expect(check(OK_URL, { ...ENV, [k]: "x" })).toMatchObject({ ok: false, reason: expect.stringMatching(k) });
  });

  it.each([
    ["remote host", "postgres://nexus_test_runner@ep-cool-123.eu-central-1.aws.neon.tech/nexus_test"],
    ["pooler host", "postgres://nexus_test_runner@ep-x-pooler.neon.tech:5432/nexus_test"],
    ["host that merely contains 'localhost'", "postgres://nexus_test_runner@localhost.evil.example/nexus_test"],
    ["private network host", "postgres://nexus_test_runner@10.0.0.5/nexus_test"],
    ["other port (a tunnel)", "postgres://nexus_test_runner@127.0.0.1:6543/nexus_test"],
    ["'test' substring is not enough", "postgres://nexus_test_runner@127.0.0.1/production_test"],
    ["production name", "postgres://nexus_test_runner@127.0.0.1/neondb"],
    ["the dev database", "postgres://nexus_test_runner@127.0.0.1/nexus_dev"],
    ["another suite's database", "postgres://nexus_test_runner@127.0.0.1/nexus_e2e"],
    ["superuser", "postgres://postgres@127.0.0.1/nexus_test"],
    ["missing user", "postgres://127.0.0.1/nexus_test"],
    ["query parameters", "postgres://nexus_test_runner@127.0.0.1/nexus_test?host=prod.example.com"],
    ["options parameter", "postgres://nexus_test_runner@127.0.0.1/nexus_test?options=-csearch_path%3Dx"],
    ["sslmode parameter", "postgres://nexus_test_runner@127.0.0.1/nexus_test?sslmode=require"],
    ["fragment", "postgres://nexus_test_runner@127.0.0.1/nexus_test#x"],
    ["not postgres", "mysql://nexus_test_runner@127.0.0.1/nexus_test"],
    ["unparseable", "not a url"],
    ["empty", ""],
  ])("refuses: %s", (_label, url) => {
    expect(check(url).ok).toBe(false);
  });

  it("refuses an undefined URL", () => { expect(check(undefined).ok).toBe(false); });

  it("honours NEXUS_TEST_DB_PORT and nothing else", () => {
    expect(check("postgres://nexus_test_runner@127.0.0.1:55432/nexus_test", { ...ENV, NEXUS_TEST_DB_PORT: "55432" }).ok).toBe(true);
    expect(check(OK_URL, { ...ENV, NEXUS_TEST_DB_PORT: "55432" }).ok).toBe(false);
    expect(check(OK_URL, { ...ENV, NEXUS_TEST_DB_PORT: "5432;x" }).ok).toBe(false);
  });

  it("child processes get the validated URL and no libpq overrides", () => {
    const env = sanitizedChildEnv({ PGHOST: "prod", PGOPTIONS: "x", KEEP: "1", DATABASE_URL: "postgres://prod/db" }, OK_URL);
    expect(env).toMatchObject({ DATABASE_URL: OK_URL, KEEP: "1" });
    expect(env.PGHOST).toBeUndefined();
    expect(env.PGOPTIONS).toBeUndefined();
  });
});

describe("resetAndMigrate refuses before connecting", () => {
  it("does not open a connection when the pre-check fails", async () => {
    // Port 1 has no server: a connection attempt would fail with ECONNREFUSED, not with the guard's message.
    await expect(resetAndMigrate("postgres://nexus_test_runner@127.0.0.1:1/nexus_test", UNIT_TEST_DATABASES, ENV))
      .rejects.toThrow(/Refusing to reset the test database: port 1/);
    await expect(resetAndMigrate(OK_URL, UNIT_TEST_DATABASES, {})).rejects.toThrow(/NEXUS_ALLOW_TEST_DB_RESET/);
  });
});

async function withClient<T>(user: string, database: string, fn: (c: Client) => Promise<T>): Promise<T> {
  const c = new Client({ host: "127.0.0.1", port: 5432, user, database, ssl: false });
  await c.connect();
  try { await c.query("BEGIN"); return await fn(c); } finally { await c.query("ROLLBACK").catch(() => {}); await c.end(); }
}

describe("assertDisposableConnection (on the live connection)", () => {
  it("accepts the provisioned disposable database", async () => {
    await withClient("nexus_test_runner", "nexus_test", (c) => assertDisposableConnection(c, "nexus_test"));
  });

  it("refuses a database without a marker (nexus_dev)", async () => {
    await withClient("nexus_test_runner", "nexus_dev", async (c) => {
      await expect(assertDisposableConnection(c, "nexus_dev")).rejects.toThrow(/marker is missing/);
    });
  });

  it("refuses when connected to a different database than expected", async () => {
    await withClient("nexus_test_runner", "nexus_e2e", async (c) => {
      await expect(assertDisposableConnection(c, "nexus_test")).rejects.toThrow(/unexpected database/);
    });
  });

  it("refuses a superuser connection, even to the right database", async () => {
    await withClient("postgres", "nexus_test", async (c) => {
      await expect(assertDisposableConnection(c, "nexus_test")).rejects.toThrow(/not connected as nexus_test_runner/);
    });
  });

  it("refuses a marker forged by the runner (the runner owns nexus_dev, so it can create one)", async () => {
    await withClient("nexus_test_runner", "nexus_dev", async (c) => {
      await c.query("CREATE SCHEMA nexus_disposable");
      await c.query("CREATE TABLE nexus_disposable.marker (database_name text primary key, purpose text, provisioned_at timestamptz)");
      await c.query("INSERT INTO nexus_disposable.marker VALUES ('nexus_dev', 'forged', now())");
      await expect(assertDisposableConnection(c, "nexus_dev")).rejects.toThrow(/not owned by a superuser/);
    }); // rolled back by withClient
  });

  it("requires superuser-owned provenance of kind 'disposable' (the dev database has provenance of kind 'dev')", async () => {
    await withClient("nexus_test_runner", "nexus_test", async (c) => {
      const { rows } = await c.query("SELECT kind FROM nexus_provision.provenance");
      expect(rows).toEqual([{ kind: "disposable" }]);
    });
    await withClient("nexus_test_runner", "nexus_dev", async (c) => {
      const { rows } = await c.query("SELECT kind FROM nexus_provision.provenance");
      expect(rows).toEqual([{ kind: "dev" }]);
      await expect(assertDisposableConnection(c, "nexus_dev")).rejects.toThrow(/Refusing reset/);
    });
  });

  it("the runner cannot forge provenance where it is missing, nor change it where it exists", async () => {
    await withClient("nexus_test_runner", "nexus_test", async (c) => {
      await expect(c.query("UPDATE nexus_provision.provenance SET kind = 'disposable'")).rejects.toThrow(/permission denied/);
    });
  });

  it("the runner cannot change the marker", async () => {
    await withClient("nexus_test_runner", "nexus_test", async (c) => {
      await expect(c.query("UPDATE nexus_disposable.marker SET database_name = 'nexus_dev'")).rejects.toThrow(/permission denied/);
    });
  });
});

describe("one test run per disposable database (run lock)", () => {
  const dir = () => mkdtempSync(join(tmpdir(), "runlock-"));

  it("acquires, records its pid and releases", () => {
    const d = dir();
    const release = acquireRunLock("nexus_test", d);
    const file = `${d}/nexus-test-run-nexus_test.lock`;
    expect(readFileSync(file, "utf8")).toBe(String(process.pid));
    release();
    expect(existsSync(file)).toBe(false);
  });
  it("refuses while another live process holds it", async () => {
    const d = dir();
    const other = spawn(process.execPath, ["-e", "setTimeout(() => {}, 30000)"]);
    try {
      writeFileSync(`${d}/nexus-test-run-nexus_test.lock`, String(other.pid));
      expect(() => acquireRunLock("nexus_test", d)).toThrow(/another test run \(pid \d+\) is using it/);
    } finally { other.kill(); }
  });
  it("takes over a stale lock whose process is gone", () => {
    const d = dir();
    writeFileSync(`${d}/nexus-test-run-nexus_test.lock`, "2147483646");
    const release = acquireRunLock("nexus_test", d);
    expect(readFileSync(`${d}/nexus-test-run-nexus_test.lock`, "utf8")).toBe(String(process.pid));
    release();
  });
  it("rejects names outside the identifier grammar", () => {
    expect(() => acquireRunLock("../etc", dir())).toThrow(/invalid database name/);
  });
});
