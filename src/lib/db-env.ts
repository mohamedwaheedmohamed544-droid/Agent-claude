/**
 * The single, environment-aware resolver for database connections (P2 correction). Every consumer — the application
 * pool, the workforce lock pool, the migration guard and runner, cron and background work (they all use the
 * application pool), and the operator tools — obtains its connection strings here.
 *
 * Why: on Vercel the Neon integration can overwrite DATABASE_URL / DATABASE_URL_UNPOOLED at deployment time (observed:
 * a production-derived endpoint, database `neondb`, role `neondb_owner` replaced the approved development target).
 *
 * Rules:
 *  - Dedicated Preview mode: on Vercel, VERCEL_ENV=preview, and VERCEL_GIT_COMMIT_REF is a branch authorized by a
 *    Preview entry in config/migration-targets.json. ONLY NEXUS_PREVIEW_DATABASE_URL (pooled, runtime) and
 *    NEXUS_PREVIEW_DATABASE_URL_UNPOOLED (direct, migrations) are used. DATABASE_URL / DATABASE_URL_UNPOOLED are never
 *    read, whatever they contain. Fails closed when either dedicated variable is missing, when the two do not name the
 *    same database, role and endpoint (the pooled host may differ only by "-pooler"), when the direct one is a pooled
 *    host, or when the direct connection is not the authorized target (fingerprint and role) for that branch.
 *  - On Vercel Preview for any other branch, the dedicated variables must not be set (fail closed: ambiguous).
 *  - Everywhere else (Production, Development, local, CI) behaviour is unchanged: runtime DATABASE_URL; migrations
 *    DATABASE_URL_UNPOOLED on Vercel, or DATABASE_URL_UNPOOLED ?? DATABASE_URL off Vercel. The dedicated variables are
 *    ignored there.
 * Errors never contain a URL or password.
 */
import { createHash } from "node:crypto";
import targets from "../../config/migration-targets.json";

export const PREVIEW_POOLED_VAR = "NEXUS_PREVIEW_DATABASE_URL";
export const PREVIEW_DIRECT_VAR = "NEXUS_PREVIEW_DATABASE_URL_UNPOOLED";

type Env = Record<string, string | undefined>;
export type DbVariable = "DATABASE_URL" | "DATABASE_URL_UNPOOLED" | typeof PREVIEW_POOLED_VAR | typeof PREVIEW_DIRECT_VAR;
export interface PreviewTarget { fingerprint: string; roles?: string[]; gitRefs?: string[]; contexts: string[] }
export interface DbConnection {
  mode: "dedicated-preview" | "standard";
  /** Runtime (pooled on Neon) connection. */
  pooled?: { url: string; variable: DbVariable };
  /** Migration (direct) connection. */
  direct?: { url: string; variable: DbVariable };
  error?: string;
  /** inconsistent/malformed pairs (GD2 in the guard); missing/pooled/unauthorized/ambiguous (GD8, never a skip). */
  errorKind?: "inconsistent" | "missing" | "pooled" | "unauthorized" | "ambiguous";
}

/** Preview targets from the committed configuration (bundled with the app). */
export function committedPreviewTargets(): PreviewTarget[] {
  return ((targets as { isolated?: PreviewTarget[] }).isolated ?? []).filter((t) => t.contexts?.includes("preview"));
}

const directHostOf = (host: string) => host.toLowerCase().replace(/-pooler(?=[.-])/, "");
const fingerprintOfUrl = (u: URL) =>
  createHash("sha256").update(`${u.hostname.toLowerCase()}:${u.port ? Number(u.port) : 5432}/${decodeURIComponent(u.pathname.replace(/^\//, ""))}`).digest("hex");

function sameDatabase(a: string, b: string): boolean | null {
  let x: URL, y: URL;
  try { x = new URL(a); y = new URL(b); } catch { return null; }
  return directHostOf(x.hostname) === directHostOf(y.hostname)
    && decodeURIComponent(x.pathname) === decodeURIComponent(y.pathname)
    && decodeURIComponent(x.username) === decodeURIComponent(y.username);
}

export function resolveDatabaseConnection(env: Env, previewTargets: PreviewTarget[] = committedPreviewTargets()): DbConnection {
  const onVercel = !!env.VERCEL;
  const preview = onVercel && env.VERCEL_ENV === "preview";
  const ref = env.VERCEL_GIT_COMMIT_REF;
  const dedPooled = env[PREVIEW_POOLED_VAR]?.trim() || undefined;
  const dedDirect = env[PREVIEW_DIRECT_VAR]?.trim() || undefined;
  const branchTargets = preview && ref ? previewTargets.filter((t) => t.gitRefs?.includes(ref)) : [];

  if (branchTargets.length) {
    const fail = (error: string, errorKind: DbConnection["errorKind"]): DbConnection => ({ mode: "dedicated-preview", error, errorKind });
    if (!dedPooled || !dedDirect) return fail(`dedicated Preview database variables missing: ${[!dedPooled && PREVIEW_POOLED_VAR, !dedDirect && PREVIEW_DIRECT_VAR].filter(Boolean).join(", ")} (DATABASE_URL is never used for this branch)`, "missing");
    const same = sameDatabase(dedPooled, dedDirect);
    if (same === null) return fail("dedicated Preview database variables are malformed", "inconsistent");
    if (!same) return fail(`${PREVIEW_POOLED_VAR} and ${PREVIEW_DIRECT_VAR} do not name the same database, endpoint and role`, "inconsistent");
    const d = new URL(dedDirect);
    if (/-pooler(?=[.-])/i.test(d.hostname)) return fail(`${PREVIEW_DIRECT_VAR} is a pooled host; it must be the direct endpoint`, "pooled");
    const fp = fingerprintOfUrl(d);
    const role = decodeURIComponent(d.username);
    if (!branchTargets.some((t) => t.fingerprint === fp && (!t.roles || t.roles.includes(role)))) {
      return fail("the dedicated Preview database is not the authorized target (fingerprint and role) for this branch", "unauthorized");
    }
    return { mode: "dedicated-preview", pooled: { url: dedPooled, variable: PREVIEW_POOLED_VAR }, direct: { url: dedDirect, variable: PREVIEW_DIRECT_VAR } };
  }

  if (preview && (dedPooled || dedDirect)) {
    return { mode: "standard", error: `${PREVIEW_POOLED_VAR}/${PREVIEW_DIRECT_VAR} are set for a Preview branch that has no authorized dedicated target`, errorKind: "ambiguous" };
  }

  // Standard behaviour (unchanged).
  const pooled = env.DATABASE_URL?.trim() || undefined;
  const unpooled = env.DATABASE_URL_UNPOOLED?.trim() || undefined;
  if (pooled && unpooled) {
    const same = sameDatabase(unpooled, pooled);
    if (same === null) return { mode: "standard", error: "DATABASE_URL and DATABASE_URL_UNPOOLED cannot both be parsed", errorKind: "inconsistent" };
    if (!same) return { mode: "standard", error: "DATABASE_URL and DATABASE_URL_UNPOOLED do not name the same database, endpoint and role", errorKind: "inconsistent" };
  }
  const out: DbConnection = { mode: "standard" };
  if (pooled) out.pooled = { url: pooled, variable: "DATABASE_URL" };
  if (onVercel) { if (unpooled) out.direct = { url: unpooled, variable: "DATABASE_URL_UNPOOLED" }; }
  else if (unpooled) out.direct = { url: unpooled, variable: "DATABASE_URL_UNPOOLED" };
  else if (pooled) out.direct = { url: pooled, variable: "DATABASE_URL" };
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
