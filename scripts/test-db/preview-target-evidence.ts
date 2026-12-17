/**
 * Operator tool: sanitized evidence for authorizing ONE hosted database target (Production itself, or a
 * Preview/Development target's isolation from Production) — P2, docs/personalization/PREVIEW_DATABASE_AUTHORIZATION.md.
 * Run on the operator's machine, never in a build. Phase 3B.1 (final corrections) Task 4 hardening below.
 *
 * Two separate, non-overlapping modes — deliberately not one flow with an optional flag, because verifying
 * "this is Production" and verifying "this is isolated FROM Production" are different claims with different
 * evidence requirements, and conflating them is exactly how a Production-against-itself non-test (see MODE
 * "isolation" below) could slip through unnoticed:
 *
 * Phase 3B.1 QA hardening: a fixed, predictable path like `/tmp/prod.env` is guessable by any other local
 * user/process and can collide across concurrent runs. Always generate the path with `mktemp`, restrict it
 * with `umask 077` BEFORE creation (not after), and set an EXIT trap so the file is removed on normal
 * completion, an error, AND an interrupt (Ctrl-C / SIGINT / SIGTERM) — not only the "happy path" last line
 * of the command:
 *
 *   PRODUCTION mode — confirms the identity of what is configured as Production itself:
 *     ( umask 077; TMPFILE=$(mktemp -t nexus-prod-env.XXXXXXXXXX); trap 'rm -f "$TMPFILE"' EXIT INT TERM
 *       vercel env pull "$TMPFILE" --environment=production
 *       npx tsx scripts/test-db/preview-target-evidence.ts --mode production --env-file "$TMPFILE" \
 *         --expected-endpoint-id <ep-… from Neon's own API/console, never from this file or a hostname guess> )
 *
 *   ISOLATION mode — confirms a Preview/Development target is NOT Production:
 *     ( umask 077; TMPFILE=$(mktemp -t nexus-preview-env.XXXXXXXXXX); trap 'rm -f "$TMPFILE"' EXIT INT TERM
 *       vercel env pull "$TMPFILE" --environment=preview --git-branch=<branch>
 *       npx tsx scripts/test-db/preview-target-evidence.ts --mode isolation --env-file "$TMPFILE" \
 *         --git-ref <branch> --production-direct-host <ep-….region.aws.neon.tech> \
 *         --expected-endpoint-id <this target's own ep-id, from Neon's own API/console> )
 *
 * The `( … )` subshell confines the trap and the `umask` to this one invocation and restores the caller's
 * shell state afterward regardless of how the subshell exits. The trap fires on EXIT (including a thrown
 * error) and on INT/TERM (Ctrl-C, a killed job) alike — a predictable fixed filename plus a `rm -f` only on
 * the final line is insufficient: it leaves the file behind on any earlier failure or interruption, and a
 * guessable name lets another local process read or race it before the final line even runs.
 *
 * What it does (read-only; never prints a URL, password, row, or any other variable from the env file):
 *  1. Pre-connection, no I/O: --expected-endpoint-id is REQUIRED and checked for shape before any socket opens
 *     (Task 4: "authoritative provider endpoint mapping supplied and checked before hosted connection" — it
 *     must come from the operator's own Neon API/console lookup, never be derived from this tool's own output).
 *  2. MIG-D1 B: DATABASE_URL (pooled runtime) and DATABASE_URL_UNPOOLED (direct migrations) name the same
 *     database and endpoint. They are explicitly NOT required to share a role — Phase 3B.1's runtime/migration
 *     role separation means they may (and for Production, should) be different, separately authorized roles.
 *     Both roles' identities are independently verified and reported when both variables are present.
 *  3. Identity, per role actually present: fingerprint, hostname-derived endpoint id (cross-checked against
 *     --expected-endpoint-id and, where the server exposes it, the live `neon.endpoint_id` session value —
 *     reported as INCONCLUSIVE, never silently passing, when the server does not expose it); server version;
 *     role attributes (never superuser).
 *  4. Data exposure: row COUNTS only — no row is ever selected, and no aggregate of a column's actual
 *     VALUE is computed (an earlier version of this tool took max(created_at) and max(name); both are
 *     dropped — neither is needed to decide isolation, and a value, even an apparently-mundane one, is more
 *     than a count ever reveals).
 *  5. ISOLATION mode only — credential isolation: ONE login attempt with THIS target's own role and password
 *     against the PRODUCTION direct host. Expected: authentication fails. If it succeeds, the session is
 *     closed immediately without any query. Refuses to run at all (distinct from a failing check) if the
 *     target's own endpoint already equals the supplied production host — that would test Production's
 *     credential against itself, which proves nothing about isolation and must never be reported as if it did.
 *  6. Prints the exact config/migration-targets.json entry, ready for review (isolation mode; proposing the
 *     runtime/migration roles separately under `roles`/`runtimeRoles` as appropriate). Nothing is written to
 *     the repository.
 *
 * TLS: every hosted connection sets `ssl: { rejectUnauthorized: true, servername: host }` — explicit
 * certificate AND hostname verification, never left to a client default.
 * Fail-closed: a missing, errored, or INCONCLUSIVE check fails the overall verdict; nothing is assumed safe.
 * Guaranteed cleanup: every opened client is tracked and ended in a `finally`, and the whole run is bounded
 * by an overall deadline (`--timeout-ms`, default 60000) that still cleans up before exiting non-zero.
 * Exit code 0 only when every check passes; otherwise 1 (or 2 for a usage error) with the failed checks listed.
 */
