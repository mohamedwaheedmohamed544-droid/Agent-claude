/**
 * The shared database-connection resolver (src/lib/db-env.ts) against simulated Neon-integration overrides: on the
 * authorized Preview branch only NEXUS_PREVIEW_DATABASE_URL(_UNPOOLED) are used, DATABASE_URL* never, and every
 * misconfiguration fails closed. Hosts are fixtures; real hosts stay out of this public repository.
 */
import { readFileSync, readdirSync, statSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { PREVIEW_DIRECT_VAR, PREVIEW_POOLED_VAR, type PreviewTarget, committedPreviewTargets, resolveDatabaseConnection, runtimeDatabaseUrl } from "@/lib/db-env";
import { evaluateGuard, fingerprintOf, loadConfig } from "../scripts/migration-guard";

const REF = "personalization/cop-integration";
const DEV = "ep-dev-fixture-000000.us-east-2.aws.neon.tech";
const DEV_POOL = "ep-dev-fixture-000000-pooler.us-east-2.aws.neon.tech";
const OVERRIDE = "ep-integration-override-000000.us-east-2.aws.neon.tech"; // production-derived identity injected by the integration
const OVERRIDE_POOL = "ep-integration-override-000000-pooler.us-east-2.aws.neon.tech";
const u = (h: string, role: string, db: string) => `postgresql://${role}:secretpw@${h}/${db}?sslmode=require`;
const DEDICATED = { [PREVIEW_POOLED_VAR]: u(DEV_POOL, "nexus_preview_runner", "nexus_development"), [PREVIEW_DIRECT_VAR]: u(DEV, "nexus_preview_runner", "nexus_development") };
const INTEGRATION = { DATABASE_URL: u(OVERRIDE_POOL, "neondb_owner", "neondb"), DATABASE_URL_UNPOOLED: u(OVERRIDE, "neondb_owner", "neondb") };
const TARGETS: PreviewTarget[] = [{ fingerprint: fingerprintOf(DEV, 5432, "nexus_development"), roles: ["nexus_preview_runner"], gitRefs: [REF], contexts: ["preview"] }];
const preview = (over: Record<string, string | undefined> = {}) => ({ VERCEL: "1", VERCEL_ENV: "preview", VERCEL_GIT_COMMIT_REF: REF, ...INTEGRATION, ...DEDICATED, ...over });
const r = (env: Record<string, string | undefined>) => resolveDatabaseConnection(env, TARGETS);

describe("authorized Preview branch: dedicated variables only", () => {
  it("uses the dedicated pair and ignores a production-derived integration override in DATABASE_URL*", () => {
    const c = r(preview());
    expect(c).toMatchObject({ mode: "dedicated-preview", pooled: { variable: PREVIEW_POOLED_VAR }, direct: { variable: PREVIEW_DIRECT_VAR } });
    expect(c.pooled!.url).toContain(DEV_POOL);
    expect(c.direct!.url).toContain(DEV);
    expect(JSON.stringify(c)).not.toContain(OVERRIDE);
  });
  it.each([
    ["both dedicated variables missing (integration values only)", { [PREVIEW_POOLED_VAR]: undefined, [PREVIEW_DIRECT_VAR]: undefined }, "missing"],
    ["the pooled dedicated variable missing", { [PREVIEW_POOLED_VAR]: undefined }, "missing"],
    ["the direct dedicated variable missing", { [PREVIEW_DIRECT_VAR]: undefined }, "missing"],
    ["a pooled/direct pair naming different databases", { [PREVIEW_POOLED_VAR]: u(DEV_POOL, "nexus_preview_runner", "other_db") }, "inconsistent"],
    ["a pooled/direct pair with different roles", { [PREVIEW_POOLED_VAR]: u(DEV_POOL, "neondb_owner", "nexus_development") }, "inconsistent"],
    ["the direct variable set to the pooled host", { [PREVIEW_DIRECT_VAR]: u(DEV_POOL, "nexus_preview_runner", "nexus_development") }, "pooled"],
    ["the dedicated pair copied from the integration override (production-derived)", { [PREVIEW_POOLED_VAR]: INTEGRATION.DATABASE_URL, [PREVIEW_DIRECT_VAR]: INTEGRATION.DATABASE_URL_UNPOOLED }, "unauthorized"],
    ["the authorized endpoint with another role", { [PREVIEW_POOLED_VAR]: u(DEV_POOL, "neondb_owner", "nexus_development"), [PREVIEW_DIRECT_VAR]: u(DEV, "neondb_owner", "nexus_development") }, "unauthorized"],
    ["a recreated endpoint", { [PREVIEW_POOLED_VAR]: u(DEV_POOL.replace("000000", "111111"), "nexus_preview_runner", "nexus_development"), [PREVIEW_DIRECT_VAR]: u(DEV.replace("000000", "111111"), "nexus_preview_runner", "nexus_development") }, "unauthorized"],
  ])("fails closed with %s — and never falls back to DATABASE_URL", (_n, over, kind) => {
    const env = preview(over as Record<string, string | undefined>);
    const c = r(env);
    expect(c).toMatchObject({ mode: "dedicated-preview", errorKind: kind });
    expect(c.pooled).toBeUndefined();
    expect(c.direct).toBeUndefined();
    expect(c.error).not.toMatch(/secretpw|postgres(ql)?:\/\//);
  });
  it("runtimeDatabaseUrl (application and lock pools, committed configuration) throws instead of returning DATABASE_URL", () => {
    // The committed configuration authorizes personalization/cop-integration for the real target only.
    const onlyIntegration = { VERCEL: "1", VERCEL_ENV: "preview", VERCEL_GIT_COMMIT_REF: REF, ...INTEGRATION };
    expect(() => runtimeDatabaseUrl(onlyIntegration)).toThrow(/database configuration refused: dedicated Preview database variables missing/);
    // A dedicated pair that is not the authorized target (here: copied from the integration override) is refused too.
    const copied = { ...onlyIntegration, [PREVIEW_POOLED_VAR]: INTEGRATION.DATABASE_URL, [PREVIEW_DIRECT_VAR]: INTEGRATION.DATABASE_URL_UNPOOLED };
    expect(() => runtimeDatabaseUrl(copied)).toThrow(/not the authorized target/);
    try { runtimeDatabaseUrl(copied); } catch (e) { expect((e as Error).message).not.toMatch(/secretpw|postgres(ql)?:\/\//); }
  });

});

describe("other contexts: behaviour unchanged", () => {
  it("another Preview branch without dedicated variables uses DATABASE_URL as before", () => {
    expect(r(preview({ VERCEL_GIT_COMMIT_REF: "personalization/other", [PREVIEW_POOLED_VAR]: undefined, [PREVIEW_DIRECT_VAR]: undefined }))).toMatchObject({ mode: "standard", pooled: { variable: "DATABASE_URL" }, direct: { variable: "DATABASE_URL_UNPOOLED" } });
  });
  it("another Preview branch WITH dedicated variables is refused as ambiguous", () => {
    expect(r(preview({ VERCEL_GIT_COMMIT_REF: "personalization/other" }))).toMatchObject({ errorKind: "ambiguous" });
  });
  it("Production ignores the dedicated variables and keeps DATABASE_URL / DATABASE_URL_UNPOOLED", () => {
    const c = r({ VERCEL: "1", VERCEL_ENV: "production", VERCEL_GIT_COMMIT_REF: "main", ...INTEGRATION, ...DEDICATED });
    expect(c).toMatchObject({ mode: "standard", pooled: { variable: "DATABASE_URL" }, direct: { variable: "DATABASE_URL_UNPOOLED" } });
  });
  it("local/CI ignore them too: DATABASE_URL_UNPOOLED ?? DATABASE_URL", () => {
    expect(r({ DATABASE_URL: "postgres://u@127.0.0.1:5432/nexus_test", ...DEDICATED })).toMatchObject({ mode: "standard", direct: { variable: "DATABASE_URL" } });
  });
  it("the test process itself resolves to its DATABASE_URL (standard mode)", () => {
    expect(runtimeDatabaseUrl(process.env)).toBe(process.env.DATABASE_URL);
  });
});

describe("the migration guard validates exactly the selected dedicated connection", () => {
  const cfg = { ...loadConfig({})!, isolated: [...loadConfig({})!.isolated.filter((t) => !t.contexts.includes("preview")),
    { label: `preview/${REF}`, fingerprint: TARGETS[0].fingerprint, endpoint: "direct" as const, contexts: ["preview" as const], roles: ["nexus_preview_runner"], gitRefs: [REF] }] };
  const base = { VERCEL_GIT_COMMIT_SHA: "x", VERCEL_GIT_PROVIDER: "github" };
  it("GD11 with the dedicated pair even though DATABASE_URL* hold a production-derived override", () => {
    expect(evaluateGuard({ ...preview(), ...base }, cfg, "build")).toMatchObject({ code: 78, rule: "GD11" });
  });
  it("integration values only → GD8 failure (not a GD9 build-only skip)", () => {
    expect(evaluateGuard({ ...preview({ [PREVIEW_POOLED_VAR]: undefined, [PREVIEW_DIRECT_VAR]: undefined }), ...base }, cfg, "build")).toMatchObject({ code: 1, rule: "GD8" });
  });
  it("inconsistent dedicated pair → GD2; unauthorized dedicated pair → GD8", () => {
    expect(evaluateGuard({ ...preview({ [PREVIEW_POOLED_VAR]: u(DEV_POOL, "nexus_preview_runner", "other_db") }), ...base }, cfg, "build")).toMatchObject({ code: 1, rule: "GD2" });
    expect(evaluateGuard({ ...preview({ [PREVIEW_POOLED_VAR]: INTEGRATION.DATABASE_URL, [PREVIEW_DIRECT_VAR]: INTEGRATION.DATABASE_URL_UNPOOLED }), ...base }, cfg, "build")).toMatchObject({ code: 1, rule: "GD8" });
  });
  it("migrations stay disabled: even an opted-in explicit run would only reach the authorized target", () => {
    expect(evaluateGuard({ ...preview(), ...base }, cfg, "direct")).toMatchObject({ code: 1, rule: "GD11" });
  });
});

describe("consumer audit (static)", () => {
  const files = (dir: string): string[] => readdirSync(dir).flatMap((f) => {
    const p = path.join(dir, f);
    return statSync(p).isDirectory() ? files(p) : /\.(ts|tsx)$/.test(f) ? [p] : [];
  });
  it("no application module reads DATABASE_URL* or the dedicated variables directly, except the resolver", () => {
    const offenders = files(path.join(process.cwd(), "src")).filter((f) => !f.endsWith(path.join("lib", "db-env.ts")))
      .filter((f) => /process\.env\.(DATABASE_URL|NEXUS_PREVIEW_DATABASE_URL)|process\.env\[["'](DATABASE_URL|NEXUS_PREVIEW_DATABASE_URL)/.test(readFileSync(f, "utf8")));
    expect(offenders).toEqual([]);
  });
  it("the application pool, the lock pool and the integration status use the resolver", () => {
    for (const f of ["src/lib/db.ts", "src/lib/agents/workforce-lock.ts", "src/lib/integrations/catalog.ts"]) {
      expect(readFileSync(path.join(process.cwd(), f), "utf8"), f).toMatch(/runtimeDatabaseUrl|resolveDatabaseConnection/);
    }
  });
  it("the guard and runner select through the resolver (migrationUrl → resolveDatabaseConnection)", () => {
    expect(readFileSync(path.join(process.cwd(), "scripts/migration-guard.ts"), "utf8")).toMatch(/resolveDatabaseConnection\(env, previewTargets\)/);
    expect(readFileSync(path.join(process.cwd(), "scripts/migrate.ts"), "utf8")).toMatch(/migrationUrl\(process\.env\)/);
  });
  it("the committed configuration's authorized Preview targets are visible to the runtime resolver", () => {
    expect(committedPreviewTargets().map((t) => t.gitRefs)).toEqual([[REF]]);
  });
});
