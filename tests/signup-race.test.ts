/**
 * Platform owner bootstrap under concurrency: the first account is not made owner without a bootstrap email; with
 * NEXUS_PLATFORM_OWNER_EMAIL set, 25 simultaneous sign-ups produce exactly one owner (that email's account), and 10 simultaneous sign-ups with the same email produce one account and clean conflicts.
 * Runs in a separate process against a dedicated, freshly migrated database.
 */
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { execFileSync } from "node:child_process";
import { Client } from "pg";

const ADMIN_URL = (process.env.TEST_DATABASE_URL ?? "postgres://postgres@127.0.0.1:5432/nexus_test").replace(/\/[^/]+$/, "/postgres");
const DB = "nexus_signup_race_test";
const URL_ = ADMIN_URL.replace(/\/postgres$/, `/${DB}`);

async function admin(sql: string) { const c = new Client({ connectionString: ADMIN_URL }); await c.connect(); await c.query(sql); await c.end(); }

beforeAll(async () => {
  await admin(`DROP DATABASE IF EXISTS ${DB}`);
  await admin(`CREATE DATABASE ${DB}`);
  execFileSync("npx", ["tsx", "scripts/migrate.ts"], { env: { ...process.env, DATABASE_URL: URL_ }, stdio: "pipe" });
}, 120_000);
afterAll(async () => { await admin(`DROP DATABASE IF EXISTS ${DB} WITH (FORCE)`); });

describe("Platform owner bootstrap", () => {
  it("is granted only to the bootstrap email, exactly once under concurrent sign-ups; duplicate emails conflict cleanly", () => {
    const out = execFileSync("npx", ["tsx", "--tsconfig", "tsconfig.json", "tests/fixtures/signup-race.ts"],
      { env: { ...process.env, DATABASE_URL: URL_, NEXUS_LLM_PROVIDER: "mock" }, encoding: "utf8" });
    const r = JSON.parse(out.trim().split("\n").pop()!);
    expect(r).toMatchObject({ firstAccountAdmin: false, bootstrapAuditEntries: 1, auditIntact: true, ownerEmails: ["race7@example.test"], secondBootstrapAdmin: false, created: 25, adminFlags: 1, adminsInDb: 1, dupOk: 1, dupConflicts: 9, dupOtherErrors: [] });
  }, 120_000);
});
