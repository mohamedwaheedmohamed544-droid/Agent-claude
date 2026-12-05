/**
 * PR-0.11 integration checks (COP V7.5 §8.26): DP2, DP3, DP4, DP8, DP12, DP14 against the local disposable test
 * database and real child processes. No production system is involved.
 */
import { execFile } from "node:child_process";
import { copyFileSync, mkdtempSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { describe, expect, it } from "vitest";
import { query } from "@/lib/db";
import { type Commands, orchestrate } from "../scripts/vercel-build";

const exec = promisify(execFile);
const ROOT = process.cwd();
const TSX = path.join(ROOT, "node_modules", ".bin", "tsx");
const TEST_URL = process.env.DATABASE_URL!; // the guarded disposable unit-test database
const CLEAN: Record<string, string | undefined> = Object.fromEntries(
  Object.entries(process.env).filter(([k]) => !/^(VERCEL|MIGRATION_CONTEXT|MIGRATE_|NEXUS_MIGRATION|PG)/.test(k)),
);

async function runMigrate(env: Record<string, string | undefined>): Promise<{ code: number; out: string }> {
  try {
    const r = await exec(TSX, ["scripts/migrate.ts"], { cwd: ROOT, env: { ...CLEAN, ...env } as unknown as NodeJS.ProcessEnv, timeout: 60_000 });
    return { code: 0, out: r.stdout + r.stderr };
  } catch (e) {
    const x = e as { code?: number; stdout?: string; stderr?: string };
    return { code: typeof x.code === "number" ? x.code : 1, out: `${x.stdout ?? ""}${x.stderr ?? ""}` };
  }
}

/** Digest of the schema state a migration could change (DDL and the migration record). */
async function schemaDigest(): Promise<string> {
  const t = await query<{ s: string }>(`SELECT string_agg(table_name || ':' || column_name || ':' || data_type, ',' ORDER BY table_name, column_name) AS s
    FROM information_schema.columns WHERE table_schema='public'`);
  const m = await query<{ s: string }>("SELECT string_agg(name || ':' || checksum, ',' ORDER BY name) AS s FROM schema_migrations");
  return `${t[0].s}|${m[0].s}`;
}

const LOCAL = { NODE_ENV: "test", MIGRATION_CONTEXT: "local", MIGRATE_ALLOW_NON_PRODUCTION: "1" };

describe("DP2 local runner with VERCEL unset", () => {
  it("runs against an approved isolated target with opt-in (nothing pending, checksums verified)", async () => {
    const r = await runMigrate({ ...LOCAL, DATABASE_URL: TEST_URL });
    expect(r.code).toBe(0);
    expect(r.out).toContain("[migration-guard] (DATABASE_URL) GD1 → run");
    expect(r.out).toMatch(/\[migrate\] done — 0 applied/);
  }, 60_000);

  it.each([
    ["no opt-in", { ...LOCAL, MIGRATE_ALLOW_NON_PRODUCTION: undefined, DATABASE_URL: TEST_URL }],
    ["no context", { NODE_ENV: "test", MIGRATE_ALLOW_NON_PRODUCTION: "1", DATABASE_URL: TEST_URL }],
    ["missing URL", { ...LOCAL, DATABASE_URL: undefined }],
    ["malformed URL", { ...LOCAL, DATABASE_URL: "postgres://" }],
    ["unknown target (nothing listening there)", { ...LOCAL, DATABASE_URL: "postgres://nexus_test_runner@127.0.0.1:1/nexus_test" }],
    ["wrong role for the target", { ...LOCAL, DATABASE_URL: TEST_URL.replace("nexus_test_runner", "postgres") }],
  ])("%s → denied before any connection", async (_n, env) => {
    const before = await schemaDigest();
    const r = await runMigrate(env);
    expect(r.code).toBe(1);
    expect(r.out).toContain("[migration-guard]");
    expect(r.out).not.toMatch(/ECONNREFUSED|password authentication|\[migrate\] applying/);
    expect(await schemaDigest()).toBe(before);
  }, 60_000);
});

describe("DP3 a failing migration", () => {
  it("exits 1, records nothing and leaves the schema unchanged (per-file transaction preserved)", async () => {
    const dir = mkdtempSync(path.join(tmpdir(), "dp3-"));
    for (const f of readdirSync(path.join(ROOT, "db", "migrations")).filter((x) => x.endsWith(".sql"))) copyFileSync(path.join(ROOT, "db", "migrations", f), path.join(dir, f));
    writeFileSync(path.join(dir, "999_dp3_failing.sql"), "CREATE TABLE dp3_probe(id int);\nSELECT 1/0;\n");
    const before = await schemaDigest();
    const r = await runMigrate({ ...LOCAL, DATABASE_URL: TEST_URL, NEXUS_MIGRATIONS_DIR: dir });
    expect(r.code).toBe(1);
    expect(r.out).toContain("Migration 999_dp3_failing.sql failed");
    expect(await schemaDigest()).toBe(before);
    expect(await query("SELECT 1 FROM schema_migrations WHERE name='999_dp3_failing.sql'")).toHaveLength(0);
  }, 60_000);
});

describe("DP4 / DP8 a Preview build pointed at a non-isolated (production-like) database", () => {
  it("fails at the guard: exit 1, no runner, zero DDL, schema_migrations unchanged", async () => {
    const before = await schemaDigest();
    let code = 0, out = "";
    try {
      const r = await exec(TSX, ["scripts/vercel-build.ts"], { cwd: ROOT, timeout: 60_000, env: { ...CLEAN, VERCEL: "1", VERCEL_ENV: "preview", VERCEL_GIT_COMMIT_REF: "x", VERCEL_GIT_COMMIT_SHA: "1", VERCEL_GIT_PROVIDER: "github", MIGRATE_ALLOW_NON_PRODUCTION: "1", DATABASE_URL_UNPOOLED: TEST_URL } as unknown as NodeJS.ProcessEnv });
      out = r.stdout + r.stderr;
    } catch (e) { const x = e as { code: number; stdout: string; stderr: string }; code = x.code; out = x.stdout + x.stderr; }
    expect(code).toBe(1);
    expect(out).toContain("GD8");
    expect(out).not.toContain("[migrate]");
    expect(await schemaDigest()).toBe(before);
  }, 60_000);
});

describe("DP12 orchestrator order and exit propagation (real child processes, stub steps)", () => {
  const log = () => { const f = path.join(mkdtempSync(path.join(tmpdir(), "dp12-")), "steps.log"); writeFileSync(f, ""); return f; };
  const step = (file: string, name: string, js: string) => ({ cmd: process.execPath, args: ["-e", `require("fs").appendFileSync(${JSON.stringify(file)}, ${JSON.stringify(name + "\n")}); ${js}`] });
  const cmds = (file: string, guard: string, runner = "process.exit(0)", build = "process.exit(0)"): Commands => ({
    guard: step(file, "guard", guard), runner: step(file, "runner", runner), build: step(file, "build", build),
  });
  const ran = (file: string) => readFileSync(file, "utf8").trim().split("\n").filter(Boolean);
  const PREVIEW = { VERCEL: "1", VERCEL_ENV: "preview" } as unknown as NodeJS.ProcessEnv;
  const PROD = { VERCEL: "1", VERCEL_ENV: "production" } as unknown as NodeJS.ProcessEnv;

  it.each([
    ["guard 0 → runner → build", "process.exit(0)", "process.exit(0)", "process.exit(0)", PROD, 0, ["guard", "runner", "build"]],
    ["guard 78 (preview) → build only", "process.exit(78)", "process.exit(0)", "process.exit(0)", PREVIEW, 0, ["guard", "build"]],
    ["guard 78 in Production → fail, nothing else", "process.exit(78)", "process.exit(0)", "process.exit(0)", PROD, 1, ["guard"]],
    ["guard 1 → fail, nothing else", "process.exit(1)", "process.exit(0)", "process.exit(0)", PREVIEW, 1, ["guard"]],
    ["guard 2 (other non-zero) → fail", "process.exit(2)", "process.exit(0)", "process.exit(0)", PREVIEW, 1, ["guard"]],
    ["guard killed by a signal → fail", "process.kill(process.pid, 'SIGTERM')", "process.exit(0)", "process.exit(0)", PREVIEW, 1, ["guard"]],
    ["runner fails → no build", "process.exit(0)", "process.exit(3)", "process.exit(0)", PROD, 1, ["guard", "runner"]],
    ["runner killed → no build", "process.exit(0)", "process.kill(process.pid, 'SIGKILL')", "process.exit(0)", PROD, 1, ["guard", "runner"]],
    ["build fails → fail", "process.exit(0)", "process.exit(0)", "process.exit(1)", PROD, 1, ["guard", "runner", "build"]],
  ] as const)("%s", async (_n, g, r, b, env, exitCode, steps) => {
    const f = log();
    const o = await orchestrate(cmds(f, g, r, b), env);
    expect(o.exitCode).toBe(exitCode);
    expect(ran(f)).toEqual(steps);
  });

  it("a spawn error fails before anything runs", async () => {
    const f = log();
    const o = await orchestrate({ ...cmds(f, "process.exit(0)"), guard: { cmd: "/nonexistent/binary", args: [] } }, PROD);
    expect(o.exitCode).toBe(1);
    expect(ran(f)).toEqual([]);
  });

  it("npm run vercel-build propagates a guard failure as exit 1 without running the runner", async () => {
    let code = 0, out = "";
    try { await exec("npm", ["run", "-s", "vercel-build"], { cwd: ROOT, timeout: 60_000, env: { ...CLEAN } as unknown as NodeJS.ProcessEnv }); }
    catch (e) { const x = e as { code: number; stdout: string; stderr: string }; code = x.code; out = x.stdout + x.stderr; }
    expect(code).toBe(1);
    expect(out).toContain("GD3");
    expect(out).not.toContain("[migrate]");
  }, 60_000);
});

describe("DP14 direct-runner bypass attempts (end to end, isolated fixture)", () => {
  it.each([
    ["manual Production (local context, unapproved remote target)", { ...LOCAL, DATABASE_URL: "postgresql://owner:pw@ep-prod.example.invalid/neondb" }],
    ["spoofed Production metadata against the local database", { NODE_ENV: "test", VERCEL: "1", VERCEL_ENV: "production", VERCEL_GIT_COMMIT_REF: "main", VERCEL_GIT_COMMIT_SHA: "1", VERCEL_GIT_PROVIDER: "github", DATABASE_URL_UNPOOLED: TEST_URL }],
    ["missing metadata", { NODE_ENV: "test", DATABASE_URL: TEST_URL }],
    ["Preview metadata with opt-in against the local database", { NODE_ENV: "test", VERCEL: "1", VERCEL_ENV: "preview", MIGRATE_ALLOW_NON_PRODUCTION: "1", DATABASE_URL_UNPOOLED: TEST_URL }],
    ["test-only overrides on Vercel", { VERCEL: "1", VERCEL_ENV: "preview", NODE_ENV: "test", NEXUS_MIGRATION_TARGETS_FILE: "/tmp/x.json", NEXUS_MIGRATIONS_DIR: "/tmp", DATABASE_URL_UNPOOLED: TEST_URL }],
  ])("%s → denied before connection, schema unchanged", async (_n, env) => {
    const before = await schemaDigest();
    const r = await runMigrate(env);
    expect(r.code).toBe(1);
    expect(r.out).toContain("[migration-guard]");
    expect(r.out).not.toMatch(/ENOTFOUND|ECONNREFUSED|\[migrate\] applying/);
    expect(await schemaDigest()).toBe(before);
  }, 60_000);
});

describe("the runner refuses a transaction-pooled endpoint (owner item 3)", () => {
  const POOLER = process.env.WORKFORCE_LOCK_POOLER_URL; // local PgBouncer, transaction mode
  it.skipIf(!POOLER)("a target declared pooled is refused before any connection, even though it is approved and opted in", async () => {
    const dir = mkdtempSync(path.join(tmpdir(), "pooled-"));
    const { fingerprintOf } = await import("../scripts/migration-guard");
    const u = new URL(POOLER!);
    const cfg = { version: 1, production: { fingerprints: [], pooledFingerprints: [] }, isolated: [
      { label: "local pooler", fingerprint: fingerprintOf(u.hostname, Number(u.port), u.pathname.slice(1)), endpoint: "pooled", contexts: ["local"], roles: [u.username] },
    ] };
    writeFileSync(path.join(dir, "targets.json"), JSON.stringify(cfg));
    const before = await schemaDigest();
    const r = await runMigrate({ ...LOCAL, DATABASE_URL: POOLER, NEXUS_MIGRATION_TARGETS_FILE: path.join(dir, "targets.json") });
    expect(r.code).toBe(1);
    expect(r.out).toContain("direct endpoint");
    expect(r.out).not.toContain("[migrate] applying");
    expect(await schemaDigest()).toBe(before);
  }, 60_000);
});

describe("the runner's lock wait is bounded (fail closed)", () => {
  it("a held runner lock (e.g. leaked by a pooled session) makes the runner fail after the configured wait, applying nothing", async () => {
    const { getPool } = await import("@/lib/db");
    const holder = await getPool().connect();
    await holder.query("SELECT pg_advisory_lock(7262871)");
    try {
      const before = await schemaDigest();
      const t0 = Date.now();
      const r = await runMigrate({ ...LOCAL, DATABASE_URL: TEST_URL, MIGRATE_LOCK_WAIT_MS: "1500" });
      expect(r.code).toBe(1);
      expect(r.out).toContain("migration lock was not acquired");
      expect(Date.now() - t0).toBeLessThan(30_000);
      expect(await schemaDigest()).toBe(before);
    } finally {
      await holder.query("SELECT pg_advisory_unlock(7262871)");
      holder.release();
    }
  }, 60_000);
});


describe("the runner connects to exactly the connection the guard validated (MIG-D1 option B)", () => {
  it("when both URLs are set (same database), it validates and uses the unpooled one", async () => {
    const r = await runMigrate({ ...LOCAL, DATABASE_URL: TEST_URL, DATABASE_URL_UNPOOLED: TEST_URL });
    expect(r.code).toBe(0);
    expect(r.out).toContain("(DATABASE_URL_UNPOOLED) GD1 → run");
  }, 60_000);
  it("pooled and unpooled URLs naming different databases fail before any connection (GD2)", async () => {
    const before = await schemaDigest();
    const r = await runMigrate({ ...LOCAL, DATABASE_URL: TEST_URL.replace(/\/nexus_test$/, "/nexus_e2e"), DATABASE_URL_UNPOOLED: TEST_URL });
    expect(r.code).toBe(1);
    expect(r.out).toContain("do not name the same database");
    expect(r.out).not.toContain("[migrate] applying");
    expect(await schemaDigest()).toBe(before);
  }, 60_000);
});

describe("P2 end to end: GD11 skip continues to the build, never to the runner", () => {
  it("guard exit 78 in a Preview context → build runs, runner does not", async () => {
    const f = path.join(mkdtempSync(path.join(tmpdir(), "p2-")), "steps.log");
    writeFileSync(f, "");
    const st = (name: string, js: string) => ({ cmd: process.execPath, args: ["-e", `require("fs").appendFileSync(${JSON.stringify(f)}, ${JSON.stringify(name + "\n")}); ${js}`] });
    const o = await orchestrate({ guard: st("guard", "process.exit(78)"), runner: st("runner", "process.exit(0)"), build: st("build", "process.exit(0)") },
      { VERCEL: "1", VERCEL_ENV: "preview" } as unknown as NodeJS.ProcessEnv);
    expect(o).toMatchObject({ exitCode: 0, reason: "built without migration (guard skip)" });
    expect(readFileSync(f, "utf8").trim().split("\n")).toEqual(["guard", "build"]);
  });
});

describe("the runner honours target-bound pins before connecting", () => {
  it("a wrong fingerprint pin refuses with nothing applied; correct pins run", async () => {
    const before = await schemaDigest();
    const bad = await runMigrate({ ...LOCAL, DATABASE_URL: TEST_URL, MIGRATE_EXPECT_FINGERPRINT: "93d729f9a72e3359814889714b5d04b8013a4718588525f7814962510a82c4fe" });
    expect(bad.code).toBe(1);
    expect(bad.out).toContain("not the pinned, authorized target");
    expect(bad.out).not.toContain("[migrate] applying");
    expect(await schemaDigest()).toBe(before);
    const { fingerprintOf } = await import("../scripts/migration-guard");
    const u = new URL(TEST_URL);
    const ok = await runMigrate({ ...LOCAL, DATABASE_URL: TEST_URL, MIGRATE_EXPECT_FINGERPRINT: fingerprintOf(u.hostname, Number(u.port || 5432), u.pathname.slice(1)), MIGRATE_EXPECT_COUNT: "46", MIGRATE_EXPECT_LAST: "044_shadow_pricing.sql" });
    expect(ok.code).toBe(0);
    expect(ok.out).toMatch(/\[migrate\] done — 0 applied, 46 already up to date/);
  }, 60_000);
});
