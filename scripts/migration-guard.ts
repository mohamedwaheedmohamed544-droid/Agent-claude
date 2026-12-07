/**
 * Migration authorization guard (COP V7.5 §6.5, PR-0.11; P1-D32 option C and the PR-0.11 mechanism, both approved for
 * implementation and isolated testing). The single shared policy: the build orchestrator (scripts/vercel-build.ts) and
 * the direct runner (scripts/migrate.ts) both call it before any database connection.
 *
 * Exit codes: 0 run · 78 skip (build only, permitted non-production contexts) · 1 fail.
 * The guard never connects to a database and never prints a connection string.
 * Its exit status is not a transferable authorization token: every entry point evaluates it again.
 *
 * Target identity: a non-secret fingerprint, SHA-256 of "<lower-case host>:<port>/<database>" (§6.5 point 2). It is a
 * target HINT, not proof of isolation: the operator evidence DP6, DP7, DP13 and DP15 remains required (BLK-16, A-29).
 * Verified identities live in config/migration-targets.json, which is reviewed in git like code.
 *
 * Direct endpoint only: the runner serializes with a SESSION advisory lock and runs each file on one session. Behind a
 * transaction-mode pooler (Neon's "-pooler" endpoint, PgBouncer) consecutive statements may run on different server
 * sessions, so that lock does not serialize concurrent runners. A target is runnable only if it is a verified DIRECT
 * endpoint: pooled identities (configured, or a "-pooler" host) are refused. An alternative serialization that works
 * through a pooler needs explicit owner approval (MIG-D1) and is not implemented.
 *
 * Which URL migrations use (MIG-D1 option B, prepared for approval): on Vercel ONLY `DATABASE_URL_UNPOOLED` (the
 * Neon integration's direct URL); `DATABASE_URL` stays the pooled runtime URL and is never used to migrate. Off
 * Vercel (local/CI) `DATABASE_URL_UNPOOLED` if set, otherwise `DATABASE_URL`. `migrationUrl()` is the single
 * selection used by this guard and by the runner, so both validate and use exactly the same connection. When both
 * variables are set they must name the same database (same database, role and Neon endpoint; the pooled host may
 * differ only by "-pooler"); otherwise GD2.
 */
import { readFileSync } from "node:fs";
import path from "node:path";
import { type DbConnection, type DbVariable, fingerprintOf, migrationRolesOf, parseConnectionString, resolveDatabaseConnection } from "../src/lib/db-env";

export type GuardCode = 0 | 1 | 78;
export type Rule = "GD1" | "GD2" | "GD3" | "GD4" | "GD5" | "GD6" | "GD7" | "GD8" | "GD9" | "GD10" | "GD11";
export interface GuardDecision { code: GuardCode; rule: Rule; reason: string; context?: Context }
export type Context = "production" | "preview" | "development" | "local" | "ci";
export type Invocation = "build" | "direct";

export type Endpoint = "direct" | "pooled";
export interface IsolatedTarget {
  label: string;
  fingerprint: string;
  endpoint: Endpoint;
  contexts: Context[];
  /** Single-connection entries only (local/CI, no pooled/direct split). */
  roles?: string[];
  /** Dedicated-preview entries (2026-12-07 role-separation correction): the migration (direct) role. Must be disjoint from runtimeRoles. Falls back to `roles` when absent. */
  migrationRoles?: string[];
  /** Dedicated-preview entries: the runtime (pooled) role. Must be disjoint from migrationRoles. Falls back to `roles` when absent. */
  runtimeRoles?: string[];
  /** Preview/Development only: the Git branches (VERCEL_GIT_COMMIT_REF) this target is approved for. */
  gitRefs?: string[];
  /**
   * How this target was authorized (audit record; not used for decisions). credentialIsolation states the KIND of
   * evidence: an executed authentication-rejection test, or owner-approved control-plane evidence (which is NOT an
   * executed test).
   */
  authorization?: {
    credentialIsolation: "authentication-rejection-test" | "control-plane (owner-approved; NOT an executed authentication test)";
    approvalReference?: string;
    evidenceSha256: string;
    recordedAt: string;
  };
}
export interface TargetConfig {
  version: 1;
  /** Verified Production identities (direct and pooled variants). Empty until DP13 evidence is recorded. */
  production: { fingerprints: string[]; pooledFingerprints?: string[]; roles?: string[] };
  /** Approved isolated targets, each for the contexts it may serve. */
  isolated: IsolatedTarget[];
}

