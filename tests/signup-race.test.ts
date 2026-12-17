/**
 * Sign-ups under concurrency: 25 simultaneous sign-ups never grant platform access (the admin panel has its own
 * sign-in), and 10 simultaneous sign-ups with the same email produce one account and clean conflicts.
 * Runs in a separate process against a dedicated, freshly migrated database.
 */
import { beforeAll, describe, expect, it } from "vitest";
import { execFileSync } from "node:child_process";
import { resetAndMigrate, SIGNUP_RACE_TEST_DATABASES } from "./db-reset-guard";

const ADMIN_URL = process.env.TEST_DATABASE_URL ?? "postgres://postgres@127.0.0.1:5432/nexus_test";
const DB = SIGNUP_RACE_TEST_DATABASES[0];
const URL_ = ADMIN_URL.replace(/\/[^/]+$/, `/${DB}`);

// The disposable database is pre-provisioned (scripts/test-db/provision-local.sh) with a restricted, non-superuser
// role that cannot CREATE/DROP DATABASE (PR-0.0b). Reset its schema in place instead of recreating the database.
beforeAll(async () => {
  await resetAndMigrate(URL_, SIGNUP_RACE_TEST_DATABASES);
}, 120_000);

describe("Concurrent sign-ups", () => {
  it("never grant platform access (the admin panel has its own sign-in); duplicate emails conflict cleanly", () => {
    const out = execFileSync("npx", ["tsx", "--tsconfig", "tsconfig.json", "tests/fixtures/signup-race.ts"],
      { env: { ...process.env, DATABASE_URL: URL_, NEXUS_LLM_PROVIDER: "mock" }, encoding: "utf8" });
    const r = JSON.parse(out.trim().split("\n").pop()!);
    expect(r).toMatchObject({ created: 25, platformRoles: 0, platformAuditEntries: 0, dupOk: 1, dupConflicts: 9, dupOtherErrors: [] });
  }, 120_000);
});
