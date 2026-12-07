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

const REF = "preview"; // the one permanent development branch (2026-12-07 correction: no longer personalization/cop-integration)
const DEV = "ep-dev-fixture-000000.us-east-2.aws.neon.tech";
const DEV_POOL = "ep-dev-fixture-000000-pooler.us-east-2.aws.neon.tech";
const OVERRIDE = "ep-integration-override-000000.us-east-2.aws.neon.tech"; // production-derived identity injected by the integration
const OVERRIDE_POOL = "ep-integration-override-000000-pooler.us-east-2.aws.neon.tech";
// Role separation (2026-12-07): the migration (direct) role and the runtime (pooled) role are deliberately
// different, least-privilege roles on the same database -- never the same role doing both jobs.
const MIGRATION_ROLE = "nexus_preview_runner";
const RUNTIME_ROLE = "nexus_preview_runtime";
const u = (h: string, role: string, db: string) => `postgresql://${role}:secretpw@${h}/${db}?sslmode=require`;
const DEDICATED = { [PREVIEW_POOLED_VAR]: u(DEV_POOL, RUNTIME_ROLE, "nexus_development"), [PREVIEW_DIRECT_VAR]: u(DEV, MIGRATION_ROLE, "nexus_development") };
const INTEGRATION = { DATABASE_URL: u(OVERRIDE_POOL, "neondb_owner", "neondb"), DATABASE_URL_UNPOOLED: u(OVERRIDE, "neondb_owner", "neondb") };
const TARGETS: PreviewTarget[] = [{ fingerprint: fingerprintOf(DEV, 5432, "nexus_development"), migrationRoles: [MIGRATION_ROLE], runtimeRoles: [RUNTIME_ROLE], gitRefs: [REF], contexts: ["preview"] }];
const preview = (over: Record<string, string | undefined> = {}) => ({ VERCEL: "1", VERCEL_ENV: "preview", VERCEL_GIT_COMMIT_REF: REF, ...INTEGRATION, ...DEDICATED, ...over });
const r = (env: Record<string, string | undefined>) => resolveDatabaseConnection(env, TARGETS);

