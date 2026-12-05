/**
 * Operator tool: sanitized evidence for authorizing ONE Preview database as a static migration target (P2,
 * docs/personalization/PREVIEW_DATABASE_AUTHORIZATION.md). Run on the operator's machine, never in a build.
 *
 *   vercel env pull /tmp/preview.env --environment=preview --git-branch=personalization/cop-integration
 *   npx tsx scripts/test-db/preview-target-evidence.ts --env-file /tmp/preview.env \
 *     --git-ref personalization/cop-integration --production-direct-host <ep-…​.region.aws.neon.tech> \
 *     [--production-database neondb]
 *   rm /tmp/preview.env
 *
 * What it does (read-only; it never prints a URL, password or customer record):
 *  1. MIG-D1 B: DATABASE_URL (pooled runtime) and DATABASE_URL_UNPOOLED (direct migrations) name the same database,
 *     role and Neon endpoint; the unpooled one is a direct host.
 *  2. Identity: fingerprint, endpoint id, database, role; server version and Neon timeline/branch ids if exposed.
 *  3. Data exposure: aggregate counts only (users, workspaces, newest row timestamps). No rows are selected.
 *  4. Credential isolation: ONE login attempt with the Preview role and password against the PRODUCTION direct host.
 *     Expected: authentication fails. If it succeeds, the session is closed immediately without any query.
 *  5. Prints the exact config/migration-targets.json entry, ready for review. Nothing is written to the repository.
 *
 * Exit code 0 only when every check passes; otherwise 1 with the failed checks listed.
 */
import { readFileSync } from "node:fs";
import { Client } from "pg";
import { operatorPair } from "../../src/lib/db-env";
import { fingerprintOf, migrationUrl, parseTarget } from "../migration-guard";

type Check = { name: string; ok: boolean; detail: string };

function arg(name: string): string | undefined {
  const i = process.argv.indexOf(`--${name}`);
  return i > 0 ? process.argv[i + 1] : undefined;
}

/** Minimal dotenv parser for `vercel env pull` output (KEY="value" lines). */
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