type Env = Record<string, string | undefined>;
const HEX64 = /^[0-9a-f]{64}$/;
const CONTEXTS: readonly Context[] = ["production", "preview", "development", "local", "ci"];

export { fingerprintOf };

export interface ParsedTarget { fingerprint: string; user: string; pooledHost: boolean }
/** Parses DATABASE_URL strictly. Returns null for anything malformed or ambiguous (§6.5 GD2). Never returns the URL. */
export function parseTarget(raw: string): ParsedTarget | null {
  // The shared strict parser (src/lib/db-env.ts): one parser for runtime and migration connections.
  const r = parseConnectionString(raw);
  return r.ok ? { fingerprint: r.value.fingerprint, user: r.value.role, pooledHost: r.value.pooled } : null;
}

export type UrlSource = DbVariable;
export type MigrationUrl = { url?: string; source?: UrlSource; error?: string; errorKind?: DbConnection["errorKind"]; mode?: DbConnection["mode"] };

/**
 * The single selection of the connection migrations use (guard and runner alike), from the shared resolver
 * (src/lib/db-env.ts). On the authorized Vercel Preview branch: only NEXUS_PREVIEW_DATABASE_URL_UNPOOLED, checked
 * against NEXUS_PREVIEW_DATABASE_URL; DATABASE_URL* are never read there. Elsewhere unchanged (MIG-D1 option B).
 * `config` supplies the authorized Preview targets (the guard's loaded configuration); default: the committed one.
 * Never returns a URL in errors.
 */
export function migrationUrl(env: Env, config?: TargetConfig | null): MigrationUrl {
  const previewTargets = config ? config.isolated.filter((t) => t.contexts.includes("preview")) : undefined;
  const c = resolveDatabaseConnection(env, previewTargets);
  if (c.error) return { error: c.error, errorKind: c.errorKind, mode: c.mode };
  return c.direct ? { url: c.direct.url, source: c.direct.variable, mode: c.mode } : { mode: c.mode };
}

export function validateConfig(c: unknown): TargetConfig | null {
  if (!c || typeof c !== "object") return null;
  const x = c as Partial<TargetConfig>;
  if (x.version !== 1 || !x.production || !Array.isArray(x.production.fingerprints) || !Array.isArray(x.isolated)) return null;
  if (!x.production.fingerprints.every((f) => typeof f === "string" && HEX64.test(f))) return null;
  const pooled = x.production.pooledFingerprints ?? [];
  if (!Array.isArray(pooled) || !pooled.every((f) => typeof f === "string" && HEX64.test(f))) return null;
  if (pooled.some((f) => x.production!.fingerprints.includes(f))) return null; // one identity, one endpoint type
  for (const t of x.isolated) {
    if (!t || typeof t.label !== "string" || typeof t.fingerprint !== "string" || !HEX64.test(t.fingerprint)) return null;
    if (t.endpoint !== "direct" && t.endpoint !== "pooled") return null;
    if (pooled.includes(t.fingerprint)) return null;
    if (!Array.isArray(t.contexts) || !t.contexts.length || !t.contexts.every((k) => CONTEXTS.includes(k) && k !== "production")) return null;
    const roleList = (v: unknown): v is string[] => Array.isArray(v) && v.length > 0 && v.every((r) => typeof r === "string" && r);
    if (t.roles !== undefined && !roleList(t.roles)) return null;
    if (t.migrationRoles !== undefined && !roleList(t.migrationRoles)) return null;
    if (t.runtimeRoles !== undefined && !roleList(t.runtimeRoles)) return null;
    // Role separation (2026-12-07): migrationRoles and runtimeRoles are a pair -- both present or both absent --
    // and, when present, disjoint: no role name may be approved for both migration and runtime on the same target.
    if ((t.migrationRoles === undefined) !== (t.runtimeRoles === undefined)) return null;
    if (t.migrationRoles && t.runtimeRoles && t.migrationRoles.some((r) => t.runtimeRoles!.includes(r))) return null;
    if (t.gitRefs !== undefined && (!Array.isArray(t.gitRefs) || !t.gitRefs.length || !t.gitRefs.every((r) => typeof r === "string" && r && !r.includes("*")))) return null;
    // P2 (owner-approved): a Preview/Development target is authorized only for named roles (shared, or the
    // migrationRoles/runtimeRoles pair) AND exact Git branches.
    if (t.contexts.some((k) => k === "preview" || k === "development") && (!(t.roles?.length || (t.migrationRoles?.length && t.runtimeRoles?.length)) || !t.gitRefs?.length)) return null;
    if (x.production.fingerprints.includes(t.fingerprint)) return null; // a target cannot be both
  }
  return x as TargetConfig;
}

