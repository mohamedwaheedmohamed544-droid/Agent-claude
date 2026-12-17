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
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import path from "node:path";

export type GuardCode = 0 | 1 | 78;
export type Rule = "GD1" | "GD2" | "GD3" | "GD4" | "GD5" | "GD6" | "GD7" | "GD8" | "GD9" | "GD10" | "GD11" | "GD12";
export interface GuardDecision { code: GuardCode; rule: Rule; reason: string; context?: Context }
export type Context = "production" | "preview" | "development" | "local" | "ci";
export type Invocation = "build" | "direct";
/**
 * Phase 3B.1 Task 2: which kind of thing the caller is about to do — checked against a SEPARATE,
 * non-inheriting role list per isolated target (below). A role never becomes authorized for an
 * operation just because it is authorized for a different one: `migrate` never implies `destructive`,
 * `destructive` never implies `migrate`, and `runtime` never implies either. Absent list = fail closed,
 * not "no restriction" — every target must say explicitly, per operation, which roles may do it.
 */
export type Operation = "migrate" | "runtime" | "destructive";

export type Endpoint = "direct" | "pooled";
export interface IsolatedTarget {
  label: string;
  fingerprint: string;
  endpoint: Endpoint;
  contexts: Context[];
  /** Roles authorized to run scripts/migrate.ts against this target. */
  roles?: string[];
  /** Roles authorized for ordinary application runtime queries (src/lib/db-identity.ts). Never implies `roles` or `destructiveRoles`. */
  runtimeRoles?: string[];
  /** Roles authorized for irreversible admin operations (scripts/reset-accounts.ts and alike). Never inherited from `roles`; always empty/absent for any target whose `contexts` includes "preview" (enforced by validateConfig — a shared Preview target must never be destructive-authorized). */
  destructiveRoles?: string[];
  /** Preview/Development only: the Git branches (VERCEL_GIT_COMMIT_REF) this target is approved for. */
  gitRefs?: string[];
}
export interface TargetConfig {
  version: 1;
  /** Verified Production identities (direct and pooled variants). Empty until DP13 evidence is recorded. */
  production: {
    fingerprints: string[];
    pooledFingerprints?: string[];
    /**
     * @deprecated use migrationRoles. Read ONLY when migrationRoles is absent from the config entirely — a
     * config that sets both `roles` and `migrationRoles` is ambiguous and is rejected by validateConfig(),
     * never silently resolved by preferring one. Migration-only: never authorizes runtime access.
     */
    roles?: string[];
    /** Roles authorized to run migrations against Production (GD6, scripts/migrate.ts). Absent or empty = nobody authorized (fail closed), never "no restriction." */
    migrationRoles?: string[];
    /**
     * Roles authorized for ordinary application runtime queries against Production (src/lib/db-identity.ts).
     * Never inherited from `roles` or `migrationRoles` — a role authorized to migrate Production is never
     * thereby authorized for its runtime traffic, and vice versa. Absent or empty = nobody authorized.
     */
    runtimeRoles?: string[];
  };
  /** Approved isolated targets, each for the contexts it may serve. */
  isolated: IsolatedTarget[];
}

type Env = Record<string, string | undefined>;
const HEX64 = /^[0-9a-f]{64}$/;
const CONTEXTS: readonly Context[] = ["production", "preview", "development", "local", "ci"];

export function fingerprintOf(host: string, port: number, database: string): string {
  return createHash("sha256").update(`${host.toLowerCase()}:${port}/${database}`).digest("hex");
}

