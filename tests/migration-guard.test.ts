/**
 * PR-0.11 (COP V7.5 §6.5, §8.26): DP1, DP2, DP5, DP9, DP10, DP11, DP14 as unit tests of the shared guard, plus the
 * committed target configuration. DP3, DP4, DP8, DP12 and the end-to-end parts of DP2/DP14 are in
 * tests/migration-guard-integration.test.ts. DP6, DP7, DP13 and DP15 are manual external checks (not performed here).
 */
import { readFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import {
  type TargetConfig, evaluateGuard, fingerprintOf, loadConfig, migrationUrl, parseTarget, validateConfig,
} from "../scripts/migration-guard";

const PROD_HOST = "ep-prod-123.eu-central-1.aws.neon.tech";
const PROD_POOLER = "ep-prod-123-pooler.eu-central-1.aws.neon.tech";
const PREVIEW_HOST = "ep-preview-9.eu-central-1.aws.neon.tech";
const LOCAL = "postgres://nexus_test_runner@127.0.0.1:5432/nexus_test";
const url = (host: string, db = "neondb", user = "app") => `postgresql://${user}:pw@${host}/${db}?sslmode=require`;

const CONFIG: TargetConfig = {
  version: 1,
  // D-06: migrationRoles is now required for a Production migration to succeed (fail-closed: an absent or
  // empty list denies everyone). "app" matches url()'s default user, which every existing GD7/success
  // fixture in this file uses for the Production direct URL — added here, not invented per-test, so every
  // pre-existing success assertion below keeps its exact expected outcome under the new fail-closed rule.
  production: { fingerprints: [fingerprintOf(PROD_HOST, 5432, "neondb")], pooledFingerprints: [fingerprintOf(PROD_POOLER, 5432, "neondb")], migrationRoles: ["app"] },
  isolated: [
    { label: "preview branch", fingerprint: fingerprintOf(PREVIEW_HOST, 5432, "neondb"), endpoint: "direct", contexts: ["preview", "development"], roles: ["preview_migrator"] },
    { label: "local test", fingerprint: fingerprintOf("127.0.0.1", 5432, "nexus_test"), endpoint: "direct", contexts: ["local", "ci"], roles: ["nexus_test_runner"] },
    { label: "local pooler", fingerprint: fingerprintOf("127.0.0.1", 6433, "nexus_test"), endpoint: "pooled", contexts: ["local", "ci", "preview"], roles: ["nexus_test_runner"] },
  ],
};
const PROD_ENV = { VERCEL: "1", VERCEL_ENV: "production", VERCEL_GIT_COMMIT_REF: "main", VERCEL_GIT_COMMIT_SHA: "abc123", VERCEL_GIT_PROVIDER: "github" };
const PREVIEW_ENV = { VERCEL: "1", VERCEL_ENV: "preview", VERCEL_GIT_COMMIT_REF: "feature", VERCEL_GIT_COMMIT_SHA: "abc", VERCEL_GIT_PROVIDER: "github" };
const LOCAL_ENV = { MIGRATION_CONTEXT: "local", MIGRATE_ALLOW_NON_PRODUCTION: "1", DATABASE_URL: LOCAL };

const g = (env: Record<string, string | undefined>, inv: "build" | "direct" = "build", cfg: TargetConfig | null = CONFIG) => evaluateGuard(env, cfg, inv);

describe("DP1 guard decision table GD1–GD11 (§6.5 point 4)", () => {
  it.each([
    // [name, env, invocation, code, rule]
    ["GD1 local, approved isolated target, opt-in", LOCAL_ENV, "direct", 0, "GD1"],
    ["GD1 CI, approved isolated target, opt-in", { ...LOCAL_ENV, MIGRATION_CONTEXT: "ci" }, "direct", 0, "GD1"],
    ["GD1 local without URL", { ...LOCAL_ENV, DATABASE_URL: undefined }, "direct", 1, "GD1"],
    ["GD1 local without opt-in", { ...LOCAL_ENV, MIGRATE_ALLOW_NON_PRODUCTION: undefined }, "direct", 1, "GD1"],
    ["GD1 local pointing at Production", { ...LOCAL_ENV, DATABASE_URL: url(PROD_HOST) }, "direct", 1, "GD1"],
    ["GD1 local, unknown target", { ...LOCAL_ENV, DATABASE_URL: "postgres://nexus_test_runner@127.0.0.1:5432/other" }, "direct", 1, "GD1"],
    ["GD1 local, approved target but another role", { ...LOCAL_ENV, DATABASE_URL: "postgres://postgres@127.0.0.1:5432/nexus_test" }, "direct", 1, "GD1"],
    ["GD1 local, a preview-only target", { ...LOCAL_ENV, DATABASE_URL: url(PREVIEW_HOST, "neondb", "preview_migrator") }, "direct", 1, "GD1"],
    ["GD2 malformed URL", { ...LOCAL_ENV, DATABASE_URL: "not a url" }, "direct", 1, "GD2"],
    ["GD2 ambiguous URL (host parameter)", { ...LOCAL_ENV, DATABASE_URL: `${LOCAL}?host=10.0.0.1` }, "direct", 1, "GD2"],
    ["GD2 ambiguous URL (multi-host)", { ...LOCAL_ENV, DATABASE_URL: "postgres://u@a,b/nexus_test" }, "direct", 1, "GD2"],
    ["GD2 wrong scheme", { ...LOCAL_ENV, DATABASE_URL: "mysql://u@127.0.0.1/nexus_test" }, "direct", 1, "GD2"],
    ["GD3 no context outside Vercel", { DATABASE_URL: LOCAL, MIGRATE_ALLOW_NON_PRODUCTION: "1" }, "direct", 1, "GD3"],
    ["GD3 unknown MIGRATION_CONTEXT", { ...LOCAL_ENV, MIGRATION_CONTEXT: "production" }, "direct", 1, "GD3"],
    ["GD3 VERCEL_ENV missing on Vercel", { VERCEL: "1", DATABASE_URL_UNPOOLED: url(PROD_HOST) }, "build", 1, "GD3"],
    ["GD3 VERCEL_ENV unknown", { VERCEL: "1", VERCEL_ENV: "staging", DATABASE_URL_UNPOOLED: url(PROD_HOST) }, "build", 1, "GD3"],
    ["GD3 VERCEL_ENV without VERCEL", { VERCEL_ENV: "production", DATABASE_URL: url(PROD_HOST) }, "build", 1, "GD3"],
    ["GD3 MIGRATION_CONTEXT on Vercel", { ...PREVIEW_ENV, MIGRATION_CONTEXT: "local" }, "build", 1, "GD3"],
    ["GD4 Production without DATABASE_URL", PROD_ENV, "build", 1, "GD4"],
    ["GD5 Production from a non-main ref", { ...PROD_ENV, VERCEL_GIT_COMMIT_REF: "feature", DATABASE_URL_UNPOOLED: url(PROD_HOST) }, "build", 1, "GD5"],
    ["GD5 Production without a commit ref (CLI)", { ...PROD_ENV, VERCEL_GIT_COMMIT_REF: undefined, DATABASE_URL_UNPOOLED: url(PROD_HOST) }, "build", 1, "GD5"],
    ["GD5 Production without Git provider metadata (CLI)", { ...PROD_ENV, VERCEL_GIT_PROVIDER: undefined, DATABASE_URL_UNPOOLED: url(PROD_HOST) }, "build", 1, "GD5"],
    ["GD6 Production, unverified target", { ...PROD_ENV, DATABASE_URL_UNPOOLED: url(PREVIEW_HOST) }, "build", 1, "GD6"],
    ["GD7 Production, authorized main deployment, verified target (direct)", { ...PROD_ENV, DATABASE_URL_UNPOOLED: url(PROD_HOST) }, "build", 0, "GD7"],
    ["GD6 Production via its pooled endpoint: recognized, never runnable", { ...PROD_ENV, DATABASE_URL_UNPOOLED: url(PROD_POOLER) }, "build", 1, "GD6"],
    ["GD8 Preview pointing at Production", { ...PREVIEW_ENV, DATABASE_URL_UNPOOLED: url(PROD_HOST) }, "build", 1, "GD8"],
    ["GD8 Preview pointing at the Production pooler", { ...PREVIEW_ENV, DATABASE_URL_UNPOOLED: url(PROD_POOLER), MIGRATE_ALLOW_NON_PRODUCTION: "1" }, "build", 1, "GD8"],
    ["GD8 Preview, unknown target", { ...PREVIEW_ENV, DATABASE_URL_UNPOOLED: url("ep-unknown.neon.tech") }, "build", 1, "GD8"],
    ["GD8 Preview, isolated target with a non-isolated credential", { ...PREVIEW_ENV, DATABASE_URL_UNPOOLED: url(PREVIEW_HOST, "neondb", "app"), MIGRATE_ALLOW_NON_PRODUCTION: "1" }, "build", 1, "GD8"],
    ["GD9 Preview build without DATABASE_URL", PREVIEW_ENV, "build", 78, "GD9"],
    ["GD9 explicit migration without DATABASE_URL", PREVIEW_ENV, "direct", 1, "GD9"],
    ["GD10 Preview, isolated target, opt-in", { ...PREVIEW_ENV, DATABASE_URL_UNPOOLED: url(PREVIEW_HOST, "neondb", "preview_migrator"), MIGRATE_ALLOW_NON_PRODUCTION: "1" }, "build", 0, "GD10"],
    ["GD10 Development, isolated target, opt-in", { ...PREVIEW_ENV, VERCEL_ENV: "development", DATABASE_URL_UNPOOLED: url(PREVIEW_HOST, "neondb", "preview_migrator"), MIGRATE_ALLOW_NON_PRODUCTION: "1" }, "direct", 0, "GD10"],
    ["GD11 Preview, isolated target, no opt-in: build only", { ...PREVIEW_ENV, DATABASE_URL_UNPOOLED: url(PREVIEW_HOST, "neondb", "preview_migrator") }, "build", 78, "GD11"],
    ["GD11 explicit migration without opt-in", { ...PREVIEW_ENV, DATABASE_URL_UNPOOLED: url(PREVIEW_HOST, "neondb", "preview_migrator") }, "direct", 1, "GD11"],
  ] as const)("%s", (_n, env, inv, code, rule) => {
    const d = g(env as Record<string, string | undefined>, inv as "build" | "direct");
    expect({ code: d.code, rule: d.rule }).toEqual({ code, rule });
  });

  it("the reason never contains the connection string or password", () => {
    for (const env of [{ ...LOCAL_ENV, DATABASE_URL_UNPOOLED: "postgres://x:SECRETPW@evil.example:5432/db" }, { ...PROD_ENV, DATABASE_URL_UNPOOLED: "postgresql://x:SECRETPW@h/db" }]) {
      expect(JSON.stringify(g(env))).not.toMatch(/SECRETPW|evil\.example/);
    }
  });
});

describe("DP11 GD2 / GD3 configuration and context", () => {
  it("absent or malformed target configuration fails every context (GD2)", () => {
    for (const env of [LOCAL_ENV, { ...PROD_ENV, DATABASE_URL_UNPOOLED: url(PROD_HOST) }, PREVIEW_ENV]) expect(g(env, "build", null)).toMatchObject({ code: 1, rule: "GD2" });
  });
  it.each([
    ["wrong version", { ...CONFIG, version: 2 }],
    ["non-hex fingerprint", { ...CONFIG, production: { fingerprints: ["xyz"] } }],
    ["isolated entry allowed for production", { ...CONFIG, isolated: [{ ...CONFIG.isolated[0], contexts: ["production"] }] }],
    ["isolated entry that is also Production", { ...CONFIG, isolated: [{ ...CONFIG.isolated[0], fingerprint: CONFIG.production.fingerprints[0] }] }],
    ["missing isolated list", { version: 1, production: { fingerprints: [] } }],
  ])("validateConfig rejects %s", (_n, c) => {
    expect(validateConfig(c)).toBeNull();
  });
  it("Production with no verified identity configured fails (GD6)", () => {
    expect(g({ ...PROD_ENV, DATABASE_URL_UNPOOLED: url(PROD_HOST) }, "build", { ...CONFIG, production: { fingerprints: [] } })).toMatchObject({ code: 1, rule: "GD6" });
  });
});

describe("DP9 / DP10 Production rows", () => {
  it("DP9: Production with DATABASE_URL missing is never promotable", () => {
    expect(g(PROD_ENV)).toMatchObject({ code: 1, rule: "GD4" });
    expect(g({ ...PROD_ENV, DATABASE_URL_UNPOOLED: "" })).toMatchObject({ code: 1, rule: "GD4" });
  });
  it("DP10: a CLI-style Production deploy (no Git metadata) fails even with the right target", () => {
    expect(g({ VERCEL: "1", VERCEL_ENV: "production", DATABASE_URL_UNPOOLED: url(PROD_HOST) })).toMatchObject({ code: 1, rule: "GD5" });
  });
});

describe("DP14 direct-runner bypass attempts (policy level)", () => {
  it.each([
    ["manual Production from a laptop", { MIGRATION_CONTEXT: "local", MIGRATE_ALLOW_NON_PRODUCTION: "1", DATABASE_URL: url(PROD_HOST) }],
    ["manual Production pretending to be CI", { MIGRATION_CONTEXT: "ci", MIGRATE_ALLOW_NON_PRODUCTION: "1", DATABASE_URL: url(PROD_POOLER) }],
    ["spoofed Production metadata against an unverified target", { ...PROD_ENV, DATABASE_URL_UNPOOLED: url("ep-attacker.neon.tech") }],
    ["missing metadata", { DATABASE_URL: url(PROD_HOST) }],
    ["unverified isolated target", { ...LOCAL_ENV, DATABASE_URL: "postgres://nexus_test_runner@10.1.2.3:5432/nexus_test" }],
    ["Production as a preview", { ...PREVIEW_ENV, DATABASE_URL_UNPOOLED: url(PROD_HOST), MIGRATE_ALLOW_NON_PRODUCTION: "1" }],
  ])("%s is denied", (_n, env) => {
    expect(g(env, "direct").code).toBe(1);
  });
});

describe("parsing and fingerprints", () => {
  it("normalizes host case and the default port; distinguishes database and port", () => {
    expect(parseTarget("postgres://u@HOST.Example:5432/db")!.fingerprint).toBe(parseTarget("postgres://u@host.example/db")!.fingerprint);
    expect(parseTarget("postgres://u@h/db1")!.fingerprint).not.toBe(parseTarget("postgres://u@h/db2")!.fingerprint);
    expect(parseTarget("postgres://u@h:6543/db")!.fingerprint).not.toBe(parseTarget("postgres://u@h/db")!.fingerprint);
  });
  it.each(["postgres://u@h/", "postgres://@h/db", "postgres://u@h/db?dbname=x", "postgres://u@h/db?service=s", "postgres://u@h:99999/db", "postgres://u@h/a/b"])("rejects %s", (u) => {
    expect(parseTarget(u)).toBeNull();
  });
});

describe("the committed configuration (config/migration-targets.json)", () => {
  const cfg = loadConfig({});
  it("is valid", () => expect(cfg).not.toBeNull());
  it("registers separate Production identities and roles and denies an unregistered target", () => {
    const prod = cfg!.production;
    expect(prod.fingerprints.length).toBeGreaterThan(0);
    expect(prod.pooledFingerprints?.length).toBeGreaterThan(0);
    expect(prod.migrationRoles?.length).toBeGreaterThan(0);
    expect(prod.runtimeRoles?.length).toBeGreaterThan(0);
    for (const role of prod.runtimeRoles!) expect(prod.migrationRoles).not.toContain(role);
    expect(g({ ...PROD_ENV, DATABASE_URL_UNPOOLED: url(PROD_HOST) }, "build", cfg)).toMatchObject({ code: 1, rule: "GD6" });
  });
  it("approves only loopback disposable databases, for local and CI, with the test runner role", () => {
    for (const t of cfg!.isolated) {
      // Preview is exhaustively pinned in the separate P2 assertion below.
      if (t.contexts.includes("preview")) continue;
      expect(t.contexts.every((c) => c === "local" || c === "ci")).toBe(true);
      // The migration/owner role is always authorized. Phase 3B.1's restricted-runtime-role
      // fixture (nexus_role_test) additionally authorizes nexus_app_runtime on the SAME target —
      // the guard's config only gates which target+role pairs may connect at all; it is Postgres's
      // own GRANTs (scripts/test-db/restricted-runtime-role.sql), not this config, that stop the
      // runtime role from running migrations once connected (see tests/runtime-role-restriction.test.ts).
      expect(t.roles).toContain("nexus_test_runner");
      expect(t.roles!.every((r) => r === "nexus_test_runner" || r === "nexus_app_runtime")).toBe(true);
    }
    for (const db of ["nexus_test", "nexus_e2e", "nexus_scale_test", "nexus_signup_race_test", "nexus_dev"]) {
      expect(g({ ...LOCAL_ENV, DATABASE_URL: `postgres://nexus_test_runner@127.0.0.1:5432/${db}` }, "direct", cfg).code, db).toBe(0);
    }
    expect(g({ ...PREVIEW_ENV, DATABASE_URL_UNPOOLED: LOCAL, MIGRATE_ALLOW_NON_PRODUCTION: "1" }, "build", cfg).code).toBe(1);
  });
  it("the override file is honoured only for tests outside Vercel", () => {
    expect(loadConfig({ NODE_ENV: "production", NEXUS_MIGRATION_TARGETS_FILE: "/nonexistent" })).not.toBeNull();
    expect(loadConfig({ NODE_ENV: "test", VERCEL: "1", NEXUS_MIGRATION_TARGETS_FILE: "/nonexistent" })).not.toBeNull();
    expect(loadConfig({ NODE_ENV: "test", NEXUS_MIGRATION_TARGETS_FILE: "/nonexistent" })).toBeNull();
  });
});

describe("DP5 static entry-point review", () => {
  const root = process.cwd();
  const migrate = readFileSync(path.join(root, "scripts", "migrate.ts"), "utf8");
  const pkg = JSON.parse(readFileSync(path.join(root, "package.json"), "utf8")) as { scripts: Record<string, string> };
  it("the direct runner evaluates the guard before it creates any connection", () => {
    const guard = migrate.indexOf('checkMigrationAuthorization("direct")');
    expect(guard).toBeGreaterThan(0);
    expect(guard).toBeLessThan(migrate.indexOf("new Client("));
    expect(migrate).not.toContain("MIGRATE_OPTIONAL");
  });
  it("vercel-build goes through the orchestrator; no npm script runs the runner around the guard", () => {
    expect(pkg.scripts["vercel-build"]).toBe("tsx scripts/vercel-build.ts");
    for (const [name, cmd] of Object.entries(pkg.scripts)) {
      if (cmd.includes("migrate.ts")) expect(cmd, name).toMatch(/^tsx scripts\/migrate\.ts$/);
      expect(cmd, name).not.toContain("MIGRATE_OPTIONAL");
    }
  });
  it("the orchestrator runs the guard first and the runner only after it", () => {
    const src = readFileSync(path.join(root, "scripts", "vercel-build.ts"), "utf8");
    expect(src.indexOf("cmds.guard")).toBeLessThan(src.indexOf("cmds.runner"));
  });
});

describe("migration runner endpoint: direct only (owner item 3)", () => {
  const POOLER_LOCAL = "postgres://nexus_test_runner@127.0.0.1:6433/nexus_test";
  it("a declared pooled isolated target is refused for local and CI runs", () => {
    expect(g({ ...LOCAL_ENV, DATABASE_URL: POOLER_LOCAL }, "direct")).toMatchObject({ code: 1, rule: "GD1", reason: expect.stringContaining("direct endpoint") });
  });
  it("a declared pooled isolated target is refused for an opted-in Preview run, and only skipped without opt-in", () => {
    expect(g({ ...PREVIEW_ENV, MIGRATE_ALLOW_NON_PRODUCTION: "1", DATABASE_URL_UNPOOLED: POOLER_LOCAL }, "build")).toMatchObject({ code: 1, rule: "GD10" });
    expect(g({ ...PREVIEW_ENV, DATABASE_URL_UNPOOLED: POOLER_LOCAL }, "build")).toMatchObject({ code: 78, rule: "GD11" });
  });
  it("any '-pooler' host is refused even if its fingerprint was (wrongly) listed as a direct Production identity", () => {
    const cfg = { ...CONFIG, production: { fingerprints: [fingerprintOf(PROD_POOLER, 5432, "neondb")] } };
    expect(g({ ...PROD_ENV, DATABASE_URL_UNPOOLED: url(PROD_POOLER) }, "build", cfg)).toMatchObject({ code: 1, rule: "GD6" });
  });
  it("Preview pointing at Production's pooled endpoint is recognized as Production (GD8)", () => {
    expect(g({ ...PREVIEW_ENV, DATABASE_URL_UNPOOLED: url(PROD_POOLER) }, "build")).toMatchObject({ code: 1, rule: "GD8", reason: expect.stringContaining("Production") });
  });
  it.each([
    ["an isolated target without an endpoint type", { ...CONFIG, isolated: [{ ...CONFIG.isolated[0], endpoint: undefined }] }],
    ["a pooled identity that is also a direct one", { ...CONFIG, production: { fingerprints: CONFIG.production.fingerprints, pooledFingerprints: CONFIG.production.fingerprints } }],
    ["an isolated target that is Production's pooled identity", { ...CONFIG, isolated: [{ ...CONFIG.isolated[0], fingerprint: CONFIG.production.pooledFingerprints![0] }] }],
  ])("validateConfig rejects %s", (_n, c) => {
    expect(validateConfig(c)).toBeNull();
  });
  it("the committed configuration declares every isolated target as a direct endpoint", () => {
    for (const t of loadConfig({})!.isolated) expect(t.endpoint).toBe("direct");
  });
  it("denies Production builds with unregistered direct and pooled identities", () => {
    const unregistered = { ...CONFIG, production: { ...CONFIG.production, fingerprints: [], pooledFingerprints: [] } };
    expect(g({ ...PROD_ENV, DATABASE_URL_UNPOOLED: url(PROD_HOST) }, "build", unregistered))
      .toMatchObject({ code: 1, rule: "GD6" });
  });
});

describe("MIG-D1 option B: migrations use DATABASE_URL_UNPOOLED only (prepared for approval)", () => {
  const PROD_DIRECT = url(PROD_HOST);
  const PROD_POOLED_URL = url(PROD_POOLER);
  it("on Vercel the pooled DATABASE_URL is never a migration target, even when it is the only URL", () => {
    expect(migrationUrl({ VERCEL: "1", DATABASE_URL: PROD_POOLED_URL })).toEqual({});
    expect(g({ ...PROD_ENV, DATABASE_URL: PROD_DIRECT }, "build")).toMatchObject({ code: 1, rule: "GD4" });
    expect(g({ ...PREVIEW_ENV, DATABASE_URL: url(PREVIEW_HOST, "neondb", "preview_migrator"), MIGRATE_ALLOW_NON_PRODUCTION: "1" }, "build")).toMatchObject({ code: 78, rule: "GD9" });
  });
  it("Production: pooled runtime URL + direct migration URL of the same database → run (GD7), on the unpooled URL", () => {
    expect(migrationUrl({ VERCEL: "1", DATABASE_URL: PROD_POOLED_URL, DATABASE_URL_UNPOOLED: PROD_DIRECT })).toEqual({ url: PROD_DIRECT, source: "DATABASE_URL_UNPOOLED" });
    expect(g({ ...PROD_ENV, DATABASE_URL: PROD_POOLED_URL, DATABASE_URL_UNPOOLED: PROD_DIRECT }, "build")).toMatchObject({ code: 0, rule: "GD7" });
  });
  it.each([
    ["different endpoints", url(PREVIEW_HOST)],
    ["different database", url(PROD_POOLER, "otherdb")],
  ])("the two URLs disagree (%s) → GD2, for build and direct invocation alike", (_n, pooled) => {
    for (const inv of ["build", "direct"] as const) {
      expect(g({ ...PROD_ENV, DATABASE_URL: pooled, DATABASE_URL_UNPOOLED: PROD_DIRECT }, inv)).toMatchObject({ code: 1, rule: "GD2" });
    }
  });
  it("Phase 3B.1 Task 2: a DIFFERENT role on the pooled runtime URL than on the direct migration URL is NOT a disagreement — only the database/endpoint must match, so a restricted runtime role and a separate migration role can coexist", () => {
    const differentRole = url(PROD_POOLER, "neondb", "someone_else");
    expect(migrationUrl({ VERCEL: "1", DATABASE_URL: differentRole, DATABASE_URL_UNPOOLED: PROD_DIRECT }).error).toBeUndefined();
    expect(g({ ...PROD_ENV, DATABASE_URL: differentRole, DATABASE_URL_UNPOOLED: PROD_DIRECT }, "build")).toMatchObject({ code: 0, rule: "GD7" });
  });
  it("an unpooled variable that is in fact a pooled host is refused (GD6)", () => {
    expect(g({ ...PROD_ENV, DATABASE_URL: PROD_POOLED_URL, DATABASE_URL_UNPOOLED: PROD_POOLED_URL }, "build")).toMatchObject({ code: 1, rule: "GD6" });
  });
  it("off Vercel the unpooled URL wins when set, otherwise DATABASE_URL (local disposable databases are direct)", () => {
    expect(migrationUrl({ DATABASE_URL: LOCAL })).toEqual({ url: LOCAL, source: "DATABASE_URL" });
    expect(migrationUrl({ DATABASE_URL: LOCAL, DATABASE_URL_UNPOOLED: LOCAL })).toEqual({ url: LOCAL, source: "DATABASE_URL_UNPOOLED" });
  });
  it("the build and the direct runner apply identical rules to the same selected connection", () => {
    const envs = [
      { ...PROD_ENV, DATABASE_URL: PROD_POOLED_URL, DATABASE_URL_UNPOOLED: PROD_DIRECT },
      { ...PREVIEW_ENV, DATABASE_URL_UNPOOLED: url(PREVIEW_HOST, "neondb", "preview_migrator"), MIGRATE_ALLOW_NON_PRODUCTION: "1" },
      { ...PREVIEW_ENV, DATABASE_URL_UNPOOLED: url(PROD_HOST) },
      LOCAL_ENV,
    ];
    for (const env of envs) {
      const b = g(env, "build"), d = g(env, "direct");
      if (b.code !== 78) expect({ code: d.code, rule: d.rule }).toEqual({ code: b.code, rule: b.rule });
    }
  });
});

describe("static Preview authorization: a target can be bound to its Git branch", () => {
  const BRANCH_URL = url("ep-branch-a.eu-central-1.aws.neon.tech", "neondb", "preview_migrator");
  const cfg: TargetConfig = { ...CONFIG, isolated: [...CONFIG.isolated, {
    label: "preview/personalization/cop-integration", fingerprint: fingerprintOf("ep-branch-a.eu-central-1.aws.neon.tech", 5432, "neondb"),
    endpoint: "direct", contexts: ["preview"], roles: ["preview_migrator"], gitRefs: ["personalization/cop-integration"],
  }] };
  const env = (ref: string | undefined) => ({ ...PREVIEW_ENV, VERCEL_GIT_COMMIT_REF: ref, DATABASE_URL_UNPOOLED: BRANCH_URL, MIGRATE_ALLOW_NON_PRODUCTION: "1" });
  it("runs only for the bound branch", () => {
    expect(g(env("personalization/cop-integration"), "build", cfg)).toMatchObject({ code: 0, rule: "GD10" });
    expect(g(env("personalization/other"), "build", cfg)).toMatchObject({ code: 1, rule: "GD8" });
    expect(g(env(undefined), "build", cfg)).toMatchObject({ code: 1, rule: "GD8" });
  });
  it("a recreated Neon branch (new endpoint id) is no longer approved: fail closed until re-approved", () => {
    const recreated = url("ep-branch-b.eu-central-1.aws.neon.tech", "neondb", "preview_migrator");
    expect(g({ ...env("personalization/cop-integration"), DATABASE_URL_UNPOOLED: recreated }, "build", cfg)).toMatchObject({ code: 1, rule: "GD8" });
  });
  it.each([["empty list", []], ["wildcard", ["personalization/*"]], ["empty string", [""]]])("validateConfig rejects gitRefs with %s", (_n, refs) => {
    expect(validateConfig({ ...cfg, isolated: [{ ...cfg.isolated[3], gitRefs: refs }] })).toBeNull();
  });
});

describe("P2: statically authorized Preview target, migrations disabled (owner-approved)", () => {
  // The shape of the entry scripts/test-db/preview-target-evidence.ts proposes for personalization/cop-integration.
  const HOST = "ep-cop-integration-0001.eu-central-1.aws.neon.tech";
  const PROD = "ep-production-0001.eu-central-1.aws.neon.tech";
  const ROLE = "preview_cop_integration";
  const REF = "personalization/cop-integration";
  const pooled = (h: string, role = ROLE, db = "neondb") => `postgresql://${role}:pw@${h.replace(/^(ep-[^.]+)/, "$1-pooler")}/${db}?sslmode=require`;
  const direct = (h: string, role = ROLE, db = "neondb") => `postgresql://${role}:pw@${h}/${db}?sslmode=require`;
  const cfg: TargetConfig = {
    version: 1,
    production: { fingerprints: [fingerprintOf(PROD, 5432, "neondb")], pooledFingerprints: [fingerprintOf(PROD.replace(/^(ep-[^.]+)/, "$1-pooler"), 5432, "neondb")] },
    isolated: [{ label: `preview/${REF}`, fingerprint: fingerprintOf(HOST, 5432, "neondb"), endpoint: "direct", contexts: ["preview"], roles: [ROLE], gitRefs: [REF] }],
  };
  const previewEnv = (over: Record<string, string | undefined> = {}) => ({
    VERCEL: "1", VERCEL_ENV: "preview", VERCEL_GIT_COMMIT_REF: REF, VERCEL_GIT_COMMIT_SHA: "4ed73a7", VERCEL_GIT_PROVIDER: "github",
    DATABASE_URL: pooled(HOST), DATABASE_URL_UNPOOLED: direct(HOST), ...over,
  });

  it("the authorized Preview build passes through GD11: skips migrations and continues to the build", () => {
    expect(g(previewEnv(), "build", cfg)).toMatchObject({ code: 78, rule: "GD11", context: "preview" });
    expect((previewEnv() as Record<string, string | undefined>).MIGRATE_ALLOW_NON_PRODUCTION).toBeUndefined();
  });
  it("…and an explicit migration on that Preview still fails (no opt-in)", () => {
    expect(g(previewEnv(), "direct", cfg)).toMatchObject({ code: 1, rule: "GD11" });
  });
  it("another branch reusing the same database variables is refused (GD8)", () => {
    expect(g(previewEnv({ VERCEL_GIT_COMMIT_REF: "personalization/other" }), "build", cfg)).toMatchObject({ code: 1, rule: "GD8" });
    expect(g(previewEnv({ VERCEL_GIT_COMMIT_REF: "main" }), "build", cfg)).toMatchObject({ code: 1, rule: "GD8" });
    expect(g(previewEnv({ VERCEL_GIT_COMMIT_REF: undefined }), "build", cfg)).toMatchObject({ code: 1, rule: "GD8" });
  });
  it("a recreated Neon branch (new endpoint) is refused until re-authorized (GD8)", () => {
    const NEW = "ep-cop-integration-0002.eu-central-1.aws.neon.tech";
    expect(g(previewEnv({ DATABASE_URL: pooled(NEW), DATABASE_URL_UNPOOLED: direct(NEW) }), "build", cfg)).toMatchObject({ code: 1, rule: "GD8" });
  });
  it("the same endpoint with another role (e.g. the copied owner role) is refused (GD8)", () => {
    expect(g(previewEnv({ DATABASE_URL: pooled(HOST, "neondb_owner"), DATABASE_URL_UNPOOLED: direct(HOST, "neondb_owner") }), "build", cfg)).toMatchObject({ code: 1, rule: "GD8" });
  });
  it("Preview variables pointing at Production are refused, direct or pooled (GD8)", () => {
    expect(g(previewEnv({ DATABASE_URL: pooled(PROD), DATABASE_URL_UNPOOLED: direct(PROD) }), "build", cfg)).toMatchObject({ code: 1, rule: "GD8", reason: expect.stringContaining("Production") });
  });
  it("mismatched connection identities are refused before anything else (GD2)", () => {
    const OTHER = "ep-something-else.eu-central-1.aws.neon.tech";
    for (const over of [
      { DATABASE_URL: pooled(OTHER) },                    // runtime and migrations on different endpoints
      { DATABASE_URL: pooled(HOST, ROLE, "otherdb") },    // different database
      { DATABASE_URL: pooled(PROD) },                     // runtime on production, migrations on the preview
    ]) {
      for (const inv of ["build", "direct"] as const) expect(g(previewEnv(over), inv, cfg)).toMatchObject({ code: 1, rule: "GD2" });
    }
  });
  it("Phase 3B.1 Task 2: a different role on the pooled runtime var alone is not a GD2 disagreement — authorization still runs against the (unchanged, authorized) direct migration URL's own role", () => {
    expect(g(previewEnv({ DATABASE_URL: pooled(HOST, "another_role") }), "build", cfg)).toMatchObject({ code: 78, rule: "GD11" });
  });
  it("a direct-URL variable that is actually the pooled host is refused even without opt-in", () => {
    expect(g(previewEnv({ DATABASE_URL_UNPOOLED: pooled(HOST) }), "build", cfg).code).not.toBe(0);
    expect(g({ ...previewEnv({ DATABASE_URL_UNPOOLED: pooled(HOST) }), MIGRATE_ALLOW_NON_PRODUCTION: "1" }, "build", cfg)).toMatchObject({ code: 1 });
  });
  it.each([
    ["without gitRefs", { gitRefs: undefined }],
    ["without roles", { roles: undefined }],
  ])("a Preview target %s is rejected by the configuration (P2 requires both)", (_n, over) => {
    expect(validateConfig({ ...cfg, isolated: [{ ...cfg.isolated[0], ...over }] })).toBeNull();
  });
  it("pins the sole reviewed Preview exception, including its branch and separate roles", () => {
    expect(loadConfig({})!.isolated.filter((t) => t.contexts.includes("preview"))).toEqual([{
      label: "PR 46 isolated Preview",
      fingerprint: "d8f88f340fed8c1212bf4d2a7f2f8eda7fc2cfa57fb8c3bd87ebc8ca3a3e80f5",
      endpoint: "direct",
      contexts: ["preview"],
      roles: ["nexus_preview_owner"],
      runtimeRoles: ["nexus_r2_preview_runtime"],
      gitRefs: ["codex/release-2-assistant-preview"],
    }]);
  });
});

describe("D-06/D-07: Production role-list fail-closed semantics and unconditional destructive-operation denial", () => {
  const PROD_DIRECT_URL = url(PROD_HOST); // user "app"
  const prodEnv = (over: Record<string, string | undefined> = {}) => ({ ...PROD_ENV, DATABASE_URL_UNPOOLED: PROD_DIRECT_URL, ...over });

  it("missing migrationRoles (and no legacy roles): denied, not silently allowed (the D-06 fail-open bug)", () => {
    const cfg = { ...CONFIG, production: { fingerprints: CONFIG.production.fingerprints, pooledFingerprints: CONFIG.production.pooledFingerprints } };
    expect(g(prodEnv(), "build", cfg)).toMatchObject({ code: 1, rule: "GD6" });
  });

  it("empty migrationRoles array: denied", () => {
    const cfg = { ...CONFIG, production: { ...CONFIG.production, migrationRoles: [] } };
    expect(g(prodEnv(), "build", cfg)).toMatchObject({ code: 1, rule: "GD6" });
  });

  it("legacy roles only (no migrationRoles): migration still authorized via the fallback", () => {
    const cfg = { ...CONFIG, production: { fingerprints: CONFIG.production.fingerprints, pooledFingerprints: CONFIG.production.pooledFingerprints, roles: ["app"] } };
    expect(g(prodEnv(), "build", cfg)).toMatchObject({ code: 0, rule: "GD7" });
  });

  it("a role present ONLY in runtimeRoles is denied for migration (runtime role attempting migration)", () => {
    const cfg = { ...CONFIG, production: { ...CONFIG.production, migrationRoles: ["migrator_only"], runtimeRoles: ["app"] } };
    expect(g(prodEnv(), "build", cfg)).toMatchObject({ code: 1, rule: "GD6" });
  });

  it("destructive operation against Production is denied unconditionally, even with an otherwise fully valid, matching, authorized-for-migrate role and fingerprint", () => {
    expect(evaluateGuard(prodEnv(), CONFIG, "direct", "destructive")).toMatchObject({ code: 1, rule: "GD6", reason: expect.stringContaining("destructive") });
  });

  it("a hypothetical future 'runtime' operation through this guard against Production is also denied unconditionally (defensive — no real caller routes runtime through evaluateGuard today)", () => {
    expect(evaluateGuard(prodEnv(), CONFIG, "direct", "runtime")).toMatchObject({ code: 1, rule: "GD6" });
  });

  it("the unconditional operation denial runs before any fingerprint check — even with EMPTY Production fingerprints, a destructive attempt is denied for the operation reason, not (only) the fingerprint reason", () => {
    const cfg = { ...CONFIG, production: { fingerprints: [], migrationRoles: ["app"] } };
    const d = evaluateGuard(prodEnv(), cfg, "direct", "destructive");
    expect(d).toMatchObject({ code: 1, rule: "GD6" });
    expect(d.reason).toMatch(/destructive/);
  });

  it("empty Production fingerprints with a fully-populated, matching role configuration: still denied (the fingerprint gate runs first and is never bypassed by a well-formed role list)", () => {
    const cfg = { ...CONFIG, production: { fingerprints: [], migrationRoles: ["app"], runtimeRoles: ["app_runtime"] } };
    expect(g(prodEnv(), "build", cfg)).toMatchObject({ code: 1, rule: "GD6", reason: expect.stringContaining("no verified Production identity") });
  });

  it.each([
    ["roles not an array", { roles: "app" }],
    ["migrationRoles containing a number", { migrationRoles: [1] }],
    ["runtimeRoles containing an empty string", { runtimeRoles: [""] }],
    ["runtimeRoles containing a whitespace-only string", { runtimeRoles: ["   "] }],
    ["migrationRoles containing a whitespace-only string", { migrationRoles: ["\t\n"] }],
  ])("validateConfig rejects malformed production role lists: %s", (_n, over) => {
    const cfg = { ...CONFIG, production: { ...CONFIG.production, migrationRoles: undefined, ...over } };
    expect(validateConfig(cfg)).toBeNull();
  });

  it("validateConfig rejects ambiguous simultaneous legacy roles and migrationRoles declarations", () => {
    const cfg = { ...CONFIG, production: { fingerprints: CONFIG.production.fingerprints, roles: ["app"], migrationRoles: ["app"] } };
    expect(validateConfig(cfg)).toBeNull();
  });

  it("validateConfig rejects overlapping migrationRoles/runtimeRoles (a credential must never be authorized for both Production operations through a shared role name)", () => {
    const cfg = { ...CONFIG, production: { fingerprints: CONFIG.production.fingerprints, migrationRoles: ["shared_role"], runtimeRoles: ["shared_role"] } };
    expect(validateConfig(cfg)).toBeNull();
  });

  it("validateConfig rejects overlap even via the legacy roles fallback (roles implicitly feeds migrationRoles for the overlap check)", () => {
    const cfg = { ...CONFIG, production: { fingerprints: CONFIG.production.fingerprints, roles: ["shared_role"], runtimeRoles: ["shared_role"] } };
    expect(validateConfig(cfg)).toBeNull();
  });

  it("validateConfig rejects any destructiveRoles key on production at all, regardless of contents", () => {
    const cfg = { ...CONFIG, production: { ...CONFIG.production, destructiveRoles: [] } };
    expect(validateConfig(cfg as unknown)).toBeNull();
  });

  it("Preview destructive-operation boundary, re-proven independently: an isolated Preview target can never be resolved for operation 'destructive', even if destructiveRoles were (hypothetically, bypassing validateConfig) non-empty", () => {
    const previewHost = "ep-preview-destructive-check.eu-central-1.aws.neon.tech";
    const fp = fingerprintOf(previewHost, 5432, "neondb");
    // Constructed directly (not through validateConfig, which would itself reject this) to prove evaluateGuard's
    // own resolution — not merely the config-loader — treats Preview as destructive-incapable.
    const cfg: TargetConfig = {
      version: 1,
      production: CONFIG.production,
      isolated: [{ label: "preview with smuggled destructiveRoles", fingerprint: fp, endpoint: "direct", contexts: ["preview"], roles: ["preview_migrator"], gitRefs: ["feature"], destructiveRoles: ["preview_migrator"] }],
    };
    const env = { ...PREVIEW_ENV, DATABASE_URL_UNPOOLED: url(previewHost, "neondb", "preview_migrator") };
    expect(evaluateGuard(env, cfg, "direct", "destructive")).toMatchObject({ code: 1, rule: "GD8" });
  });

  it("Development destructive-operation boundary, re-proven independently", () => {
    const devHost = "ep-dev-destructive-check.eu-central-1.aws.neon.tech";
    const fp = fingerprintOf(devHost, 5432, "neondb");
    const cfg: TargetConfig = {
      version: 1,
      production: CONFIG.production,
      isolated: [{ label: "development with smuggled destructiveRoles", fingerprint: fp, endpoint: "direct", contexts: ["development"], roles: ["dev_migrator"], gitRefs: ["feature"], destructiveRoles: ["dev_migrator"] }],
    };
    const env = { ...PREVIEW_ENV, VERCEL_ENV: "development", DATABASE_URL_UNPOOLED: url(devHost, "neondb", "dev_migrator") };
    expect(evaluateGuard(env, cfg, "direct", "destructive")).toMatchObject({ code: 1, rule: "GD8" });
  });

  it("valid local/CI isolated destructive authorization is unaffected by any of the Production changes above", () => {
    const localDestructiveHost = fingerprintOf("127.0.0.1", 5432, "nexus_test");
    const cfg: TargetConfig = {
      ...CONFIG,
      isolated: [...CONFIG.isolated, { label: "local destructive", fingerprint: localDestructiveHost, endpoint: "direct", contexts: ["local", "ci"], destructiveRoles: ["nexus_test_runner"] }],
    };
    expect(evaluateGuard(LOCAL_ENV, cfg, "direct", "destructive")).toMatchObject({ code: 0, rule: "GD1" });
  });

  it("existing GD1 local/ci migrate and runtime behavior is unchanged by any Production-only diff", () => {
    expect(g(LOCAL_ENV, "direct")).toMatchObject({ code: 0, rule: "GD1" });
  });
});