async function main() {
  const envFile = arg("env-file");
  const gitRef = arg("git-ref");
  const prodHost = arg("production-direct-host");
  // Production's own database name (Neon default "neondb"), NOT the development database's name: logging in to a
  // database that does not exist on that server would fail for the wrong reason and prove nothing.
  const prodDatabase = arg("production-database") ?? "neondb";
  if (!envFile || !gitRef) {
    console.error("usage: --env-file <pulled preview env> --git-ref <exact branch> [--production-direct-host <host>]");
    process.exit(2);
  }
  const env = parseEnvFile(readFileSync(envFile, "utf8"));
  const checks: Check[] = [];
  const add = (name: string, ok: boolean, detail: string) => checks.push({ name, ok, detail });

  // 1. MIG-D1 option B on the Vercel side (VERCEL set, so only DATABASE_URL_UNPOOLED is a migration URL)
  const sel = migrationUrl({ VERCEL: "1", VERCEL_ENV: "development", ...operatorPair(env) }) /* Vercel selection rules on the inspected pair */;
  const pair = operatorPair(env);
  add("both variables present", Boolean(pair.DATABASE_URL && pair.DATABASE_URL_UNPOOLED), `inspected: ${pair.pair} (runtime, migrations)`);
  add("pooled and direct URLs name the same database, role and endpoint", !sel.error, sel.error ?? "consistent");
  const target = sel.url ? parseTarget(sel.url) : null;
  add("direct URL parses strictly", Boolean(target), target ? "ok" : "malformed or ambiguous");
  if (!target || !sel.url) return finish(checks, null);
  add("migration URL is a direct (non-pooled) host", !target.pooledHost, target.pooledHost ? "pooled host" : "direct host");
  const u = new URL(sel.url);
  const host = u.hostname.toLowerCase();
  const port = Number(u.port || 5432);
  const database = decodeURIComponent(u.pathname.slice(1));
  const role = target.user;
  add("dedicated role (not the default owner role copied from the parent)", role !== "neondb_owner", `role=${role}`);
  if (prodHost) add("Preview endpoint differs from the production endpoint", endpointIdOf(host) !== endpointIdOf(prodHost), `preview=${endpointIdOf(host)} production=${endpointIdOf(prodHost)}`);

  // 2 + 3. Identity and data exposure (read-only transaction, aggregates only)
  // directHost and port are not secret; they let a reviewer recompute the fingerprint independently.
  const identity: Record<string, unknown> = { directHost: host, port, endpointId: endpointIdOf(host), database, role, fingerprint: target.fingerprint };
  const c = new Client({ connectionString: sel.url, connectionTimeoutMillis: 15_000, statement_timeout: 15_000 });
  try {
    await c.connect();
    await c.query("BEGIN READ ONLY");
    const v = await c.query<{ v: string; db: string; usr: string }>("SELECT current_setting('server_version') AS v, current_database() AS db, current_user AS usr");
    identity.serverVersion = v.rows[0].v;
    add("connected identity matches the URL", v.rows[0].db === database && v.rows[0].usr === role, `db=${v.rows[0].db} user=${v.rows[0].usr}`);
    for (const g of ["neon.timeline_id", "neon.tenant_id", "neon.branch_id", "neon.endpoint_id"]) {
      const r = await c.query<{ s: string | null }>("SELECT current_setting($1, true) AS s", [g]);
      if (r.rows[0].s) identity[g] = r.rows[0].s;
    }
    const attrs = await c.query<{ rolsuper: boolean; rolcreaterole: boolean; rolbypassrls: boolean }>(
      "SELECT rolsuper, rolcreaterole, rolbypassrls FROM pg_roles WHERE rolname = current_user");
    identity.roleAttributes = attrs.rows[0];
    const has = async (t: string) => (await c.query<{ ok: boolean }>("SELECT to_regclass($1) IS NOT NULL AS ok", [t])).rows[0].ok;
    const data: Record<string, unknown> = {};
    if (await has("public.users")) {
      const r = await c.query<{ n: string; newest: Date | null }>("SELECT count(*)::text AS n, max(created_at) AS newest FROM public.users");
      data.users = Number(r.rows[0].n); data.newestUser = r.rows[0].newest;
    }
    if (await has("public.workspaces")) {
      const r = await c.query<{ n: string }>("SELECT count(*)::text AS n FROM public.workspaces");
      data.workspaces = Number(r.rows[0].n);
    }
    if (await has("public.schema_migrations")) {
      const r = await c.query<{ n: string; last: string | null }>("SELECT count(*)::text AS n, max(name) AS last FROM public.schema_migrations");
      data.migrations = Number(r.rows[0].n); data.lastMigration = r.rows[0].last;
    }
    identity.dataSummary = data;
    const users = Number(data.users ?? 0), workspaces = Number(data.workspaces ?? 0);
    add("no customer data present (aggregate counts only)", users === 0 && workspaces === 0,
      users || workspaces ? `users=${users} workspaces=${workspaces}: data present; confirm it is not production-derived (branch lineage) before authorizing` : "empty");
    await c.query("ROLLBACK");
  } catch (e) {
    add("read-only identity session", false, (e as { code?: string }).code ?? "connection failed");
  } finally {
    await c.end().catch(() => {});
  }

  // 4. Credential isolation: the Preview credential must NOT log in to production.
  if (prodHost) {
    if (/-pooler/i.test(prodHost)) add("production host is the direct host", false, "pass the production DIRECT host");
    else {
      const p = new Client({ host: prodHost, port: 5432, database: prodDatabase, user: role, password: decodeURIComponent(u.password), ssl: { rejectUnauthorized: true }, connectionTimeoutMillis: 15_000 });
      // Only an authentication rejection proves isolation. A network or TLS error proves nothing (inconclusive = FAIL).
      let result: string;
      try { await p.connect(); result = "AUTHENTICATED"; } catch (e) { result = (e as { code?: string }).code ?? "error"; }
      finally { await p.end().catch(() => {}); }
      const rejected = result === "28P01" || result === "28000";
      add("Preview credential is rejected by production", rejected,
        result === "AUTHENTICATED" ? "the Preview credential LOGS IN to production: shared credential"
          : rejected ? `authentication rejected (${result}) on database ${prodDatabase}` : `inconclusive (${result}): no authentication answer from the production host`);
    }
  } else {
    add("credential isolation tested", false, "pass --production-direct-host to test it");
  }

  const entry = {
    label: `preview/${gitRef}`,
    fingerprint: fingerprintOf(host, port, database),
    endpoint: "direct",
    contexts: ["preview"],
    roles: [role],
    gitRefs: [gitRef],
  };
  return finish(checks, { identity, entry }, { gitRef, productionDirectHost: prodHost ?? null, productionDatabase: prodDatabase, variables: operatorPair(env).pair });
}

function finish(checks: Check[], result: { identity: Record<string, unknown>; entry: object } | null, run: Record<string, unknown> = {}) {
  const ok = checks.every((c) => c.ok);
  console.log(JSON.stringify({ tool: "preview-target-evidence", version: 2, generatedAt: new Date().toISOString(), run, verdict: ok ? "PASS" : "FAIL", checks, identity: result?.identity ?? null, proposedEntry: ok ? result?.entry : undefined }, null, 2));
  process.exit(ok ? 0 : 1);
}

if (process.argv[1]?.endsWith("preview-target-evidence.ts")) main();