const fail = (rule: Rule, reason: string, context?: Context): GuardDecision => ({ code: 1, rule, reason, context });

/** The §6.5 point 4 decision table. Common validation first, then the context rows in order. */
export function evaluateGuard(env: Env, config: TargetConfig | null, invocation: Invocation): GuardDecision {
  // ---- common validation
  if (!config) return fail("GD2", "required target identity configuration is absent or malformed");
  const sel = migrationUrl(env, config);
  // Inconsistent pairs keep GD2. Dedicated-Preview misconfiguration (missing, pooled, unauthorized, ambiguous) FAILS
  // as GD8: never the GD9 build-only skip, because that Preview could not run correctly either.
  if (sel.error) {
    const rule: Rule = sel.errorKind === "metadata" ? "GD3" : sel.errorKind === "inconsistent" || sel.errorKind === "malformed" || sel.errorKind === "redirect" ? "GD2" : "GD8";
    return fail(rule, sel.error, env.VERCEL_ENV === "preview" ? "preview" : undefined);
  }
  const rawUrl = sel.url;
  const target = rawUrl ? parseTarget(rawUrl) : null;
  if (rawUrl && !target) return fail("GD2", `${sel.source} is malformed or ambiguous`);
  const prodPooled = config.production.pooledFingerprints ?? [];
  const isProd = (t: ParsedTarget) => config.production.fingerprints.includes(t.fingerprint) || prodPooled.includes(t.fingerprint);
  /** The runner needs one stable session (session advisory lock): pooled endpoints are never runnable. */
  const isPooled = (t: ParsedTarget, entry?: IsolatedTarget) => t.pooledHost || prodPooled.includes(t.fingerprint) || entry?.endpoint === "pooled";
  const POOLED = "migrations require the verified direct endpoint; a pooled (transaction-mode) endpoint cannot hold the runner's session lock";
  // migrationUrl() always selects the DIRECT connection for migrations (dedicated-preview or standard alike), so
  // t.user here is always the migration role: check it against migrationRoles (falls back to roles) specifically.
  const isolatedFor = (t: ParsedTarget, ctx: Context) =>
    config.isolated.find((i) => i.fingerprint === t.fingerprint && i.contexts.includes(ctx) && (!migrationRolesOf(i) || migrationRolesOf(i)!.includes(t.user))
      && (!i.gitRefs || (!!env.VERCEL_GIT_COMMIT_REF && i.gitRefs.includes(env.VERCEL_GIT_COMMIT_REF))));
  const optIn = env.MIGRATE_ALLOW_NON_PRODUCTION === "1";

  // ---- execution context (§6.5 point 4: unclassified contexts fail; local/CI is explicit, never a catch-all)
  let context: Context;
  if (env.VERCEL) {
    const v = env.VERCEL_ENV;
    if (v !== "production" && v !== "preview" && v !== "development") return fail("GD3", "VERCEL_ENV is missing or unknown on Vercel");
    if (env.MIGRATION_CONTEXT) return fail("GD3", "MIGRATION_CONTEXT must not be set on Vercel");
    context = v;
  } else {
    if (env.VERCEL_ENV) return fail("GD3", "inconsistent context: VERCEL_ENV without VERCEL");
    const m = env.MIGRATION_CONTEXT;
    if (m !== "local" && m !== "ci") return fail("GD3", "unclassified execution context: set MIGRATION_CONTEXT=local or ci (no production context outside Vercel)");
    context = m;
  }

  // ---- GD1: explicit local / CI
  if (context === "local" || context === "ci") {
    if (!target) return fail("GD1", "no DATABASE_URL", context);
    if (!optIn) return fail("GD1", "MIGRATE_ALLOW_NON_PRODUCTION=1 is required", context);
    if (isProd(target)) return fail("GD1", "the target is the Production database", context);
    const entry = isolatedFor(target, context);
    if (!entry) return fail("GD1", "the target is not an approved isolated target for this context and role", context);
    if (isPooled(target, entry)) return fail("GD1", POOLED, context);
    return { code: 0, rule: "GD1", reason: "approved isolated target", context };
  }

  // ---- Production
  if (context === "production") {
    if (!target) return fail("GD4", "Production build without DATABASE_URL_UNPOOLED (the direct migration URL)", context);
    const ref = env.VERCEL_GIT_COMMIT_REF;
    if (ref !== "main" || !env.VERCEL_GIT_COMMIT_SHA || !env.VERCEL_GIT_PROVIDER) {
      return fail("GD5", "Production requires an authorized Git deployment of main (CLI or non-main deployments are refused)", context);
    }
    if (!config.production.fingerprints.length) return fail("GD6", "no verified Production identity is configured", context);
    if (!isProd(target)) return fail("GD6", "the target does not match the verified Production identity", context);
    if (isPooled(target)) return fail("GD6", POOLED, context);
    if (config.production.roles && !config.production.roles.includes(target.user)) return fail("GD6", "the credential is not an approved Production migration role", context);
    return { code: 0, rule: "GD7", reason: "authorized main Git deployment, verified Production target", context };
  }

  // ---- Preview / Development
  if (target) {
    if (isProd(target)) return fail("GD8", "a non-production build points at Production", context);
    const entry = isolatedFor(target, context);
    if (!entry) return fail("GD8", "unknown, unapproved or ambiguous non-production target, or credential not isolated", context);
    if (optIn && isPooled(target, entry)) return fail("GD10", POOLED, context);
    if (optIn) return { code: 0, rule: "GD10", reason: "verified isolated target with opt-in", context };
    if (invocation === "build") return { code: 78, rule: "GD11", reason: "isolated target without opt-in: build only", context };
    return fail("GD11", "explicit migration without MIGRATE_ALLOW_NON_PRODUCTION=1", context);
  }
  if (invocation === "build") return { code: 78, rule: "GD9", reason: "no migration URL: build only, no migration runner", context };
  return fail("GD9", "explicit migration without a migration URL", context);
}

