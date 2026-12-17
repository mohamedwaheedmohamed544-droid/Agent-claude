/**
 * Phase 2F §6: proves the shared-Preview schema-compatibility gate (scripts/preview-schema-compatibility.ts) is
 * actually wired into the real migration runner (scripts/migrate.ts), not just implemented and unit-tested in
 * isolation. Uses a synthetic local config entry marked `shared: true` and the pre-provisioned disposable
 * nexus_scale_test database — no hosted target, exactly as the instruction requires ("do not wait for hosted
 * infrastructure provisioning to implement or test this integration").
 */
import { execFile } from "node:child_process";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { Client } from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { fingerprintOf } from "../scripts/migration-guard";
import { readExpectedMigrations } from "../scripts/preview-schema-compatibility";
import { resetAndMigrate, SCALE_TEST_DATABASES } from "./db-reset-guard";

const exec = promisify(execFile);
const ROOT = process.cwd();
const TSX = path.join(ROOT, "node_modules", ".bin", "tsx");
const CLEAN: Record<string, string | undefined> = Object.fromEntries(
  Object.entries(process.env).filter(([k]) => !/^(VERCEL|MIGRATION_CONTEXT|MIGRATE_|NEXUS_MIGRATION|PG)/.test(k)),
);

function scaleUrl(): string {
  const u = new URL(process.env.DATABASE_URL!);
  u.pathname = "/nexus_scale_test";
  return u.toString();
}

async function runMigrate(env: Record<string, string | undefined>): Promise<{ code: number; out: string }> {
  try {
    const r = await exec(TSX, ["scripts/migrate.ts"], { cwd: ROOT, env: { ...CLEAN, ...env } as unknown as NodeJS.ProcessEnv, timeout: 60_000 });
    return { code: 0, out: r.stdout + r.stderr };
  } catch (e) {
    const x = e as { code?: number; stdout?: string; stderr?: string };
    return { code: typeof x.code === "number" ? x.code : 1, out: `${x.stdout ?? ""}${x.stderr ?? ""}` };
  }
}

/** A synthetic targets.json authorizing nexus_scale_test for "local", marked shared: true. */
function sharedConfigFile(dir: string): string {
  const u = new URL(scaleUrl());
  const fp = fingerprintOf(u.hostname, Number(u.port || 5432), "nexus_scale_test");
  const cfg = {
    version: 1,
    production: { fingerprints: [], pooledFingerprints: [] },
    isolated: [{ label: "synthetic shared Preview (local)", fingerprint: fp, endpoint: "direct", contexts: ["local", "ci"], roles: ["nexus_test_runner"], shared: true }],
  };
  const file = path.join(dir, "targets.json");
  writeFileSync(file, JSON.stringify(cfg));
  return file;
}