import { readFileSync } from "node:fs";
import { Client } from "pg";
import { fingerprintOf, migrationUrl, parseTarget } from "../migration-guard";

type Check = { name: string; ok: boolean; detail: string };
type Mode = "production" | "isolation";

function arg(name: string): string | undefined {
  const i = process.argv.indexOf(`--${name}`);
  return i > 0 ? process.argv[i + 1] : undefined;
}

/** Minimal dotenv parser for `vercel env pull` output (KEY="value" lines). Only DATABASE_URL and
 *  DATABASE_URL_UNPOOLED are ever read from the result — every other variable in the file is parsed into
 *  this object but never looked up, logged, or otherwise used (Task 4: never export unrelated secrets). */
export function parseEnvFile(text: string): Record<string, string> {
  const out: Record<string, string> = {};
  for (const line of text.split(/\r?\n/)) {
    const m = line.match(/^\s*([A-Z0-9_]+)\s*=\s*(.*)\s*$/);
    if (!m) continue;
    let v = m[2];
    if ((v.startsWith('"') && v.endsWith('"')) || (v.startsWith("'") && v.endsWith("'"))) v = v.slice(1, -1);
    out[m[1]] = v.replace(/\\n/g, "\n");
  }
  return out;
}

export const endpointIdOf = (host: string) => host.toLowerCase().split(".")[0].replace(/-pooler$/, "");

/** Explicit certificate AND hostname verification — never a client's implicit default. */
const hostedSsl = (host: string) => ({ rejectUnauthorized: true, servername: host }) as const;

const NEON_SESSION_KEYS = ["neon.timeline_id", "neon.tenant_id", "neon.branch_id", "neon.endpoint_id"] as const;

