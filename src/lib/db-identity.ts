/**
 * Server-side database identity verification (PR-0.11 extended to the application runtime, per COP V7.5 §6.5 and
 * Phase 1C/2B of the Nexus AI database-isolation work). Protects every application query, not just the migration
 * runner: `src/lib/db.ts`'s query()/queryOne()/transaction() route through this module before any SQL runs.
 *
 * Two phases, deliberately separated:
 *  1. Pre-connection (pure, no I/O): parse DATABASE_URL/DATABASE_URL_UNPOOLED, determine the runtime context, look
 *     up the fingerprint in config/migration-targets.json — the SAME committed, reviewed file the migration guard
 *     uses (no competing authorization source). A fingerprint match here is a claim about what the URL names; it is
 *     NOT proof of what is actually on the other end of the wire. Computed once per cold start and cached: the
 *     environment does not change while a process is running.
 *  2. Live verification (one bounded-timeout query, awaited, on every ACQUISITION — not once ever per object; see
 *     Phase 2F correction below): ask the server who/what it actually is. Only true server-reported facts are used
 *     — current_database(), current_user, session_user — never a custom session GUC (e.g. Neon's
 *     neon.tenant_id/branch_id/endpoint_id). Whether those GUCs can be overridden with SET by an ordinary
 *     (non-superuser) session on the Neon endpoint types this app uses has not been confirmed from this
 *     environment, and per instruction a user-settable session value must not be treated as independently
 *     trustworthy identity evidence. This check therefore proves less than a hypothetical GUC-based check would (it
 *     does not distinguish two Neon branches that happen to share a database name and role), but what it proves is
 *     not spoofable by the session itself. Closing that gap needs Neon-confirmed documentation on which session
 *     state is tamper-proof per endpoint type, or confirmed, controlled hosted verification — tracked as an open,
 *     hosted-activation blocker in the project's Phase 1C/2/2F reports, not assumed here.
 *
 * Phase 2F correction (no permanent one-to-one connection↔backend-session relationship): measured locally against
 * a real PgBouncer in transaction-pooling mode, the SAME client-side connection object was proxied to two DIFFERENT
 * backend PIDs across two sequential (non-concurrent) top-level queries. A verification cached forever per object
 * — this module's earlier design — would silently stop re-checking the moment a long-lived, reused connection's
 * backend session changed underneath it. See `ensureVerified` below: verification now runs once per acquisition,
 * not once per object's entire lifetime; the WeakMap only coalesces truly concurrent callers of the same brand-new
 * connection, never a later, sequential reuse.
 *
 * Fail-closed throughout: any missing, malformed, unrecognized, mismatched, or timed-out signal throws
 * DbIdentityError before a query runs. A connection that fails live verification is destroyed (client.release(err)),
 * never returned to the idle pool and never reused. No bypass, kill switch, or alternate pathway is provided, by
 * design (Phase 1C §3, reaffirmed Phase 2F).
 */
import type { PoolClient } from "pg";
import { loadConfig, migrationUrl, parseTarget, type Context, type TargetConfig } from "../../scripts/migration-guard";

/**
 * Phase 3B.1 operator-authorized, temporary observability only (not a permanent feature). Closes a real gap: until
 * now, a successful verification was silent — only a failure ever produced any evidence (a thrown DbIdentityError).
 *
 * Deliberately NOT a digest/hash of the database or role name: an earlier revision of this design hashed those
 * values so two log lines could be compared for equality without the raw value being printed. Codex correctly
 * rejected that approach on two independent grounds, both verified against this file before this revision: (1)
 * database names are not globally unique, so equal digests never proved the underlying databases were the same
 * thing; (2) database/role names are low-entropy, predictable strings (e.g. "neondb", a handful of known role
 * names) — an unsalted, truncated hash of a small guessable space is a disguised lookup table, not confidentiality.
 * Every field below is therefore a plain boolean or an already-non-sensitive context label, never a hash of
 * anything variable. Because this function is only ever called from the end of verifyLiveConnection(), after every
 * check below it has already passed (a mismatch throws first and never reaches here), every boolean is necessarily
 * `true` whenever this line is emitted — that is intentional, not a bug. Its value is as a positive, timestamped
 * audit record that the verification pipeline executed and passed for one real acquisition in one real
 * environment; it is explicitly NOT a cross-environment identity-equality oracle (that requires an independent,
 * outside-the-app source such as Neon's own API, never the app's self-report).
 *
 * Inert by default (gated behind NEXUS_DB_IDENTITY_LOG_EVIDENCE=1) and intended to be enabled only for a bounded
 * verification window, then disabled again. Removable in full by deleting this function and its one call site.
 */