export const CONFIG_PATH = path.join(process.cwd(), "config", "migration-targets.json");

/** Loads the committed target configuration. A test may point elsewhere only outside Vercel with NODE_ENV=test. */
export function loadConfig(env: Env = process.env): TargetConfig | null {
  const override = env.NEXUS_MIGRATION_TARGETS_FILE;
  const file = override && env.NODE_ENV === "test" && !env.VERCEL ? override : CONFIG_PATH;
  try { return validateConfig(JSON.parse(readFileSync(file, "utf8"))); } catch { return null; }
}

/** Evaluates the guard for this process. Logs the rule and reason only (never the URL). */
export function checkMigrationAuthorization(invocation: Invocation, env: Env = process.env): GuardDecision {
  const d = evaluateGuard(env, loadConfig(env), invocation);
  const src = migrationUrl(env, loadConfig(env)).source;
  const line = `[migration-guard]${src ? ` (${src})` : ""} ${d.rule} → ${d.code === 0 ? "run" : d.code === 78 ? "skip" : "FAIL"}: ${d.reason}${d.context ? ` (context: ${d.context})` : ""}`;
  if (d.code === 1) console.error(line); else console.log(line);
  return d;
}

if (process.argv[1]?.endsWith("migration-guard.ts") && process.argv.includes("--fingerprint")) {
  // Operator helper for DP13/DP15: prints fingerprints (never URLs) to record verified identities.
  let printed = 0;
  for (const name of ["DATABASE_URL", "DATABASE_URL_UNPOOLED", "NEXUS_PREVIEW_DATABASE_URL", "NEXUS_PREVIEW_DATABASE_URL_UNPOOLED"] as const) {
    const raw = process.env[name];
    if (!raw) continue;
    const t = parseTarget(raw);
    console.log(`${name}\t${t ? `${t.fingerprint}\t${t.pooledHost ? "pooled" : "direct"}\trole=${t.user}` : "malformed or ambiguous"}`);
    printed++;
  }
  if (!printed) { console.error("[migration-guard] no database variable is set"); process.exit(1); }
  process.exit(0);
} else if (process.argv[1]?.endsWith("migration-guard.ts")) {
  const inv = process.argv.includes("--direct") ? "direct" : "build";
  process.exit(checkMigrationAuthorization(inv).code);
}