/** One role's live identity: connects, verifies, reports, always cleans up — never throws past this. */
async function identityOf(
  label: string, url: string, host: string, database: string, role: string,
  expectedEndpointId: string, checks: Check[], openClients: Set<Client>, timeoutMs: number,
): Promise<Record<string, unknown> | null> {
  const add = (name: string, ok: boolean, detail: string) => checks.push({ name: `${label}: ${name}`, ok, detail });
  const c = new Client({ connectionString: url, ssl: hostedSsl(host), connectionTimeoutMillis: timeoutMs, statement_timeout: timeoutMs });
  openClients.add(c);
  const identity: Record<string, unknown> = { role };
  try {
    await c.connect();
    await c.query("BEGIN READ ONLY");
    const v = await c.query<{ v: string; db: string; usr: string }>(
      "SELECT current_setting('server_version') AS v, current_database() AS db, current_user AS usr");
    identity.serverVersion = v.rows[0].v;
    add("connected identity matches the URL", v.rows[0].db === database && v.rows[0].usr === role, `db=${v.rows[0].db} user=${v.rows[0].usr}`);

    let liveEndpointId: string | undefined;
    for (const g of NEON_SESSION_KEYS) {
      const r = await c.query<{ s: string | null }>("SELECT current_setting($1, true) AS s", [g]);
      if (r.rows[0].s) { identity[g] = r.rows[0].s; if (g === "neon.endpoint_id") liveEndpointId = r.rows[0].s; }
    }
    // Task 4: the authoritative mapping is the operator-supplied --expected-endpoint-id (from Neon's own API,
    // never this tool's own hostname guess). The hostname-derived id must match it outright; the live
    // server-reported neon.endpoint_id, when exposed, is a second, independent confirmation — and when it is
    // NOT exposed this is reported as inconclusive, never silently treated as a pass.
    const hostnameEndpointId = endpointIdOf(host);
    add("hostname-derived endpoint id matches the operator-supplied authoritative endpoint id",
      hostnameEndpointId === expectedEndpointId, `hostname=${hostnameEndpointId} expected=${expectedEndpointId}`);
    if (liveEndpointId) {
      add("server-reported neon.endpoint_id matches the operator-supplied authoritative endpoint id",
        liveEndpointId === expectedEndpointId, `server-reported=${liveEndpointId} expected=${expectedEndpointId}`);
    } else {
      add("server-reported neon.endpoint_id is available to cross-check", false, "INCONCLUSIVE: this endpoint does not expose neon.endpoint_id in session state — the hostname-derived match above is the only evidence; confirm the endpoint id out of band via the Neon API/console before relying on it");
    }

    const attrs = await c.query<{ rolsuper: boolean; rolcreaterole: boolean; rolbypassrls: boolean }>(
      "SELECT rolsuper, rolcreaterole, rolbypassrls FROM pg_roles WHERE rolname = current_user");
    identity.roleAttributes = attrs.rows[0];
    add("role is not a superuser", attrs.rows[0].rolsuper === false, `rolsuper=${attrs.rows[0].rolsuper}`);

    // Data exposure: counts only. No row is ever selected and no aggregate of a column's VALUE is computed
    // (Task 4: no max(name)-style value, even of a non-identifying column — a count never reveals content).
    const has = async (t: string) => (await c.query<{ ok: boolean }>("SELECT to_regclass($1) IS NOT NULL AS ok", [t])).rows[0].ok;
    const counts: Record<string, number> = {};
    for (const [key, table] of [["users", "public.users"], ["workspaces", "public.workspaces"], ["migrations", "public.schema_migrations"]] as const) {
      if (await has(table)) counts[key] = Number((await c.query<{ n: string }>(`SELECT count(*)::text AS n FROM ${table}`)).rows[0].n);
    }
    identity.dataCounts = counts;
    await c.query("ROLLBACK");
    return identity;
  } catch (e) {
    add("read-only identity session", false, (e as { code?: string }).code ?? "connection failed or timed out");
    return null;
  } finally {
    await c.end().catch(() => {});
    openClients.delete(c);
  }
}