describe("actual credential isolation: Vercel holds ONLY the runtime credential (2026-12-07, F04)", () => {
  const runtimeOnly = (role: string = RUNTIME_ROLE) => preview({ [PREVIEW_POOLED_VAR]: u(DEV_POOL, role, "nexus_development"), [PREVIEW_DIRECT_VAR]: undefined });
  it("resolves successfully with only the pooled (runtime) variable present and the correct runtime role", () => {
    const c = r(runtimeOnly());
    expect(c).toMatchObject({ mode: "dedicated-preview", pooled: { variable: PREVIEW_POOLED_VAR } });
    expect(c.direct).toBeUndefined();
    expect(c.error).toBeUndefined();
    expect(c.pooled!.url).toContain(RUNTIME_ROLE);
  });
  it("runtimeDatabaseUrl works from the pooled-only resolution (the live app's own connection pool)", () => {
    expect(runtimeDatabaseUrl(runtimeOnly())).toContain(RUNTIME_ROLE);
  });
  it("the migration guard treats pooled-only as GD9 (no migration URL: build only), never GD8 FAIL", () => {
    const cfg = { ...loadConfig({})!, isolated: [...loadConfig({})!.isolated.filter((t) => !t.contexts.includes("preview")),
      { label: `preview/${REF}`, fingerprint: TARGETS[0].fingerprint, endpoint: "direct" as const, contexts: ["preview" as const], migrationRoles: [MIGRATION_ROLE], runtimeRoles: [RUNTIME_ROLE], gitRefs: [REF] }] };
    expect(evaluateGuard({ ...runtimeOnly(), VERCEL_GIT_COMMIT_SHA: "x", VERCEL_GIT_PROVIDER: "github" }, cfg, "build")).toMatchObject({ code: 78, rule: "GD9" });
  });
  it("refuses the pooled-only credential if it uses the MIGRATION role instead of the runtime role", () => {
    const c = r(runtimeOnly(MIGRATION_ROLE));
    expect(c).toMatchObject({ errorKind: "unauthorized" });
    expect(c.pooled).toBeUndefined();
  });
  it("refuses a pooled-only credential pointing at the wrong (unregistered) endpoint", () => {
    const c = r(preview({ [PREVIEW_POOLED_VAR]: u(DEV_POOL.replace("000000", "111111"), RUNTIME_ROLE, "nexus_development"), [PREVIEW_DIRECT_VAR]: undefined }));
    expect(c).toMatchObject({ errorKind: "unauthorized" });
  });
  it("the fingerprint used for a pooled-only lookup is normalized (the pooled host's own raw fingerprint, with its -pooler marker, must NOT be used directly)", () => {
    // Regression for a real bug caught while building this: comparing the pooled URL's own .fingerprint (hashed
    // from its RAW, -pooler host) against a target registered under the DIRECT host's fingerprint always failed,
    // even for the genuinely correct credential, because the two fingerprints differ by construction.
    const c = r(runtimeOnly());
    expect(c.error).toBeUndefined();
  });
});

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
    ["a pooled/direct pair naming different databases", { [PREVIEW_POOLED_VAR]: u(DEV_POOL, RUNTIME_ROLE, "other_db") }, "inconsistent"],
    ["the direct variable set to the pooled host", { [PREVIEW_DIRECT_VAR]: u(DEV_POOL, MIGRATION_ROLE, "nexus_development") }, "pooled"],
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
  it("refuses the authorized target when the same role is used for both pooled and direct (role separation)", () => {
    // Even the correct, approved migration role -- used for runtime too -- is refused: migrationRoles and
    // runtimeRoles must each check their own connection, and the two connections must use different roles.
    const sameRole = preview({ [PREVIEW_POOLED_VAR]: u(DEV_POOL, MIGRATION_ROLE, "nexus_development") });
    expect(r(sameRole)).toMatchObject({ errorKind: "unauthorized", mode: "dedicated-preview" });
    const sameRole2 = preview({ [PREVIEW_DIRECT_VAR]: u(DEV, RUNTIME_ROLE, "nexus_development") });
    expect(r(sameRole2)).toMatchObject({ errorKind: "unauthorized", mode: "dedicated-preview" });
  });
  it("runtimeDatabaseUrl (application and lock pools, committed configuration) throws instead of returning DATABASE_URL", () => {
    // The committed configuration authorizes the preview branch for the real target only.
    const onlyIntegration = { VERCEL: "1", VERCEL_ENV: "preview", VERCEL_GIT_COMMIT_REF: REF, ...INTEGRATION };
    expect(() => runtimeDatabaseUrl(onlyIntegration)).toThrow(/database configuration refused: dedicated Preview database variables missing/);
    // A dedicated pair that is not the authorized target (here: copied from the integration override) is refused too.
    const copied = { ...onlyIntegration, [PREVIEW_POOLED_VAR]: INTEGRATION.DATABASE_URL, [PREVIEW_DIRECT_VAR]: INTEGRATION.DATABASE_URL_UNPOOLED };
    expect(() => runtimeDatabaseUrl(copied)).toThrow(/not the authorized target/);
    try { runtimeDatabaseUrl(copied); } catch (e) { expect((e as Error).message).not.toMatch(/secretpw|postgres(ql)?:\/\//); }
  });

});