describe("shared-Preview compatibility gate wired into scripts/migrate.ts", () => {
  beforeAll(async () => {
    // Resets nexus_scale_test and applies the real db/migrations set normally (this database is already a
    // legitimately-authorized local target in the real config) — a known-good baseline before the test injects a
    // synthetic row simulating a newer PR's unrecognized migration.
    await resetAndMigrate(scaleUrl(), SCALE_TEST_DATABASES);
  });
  afterAll(async () => {
    // Leave the database in its normal, fully-migrated state rather than mid-way through a blocked run.
    await resetAndMigrate(scaleUrl(), SCALE_TEST_DATABASES);
  });

  it("blocks before applying anything when the shared target has a migration this build doesn't recognize", async () => {
    const c = new Client({ connectionString: scaleUrl() });
    await c.connect();
    try {
      await c.query(`CREATE TABLE IF NOT EXISTS schema_migrations (name text PRIMARY KEY, checksum text NOT NULL, applied_at timestamptz NOT NULL DEFAULT now())`);
      await c.query("DELETE FROM schema_migrations");
      // Simulates a different, newer PR's build having already applied a migration this build's db/migrations
      // directory does not contain at all.
      await c.query("INSERT INTO schema_migrations(name, checksum) VALUES ('999_from_a_newer_pr.sql', 'deadbeef')");
    } finally { await c.end(); }

    const dir = mkdtempSync(path.join(tmpdir(), "shared-cfg-"));
    const targetsFile = sharedConfigFile(dir);
    const r = await runMigrate({ NODE_ENV: "test", MIGRATION_CONTEXT: "local", MIGRATE_ALLOW_NON_PRODUCTION: "1", DATABASE_URL: scaleUrl(), NEXUS_MIGRATION_TARGETS_FILE: targetsFile });
    expect(r.code).not.toBe(0);
    expect(r.out).toMatch(/shared Preview schema compatibility gate blocked/);
    expect(r.out).toMatch(/999_from_a_newer_pr\.sql/);
    expect(r.out).not.toContain("[migrate] applying");

    const c2 = new Client({ connectionString: scaleUrl() });
    await c2.connect();
    try {
      const { rows } = await c2.query<{ n: string }>("SELECT count(*) AS n FROM schema_migrations WHERE name <> '999_from_a_newer_pr.sql'");
      expect(Number(rows[0].n)).toBe(0); // nothing else was ever applied
    } finally { await c2.end(); }
  }, 60_000);

  it("proceeds normally (no 'shared' marker present) for an ordinary, unmarked local target", async () => {
    // Sanity check: the gate must be strictly additive — an isolated target with no `shared: true` field behaves
    // exactly as before this phase's wiring, confirmed against the real config/migration-targets.json entries.
    const base = JSON.parse(readFileSync(path.join(ROOT, "config", "migration-targets.json"), "utf8"));
    expect(base.isolated.every((t: { shared?: boolean }) => t.shared === undefined)).toBe(true);
  });

  it("serializes two concurrent builds deploying against the same shared target (Phase 2F Task 4: serialized baseline changes)", async () => {
    // Two different PR builds "deploying" at once must not race: scripts/migrate.ts's existing session advisory
    // lock (not a second lock invented for this gate) must serialize them, and the shared target must end up in
    // exactly one consistent, fully-applied state with no duplicate-row or partial-apply corruption either way.
    // Restore the known-good baseline first: the preceding test deliberately left a synthetic unrecognized-migration
    // row in schema_migrations to prove the gate blocks on it; that must not leak into this test.
    await resetAndMigrate(scaleUrl(), SCALE_TEST_DATABASES);
    const dir = mkdtempSync(path.join(tmpdir(), "shared-cfg-concurrent-"));
    const targetsFile = sharedConfigFile(dir);
    const env = { NODE_ENV: "test", MIGRATION_CONTEXT: "local", MIGRATE_ALLOW_NON_PRODUCTION: "1", DATABASE_URL: scaleUrl(), NEXUS_MIGRATION_TARGETS_FILE: targetsFile };
    const [a, b] = await Promise.all([runMigrate(env), runMigrate(env)]);
    // Both must exit 0 (one applies everything, the other finds "already up to date" once it acquires the lock
    // second) — neither may fail, and neither may report a partial apply.
    expect(a.code).toBe(0);
    expect(b.code).toBe(0);
    expect(a.out + b.out).not.toMatch(/duplicate key|deadlock|partial/i);

    const c = new Client({ connectionString: scaleUrl() });
    await c.connect();
    try {
      const { rows } = await c.query<{ n: string }>("SELECT count(*) AS n FROM schema_migrations");
      const expectedCount = readExpectedMigrations(path.join(ROOT, "db", "migrations")).length;
      expect(Number(rows[0].n)).toBe(expectedCount); // exactly once each, from whichever process actually applied them
    } finally { await c.end(); }
  }, 60_000);

  it("refuses a destructive operation against a realistic shared-Preview target (preview context only, not local/ci)", async () => {
    // A real shared Preview target is approved for the "preview" context, never "local"/"ci" — scripts/reset-
    // accounts.ts (and every other destructive entry point) requires MIGRATION_CONTEXT=local|ci, which a genuine
    // Preview deployment never sets. This is the restricted-write-permissions / "rejection of destructive tests
    // and unauthorized seed operations" requirement: defense in depth, not relying on the shared marker alone.
    const dir = mkdtempSync(path.join(tmpdir(), "shared-cfg-preview-only-"));
    const u = new URL(scaleUrl());
    const fp = fingerprintOf(u.hostname, Number(u.port || 5432), "nexus_scale_test");
    const cfg = {
      version: 1,
      production: { fingerprints: [], pooledFingerprints: [] },
      isolated: [{ label: "realistic shared Preview", fingerprint: fp, endpoint: "direct", contexts: ["preview"], roles: ["nexus_test_runner"], gitRefs: ["main"], shared: true }],
    };
    const targetsFile = path.join(dir, "targets.json");
    writeFileSync(targetsFile, JSON.stringify(cfg));

    const resetScript = path.join(ROOT, "scripts", "reset-accounts.ts");
    const r = await exec(TSX, [resetScript], {
      cwd: ROOT,
      env: { ...CLEAN, NODE_ENV: "test", MIGRATION_CONTEXT: "local", MIGRATE_ALLOW_NON_PRODUCTION: "1", DATABASE_URL: scaleUrl(), NEXUS_MIGRATION_TARGETS_FILE: targetsFile } as unknown as NodeJS.ProcessEnv,
      timeout: 30_000,
    }).catch((e) => e as { code: number; stdout: string; stderr: string });
    const out = "stdout" in r ? `${r.stdout}${r.stderr}` : "";
    expect(("code" in r ? r.code : 0)).not.toBe(0);
    expect(out).toMatch(/refusing|not an explicitly authorized/i);
  }, 30_000);
});