function logIdentityEvidenceIfEnabled(auth: PreConnectionAuthorization): void {
  if (process.env.NEXUS_DB_IDENTITY_LOG_EVIDENCE !== "1") return;
  // A failure here must never surface as if it were the identity check itself failing — logging is strictly
  // best-effort observability, not part of the security boundary. verifyLiveConnection() has already resolved by
  // the time this runs, so this function intentionally swallows its own errors rather than letting a logging
  // problem (e.g. a broken console transport) turn into a rejected acquisition for otherwise-legitimate traffic.
  try {
    console.log(JSON.stringify({
      tag: "nexus-db-identity-evidence",
      context: auth.context,
      configuredEndpointAuthorized: true,
      liveDatabaseNameVerified: true,
      liveRoleVerified: true,
      verifiedAt: new Date().toISOString(),
    }));
  } catch {
    // Best-effort only; see comment above. Never rethrow.
  }
}

export class DbIdentityError extends Error {
  constructor(message: string) {
    super(message); // never interpolate a URL, password, or query result row into this message
    this.name = "DbIdentityError";
  }
}

export type RuntimeContext = Context;

/** Mirrors migration-guard.ts's own context detection exactly — one authorization source, not two. */
export function runtimeContext(env: NodeJS.ProcessEnv = process.env): RuntimeContext {
  if (env.VERCEL) {
    const v = env.VERCEL_ENV;
    if (v !== "production" && v !== "preview" && v !== "development") {
      throw new DbIdentityError("unauthorized environment: VERCEL_ENV is missing or unrecognized");
    }
    if (env.MIGRATION_CONTEXT) throw new DbIdentityError("unauthorized environment: MIGRATION_CONTEXT must not be set on Vercel");
    return v;
  }
  if (env.VERCEL_ENV) throw new DbIdentityError("unauthorized environment: VERCEL_ENV set without VERCEL");
  const m = env.MIGRATION_CONTEXT;
  if (m !== "local" && m !== "ci") throw new DbIdentityError("unauthorized environment: set MIGRATION_CONTEXT=local or ci");
  return m;
}

export interface PreConnectionAuthorization {
  context: RuntimeContext;
  url: string;
  database: string;
  user: string;
  fingerprint: string;
  isProduction: boolean;
}

/** Phase 1 — pure, no I/O. Throws DbIdentityError on any ambiguity, mismatch, or missing configuration. */
export function preConnectionCheck(env: NodeJS.ProcessEnv = process.env): PreConnectionAuthorization {
  const context = runtimeContext(env);

  // The application always runs against the pooled DATABASE_URL at runtime (unlike the migration runner, which
  // requires the direct/unpooled URL). migrationUrl()'s pooled/unpooled-consistency check still applies when both
  // are set, so a mismatched pair is caught here too, before either is trusted.
  const consistency = migrationUrl(env);
  if (consistency.error) throw new DbIdentityError(`configuration parsing failure: ${consistency.error}`);
  const raw = env.DATABASE_URL?.trim();
  if (!raw) throw new DbIdentityError("missing database configuration: DATABASE_URL is not set");

  const target = parseTarget(raw);
  if (!target) throw new DbIdentityError("configuration parsing failure: DATABASE_URL is malformed or ambiguous");

  let database: string;
  try { database = decodeURIComponent(new URL(raw).pathname.replace(/^\//, "")); } catch { throw new DbIdentityError("configuration parsing failure: DATABASE_URL is malformed"); }

  const config: TargetConfig | null = loadConfig(env);
  if (!config) throw new DbIdentityError("missing or malformed authorization configuration");

  const prodPooled = config.production.pooledFingerprints ?? [];
  const isProduction = config.production.fingerprints.includes(target.fingerprint) || prodPooled.includes(target.fingerprint);

  if (context === "production") {
    if (!isProduction) throw new DbIdentityError("unknown target: not the verified Production identity");
    if (config.production.roles && !config.production.roles.includes(target.user)) throw new DbIdentityError("unauthorized role for Production");
  } else {
    // local/ci/preview/development all share this rule: Production must never be reachable.
    if (isProduction) throw new DbIdentityError(`unauthorized target: Production identity supplied to context "${context}"`);
    // Phase 3B.1 Task 2: ordinary application runtime traffic is authorized against `runtimeRoles`, a
    // list that is separate from — and never satisfied by — `roles` (migration) or `destructiveRoles`
    // (admin scripts). A role that may migrate or may run scripts/reset-accounts.ts is not thereby
    // authorized for ordinary queries, and vice versa: each operation has its own explicit allowlist.
    const entry = config.isolated.find((i) => i.fingerprint === target.fingerprint && i.contexts.includes(context) && (i.runtimeRoles ?? []).includes(target.user));
    if (!entry) throw new DbIdentityError(`unknown target: not an approved isolated target for runtime queries in context "${context}"`);
  }

  return { context, url: raw, database, user: target.user, fingerprint: target.fingerprint, isProduction };
}

/** Cached: the environment is fixed for the life of a cold start, so the pure check runs at most once per process. */
let cachedAuthorization: PreConnectionAuthorization | undefined;
function authorization(): PreConnectionAuthorization {
  if (!cachedAuthorization) cachedAuthorization = preConnectionCheck();
  return cachedAuthorization;
}

/** The runtime context this process has actually verified, for callers (e.g. the cron route) that must not trust
 *  their own environment variables in isolation. Throws, rather than returning undefined, if never verified — a
 *  caller that reads this before any query has run has a logic error, not a security exception to paper over. */
export function getVerifiedDbContext(): RuntimeContext {
  return authorization().context;
}

type MinimalClient = Pick<PoolClient, "query">;

/**
 * Bounded wait for the identity-verification query itself (Phase 2F §4 — distinct from pg Pool's own
 * connectionTimeoutMillis, which only bounds acquiring a socket, not running a query on one once acquired). A
 * verification that cannot complete in this window must fail closed, not hang the caller's request indefinitely.
 * Promise.race does not cancel the in-flight query on the server, but the caller (acquireVerified in src/lib/db.ts)
 * destroys the connection on any verification failure, including a timeout, so the client is never returned to the
 * pool to be reused while that query might still be outstanding.
 */
function verifyTimeoutMs(): number {
  const raw = Number(process.env.NEXUS_DB_IDENTITY_VERIFY_TIMEOUT_MS);
  return Number.isFinite(raw) && raw > 0 ? raw : 5_000;
}

/** Phase 2 — one live query per acquisition. Proves what the server reports, not what the URL claimed. */
async function verifyLiveConnection(client: MinimalClient, auth: PreConnectionAuthorization): Promise<void> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new DbIdentityError("identity verification timed out before the server responded")), verifyTimeoutMs());
  });
  let rows: { db: string; cu: string; su: string }[];
  try {
    const result = await Promise.race([
      client.query<{ db: string; cu: string; su: string }>("SELECT current_database() AS db, current_user AS cu, session_user AS su"),
      timeout,
    ]);
    rows = result.rows;
  } finally {
    clearTimeout(timer);
  }
  const row = rows[0];
  if (!row) throw new DbIdentityError("server-side identity verification failed: no response");
  if (row.db !== auth.database) throw new DbIdentityError("server-side identity mismatch: connected database name does not match the authorized target");
  if (row.cu !== auth.user || row.su !== auth.user) throw new DbIdentityError("server-side identity mismatch: authenticated role does not match the authorized target");
  logIdentityEvidenceIfEnabled(auth);
}