describe("other contexts: behaviour unchanged", () => {
  // 2026-12-07 correction: previously an unregistered Preview branch fell back to standard mode (plain
  // DATABASE_URL* -- whatever the Neon integration auto-provisioned for that git branch, unverified and
  // potentially production-derived). It no longer does, for either migrations or runtime.
  it("an unregistered Preview branch WITHOUT dedicated variables is refused outright, not a fallback to DATABASE_URL", () => {
    const env = preview({ VERCEL_GIT_COMMIT_REF: "some-unregistered-branch", [PREVIEW_POOLED_VAR]: undefined, [PREVIEW_DIRECT_VAR]: undefined });
    const c = r(env);
    expect(c).toMatchObject({ mode: "dedicated-preview", errorKind: "unauthorized" });
    expect(c.pooled).toBeUndefined();
    expect(c.direct).toBeUndefined();
    expect(() => runtimeDatabaseUrl(env)).toThrow(/no approved isolated target for Preview branch/);
  });
  it("another Preview branch WITH dedicated variables is refused as ambiguous (checked before the no-fallback refusal)", () => {
    expect(r(preview({ VERCEL_GIT_COMMIT_REF: "some-unregistered-branch" }))).toMatchObject({ errorKind: "ambiguous" });
  });
  it("Production keeps DATABASE_URL / DATABASE_URL_UNPOOLED (no dedicated variables there)", () => {
    const c = r({ VERCEL: "1", VERCEL_ENV: "production", VERCEL_GIT_COMMIT_REF: "main", ...INTEGRATION });
    expect(c).toMatchObject({ mode: "standard", pooled: { variable: "DATABASE_URL" }, direct: { variable: "DATABASE_URL_UNPOOLED" } });
  });
  it("local/CI keep DATABASE_URL_UNPOOLED ?? DATABASE_URL", () => {
    expect(r({ DATABASE_URL: "postgres://u@127.0.0.1:5432/nexus_test" })).toMatchObject({ mode: "standard", direct: { variable: "DATABASE_URL" } });
  });
  it.each([
    ["Production", { VERCEL: "1", VERCEL_ENV: "production", VERCEL_GIT_COMMIT_REF: "main" }],
    ["Development", { VERCEL: "1", VERCEL_ENV: "development", VERCEL_GIT_COMMIT_REF: REF }],
    ["local/CI (no Vercel metadata at all)", {}],
  ])("the dedicated variables present in %s are refused (never silently ignored)", (_n, meta) => {
    expect(r({ ...meta, ...INTEGRATION, ...DEDICATED })).toMatchObject({ errorKind: "ambiguous" });
  });
  it("the test process itself resolves to its DATABASE_URL (standard mode)", () => {
    expect(runtimeDatabaseUrl(process.env)).toBe(process.env.DATABASE_URL);
  });
});

describe("the migration guard validates exactly the selected dedicated connection", () => {
  const cfg = { ...loadConfig({})!, isolated: [...loadConfig({})!.isolated.filter((t) => !t.contexts.includes("preview")),
    { label: `preview/${REF}`, fingerprint: TARGETS[0].fingerprint, endpoint: "direct" as const, contexts: ["preview" as const], migrationRoles: [MIGRATION_ROLE], runtimeRoles: [RUNTIME_ROLE], gitRefs: [REF] }] };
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
  it("the committed preview target separates its migration and runtime roles (never a shared `roles` list)", () => {
    const [t] = committedPreviewTargets();
    expect(t.roles).toBeUndefined();
    expect(t.migrationRoles?.length).toBeGreaterThan(0);
    expect(t.runtimeRoles?.length).toBeGreaterThan(0);
    expect(t.migrationRoles!.some((role) => t.runtimeRoles!.includes(role))).toBe(false);
  });
});

