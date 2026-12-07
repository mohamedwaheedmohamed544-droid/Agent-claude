/**
 * The single, environment-aware resolver for database connections (P2 correction), with the single strict
 * connection-string parser. Every consumer — the application pool, the workforce lock pool, the migration guard and
 * runner, cron and background work (they all use the application pool), and the operator tools — obtains its
 * connection strings here, and every connection string is parsed by parseConnectionString().
 *
 * Why: on Vercel the Neon integration can overwrite DATABASE_URL / DATABASE_URL_UNPOOLED at deployment time (observed:
 * a production-derived endpoint, database `neondb`, role `neondb_owner` replaced the approved development target).
 *
 * Rules:
 *  - Vercel metadata must be consistent: VERCEL_ENV only together with VERCEL; on Vercel, VERCEL_ENV must be
 *    production | preview | development; on Preview, VERCEL_GIT_COMMIT_REF must be present. Otherwise: refused.
 *  - Dedicated Preview mode: on Vercel, VERCEL_ENV=preview, and VERCEL_GIT_COMMIT_REF is a branch authorized by a
 *    Preview entry in config/migration-targets.json. ONLY NEXUS_PREVIEW_DATABASE_URL (pooled, runtime) and
 *    NEXUS_PREVIEW_DATABASE_URL_UNPOOLED (direct, migrations) are used; DATABASE_URL* are never read. Both must parse
 *    strictly and require TLS, and must name the same endpoint (the pooled host may differ only by "-pooler"), port
 *    and database — but, as of the 2026-12-07 role-separation correction, NOT necessarily the same role: the
 *    pooled (runtime) connection's role is checked against the target's `runtimeRoles`, and the direct (migration)
 *    connection's role against `migrationRoles`, independently, each least-privilege for its own job. (`roles` is
 *    kept only for the single-connection local/CI entries, which have no pooled/direct split.) The direct
 *    connection must not be pooled; both roles must be the authorized ones for that branch. Otherwise: refused.
 *  - The dedicated variables anywhere else (another branch, another environment, off Vercel, or with missing
 *    metadata) are refused: an approved Preview can never silently fall back to standard mode.
 *  - 2026-12-07 correction: an UNAUTHORIZED Preview branch (VERCEL_ENV=preview, but no Preview entry in
 *    config/migration-targets.json names this exact VERCEL_GIT_COMMIT_REF) never falls back to standard mode
 *    either — it is refused outright, for both the migration guard AND runtimeDatabaseUrl(). Previously an
 *    unregistered Preview branch fell through to plain DATABASE_URL/DATABASE_URL_UNPOOLED (whatever the Neon
 *    integration auto-provisioned for that git branch); the migration guard already refused to migrate against
 *    an unapproved target (GD8), but runtimeDatabaseUrl() had no such check, so the LIVE app would still connect
 *    to and serve real traffic against that unverified, possibly production-derived database. Now it does not
 *    connect at all. Standard mode remains exactly as before for Production and Development.
 *  - Everywhere else (Production, Development, local, CI) behaviour is unchanged: runtime DATABASE_URL; migrations
 *    DATABASE_URL_UNPOOLED on Vercel, or DATABASE_URL_UNPOOLED ?? DATABASE_URL off Vercel — now strictly parsed
 *    (malformed or redirecting strings are refused; TLS is not required there, as before).
 * Errors never contain a URL or password.
 */
import { createHash } from "node:crypto";
import targets from "../../config/migration-targets.json";

export const PREVIEW_POOLED_VAR = "NEXUS_PREVIEW_DATABASE_URL";
export const PREVIEW_DIRECT_VAR = "NEXUS_PREVIEW_DATABASE_URL_UNPOOLED";