export interface ParsedTarget { fingerprint: string; user: string; pooledHost: boolean }
/** Parses DATABASE_URL strictly. Returns null for anything malformed or ambiguous (§6.5 GD2). Never returns the URL. */
export function parseTarget(raw: string): ParsedTarget | null {
  let u: URL;
  try { u = new URL(raw); } catch { return null; }
  if (u.protocol !== "postgres:" && u.protocol !== "postgresql:") return null;
  const host = u.hostname;
  if (!host || host.includes(",") || /[\s%]/.test(host)) return null; // multi-host or encoded host lists are ambiguous
  // libpq-style parameters can redirect the connection away from the parsed host, port or database.
  for (const k of u.searchParams.keys()) if (["host", "hostaddr", "port", "dbname", "user", "service", "target_session_attrs"].includes(k.toLowerCase())) return null;
  const port = u.port ? Number(u.port) : 5432;
  if (!Number.isInteger(port) || port < 1 || port > 65535) return null;
  const database = decodeURIComponent(u.pathname.replace(/^\//, ""));
  if (!database || database.includes("/")) return null;
  const user = decodeURIComponent(u.username);
  if (!user) return null;
  return { fingerprint: fingerprintOf(host, port, database), user, pooledHost: /-pooler[.-]/i.test(host) };
}

export type UrlSource = "DATABASE_URL_UNPOOLED" | "DATABASE_URL";
export type MigrationUrl = { url?: string; source?: UrlSource; error?: string };

/** Host of a Neon pooled endpoint, mapped to its direct host ("ep-x-pooler.region…" → "ep-x.region…"). */
const directHostOf = (host: string) => host.toLowerCase().replace(/-pooler(?=[.-])/, "");

/**
 * The single selection of the connection migrations use (guard and runner alike). Never returns a URL in errors.
 *
 * Phase 3B.1 Task 2: DATABASE_URL (runtime) and DATABASE_URL_UNPOOLED (migrations) are deliberately allowed to
 * authenticate as DIFFERENT roles — a restricted runtime role and a separate migration role — as long as they
 * still name the SAME underlying database target (host/endpoint and database). Requiring the same role here
 * would make genuine runtime/migration role separation impossible to configure at all; the earlier, stricter
 * check (same role required) is what this corrects. Role authorization itself is a job for evaluateGuard's
 * per-operation role lists below, never for this consistency check — this function only proves "these two
 * variables point at one target," not "either role is allowed to do anything."
 */
export function migrationUrl(env: Env): MigrationUrl {
  const unpooled = env.DATABASE_URL_UNPOOLED?.trim() || undefined;
  const pooled = env.DATABASE_URL?.trim() || undefined;
  if (unpooled && pooled) {
    let a: URL, b: URL;
    try { a = new URL(unpooled); b = new URL(pooled); } catch { return { error: "DATABASE_URL and DATABASE_URL_UNPOOLED cannot both be parsed" }; }
    const same = directHostOf(a.hostname) === directHostOf(b.hostname)
      && decodeURIComponent(a.pathname) === decodeURIComponent(b.pathname);
    if (!same) return { error: "DATABASE_URL and DATABASE_URL_UNPOOLED do not name the same database and endpoint" };
  }
  if (env.VERCEL) return unpooled ? { url: unpooled, source: "DATABASE_URL_UNPOOLED" } : {};
  if (unpooled) return { url: unpooled, source: "DATABASE_URL_UNPOOLED" };
  return pooled ? { url: pooled, source: "DATABASE_URL" } : {};
}

export function validateConfig(c: unknown): TargetConfig | null {
  if (!c || typeof c !== "object") return null;
  const x = c as Partial<TargetConfig>;
  if (x.version !== 1 || !x.production || !Array.isArray(x.production.fingerprints) || !Array.isArray(x.isolated)) return null;
  if (!x.production.fingerprints.every((f) => typeof f === "string" && HEX64.test(f))) return null;
  const pooled = x.production.pooledFingerprints ?? [];
  if (!Array.isArray(pooled) || !pooled.every((f) => typeof f === "string" && HEX64.test(f))) return null;
  if (pooled.some((f) => x.production!.fingerprints.includes(f))) return null; // one identity, one endpoint type
  // D-06/D-07: validate Production's role-list fields with the same "array of real strings" rule already
  // applied to every isolated target, but stricter on whitespace — a role name that is only whitespace is
  // malformed, not merely unusual, since it could never match a real Postgres role name.
  const isValidRoleList = (list: unknown): list is string[] =>
    Array.isArray(list) && list.every((r) => typeof r === "string" && r.trim().length > 0);
  for (const list of [x.production.roles, x.production.migrationRoles, x.production.runtimeRoles]) {
    if (list !== undefined && !isValidRoleList(list)) return null;
  }
  // Ambiguous simultaneous declaration: a config that sets BOTH the deprecated `roles` and the new
  // `migrationRoles` never has one silently preferred over the other — it is rejected outright, forcing
  // an explicit choice. `roles` is a fallback for configs that have never been migrated to the new field,
  // not an override or a second opinion alongside it.
  if (x.production.roles !== undefined && x.production.migrationRoles !== undefined) return null;
  const prodMigrationRoleList = x.production.migrationRoles ?? x.production.roles ?? [];
  const prodRuntimeRoleList = x.production.runtimeRoles ?? [];
  // Migration and runtime roles must never overlap: a credential authorized for one Production operation
  // must never be silently authorized for the other through a shared role name.
  const prodMigrationRoleSet = new Set(prodMigrationRoleList);
  if (prodRuntimeRoleList.some((r) => prodMigrationRoleSet.has(r))) return null;
  // Production must never carry destructive-operation authorization at all — defense in depth alongside
  // the unconditional operation rejection enforced in evaluateGuard() below; this only prevents the config
  // itself from ever asserting the opposite of what that rejection enforces.
  if ("destructiveRoles" in x.production) return null;
  for (const t of x.isolated) {
    if (!t || typeof t.label !== "string" || typeof t.fingerprint !== "string" || !HEX64.test(t.fingerprint)) return null;
    if (t.endpoint !== "direct" && t.endpoint !== "pooled") return null;
    if (pooled.includes(t.fingerprint)) return null;
    if (!Array.isArray(t.contexts) || !t.contexts.length || !t.contexts.every((k) => CONTEXTS.includes(k) && k !== "production")) return null;
    for (const list of [t.roles, t.runtimeRoles, t.destructiveRoles]) {
      if (list !== undefined && (!Array.isArray(list) || !list.every((r) => typeof r === "string" && r))) return null;
    }
    if (t.gitRefs !== undefined && (!Array.isArray(t.gitRefs) || !t.gitRefs.length || !t.gitRefs.every((r) => typeof r === "string" && r && !r.includes("*")))) return null;
    // P2 (owner-approved): a Preview/Development target is authorized only for named roles AND exact Git branches.
    if (t.contexts.some((k) => k === "preview" || k === "development") && (!t.roles?.length || !t.gitRefs?.length)) return null;
    // Phase 3B.1 Task 2 (mandatory): a shared/non-local target must never carry destructive-operation
    // authorization. destructiveRoles is reserved for explicit local/ci disposable-database authorization.
    if (t.contexts.some((k) => k === "preview" || k === "development") && t.destructiveRoles?.length) return null;
    if (x.production.fingerprints.includes(t.fingerprint)) return null; // a target cannot be both
  }
  return x as TargetConfig;
}

const fail = (rule: Rule, reason: string, context?: Context): GuardDecision => ({ code: 1, rule, reason, context });

/** The §6.5 point 4 decision table. Common validation first, then the context rows in order. */
export function evaluateGuard(env: Env, config: TargetConfig | null, invocation: Invocation, operation: Operation = "migrate"): GuardDecision {
  // ---- common validation
  if (!config) return fail("GD2", "required target identity configuration is absent or malformed");
  const sel = migrationUrl(env);
  if (sel.error) return fail("GD2", sel.error);
  const rawUrl = sel.url;
  const target = rawUrl ? parseTarget(rawUrl) : null;
  if (rawUrl && !target) return fail("GD2", `${sel.source} is malformed or ambiguous`);
  const prodPooled = config.production.pooledFingerprints ?? [];
  const isProd = (t: ParsedTarget) => config.production.fingerprints.includes(t.fingerprint) || prodPooled.includes(t.fingerprint);
  /** The runner needs one stable session (session advisory lock): pooled endpoints are never runnable. */
  const isPooled = (t: ParsedTarget, entry?: IsolatedTarget) => t.pooledHost || prodPooled.includes(t.fingerprint) || entry?.endpoint === "pooled";
  const POOLED = "migrations require the verified direct endpoint; a pooled (transaction-mode) endpoint cannot hold the runner's session lock";
  /** entries matching fingerprint/context/gitRef, regardless of role — role is checked separately, per operation, with no fallback between operations. */
  const entriesFor = (t: ParsedTarget, ctx: Context) =>
    config.isolated.filter((i) => i.fingerprint === t.fingerprint && i.contexts.includes(ctx)
      && (!i.gitRefs || (!!env.VERCEL_GIT_COMMIT_REF && i.gitRefs.includes(env.VERCEL_GIT_COMMIT_REF))));
  /** The role list for one operation on one entry. No fallback to another operation's list: absent = nobody is authorized. */
  const rolesFor = (entry: IsolatedTarget, op: Operation): string[] =>
    (op === "migrate" ? entry.roles : op === "destructive" ? entry.destructiveRoles : entry.runtimeRoles) ?? [];
  /**
   * Resolves a target+context+operation to one of: no matching target at all (null); a matching target but the
   * connecting role is not on THIS operation's list (authorized: false — still reports the entry, so the caller
   * can tell a runtime-only role apart from a truly unknown one); or a matching, role-authorized target.
   */
  const resolveIsolated = (t: ParsedTarget, ctx: Context, op: Operation): { entry: IsolatedTarget; authorized: boolean } | null => {
    const candidates = entriesFor(t, ctx);
    if (!candidates.length) return null;
    const authorizedEntry = candidates.find((c) => rolesFor(c, op).includes(t.user));
    if (authorizedEntry) return { entry: authorizedEntry, authorized: true };
    return { entry: candidates[0], authorized: false };
  };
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
    const resolved = resolveIsolated(target, context, operation);
    if (!resolved) return fail("GD1", "the target is not an approved isolated target for this context", context);
    if (!resolved.authorized) {
      // A role authorized for a DIFFERENT operation on this exact target is a more specific, more useful
      // refusal than "unknown role" — and proves operations never silently inherit each other's authorization.
      if (operation !== "migrate" && (resolved.entry.roles ?? []).includes(target.user)) return fail("GD12", `the migration role is not automatically authorized for ${operation}`, context);
      if (operation === "migrate" && (resolved.entry.runtimeRoles ?? []).includes(target.user)) return fail("GD12", "this role is authorized only for ordinary runtime queries, not migrations", context);
      if (operation === "destructive" && (resolved.entry.runtimeRoles ?? []).includes(target.user)) return fail("GD12", "this role is authorized only for ordinary runtime queries, not destructive operations", context);
      return fail("GD1", `the credential is not authorized for ${operation} on this target`, context);
    }
    if (isPooled(target, resolved.entry)) return fail("GD1", POOLED, context);
    return { code: 0, rule: "GD1", reason: `approved isolated target for ${operation}`, context };
  }

  // ---- Production
  if (context === "production") {
    // D-07: Production is never a valid target for anything but an ordinary migration run through this
    // guard. Checked FIRST, before any target/fingerprint/role evaluation, and depends on no config value
    // at all — nothing in config/migration-targets.json can ever re-open this path. In particular this
    // unconditionally denies "destructive" (scripts/reset-accounts.ts must never reach Production, whatever
    // role connects) and "runtime" (not routed through this guard by any caller today, but denied here too,
    // defensively, in case a future caller ever does).
    if (operation !== "migrate") return fail("GD6", `operation "${operation}" is never authorized in Production`, context);
    if (!target) return fail("GD4", "Production build without DATABASE_URL_UNPOOLED (the direct migration URL)", context);
    const ref = env.VERCEL_GIT_COMMIT_REF;
    if (ref !== "main" || !env.VERCEL_GIT_COMMIT_SHA || !env.VERCEL_GIT_PROVIDER) {
      return fail("GD5", "Production requires an authorized Git deployment of main (CLI or non-main deployments are refused)", context);
    }
    if (!config.production.fingerprints.length) return fail("GD6", "no verified Production identity is configured", context);
    if (!isProd(target)) return fail("GD6", "the target does not match the verified Production identity", context);
    if (isPooled(target)) return fail("GD6", POOLED, context);
    // D-06: fail CLOSED on a missing OR empty list — "no roles configured" means "nobody is authorized,"
    // never "the check is skipped." `roles` is read only as a fallback for a config that has never set
    // `migrationRoles`; validateConfig() already rejects a config that sets both.
    const prodMigrationRoles = config.production.migrationRoles ?? config.production.roles ?? [];
    if (!prodMigrationRoles.includes(target.user)) return fail("GD6", "the credential is not an approved Production migration role", context);
    return { code: 0, rule: "GD7", reason: "authorized main Git deployment, verified Production target", context };
  }

  // ---- Preview / Development
  // D-07 (defense in depth): destructive operations are never authorized in Preview or Development,
  // checked unconditionally here — not relying solely on validateConfig() having already stripped any
  // destructiveRoles from a shared/non-local entry. resolveIsolated()/rolesFor() would otherwise still
  // authorize a hand-constructed (bypassing validateConfig) entry that carries destructiveRoles for these
  // contexts; this closes that gap at the authorization decision layer itself, mirroring the Production fix.
  if (operation === "destructive" && (context === "preview" || context === "development")) {
    return fail("GD8", "destructive operations are never authorized in Preview or Development", context);
  }
  if (target) {
    if (isProd(target)) return fail("GD8", "a non-production build points at Production", context);
    const resolved = resolveIsolated(target, context, operation);
    if (!resolved) return fail("GD8", "unknown, unapproved or ambiguous non-production target", context);
    if (!resolved.authorized) return fail("GD8", `the credential is not authorized for ${operation} on this target`, context);
    const entry = resolved.entry;
    if (optIn && isPooled(target, entry)) return fail("GD10", POOLED, context);
    if (optIn) return { code: 0, rule: "GD10", reason: "verified isolated target with opt-in", context };
    if (invocation === "build") return { code: 78, rule: "GD11", reason: "isolated target without opt-in: build only", context };
    return fail("GD11", "explicit migration without MIGRATE_ALLOW_NON_PRODUCTION=1", context);
  }
  if (invocation === "build") return { code: 78, rule: "GD9", reason: "no migration URL: build only, no migration runner", context };
  return fail("GD9", "explicit migration without a migration URL", context);
}

export const CONFIG_PATH = path.join(process.cwd(), "config", "migration-targets.json");

/**
 * Resolves which config file loadConfig() reads, without reading it. Extracted (Phase 3B.1 F-03) so
 * src/lib/db-identity.ts's configSignature() can fold the resolved file's own contents into its drift
 * detection — the exact same override rule, one source of truth, rather than a second copy that could drift
 * from this one.
 */
export function resolveConfigPath(env: Env = process.env): string {
  const override = env.NEXUS_MIGRATION_TARGETS_FILE;
  return override && env.NODE_ENV === "test" && !env.VERCEL ? override : CONFIG_PATH;
}

/** Loads the committed target configuration. A test may point elsewhere only outside Vercel with NODE_ENV=test. */
export function loadConfig(env: Env = process.env): TargetConfig | null {
  const file = resolveConfigPath(env);
  try { return validateConfig(JSON.parse(readFileSync(file, "utf8"))); } catch { return null; }
}

export interface ConfigSnapshot {
  readonly raw: string;
  readonly config: TargetConfig;
}

/**
 * Phase 3B.1 F-03A: reads the authorization config file's bytes exactly ONCE and returns both the validated config
 * and the raw bytes from that SAME read — so a caller that needs both an authorization decision and a
 * content-sensitive signature (src/lib/db-identity.ts's authorizedPool()) never risks the file changing between
 * two independent reads (a TOCTOU gap: loadConfig() previously re-read and re-parsed the file a second time for
 * that caller, after configSignature() had already read it once for hashing). Fails closed — returns null — on a
 * missing file, a read error, invalid JSON, or a JSON value that validateConfig() rejects; never throws itself, so
 * the caller decides how to report the failure (loadConfig() keeps its own independent read for callers, such as
 * the migration guard's own evaluateGuard() path, that need only the config and not the matching raw bytes).
 */
export function loadConfigSnapshot(env: Env = process.env): ConfigSnapshot | null {
  const file = resolveConfigPath(env);
  let raw: string;
  try {
    raw = readFileSync(file, "utf8");
  } catch {
    return null;
  }
  let config: TargetConfig | null;
  try {
    config = validateConfig(JSON.parse(raw));
  } catch {
    return null;
  }
  if (!config) return null;
  return { raw, config };
}

/** Evaluates the guard for this process. Logs the rule and reason only (never the URL). */
export function checkMigrationAuthorization(invocation: Invocation, env: Env = process.env, operation: Operation = "migrate"): GuardDecision {
  const d = evaluateGuard(env, loadConfig(env), invocation, operation);
  const src = migrationUrl(env).source;
  const line = `[migration-guard]${src ? ` (${src})` : ""} ${d.rule} → ${d.code === 0 ? "run" : d.code === 78 ? "skip" : "FAIL"}: ${d.reason}${d.context ? ` (context: ${d.context})` : ""}`;
  if (d.code === 1) console.error(line); else console.log(line);
  return d;
}

if (process.argv[1]?.endsWith("migration-guard.ts") && process.argv.includes("--fingerprint")) {
  // Operator helper for DP13/DP15: prints fingerprints (never URLs) to record verified identities.
  // It DOES print the role name (`role=...`) alongside each fingerprint — that is not a credential, but it is
  // still an infrastructure identifier. Treat this command's output the same as any other revealed environment
  // value (Phase 3B.1 observability work): run it locally, read it yourself, and do not paste its output into
  // chat, a ticket, or any other shared channel. Only the fingerprint hash is meant to be committed to
  // config/migration-targets.json; the role name is for your own cross-check against that file's `roles`/
  // `runtimeRoles` lists, not for sharing.
  let printed = 0;
  for (const name of ["DATABASE_URL", "DATABASE_URL_UNPOOLED"] as const) {
    const raw = process.env[name];
    if (!raw) continue;
    const t = parseTarget(raw);
    console.log(`${name}\t${t ? `${t.fingerprint}\t${t.pooledHost ? "pooled" : "direct"}\trole=${t.user}` : "malformed or ambiguous"}`);
    printed++;
  }
  if (!printed) { console.error("[migration-guard] neither DATABASE_URL nor DATABASE_URL_UNPOOLED is set"); process.exit(1); }
  process.exit(0);
} else if (process.argv[1]?.endsWith("migration-guard.ts")) {
  const inv = process.argv.includes("--direct") ? "direct" : "build";
  process.exit(checkMigrationAuthorization(inv).code);
}