describe("the shared strict parser (runtime and migrations)", async () => {
  const { parseConnectionString, REDIRECT_PARAMS } = await import("@/lib/db-env");
  const ok = (s: string, o = {}) => { const p = parseConnectionString(s, o); if (!p.ok) throw new Error(p.reason); return p.value; };
  it("accepts a Neon-style URL (sslmode=require, channel_binding) and normalizes host, port and endpoint", () => {
    const a = ok("postgresql://nexus_preview_runner:pw@EP-Dev-Fixture-000000-Pooler.us-east-2.aws.neon.tech/nexus_development?sslmode=require&channel_binding=require", { requireTls: true });
    expect(a).toMatchObject({ host: "ep-dev-fixture-000000-pooler.us-east-2.aws.neon.tech", endpoint: "ep-dev-fixture-000000.us-east-2.aws.neon.tech", port: 5432, database: "nexus_development", role: "nexus_preview_runner", pooled: true, tls: true });
    expect(ok("postgres://r@HOST.example:5432/db").fingerprint).toBe(ok("postgres://r@host.example/db").fingerprint);
  });
  it.each([
    ["another protocol", "mysql://r@h/db"],
    ["http", "http://r@h/db"],
    ["a multi-host list", "postgres://r@a,b/db"],
    ["an encoded host", "postgres://r@a%2Cb/db"],
    ["an invalid port", "postgres://r@h:99999/db"],
    ["no database", "postgres://r@h/"],
    ["an ambiguous database path", "postgres://r@h/a/b"],
    ["no role", "postgres://h/db"],
    ["sslmode twice", "postgres://r@h/db?sslmode=require&sslmode=disable"],
    ["not a URL", "host=h dbname=db"],
  ])("rejects %s (malformed)", (_n, s) => {
    expect(parseConnectionString(s)).toMatchObject({ ok: false, kind: "malformed" });
  });
  it.each([...REDIRECT_PARAMS].flatMap((k) => [[k, `postgres://r@h/db?${k}=x`], [`${k.toUpperCase()} (case-insensitive)`, `postgres://r@h/db?${k.toUpperCase()}=x`]]))(
    "rejects the connection-redirection parameter %s", (_n, s) => {
      expect(parseConnectionString(s)).toMatchObject({ ok: false, kind: "redirect" });
    });
  it("the required redirect set includes host, hostaddr, port, database, dbname, user and service", () => {
    for (const k of ["host", "hostaddr", "port", "database", "dbname", "user", "service"]) expect(REDIRECT_PARAMS.has(k), k).toBe(true);
  });
  it.each([["no sslmode", ""], ["disable", "?sslmode=disable"], ["allow", "?sslmode=allow"], ["prefer", "?sslmode=prefer"]])("TLS required: %s is refused", (_n, q) => {
    expect(parseConnectionString(`postgres://r@h/db${q}`, { requireTls: true })).toMatchObject({ ok: false, kind: "tls" });
  });
  it.each(["require", "verify-ca", "verify-full", "REQUIRE"])("TLS required: sslmode=%s is accepted", (m) => {
    expect(ok(`postgres://r@h/db?sslmode=${m}`, { requireTls: true }).tls).toBe(true);
  });
});

describe("dedicated Preview pair: strict validation", () => {
  const D = (over: Record<string, string>) => r(preview(over));
  it.each([
    ["the pooled URL without TLS", { [PREVIEW_POOLED_VAR]: u(DEV_POOL, "nexus_preview_runner", "nexus_development").replace("?sslmode=require", "") }, "tls"],
    ["the direct URL without TLS", { [PREVIEW_DIRECT_VAR]: u(DEV, "nexus_preview_runner", "nexus_development").replace("?sslmode=require", "?sslmode=prefer") }, "tls"],
    ["a host redirection in the direct URL", { [PREVIEW_DIRECT_VAR]: `${u(DEV, "nexus_preview_runner", "nexus_development")}&host=evil.example` }, "redirect"],
    ["a dbname redirection in the pooled URL", { [PREVIEW_POOLED_VAR]: `${u(DEV_POOL, "nexus_preview_runner", "nexus_development")}&dbname=neondb` }, "redirect"],
    ["a user redirection", { [PREVIEW_DIRECT_VAR]: `${u(DEV, "nexus_preview_runner", "nexus_development")}&user=neondb_owner` }, "redirect"],
    ["a different port on one side", { [PREVIEW_POOLED_VAR]: u(`${DEV_POOL}:6543`, "nexus_preview_runner", "nexus_development") }, "inconsistent"],
    ["a malformed pooled URL", { [PREVIEW_POOLED_VAR]: "not a url" }, "malformed"],
  ])("refuses %s", (_n, over, kind) => {
    expect(D(over as Record<string, string>)).toMatchObject({ mode: "dedicated-preview", errorKind: kind });
  });
});