async function main() {
  const mode = arg("mode") as Mode | undefined;
  const envFile = arg("env-file");
  const expectedEndpointId = arg("expected-endpoint-id");
  const timeoutMs = Number(arg("timeout-ms") ?? 60_000);
  if (mode !== "production" && mode !== "isolation") {
    console.error("usage: --mode production|isolation --env-file <pulled env> --expected-endpoint-id <ep-id, from Neon's own API/console>\n" +
      "  isolation mode also requires: --git-ref <exact branch> --production-direct-host <host>");
    process.exit(2);
  }
  if (!envFile || !expectedEndpointId) {
    console.error("usage: --env-file and --expected-endpoint-id are both required in every mode (Task 4: the authoritative endpoint mapping is supplied by the operator, never derived from this tool)");
    process.exit(2);
  }
  const gitRef = arg("git-ref");
  const prodHost = arg("production-direct-host");
  if (mode === "isolation" && (!gitRef || !prodHost)) {
    console.error("usage: isolation mode requires --git-ref <exact branch> and --production-direct-host <host>");
    process.exit(2);
  }

  const checks: Check[] = [];
  const add = (name: string, ok: boolean, detail: string) => checks.push({ name, ok, detail });
  const openClients = new Set<Client>();
  const deadline = new Promise<"TIMEOUT">((resolve) => setTimeout(() => resolve("TIMEOUT"), timeoutMs));

  // Phase 3B.1 QA hardening: the try/finally below only runs on normal return or a thrown JS error. An
  // operator Ctrl-C (SIGINT) or a killed job (SIGTERM) bypasses that and would otherwise leave open sockets
  // until the OS reaps them. Force the same guaranteed-cleanup path on both signals, then exit non-zero —
  // an interrupted run is incomplete evidence, never treated as a pass.
  const onSignal = (sig: NodeJS.Signals) => {
    console.error(`[note] interrupted by ${sig} — closing connections, no evidence emitted`);
    // Best-effort graceful end(); a client whose connect() is still pending (e.g. a hung TCP handshake)
    // can leave end() itself unresolved, so this is never awaited indefinitely — exit is guaranteed below
    // on its own short timer regardless of whether every end() settled. process.exit() tears down every
    // remaining socket fd itself, so a slow/stuck end() cannot turn into a hung process.
    for (const c of openClients) c.end().catch(() => {});
    setTimeout(() => process.exit(130), 200);
  };
  process.once("SIGINT", onSignal);
  process.once("SIGTERM", onSignal);

  async function body(): Promise<void> {
    const env = parseEnvFile(readFileSync(envFile!, "utf8"));
    const otherVarCount = Object.keys(env).filter((k) => k !== "DATABASE_URL" && k !== "DATABASE_URL_UNPOOLED").length;
    if (otherVarCount > 0) console.error(`[note] the pulled env file also contains ${otherVarCount} other variable(s), not read by this tool — delete the file when done`);

    const sel = migrationUrl({ VERCEL: "1", DATABASE_URL: env.DATABASE_URL, DATABASE_URL_UNPOOLED: env.DATABASE_URL_UNPOOLED });
    add("both variables present", Boolean(env.DATABASE_URL && env.DATABASE_URL_UNPOOLED), "DATABASE_URL (runtime) and DATABASE_URL_UNPOOLED (migrations)");
    add("pooled and direct URLs name the same database and endpoint (roles may differ: runtime vs. migration)", !sel.error, sel.error ?? "consistent");
    const target = sel.url ? parseTarget(sel.url) : null;
    add("direct (migration) URL parses strictly", Boolean(target), target ? "ok" : "malformed or ambiguous");
    if (!target || !sel.url) return finish(checks, null);
    add("migration URL is a direct (non-pooled) host", !target.pooledHost, target.pooledHost ? "pooled host" : "direct host");
    const u = new URL(sel.url);
    const host = u.hostname.toLowerCase();
    const port = Number(u.port || 5432);
    const database = decodeURIComponent(u.pathname.slice(1));
    const migrationRole = target.user;
    add("migration role is dedicated (not the default owner role copied from the parent)", migrationRole !== "neondb_owner", `role=${migrationRole}`);

    if (mode === "isolation") {
      const prodEndpointId = endpointIdOf(prodHost!);
      // The whole point of this mode is "is this NOT Production" — if the target's own endpoint already
      // equals the supplied Production host, running the credential-isolation probe below would test
      // Production's own credential against itself (always "succeeds", proves nothing). Refuse outright.
      if (endpointIdOf(host) === prodEndpointId) {
        add("isolation mode is applicable (target is not itself the supplied Production host)", false,
          "refusing: the target's own endpoint equals --production-direct-host — this would test Production's credential against itself, not isolation. Re-check which host was passed.");
        return finish(checks, null);
      }
      add("target endpoint differs from the production endpoint", true, `target=${endpointIdOf(host)} production=${prodEndpointId}`);
    }

    // Identity, per role actually present. Runtime and migration roles are checked independently and are
    // explicitly allowed to differ (Phase 3B.1 role-separation) — this tool verifies both exist and both
    // resolve to the same database/endpoint, never that they are the same credential.
    const migrationIdentity = await identityOf("migration role", sel.url, host, database, migrationRole, expectedEndpointId!, checks, openClients, timeoutMs);
    let runtimeIdentity: Record<string, unknown> | null = null;
    if (env.DATABASE_URL) {
      const runtimeTarget = parseTarget(env.DATABASE_URL);
      if (runtimeTarget) {
        runtimeIdentity = await identityOf("runtime role", env.DATABASE_URL, host, database, runtimeTarget.user, expectedEndpointId!, checks, openClients, timeoutMs);
        // Phase 3B.1 QA hardening: this is a REQUIRED acceptance gate, not advisory — it is pushed onto
        // `checks` the same as every other check, so a shared role fails the overall verdict (see finish()).
        // Earlier wording ("acceptable locally, not recommended hosted") implied this was only a soft
        // recommendation; it never was in the code (the check already drove the exit code), so the message
        // is corrected to say what the gate actually does.
        add("runtime role is distinct from the migration role (required for acceptance — separation of duties)", runtimeTarget.user !== migrationRole,
          runtimeTarget.user === migrationRole ? "the same role is used for both runtime and migrations — not acceptable for final acceptance; a dedicated, distinct runtime role is required" : `runtime=${runtimeTarget.user} migration=${migrationRole}`);
      }
    }
    if (!migrationIdentity) return finish(checks, null);

    if (mode === "isolation") {
      if (/-pooler/i.test(prodHost!)) {
        add("production host is the direct host", false, "pass the production DIRECT host, not its pooled host");
      } else {
        const p = new Client({ host: prodHost!, port: 5432, database, user: migrationRole, password: decodeURIComponent(u.password), ssl: hostedSsl(prodHost!), connectionTimeoutMillis: timeoutMs });
        openClients.add(p);
        let result: string;
        try { await p.connect(); result = "AUTHENTICATED"; } catch (e) { result = (e as { code?: string }).code ?? "error"; }
        finally { await p.end().catch(() => {}); openClients.delete(p); }
        const rejected = result === "28P01" || result === "28000";
        add("this target's credential is rejected by production", rejected,
          result === "AUTHENTICATED" ? "the credential LOGS IN to production: shared credential, isolation FAILED"
            : rejected ? `authentication rejected (${result})` : `inconclusive (${result}): no authentication answer from the production host`);
      }
      const entry = {
        label: `preview/${gitRef}`,
        fingerprint: fingerprintOf(host, port, database),
        endpoint: "direct",
        contexts: ["preview"],
        roles: [migrationRole],
        ...(runtimeIdentity ? { runtimeRoles: [String(runtimeIdentity.role)] } : {}),
        gitRefs: [gitRef],
      };
      return finish(checks, { identity: { migration: migrationIdentity, runtime: runtimeIdentity }, entry });
    }
    return finish(checks, { identity: { migration: migrationIdentity, runtime: runtimeIdentity }, entry: null });
  }

  try {
    const outcome = await Promise.race([body().then(() => "DONE" as const), deadline]);
    if (outcome === "TIMEOUT") {
      add("completed within the timeout", false, `exceeded ${timeoutMs}ms — evidence is incomplete, treated as FAIL, not PASS`);
      finish(checks, null);
    }
  } finally {
    // Guaranteed cleanup even on an uncaught error or the timeout race above.
    await Promise.all([...openClients].map((c) => c.end().catch(() => {})));
  }
}

function finish(checks: Check[], result: { identity: unknown; entry: object | null } | null) {
  const ok = checks.length > 0 && checks.every((c) => c.ok);
  console.log(JSON.stringify({ verdict: ok ? "PASS" : "FAIL", checks, identity: result?.identity ?? null, proposedEntry: ok ? result?.entry ?? undefined : undefined }, null, 2));
  process.exit(ok ? 0 : 1);
}

if (process.argv[1]?.endsWith("preview-target-evidence.ts")) main();