type Env = Record<string, string | undefined>;
export type DbVariable = "DATABASE_URL" | "DATABASE_URL_UNPOOLED" | typeof PREVIEW_POOLED_VAR | typeof PREVIEW_DIRECT_VAR;
export interface PreviewTarget {
  fingerprint: string;
  /** Single-connection entries only (local/CI): the one role, checked against that one connection. */
  roles?: string[];
  /** Dedicated-preview entries: the direct (migration) connection's role must be one of these. Falls back to `roles` when absent. */
  migrationRoles?: string[];
  /** Dedicated-preview entries: the pooled (runtime) connection's role must be one of these. Falls back to `roles` when absent. */
  runtimeRoles?: string[];
  gitRefs?: string[];
  contexts: string[];
}
export type DbErrorKind = "malformed" | "redirect" | "tls" | "inconsistent" | "metadata" | "missing" | "pooled" | "unauthorized" | "ambiguous";
export interface DbConnection {
  mode: "dedicated-preview" | "standard";
  /** Runtime (pooled on Neon) connection. */
  pooled?: { url: string; variable: DbVariable };
  /** Migration (direct) connection. */
  direct?: { url: string; variable: DbVariable };
  error?: string;
  errorKind?: DbErrorKind;
}

// ---------------------------------------------------------------------------------------------------------------------
// The strict connection-string parser (shared by runtime and migrations).
// ---------------------------------------------------------------------------------------------------------------------

/** libpq-style parameters that could redirect a connection away from the parsed endpoint, database or role. */
export const REDIRECT_PARAMS: ReadonlySet<string> = new Set([
  "host", "hostaddr", "port", "database", "dbname", "user", "service", "servicefile", "passfile", "target_session_attrs",
]);
/** sslmode values that guarantee an encrypted connection. */
export const TLS_MODES: ReadonlySet<string> = new Set(["require", "verify-ca", "verify-full"]);

export interface ParsedConnection {
  /** Lower-case host as given. */
  host: string;
  /** The endpoint with a Neon "-pooler" marker removed (pooled and direct variants compare equal). */
  endpoint: string;
  port: number;
  database: string;
  role: string;
  pooled: boolean;
  tls: boolean;
  /** sha256 of "<host>:<port>/<database>" — the target identity used by the migration guard. */
  fingerprint: string;
}
export type ParseResult = { ok: true; value: ParsedConnection } | { ok: false; kind: "malformed" | "redirect" | "tls"; reason: string };

export function fingerprintOf(host: string, port: number, database: string): string {
  return createHash("sha256").update(`${host.toLowerCase()}:${port}/${database}`).digest("hex");
}