describe("Vercel metadata: missing or inconsistent → refused; the approved Preview never enters standard mode", () => {
  it.each([
    ["VERCEL_ENV without VERCEL", { VERCEL: undefined }],
    ["VERCEL without VERCEL_ENV", { VERCEL_ENV: undefined }],
    ["an unknown VERCEL_ENV", { VERCEL_ENV: "staging" }],
    ["a Preview without VERCEL_GIT_COMMIT_REF", { VERCEL_GIT_COMMIT_REF: undefined }],
    ["a Preview with an empty VERCEL_GIT_COMMIT_REF", { VERCEL_GIT_COMMIT_REF: "" }],
  ])("%s → metadata refusal (with the integration override present)", (_n, over) => {
    const c = r(preview(over as Record<string, string | undefined>));
    expect(c).toMatchObject({ errorKind: "metadata" });
    expect(c.pooled).toBeUndefined();
  });
  it("all Vercel metadata stripped, dedicated variables present → refused, not standard mode on DATABASE_URL", () => {
    const c = r({ ...INTEGRATION, ...DEDICATED });
    expect(c).toMatchObject({ errorKind: "ambiguous" });
    expect(c.pooled).toBeUndefined();
  });
  it("a branch name differing only by whitespace or case is not the authorized branch → refused", () => {
    for (const ref of [` ${REF}`, REF.toUpperCase()]) expect(r(preview({ VERCEL_GIT_COMMIT_REF: ref }))).toMatchObject({ errorKind: "ambiguous" });
  });
  it("the guard maps metadata refusals to GD3, redirection to GD2, missing TLS to GD8", () => {
    const cfg = { ...loadConfig({})!, isolated: [...loadConfig({})!.isolated.filter((t) => !t.contexts.includes("preview")),
      { label: `preview/${REF}`, fingerprint: TARGETS[0].fingerprint, endpoint: "direct" as const, contexts: ["preview" as const], migrationRoles: [MIGRATION_ROLE], runtimeRoles: [RUNTIME_ROLE], gitRefs: [REF] }] };
    const base = { VERCEL_GIT_COMMIT_SHA: "x", VERCEL_GIT_PROVIDER: "github" };
    expect(evaluateGuard({ ...preview({ VERCEL_GIT_COMMIT_REF: undefined }), ...base }, cfg, "build")).toMatchObject({ code: 1, rule: "GD3" });
    expect(evaluateGuard({ ...preview({ [PREVIEW_DIRECT_VAR]: `${DEDICATED[PREVIEW_DIRECT_VAR]}&host=evil.example` }), ...base }, cfg, "build")).toMatchObject({ code: 1, rule: "GD2" });
    expect(evaluateGuard({ ...preview({ [PREVIEW_DIRECT_VAR]: DEDICATED[PREVIEW_DIRECT_VAR].replace("?sslmode=require", "") }), ...base }, cfg, "build")).toMatchObject({ code: 1, rule: "GD8" });
    expect(evaluateGuard({ ...preview(), ...base }, cfg, "build")).toMatchObject({ code: 78, rule: "GD11" });
  });
});

describe("standard mode: unchanged selection, strict parsing", () => {
  it("a redirecting DATABASE_URL is refused at runtime instead of being used", () => {
    expect(() => runtimeDatabaseUrl({ VERCEL: "1", VERCEL_ENV: "production", DATABASE_URL: "postgresql://app:pw@ep-x-pooler.neon.tech/neondb?sslmode=require&host=evil.example" })).toThrow(/redirection parameter "host"/);
  });
  it("a Neon-style Production pair is accepted unchanged", () => {
    const env = { VERCEL: "1", VERCEL_ENV: "production", DATABASE_URL: "postgresql://app:pw@ep-x-pooler.us-east-2.aws.neon.tech/neondb?sslmode=require&channel_binding=require", DATABASE_URL_UNPOOLED: "postgresql://app:pw@ep-x.us-east-2.aws.neon.tech/neondb?sslmode=require&channel_binding=require" };
    expect(r(env)).toMatchObject({ mode: "standard", pooled: { variable: "DATABASE_URL" }, direct: { variable: "DATABASE_URL_UNPOOLED" } });
  });
  it("local/CI URLs without TLS keep working (TLS is required only for the dedicated Preview pair)", () => {
    expect(runtimeDatabaseUrl({ DATABASE_URL: "postgres://nexus_test_runner@127.0.0.1:5432/nexus_test" })).toContain("127.0.0.1");
  });
});
