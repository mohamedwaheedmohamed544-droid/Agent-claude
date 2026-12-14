import { readFileSync, unlinkSync, writeFileSync } from "node:fs";
import path from "node:path";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { describe, expect, it } from "vitest";
import { fingerprintOf } from "../scripts/migration-guard";

const exec = promisify(execFile);
const TSX = path.join(process.cwd(), "node_modules", ".bin", "tsx");
const SCRIPT = path.join(process.cwd(), "scripts", "reset-accounts.ts");
const AUTHORIZED_LOCAL_CI = { MIGRATION_CONTEXT: "local", MIGRATE_ALLOW_NON_PRODUCTION: "1" };

async function run(env: Record<string, string | undefined>) {
  try {
    const r = await exec(TSX, [SCRIPT], { env: { ...process.env, ...env } as NodeJS.ProcessEnv, timeout: 30_000 });
    return { code: 0, out: r.stdout + r.stderr };
  } catch (e) {
    const x = e as { code: number; stdout: string; stderr: string };
    return { code: x.code, out: x.stdout + x.stderr };
  }
}

describe("scripts/reset-accounts.ts — Phase 2F Final Completion Gate (Task 3): positive-allowlist authorization", () => {
  it("refuses a target recorded as Production, before connecting, even in dry-run mode", async () => {
    const tmp = path.join(process.cwd(), ".tmp-reset-guard-prod.json");
    const fp = fingerprintOf("127.0.0.1", 5432, "nexus_pretend_production_for_reset_guard");
    const base = JSON.parse(readFileSync("config/migration-targets.json", "utf8"));
    base.production.fingerprints = [fp];
    writeFileSync(tmp, JSON.stringify(base));
    try {
      const r = await run({ ...AUTHORIZED_LOCAL_CI, DATABASE_URL: "postgresql://nexus_test_runner@127.0.0.1:5432/nexus_pretend_production_for_reset_guard", NEXUS_MIGRATION_TARGETS_FILE: tmp, NODE_ENV: "test", VERCEL: "" });
      expect(r.code).not.toBe(0);
      expect(r.out).toMatch(/refusing.*(GD1|target is not an explicitly authorized)/i);
    } finally { unlinkSync(tmp); }
  }, 30_000);

  it("refuses when the authorization file is missing or invalid — unknown is never treated as safe", async () => {
    const r = await run({ ...AUTHORIZED_LOCAL_CI, DATABASE_URL: "postgresql://nexus_test_runner@127.0.0.1:5432/nexus_test", NEXUS_MIGRATION_TARGETS_FILE: "/nonexistent/path/targets.json", NODE_ENV: "test", VERCEL: "" });
    expect(r.code).not.toBe(0);
    expect(r.out).toMatch(/refusing/i);
  }, 30_000);

  it("refuses an unknown database not present in the isolated allowlist", async () => {
    const r = await run({ ...AUTHORIZED_LOCAL_CI, DATABASE_URL: "postgresql://nexus_test_runner@127.0.0.1:5432/nexus_totally_unknown_db", NODE_ENV: "test", VERCEL: "" });
    expect(r.code).not.toBe(0);
    expect(r.out).toMatch(/refusing/i);
  }, 30_000);

  it("refuses a hosted Development-context target lacking a local/ci context entry (simulated)", async () => {
    const tmp = path.join(process.cwd(), ".tmp-reset-guard-dev.json");
    const fp = fingerprintOf("ep-dev-example.us-east-1.aws.neon.tech", 5432, "nexus_dev_hosted");
    const base = JSON.parse(readFileSync("config/migration-targets.json", "utf8"));
    base.isolated.push({ label: "hosted dev (not local/ci)", fingerprint: fp, endpoint: "direct", contexts: ["development"], roles: ["nexus_app"], gitRefs: ["main"] });
    writeFileSync(tmp, JSON.stringify(base));
    try {
      const r = await run({ ...AUTHORIZED_LOCAL_CI, DATABASE_URL: "postgresql://nexus_app@ep-dev-example.us-east-1.aws.neon.tech:5432/nexus_dev_hosted", NEXUS_MIGRATION_TARGETS_FILE: tmp, NODE_ENV: "test", VERCEL: "" });
      expect(r.code).not.toBe(0);
      expect(r.out).toMatch(/refusing/i);
    } finally { unlinkSync(tmp); }
  }, 30_000);

  it("refuses an authorized database reached with an unauthorized role", async () => {
    const r = await run({ ...AUTHORIZED_LOCAL_CI, DATABASE_URL: "postgresql://some_other_role@127.0.0.1:5432/nexus_test", NODE_ENV: "test", VERCEL: "" });
    expect(r.code).not.toBe(0);
    expect(r.out).toMatch(/refusing/i);
  }, 30_000);

  it("refuses without the explicit MIGRATE_ALLOW_NON_PRODUCTION opt-in, even for an approved target", async () => {
    // MIGRATE_ALLOW_NON_PRODUCTION is set in this shell's own env for the other tests; explicitly clear it here
    // rather than rely on the parent env, since `run()` inherits process.env.
    const r = await run({ MIGRATION_CONTEXT: "local", MIGRATE_ALLOW_NON_PRODUCTION: "", DATABASE_URL: "postgresql://nexus_test_runner@127.0.0.1:5432/nexus_test", NODE_ENV: "test", VERCEL: "" });
    expect(r.code).not.toBe(0);
    expect(r.out).toMatch(/refusing|GD1/i);
  }, 30_000);

  it("proceeds to the dry-run report for an authorized target with the live identity verified", async () => {
    const r = await run({ ...AUTHORIZED_LOCAL_CI, DATABASE_URL: process.env.TEST_DATABASE_URL ?? "postgresql://nexus_test_runner@127.0.0.1:5432/nexus_test", NODE_ENV: "test", VERCEL: "" });
    expect(r.code).toBe(0);
    expect(r.out).toMatch(/Dry run only/);
  }, 30_000);
});