export function parseConnectionString(raw: string, opts: { requireTls?: boolean } = {}): ParseResult {
  const bad = (kind: "malformed" | "redirect" | "tls", reason: string): ParseResult => ({ ok: false, kind, reason });
  let u: URL;
  try { u = new URL(raw.trim()); } catch { return bad("malformed", "not a URL"); }
  if (u.protocol !== "postgres:" && u.protocol !== "postgresql:") return bad("malformed", "protocol must be postgres or postgresql");
  const host = u.hostname.toLowerCase();
  if (!host || host.includes(",") || /[\s%]/.test(host)) return bad("malformed", "the host must be a single host"); // multi-host or encoded lists
  for (const k of u.searchParams.keys()) {
    if (REDIRECT_PARAMS.has(k.toLowerCase())) return bad("redirect", `connection-redirection parameter "${k.toLowerCase()}" is not allowed`);
  }
  const sslmodes = u.searchParams.getAll("sslmode").map((m) => m.toLowerCase());
  if (sslmodes.length > 1) return bad("malformed", "sslmode given more than once");
  const port = u.port ? Number(u.port) : 5432;
  if (!Number.isInteger(port) || port < 1 || port > 65535) return bad("malformed", "invalid port");
  let database: string, role: string;
  try { database = decodeURIComponent(u.pathname.replace(/^\//, "")); role = decodeURIComponent(u.username); } catch { return bad("malformed", "invalid encoding"); }
  if (!database || database.includes("/")) return bad("malformed", "the database name is missing or ambiguous");
  if (!role) return bad("malformed", "the role is missing");
  const tls = sslmodes.length === 1 && TLS_MODES.has(sslmodes[0]);
  if (opts.requireTls && !tls) return bad("tls", "TLS is required (sslmode=require, verify-ca or verify-full)");
  const pooled = /-pooler(?=[.-])/i.test(host);
  return { ok: true, value: { host, endpoint: host.replace(/-pooler(?=[.-])/, ""), port, database, role, pooled, tls, fingerprint: fingerprintOf(host, port, database) } };
}

/** Same database: endpoint (modulo "-pooler"), port, database and role. */
export function sameConnectionTarget(a: ParsedConnection, b: ParsedConnection): boolean {
  return a.endpoint === b.endpoint && a.port === b.port && a.database === b.database && a.role === b.role;
}

/**
 * Same database, but the role may differ (2026-12-07 role-separation correction): used between a dedicated
 * Preview's pooled and direct connections, which are meant to authenticate as two different, independently
 * least-privileged roles on the one physical database — never the same equality check as `sameConnectionTarget`.
 */
export function sameConnectionEndpoint(a: ParsedConnection, b: ParsedConnection): boolean {
  return a.endpoint === b.endpoint && a.port === b.port && a.database === b.database;
}

/** `migrationRoles`/`runtimeRoles` when set, else the shared `roles` (single-connection entries). Never both unset and non-empty-checked here; validateConfig enforces that at least one pair exists for preview/development. */
export const migrationRolesOf = (t: Pick<PreviewTarget, "roles" | "migrationRoles">): string[] | undefined => t.migrationRoles ?? t.roles;
export const runtimeRolesOf = (t: Pick<PreviewTarget, "roles" | "runtimeRoles">): string[] | undefined => t.runtimeRoles ?? t.roles;

// ---------------------------------------------------------------------------------------------------------------------
// The resolver.
// ---------------------------------------------------------------------------------------------------------------------

/** Preview targets from the committed configuration (bundled with the app). */
export function committedPreviewTargets(): PreviewTarget[] {
  return ((targets as { isolated?: PreviewTarget[] }).isolated ?? []).filter((t) => t.contexts?.includes("preview"));
}

const KNOWN_ENVS = new Set(["production", "preview", "development"]);

export function resolveDatabaseConnection(env: Env, previewTargets: PreviewTarget[] = committedPreviewTargets()): DbConnection {
  const onVercel = !!env.VERCEL;
  const vEnv = env.VERCEL_ENV;
  const ref = env.VERCEL_GIT_COMMIT_REF;
  const dedPooled = env[PREVIEW_POOLED_VAR]?.trim() || undefined;
  const dedDirect = env[PREVIEW_DIRECT_VAR]?.trim() || undefined;
  const dedicatedPresent = !!(dedPooled || dedDirect);

  // Vercel metadata must be consistent before anything is chosen.
  const meta = (error: string): DbConnection => ({ mode: dedicatedPresent ? "dedicated-preview" : "standard", error, errorKind: "metadata" });
  if (!onVercel && vEnv) return meta("inconsistent Vercel metadata: VERCEL_ENV without VERCEL");
  if (onVercel && (!vEnv || !KNOWN_ENVS.has(vEnv))) return meta("VERCEL_ENV is missing or unknown on Vercel");
  if (onVercel && vEnv === "preview" && !ref) return meta("VERCEL_GIT_COMMIT_REF is missing on a Vercel Preview");

  const preview = onVercel && vEnv === "preview";
  const branchTargets = preview ? previewTargets.filter((t) => t.gitRefs?.includes(ref!)) : [];

  if (branchTargets.length) {
    const fail = (error: string, errorKind: DbErrorKind): DbConnection => ({ mode: "dedicated-preview", error, errorKind });
    // Actual credential isolation (2026-12-07, F04): Vercel is deliberately given ONLY the runtime (pooled)
    // credential -- the migration (direct) credential lives only as a secret scoped to the protected
    // initialization environment (GitHub Actions), never in Vercel at all. So the pooled variable present with
    // the direct one simply ABSENT (not malformed -- genuinely unset) is the expected, normal shape of a real
    // Vercel build, not a misconfiguration: resolve the runtime connection alone and leave `direct` undefined,
    // so the build proceeds and the running app works, while migrationUrl() correctly finds no migration URL
    // (GD9, "no migration URL: build only" -- the existing code path for exactly this case; never GD8 FAIL).
    // The pooled credential must still be fully verified: correct fingerprint, and its role must be one of
    // THIS target's approved runtime roles specifically -- it is never enough that some role was supplied.
    if (dedPooled && !dedDirect) {
      const p = parseConnectionString(dedPooled, { requireTls: true });
      if (!p.ok) return fail(`${PREVIEW_POOLED_VAR}: ${p.reason}`, p.kind);
      // p.value.fingerprint hashes the RAW (pooled, "-pooler") host; the registered target's fingerprint is
      // always the DIRECT host's. Recompute from p.value.endpoint (the "-pooler" marker already stripped) so a
      // pooled-only lookup normalizes to the same identity a pooled+direct pair would have matched.
      const endpointFingerprint = fingerprintOf(p.value.endpoint, p.value.port, p.value.database);
      const entry = branchTargets.find((t) => t.fingerprint === endpointFingerprint);
      const runtimeRoles = entry && runtimeRolesOf(entry);
      if (!entry || !runtimeRoles?.includes(p.value.role)) return fail("the dedicated Preview runtime credential is not the authorized target (fingerprint and runtime role) for this branch", "unauthorized");
      return { mode: "dedicated-preview", pooled: { url: dedPooled, variable: PREVIEW_POOLED_VAR } };
    }
    if (!dedPooled || !dedDirect) return fail(`dedicated Preview database variables missing: ${[!dedPooled && PREVIEW_POOLED_VAR, !dedDirect && PREVIEW_DIRECT_VAR].filter(Boolean).join(", ")} (DATABASE_URL is never used for this branch)`, "missing");
    const p = parseConnectionString(dedPooled, { requireTls: true });
    if (!p.ok) return fail(`${PREVIEW_POOLED_VAR}: ${p.reason}`, p.kind);
    const d = parseConnectionString(dedDirect, { requireTls: true });
    if (!d.ok) return fail(`${PREVIEW_DIRECT_VAR}: ${d.reason}`, d.kind);
    // Endpoint/port/database must match; the role is intentionally allowed to differ (role separation, below).
    if (!sameConnectionEndpoint(p.value, d.value)) return fail(`${PREVIEW_POOLED_VAR} and ${PREVIEW_DIRECT_VAR} do not name the same endpoint, port and database`, "inconsistent");
    if (d.value.pooled) return fail(`${PREVIEW_DIRECT_VAR} is a pooled host; it must be the direct endpoint`, "pooled");
    const entry = branchTargets.find((t) => t.fingerprint === d.value.fingerprint);
    if (!entry) return fail("the dedicated Preview database is not the authorized target (fingerprint) for this branch", "unauthorized");
    const migrationRoles = migrationRolesOf(entry);
    const runtimeRoles = runtimeRolesOf(entry);
    // Least-privilege separation: the migration (direct) role and the runtime (pooled) role must each be approved
    // for their own job, independently — never one role doing both, and never cross-checked against the other list.
    if (!migrationRoles || !migrationRoles.includes(d.value.role)) return fail("the migration (direct) role is not the authorized migration role for this branch", "unauthorized");
    if (!runtimeRoles || !runtimeRoles.includes(p.value.role)) return fail("the runtime (pooled) role is not the authorized runtime role for this branch", "unauthorized");
    if (p.value.role === d.value.role) return fail("the runtime and migration connections use the same role; they must be separate, least-privilege roles", "unauthorized");
    return { mode: "dedicated-preview", pooled: { url: dedPooled, variable: PREVIEW_POOLED_VAR }, direct: { url: dedDirect, variable: PREVIEW_DIRECT_VAR } };
  }

  // The dedicated variables exist only for an authorized Preview branch; anywhere else they signal misconfiguration
  // (or stripped metadata), so the approved Preview can never silently run in standard mode.
  if (dedicatedPresent) {
    return { mode: "dedicated-preview", error: `${PREVIEW_POOLED_VAR}/${PREVIEW_DIRECT_VAR} are set outside an authorized Vercel Preview branch`, errorKind: "ambiguous" };
  }

  // 2026-12-07 correction: an unauthorized/unregistered Preview branch never falls back to standard mode (plain
  // DATABASE_URL*, i.e. whatever the Neon integration auto-provisioned for this git branch, unverified and
  // potentially production-derived — see the module doc comment). It gets no connection at all, for both
  // migrations and runtime.
  if (preview) {
    return { mode: "dedicated-preview", error: `no approved isolated target for Preview branch "${ref}"; Preview never falls back to the generic DATABASE_URL`, errorKind: "unauthorized" };
  }

  // Standard behaviour (unchanged selection, Production/Development/local/CI only), with strict parsing.
  const pooledRaw = env.DATABASE_URL?.trim() || undefined;
  const unpooledRaw = env.DATABASE_URL_UNPOOLED?.trim() || undefined;
  const std = (error: string, errorKind: DbErrorKind): DbConnection => ({ mode: "standard", error, errorKind });
  const p = pooledRaw ? parseConnectionString(pooledRaw) : null;
  if (p && !p.ok) return std(`DATABASE_URL: ${p.reason}`, p.kind);
  const u = unpooledRaw ? parseConnectionString(unpooledRaw) : null;
  if (u && !u.ok) return std(`DATABASE_URL_UNPOOLED: ${u.reason}`, u.kind);
  if (p?.ok && u?.ok && !sameConnectionTarget(p.value, u.value)) return std("DATABASE_URL and DATABASE_URL_UNPOOLED do not name the same database, endpoint and role", "inconsistent");
  const out: DbConnection = { mode: "standard" };
  if (pooledRaw) out.pooled = { url: pooledRaw, variable: "DATABASE_URL" };
  if (unpooledRaw) out.direct = { url: unpooledRaw, variable: "DATABASE_URL_UNPOOLED" };
  else if (!onVercel && pooledRaw) out.direct = { url: pooledRaw, variable: "DATABASE_URL" };
  return out;
}

/** The runtime (pooled) connection string, or a fail-closed error. Used by the application and lock pools. */
export function runtimeDatabaseUrl(env: Env = process.env): string {
  const c = resolveDatabaseConnection(env);
  if (c.error) throw new Error(`database configuration refused: ${c.error}`);
  if (!c.pooled) throw new Error("DATABASE_URL is not configured");
  return c.pooled.url;
}

/**
 * For operator tools reading a pulled env file: the pair to inspect. The dedicated Preview pair when present (that is
 * what the authorized Preview uses), otherwise DATABASE_URL / DATABASE_URL_UNPOOLED. Returned as a standard pair so the
 * same consistency rules apply; `pair` names the variables actually inspected.
 */
export function operatorPair(env: Env): { DATABASE_URL?: string; DATABASE_URL_UNPOOLED?: string; pair: string } {
  if (env[PREVIEW_POOLED_VAR] || env[PREVIEW_DIRECT_VAR]) {
    return { DATABASE_URL: env[PREVIEW_POOLED_VAR], DATABASE_URL_UNPOOLED: env[PREVIEW_DIRECT_VAR], pair: `${PREVIEW_POOLED_VAR} / ${PREVIEW_DIRECT_VAR}` };
  }
  return { DATABASE_URL: env.DATABASE_URL, DATABASE_URL_UNPOOLED: env.DATABASE_URL_UNPOOLED, pair: "DATABASE_URL / DATABASE_URL_UNPOOLED" };
}