/**
 * Coalesces only CONCURRENT verifications of the same client object — it is not a long-lived "verified forever"
 * cache. Phase 2F correction: an earlier version of this module cached a resolved verification indefinitely, on
 * the assumption that one pg client object = one physical backend session for its whole lifetime. Measured locally
 * against a real PgBouncer in transaction-pooling mode, that assumption is false: the SAME client-side connection
 * object (one persistent socket to the pooler) was proxied to two DIFFERENT backend PIDs across two sequential,
 * non-concurrent top-level queries with no error or visible state change in between. node-postgres's own internal
 * Pool can and does reuse an idle PoolClient object across many unrelated future checkouts over its lifetime — so
 * caching "verified" on that object forever would silently stop re-checking identity the moment a pooled backend
 * is swapped underneath a long-lived, reused connection. Within a SINGLE acquisition (one transaction(), or one
 * query() checkout), the backend session is stable for that acquisition's duration — PgBouncer's transaction
 * pooling binds one backend per transaction, not per statement — so verifying once per acquisition, not once per
 * query, is correct and sufficient; it is "once per object forever" that is not. Every entry is deleted as soon as
 * it settles (success or failure), so the next acquisition — even of the very same reused object — re-verifies.
 */
const verifying = new WeakMap<object, Promise<void>>();

/** Awaited verification barrier. Call once per acquisition, before running any query on `client`. Never caches a
 *  failed attempt, and no longer caches a successful one past the acquisition that produced it (see above) — a
 *  connection that fails is destroyed by the caller (client.release(err)), so there is nothing to retry. */
export async function ensureVerified(client: MinimalClient): Promise<void> {
  const auth = authorization();
  let pending = verifying.get(client);
  if (!pending) {
    pending = verifyLiveConnection(client, auth);
    verifying.set(client, pending);
    // .then(onFulfilled, onRejected), not .finally(): finally re-throws, leaving an unobserved rejected promise in
    // this side chain even though the original `pending` is already properly handled by every caller that awaits
    // ensureVerified(). Both handlers here resolve cleanly, so this cleanup chain never itself becomes unhandled.
    pending.then(() => verifying.delete(client), () => verifying.delete(client));
  }
  return pending;
}
