/** Operator tools for the remaining P2 evidence and the development database initialization. */
import { describe, expect, it } from "vitest";
import { query } from "@/lib/db";
import { classify } from "../scripts/test-db/credential-isolation-check";
import { compareState, repoMigrations } from "../scripts/test-db/verify-migration-state";

describe("credential-isolation-check classification", () => {
  it("only an authentication rejection passes", () => {
    expect(classify("28P01", false)).toBe("rejected");
    expect(classify("28000", false)).toBe("rejected");
    expect(classify(undefined, true)).toBe("AUTHENTICATED");
    for (const c of ["3D000", "ENOTFOUND", "ECONNREFUSED", "ETIMEDOUT", undefined]) expect(classify(c, false)).toBe("inconclusive");
  });
});

describe("verify-migration-state", () => {
  it("the repository holds 46 migrations ending at 044_shadow_pricing.sql", () => {
    const repo = repoMigrations();
    expect(repo).toHaveLength(46);
    expect(repo.at(-1)!.name).toBe("044_shadow_pricing.sql");
  });
  it("a freshly migrated test database is complete (names and checksums)", async () => {
    const applied = await query<{ name: string; checksum: string }>("SELECT name, checksum FROM schema_migrations ORDER BY name");
    const s = compareState(repoMigrations(), applied);
    expect(s).toMatchObject({ complete: true, repoCount: 46, appliedCount: 46, last: "044_shadow_pricing.sql", missing: [], extra: [], mismatched: [] });
  });
  it("detects missing, extra and edited migrations", () => {
    const repo = repoMigrations();
    expect(compareState(repo, []).missing).toHaveLength(46);
    expect(compareState(repo, [...repo, { name: "999_x.sql", checksum: "a" }]).extra).toEqual(["999_x.sql"]);
    const edited = repo.map((r, i) => (i === 3 ? { ...r, checksum: "0".repeat(64) } : r));
    expect(compareState(repo, edited)).toMatchObject({ complete: false, mismatched: [repo[3].name] });
  });
});

describe("MIGRATION_INIT_PROCEDURE: the one-off local-context run is target-bound", async () => {
  const { evaluateGuard, fingerprintOf, loadConfig } = await import("../scripts/migration-guard");
  const HOST = "ep-dev-fixture-000000.eu-central-1.aws.neon.tech"; // fixture only
  const ROLE = "nexus_dev_role_fixture";
  const FP = fingerprintOf(HOST, 5432, "nexus_development");
  const u = (h: string, role = ROLE, db = "nexus_development") => `postgresql://${role}:pw@${h}/${db}?sslmode=require`;
  const preview = { label: "preview/personalization/cop-integration", fingerprint: FP, endpoint: "direct" as const, contexts: ["preview" as const], roles: [ROLE], gitRefs: ["personalization/cop-integration"] };
  const init = { label: "INIT-ONLY nexus-development", fingerprint: FP, endpoint: "direct" as const, contexts: ["local" as const], roles: [ROLE] };
  const base = loadConfig({})!;
  const env = { MIGRATION_CONTEXT: "local", MIGRATE_ALLOW_NON_PRODUCTION: "1", DATABASE_URL: u(HOST.replace(/^(ep-[^.]+)/, "$1-pooler")), DATABASE_URL_UNPOOLED: u(HOST) };

  it("with only the P2 (Preview) entry, a local run is refused", () => {
    expect(evaluateGuard(env, { ...base, isolated: [...base.isolated, preview] }, "direct")).toMatchObject({ code: 1, rule: "GD1" });
  });
  it("with the temporary INIT-ONLY entry, exactly that target runs (GD1) on the unpooled URL", () => {
    expect(evaluateGuard(env, { ...base, isolated: [...base.isolated, preview, init] }, "direct")).toMatchObject({ code: 0, rule: "GD1" });
  });
  it("the temporary entry does not open another role, another database or a Vercel build", () => {
    const cfg = { ...base, isolated: [...base.isolated, preview, init] };
    expect(evaluateGuard({ ...env, DATABASE_URL: u(HOST.replace(/^(ep-[^.]+)/, "$1-pooler"), "other"), DATABASE_URL_UNPOOLED: u(HOST, "other") }, cfg, "direct").code).toBe(1);
    expect(evaluateGuard({ ...env, DATABASE_URL: u(HOST.replace(/^(ep-[^.]+)/, "$1-pooler"), ROLE, "neondb"), DATABASE_URL_UNPOOLED: u(HOST, ROLE, "neondb") }, cfg, "direct").code).toBe(1);
    const vercelBuild = { VERCEL: "1", VERCEL_ENV: "preview", VERCEL_GIT_COMMIT_REF: "personalization/cop-integration", VERCEL_GIT_COMMIT_SHA: "x", VERCEL_GIT_PROVIDER: "github", NEXUS_PREVIEW_DATABASE_URL: env.DATABASE_URL, NEXUS_PREVIEW_DATABASE_URL_UNPOOLED: env.DATABASE_URL_UNPOOLED };
    expect(evaluateGuard(vercelBuild, cfg, "build")).toMatchObject({ code: 78, rule: "GD11" }); // still no migration in deployments
  });
  it("a pulled env file that still carries VERCEL_ENV without VERCEL is refused (GD3), hence the unset in the procedure", () => {
    expect(evaluateGuard({ ...env, VERCEL_ENV: "preview" }, { ...base, isolated: [...base.isolated, init] }, "direct")).toMatchObject({ code: 1, rule: "GD3" });
  });
});

describe("target-bound initialization pins (runner and verifier)", async () => {
  const { checkPins } = await import("../scripts/migrate");
  const path = await import("node:path");
  const DIR = path.join(process.cwd(), "db", "migrations");
  const AUTHORIZED = "93d729f9a72e3359814889714b5d04b8013a4718588525f7814962510a82c4fe"; // the P2 cop-integration target
  const { fingerprintOf } = await import("../scripts/migration-guard");
  const local = process.env.DATABASE_URL!;
  it("no pins: no extra refusal (normal behaviour unchanged)", () => {
    expect(checkPins({}, local, DIR)).toBeNull();
  });
  it("a target other than the pinned fingerprint is refused before connecting", () => {
    expect(checkPins({ MIGRATE_EXPECT_FINGERPRINT: AUTHORIZED }, local, DIR)).toMatch(/not the pinned, authorized target/);
  });
  it("the pinned fingerprint is accepted for exactly that target", () => {
    const u = new URL(local);
    const fp = fingerprintOf(u.hostname, Number(u.port || 5432), u.pathname.slice(1));
    expect(checkPins({ MIGRATE_EXPECT_FINGERPRINT: fp }, local, DIR)).toBeNull();
  });
  it("the inventory pins hold for this repository: 46 migrations through 044_shadow_pricing.sql", () => {
    expect(checkPins({ MIGRATE_EXPECT_COUNT: "46", MIGRATE_EXPECT_LAST: "044_shadow_pricing.sql" }, local, DIR)).toBeNull();
    expect(checkPins({ MIGRATE_EXPECT_COUNT: "47" }, local, DIR)).toMatch(/not the pinned 47/);
    expect(checkPins({ MIGRATE_EXPECT_LAST: "045_cop_profiles.sql" }, local, DIR)).toMatch(/not the pinned 045_cop_profiles.sql/);
  });
});
