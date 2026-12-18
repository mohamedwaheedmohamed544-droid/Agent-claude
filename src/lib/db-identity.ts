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
import { Pool, type PoolClient } from "pg";
import { createHmac, randomBytes } from "node:crypto";
import { readFileSync } from "node:fs";
import { loadConfig, loadConfigSnapshot, migrationUrl, parseTarget, resolveConfigPath, type Context, type TargetConfig } from "../../scripts/migration-guard";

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
function logIdentityEvidenceIfEnabled(auth: Pick<PreConnectionAuthorization, "context">): void {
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

/**
 * Phase 1 — pure, no I/O of its own when `configOverride` is supplied. Throws DbIdentityError on any ambiguity,
 * mismatch, or missing configuration.
 *
 * `configOverride` (Phase 3B.1 F-03A): when provided (including `null`), this call uses that value as the
 * authorization config directly instead of calling loadConfig(env) itself — i.e. it performs ZERO config-file I/O
 * of its own. This lets a caller that has already read the config file once (authorizedPool() below, via
 * loadConfigSnapshot()) pass that exact same in-memory config into the validation decision, so the bytes used to
 * compute a signature and the bytes used to authorize a connection are always the same read, never two
 * independent reads of a file that could change in between. When omitted (the default, used by every pre-existing
 * caller — `authorization()`'s legacy ensureVerified() path, and any direct test call), behavior is unchanged from
 * before this correction: the function reads the config itself via loadConfig(env).
 */
export function preConnectionCheck(
  env: NodeJS.ProcessEnv = process.env,
  configOverride?: TargetConfig | null,
): PreConnectionAuthorization {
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

  const config: TargetConfig | null = configOverride !== undefined ? configOverride : loadConfig(env);
  if (!config) throw new DbIdentityError("missing or malformed authorization configuration");

  const prodPooled = config.production.pooledFingerprints ?? [];
  const isProduction = config.production.fingerprints.includes(target.fingerprint) || prodPooled.includes(target.fingerprint);

  if (context === "production") {
    if (!isProduction) throw new DbIdentityError("unknown target: not the verified Production identity");
    // D-06: fail CLOSED on missing OR empty runtimeRoles. D-02/D-06: deliberately never falls back to
    // `roles`/`migrationRoles` — a role authorized to migrate Production must never be thereby authorized
    // for its ordinary runtime traffic, and legacy `roles` (migration-only) must never authorize runtime.
    const prodRuntimeRoles = config.production.runtimeRoles ?? [];
    if (!prodRuntimeRoles.includes(target.user)) throw new DbIdentityError("unauthorized role for Production");
  } else {
    // local/ci/preview/development all share this rule: Production must never be reachable.
    if (isProduction) throw new DbIdentityError(`unauthorized target: Production identity supplied to context "${context}"`);
    // Phase 3B.1 Task 2: ordinary application runtime traffic is authorized against `runtimeRoles`, a
    // list that is separate from — and never satisfied by — `roles` (migration) or `destructiveRoles`
    // (admin scripts). A role that may migrate or may run scripts/reset-accounts.ts is not thereby
    // authorized for ordinary queries, and vice versa: each operation has its own explicit allowlist.
    const hosted = context === "preview" || context === "development";
    const ref = env.VERCEL_GIT_COMMIT_REF;
    const entry = config.isolated.find((i) =>
      i.fingerprint === target.fingerprint &&
      i.contexts.includes(context) &&
      (i.runtimeRoles ?? []).includes(target.user) &&
      (!hosted || (!!ref?.trim() && i.gitRefs?.includes(ref) === true))
    );
    if (!entry) throw new DbIdentityError(`unknown target: not an approved isolated target for runtime queries in context "${context}"`);
  }

  return { context, url: raw, database, user: target.user, fingerprint: target.fingerprint, isProduction };
}

/**
 * Cached: the environment is fixed for the life of a cold start, so the pure check runs at most once per process.
 * Used ONLY by ensureVerified() below, which remains its own self-contained, legacy/test-only verification
 * primitive (exercised exclusively by tests/db-identity.test.ts's own raw-client suite). The pool-owning code path
 * added further below (authorizedPool() / acquireVerified() / verifyFreshContext()) deliberately does NOT read or
 * write this singleton at all — see the large comment on authorizedPool() for why sharing it across the two systems
 * would be unsafe (a drift-rejection in one could otherwise desync identity evidence for connections already live
 * under the other).
 */
let cachedAuthorization: PreConnectionAuthorization | undefined;
function authorization(): PreConnectionAuthorization {
  if (!cachedAuthorization) cachedAuthorization = preConnectionCheck();
  return cachedAuthorization;
}

type MinimalClient = Pick<PoolClient, "query">;

declare global {
  var __nexusSignatureKey: Buffer | undefined;
}

/**
 * A random, process-private key, generated once and held only on globalThis (Phase 3B.1 F-01) — the same global
 * lifetime as the pool binding itself (C-02: one shared lifetime, no second independently-lifetimed piece of
 * state), so the digest below compares identically across a simulated module reload within this process, but the
 * key itself is never derivable from, logged with, or exported alongside the digest. Never read anywhere except
 * inside configSignature() below.
 */
function signatureKey(): Buffer {
  if (!globalThis.__nexusSignatureKey) globalThis.__nexusSignatureKey = randomBytes(32);
  return globalThis.__nexusSignatureKey;
}

/**
 * Every environment input that can change which authorization decision preConnectionCheck() produces. Established
 * by direct source read of scripts/migration-guard.ts (not assumed): loadConfig() reads NODE_ENV and
 * NEXUS_MIGRATION_TARGETS_FILE to decide WHICH config file is loaded from disk (a test-only override path, gated on
 * NODE_ENV==="test" && !VERCEL), independently of DATABASE_URL/DATABASE_URL_UNPOOLED/VERCEL/VERCEL_ENV/VERCEL_GIT_COMMIT_REF/
 * MIGRATION_CONTEXT — so a signature that omitted them could silently keep serving a pool authorized against a
 * stale config file after NEXUS_MIGRATION_TARGETS_FILE changed with every other variable held constant.
 * NEXUS_DB_IDENTITY_LOG_EVIDENCE and NEXUS_DB_IDENTITY_VERIFY_TIMEOUT_MS do not affect which target is authorized
 * (only how verification behaves once a target is already decided), and are deliberately excluded.
 *
 * Phase 3B.1 F-01 correction: the earlier version of this function returned `JSON.stringify([...])` directly as
 * the binding's `signature` — meaning DATABASE_URL and DATABASE_URL_UNPOOLED, including embedded credentials,
 * were retained in plaintext on globalThis.__nexusPoolBinding for the life of the process. Fixed by hashing the
 * whole tuple with HMAC-SHA256 under a random, process-private key (signatureKey() above) that is never itself
 * exposed, logged, or derivable from the digest: the resulting `signature` is a keyed, one-way digest, not a
 * reversible encoding, and an attacker without the in-memory key cannot build a rainbow table against it the way
 * they could against an unkeyed hash of a low-entropy value (the same reasoning that ruled out an unkeyed hash for
 * logIdentityEvidenceIfEnabled() above — here the keying is necessary rather than merely precautionary, because
 * what is being hashed is a *high*-entropy secret, not a low-entropy name).
 *
 * Phase 3B.1 F-03 correction: also folds in the resolved config file's own raw contents (via the single shared
 * resolveConfigPath() in scripts/migration-guard.ts — not a second, divergence-prone copy of that path logic), so
 * an in-place edit to config/migration-targets.json (or an overridden NEXUS_MIGRATION_TARGETS_FILE target) at an
 * UNCHANGED path is itself treated as configuration drift, even though every environment variable is unchanged.
 * Without this, a committed-config revision landing while a long-lived process already holds a pool bound to the
 * old revision would go undetected indefinitely. A missing/unreadable file is folded in as a fixed sentinel
 * (never the exception's own message, which could itself encode a path) — preConnectionCheck()/loadConfig() are
 * still the sole source of truth for whether a missing file is fatal; this function only needs "did the readable
 * bytes change", not "are they valid".
 */
/**
 * The actual HMAC computation, factored out (Phase 3B.1 F-03A) so authorizedPool() below can feed in the raw
 * config-file bytes from a snapshot it already read once for validation — rather than configSignature() (below)
 * performing its OWN independent file read for that caller, which is exactly the two-reads-of-one-decision gap
 * Codex flagged. Pure: no I/O, same output for the same inputs.
 */
function hashConfigPayload(env: NodeJS.ProcessEnv, configFileContent: string): string {
  const payload = JSON.stringify([
    env.VERCEL ?? "",
    env.VERCEL_ENV ?? "",
    env.VERCEL_GIT_COMMIT_REF ?? "",
    env.MIGRATION_CONTEXT ?? "",
    env.DATABASE_URL ?? "",
    env.DATABASE_URL_UNPOOLED ?? "",
    env.NODE_ENV ?? "",
    env.NEXUS_MIGRATION_TARGETS_FILE ?? "",
    configFileContent,
  ]);
  return createHmac("sha256", signatureKey()).update(payload).digest("hex");
}

/**
 * Public, standalone entry point: reads the config file itself (one read) and hashes it. Used by tests that probe
 * the digest in isolation, and by any future caller that has not already read the file. authorizedPool() below
 * does NOT call this function — it computes the identical hash from a snapshot it already read once via
 * loadConfigSnapshot(), so the bytes signed and the bytes authorized-against are guaranteed to be the same read
 * (Phase 3B.1 F-03A). This function's own output is unchanged by that correction: same inputs, same digest.
 */
export function configSignature(env: NodeJS.ProcessEnv = process.env): string {
  let configFileContent: string;
  try {
    configFileContent = readFileSync(resolveConfigPath(env), "utf8");
  } catch {
    configFileContent = "<unreadable>";
  }
  return hashConfigPayload(env, configFileContent);
}

/**
 * pg 8 treats sslmode=prefer/require/verify-ca as verify-full and logs a SECURITY WARNING on every cold start (Neon
 * URLs use sslmode=require). Spell out verify-full: identical behaviour today, no warning, and no silent downgrade
 * when pg 9 gives those modes their weaker libpq meaning. Other modes (disable, verify-full, libpq-compat) are left
 * as they are. Moved here from src/lib/db.ts (Phase 3B.1 C-01..C-04) so db.ts no longer needs to import anything
 * pool-constructing; db.ts re-exports this unchanged for tests/db-ssl.test.ts's existing import path.
 */
export function normalizeSslMode(url: string): string {
  if (/[?&]uselibpqcompat=true/i.test(url)) return url;
  return url.replace(/([?&]sslmode=)(prefer|require|verify-ca)(?=&|$)/i, "$1verify-full");
}

function createPool(rawUrl: string): Pool {
  const connectionString = normalizeSslMode(rawUrl);
  const pool = new Pool({
    connectionString,
    max: Number(process.env.DB_POOL_MAX ?? 5),
    idleTimeoutMillis: 10_000,
    connectionTimeoutMillis: 10_000,
    statement_timeout: 30_000,
  });
  pool.on("error", (err) => console.error("[db] idle client error", err.message));
  return pool;
}

/** The 3 fields verifyLiveConnection() actually reads — never the raw URL/fingerprint/isProduction flag — so the
 *  long-lived pool binding below never retains plaintext credentials past the one-time createPool() call that
 *  consumes them (C-04). */
type BoundAuth = Pick<PreConnectionAuthorization, "context" | "database" | "user">;

interface PoolBinding {
  readonly signature: string;
  readonly pool: Pool;
  readonly auth: Readonly<BoundAuth>;
}

declare global {
  var __nexusPoolBinding: PoolBinding | undefined;
}

/**
 * The ONLY place a Pool is created or held (C-01: deliberately not exported — acquireVerified()/verifyFreshContext()
 * below are the sole sanctioned ways to reach it; there is no exported getPool()/getAuthorizedPool() anywhere in
 * this module).
 *
 * One immutable binding — {signature, pool, auth} — lives on a single global slot with one shared lifetime (C-02
 * requirement 1): there is no second, independently-lifetimed piece of state (the earlier design's split between
 * globalThis.__nexusPool and a module-scope poolBoundToUrl variable was exactly the kind of construction that can
 * desync across a module reload, and Codex correctly rejected it). Every call recomputes configSignature()
 * unconditionally (no reload-vs-no-reload special-casing, C-02 requirement 3): if a binding already exists and its
 * signature matches, it is reused as-is (C-02 requirement 2 — this is what makes "same config after reload" and
 * "same config, no reload" both just the fast path of the same comparison). If a binding exists under a DIFFERENT
 * signature, this is configuration drift: a fresh preConnectionCheck() is run purely to produce a sanitized
 * DbIdentityError to throw, and — this is the critical correction — nothing is read from or written to the
 * existing binding, the module-level `cachedAuthorization` singleton, or `globalThis.__nexusPoolBinding` itself; the
 * old binding is left byte-for-byte untouched (C-02 requirement "never mutate active cached authorization when
 * rejecting configuration drift"). Only when no binding exists at all (first call, or after a drift-throw where the
 * caller never had anything to keep using) is a brand-new binding constructed and stored.
 *
 * Deliberately decoupled from authorization()/cachedAuthorization/ensureVerified(): this function's own
 * preConnectionCheck() call (fresh, on every signature mismatch, and once on first construction) is independent of
 * the OTHER authorization cache used by the legacy ensureVerified() path. Sharing one cache between the two would
 * mean a drift-rejection computed for THIS path could overwrite the authorization that an already-open pool's live
 * verification (via the OTHER path) depends on — exactly the correctness bug reasoned through and avoided here.
 * verifyLiveConnection() is called directly, below, using the `auth` stored INSIDE the same binding the pool itself
 * came from, so "live verification uses the authorization belonging to the exact acquired pool" holds by
 * construction, not by coincidence (C-02 requirement 3's live-correctness half).
 *
 * Phase 3B.1 F-03A correction: previously this function called configSignature() (one independent read of the
 * config file, for hashing) and then — on first construction or on a drift mismatch — preConnectionCheck() (a
 * SECOND, independent read of the same file via loadConfig(), for the actual authorization decision). Between
 * those two reads the file on disk could change, so the signature could reflect one revision of the file while
 * the authorization decision that produced the pool/error used a different revision — the file is never read
 * atomically as a whole by this process, so two reads a few instructions apart are not guaranteed to see the same
 * bytes. Fixed by reading the config file EXACTLY ONCE per call, via loadConfigSnapshot(): the resulting
 * `snapshot.raw` is what gets hashed, and `snapshot.config` (the validated config parsed from that SAME read) is
 * what gets passed into preConnectionCheck()'s new `configOverride` parameter — so the signature and the
 * authorization decision are always computed from one single, immutable snapshot, never two independent reads.
 * A missing, unreadable, or malformed config file now fails closed immediately, before any signature is even
 * computed (loadConfigSnapshot() returns null in every one of those cases) — this is a strictly earlier,
 * identically-fail-closed outcome than before: previously an unreadable file still led here to the same
 * "missing or malformed authorization configuration" throw, just one call frame deeper, inside preConnectionCheck().
 */
function authorizedPool(): PoolBinding {
  const env = process.env;
  const snapshot = loadConfigSnapshot(env);
  if (!snapshot) throw new DbIdentityError("missing or malformed authorization configuration");
  const signature = hashConfigPayload(env, snapshot.raw);
  const existing = globalThis.__nexusPoolBinding;
  if (existing) {
    if (existing.signature === signature) return existing;
    // Drift detected: compute a fresh check ONLY to produce a sanitized error, using the SAME snapshot already
    // read above (not a third independent read). The existing binding (pool + auth) is left completely
    // untouched — concurrent callers already holding/using the old pool are unaffected.
    preConnectionCheck(env, snapshot.config); // re-validates the current environment; throws its own DbIdentityError if it is itself invalid
    throw new DbIdentityError("configuration drift detected: authorization-relevant environment changed after the pool was created");
  }
  const auth = preConnectionCheck(env, snapshot.config);
  const pool = createPool(auth.url);
  const binding: PoolBinding = Object.freeze({
    signature,
    pool,
    auth: Object.freeze({ context: auth.context, database: auth.database, user: auth.user }),
  });
  globalThis.__nexusPoolBinding = binding;
  return binding;
}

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

/** Phase 2 — one live query per acquisition. Proves what the server reports, not what the URL claimed. Narrowed
 *  (Phase 3B.1 C-04) to the 3 fields it actually reads, so the credential-minimized PoolBinding.auth above
 *  satisfies this parameter without a cast; the full PreConnectionAuthorization (used by ensureVerified()'s legacy
 *  path) still satisfies this narrower type unchanged. */
async function verifyLiveConnection(client: MinimalClient, auth: BoundAuth): Promise<void> {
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
 * acquireVerified(): returns a connected, live-verified client for the caller to run further queries on and
 * release exactly once itself (mirrors the pre-existing db.ts contract that query()/queryOne()/transaction()
 * already rely on). C-03 exactly-once-release across every path:
 *  - authorizedPool() throws (drift / invalid config) → nothing was ever connected, nothing to release.
 *  - pool.connect() itself throws → nothing to release.
 *  - verifyLiveConnection() throws (mismatch, timeout, or any other verification exception) → the client is
 *    destroyed via client.release(err), exactly once, never returned to the idle pool.
 *  - success → the client is handed to the caller, who releases it exactly once (unchanged db.ts contract).
 */
export async function acquireVerified(): Promise<PoolClient> {
  const { pool, auth } = authorizedPool(); // throws before any connection is attempted on drift/invalid config
  const client = await pool.connect();
  try {
    await verifyLiveConnection(client, auth);
    return client;
  } catch (e) {
    client.release(e as Error); // destroy — never returned to the idle pool after a failed verification
    throw e;
  }
}

/**
 * verifyFreshContext(): performs its OWN dedicated connect + live-verify + release, and returns the RuntimeContext
 * that THIS SPECIFIC call verified — zero shared/global state (Phase 3B.1 SEC-04 redesign). Replaces the removed
 * getVerifiedDbContext()/lastLiveVerifiedContext design, which was correctly rejected (by Codex) as "evidence of
 * verification somewhere, sometime" rather than evidence tied to the caller's own acquisition. The one extra
 * connection round-trip per call (versus reusing an already-open connection) is an accepted, stated trade-off —
 * cron (this function's one real caller) runs at low frequency, not on a hot path.
 *
 * Phase 3B.1 F-02 correction: the success-path `client.release()` call used to sit INSIDE the same try block that
 * the catch below re-releases from. If that success-path release call itself threw (release() can throw — e.g.
 * pg's own double-release guard, or an idle-listener error raised synchronously during release), the exception
 * would propagate into the catch block below, which would then call `client.release(e)` a SECOND time on the very
 * same client — a double release, which pg's `_releaseOnce()` guard turns into its own (unrelated,
 * confusing) thrown error on top of the original one. Fixed by moving the success-path release OUTSIDE the
 * try/catch that guards verifyLiveConnection(): the catch below now only ever runs in response to
 * verifyLiveConnection() failing, and release() is called at most once on every path — success, verification
 * failure, or (should it ever happen) the success-path release itself failing.
 */
export async function verifyFreshContext(): Promise<RuntimeContext> {
  const { pool, auth } = authorizedPool();
  const client = await pool.connect();
  try {
    await verifyLiveConnection(client, auth);
  } catch (e) {
    client.release(e as Error);
    throw e;
  }
  client.release();
  return auth.context;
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
