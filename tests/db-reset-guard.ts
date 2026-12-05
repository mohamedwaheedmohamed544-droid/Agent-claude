/**
 * Guard for every destructive reset of a test database (PR-0.0b).
 *
 * The unit (tests/global-setup.ts), scale (same setup) and E2E (e2e/prepare-db.ts) suites drop and recreate the
 * `public` schema before migrating. That is only safe against a disposable LOCAL database. This module refuses
 * unless every check passes, and it checks twice:
 *
 *   1. Before connecting (`checkResetTarget`, pure):
 *      - explicit opt-in: NEXUS_ALLOW_TEST_DB_RESET=1;
 *      - no hosted-platform indicators (VERCEL, VERCEL_ENV, ...);
 *      - no libpq environment overrides (PGHOST, PGOPTIONS, PGSERVICE, ...), which could redirect the connection;
 *      - postgres:// or postgresql:// URL, loopback host only, the allowed port (5432 unless NEXUS_TEST_DB_PORT);
 *      - the database is one of the allowlisted disposable names for this suite;
 *      - the user is exactly `nexus_test_runner`;
 *      - no query parameters, no fragment.
 *   2. On the same connection, inside the same transaction as the DROP (`assertDisposableConnection`):
 *      - current_database() is the expected name; current_user and session_user are `nexus_test_runner`;
 *      - the role is not a superuser;
 *      - the server address is loopback (or a Unix socket);
 *      - nexus_disposable.marker exists, it and its schema are owned by a superuser, and it names this database.
 *        The marker is created by the local superuser (scripts/test-db/provision-local.sh); the runner can only read
 *        it. The ownership check matters: the runner owns its databases and could otherwise forge a marker.
 *      - nexus_provision.provenance (superuser-owned, written only when the script CREATED this database) says
 *        "disposable" for this database. Ownership or existence alone is never evidence.
 *
 * A name containing "test" is NOT evidence of anything; that was the previous rule and it is gone.
 */
import { closeSync, openSync, readFileSync, unlinkSync, writeSync } from "node:fs";
import path from "node:path";
import { execFileSync } from "node:child_process";
import { Client } from "pg";

export const TEST_DB_ROLE = "nexus_test_runner";
export const UNIT_TEST_DATABASES = ["nexus_test"] as const;
export const SCALE_TEST_DATABASES = ["nexus_scale_test"] as const;
export const E2E_TEST_DATABASES = ["nexus_e2e"] as const;
export const SIGNUP_RACE_TEST_DATABASES = ["nexus_signup_race_test"] as const;
export const OPT_IN_VAR = "NEXUS_ALLOW_TEST_DB_RESET";

const LOOPBACK_HOSTS = new Set(["127.0.0.1", "localhost", "[::1]", "::1"]);
/** libpq variables that can change where or how a connection goes, even when a URL is given. */
export const DANGEROUS_PG_ENV = [
  "PGHOST", "PGHOSTADDR", "PGPORT", "PGDATABASE", "PGUSER", "PGPASSFILE", "PGSERVICE", "PGSERVICEFILE",
  "PGOPTIONS", "PGSSLMODE", "PGTARGETSESSIONATTRS",
] as const;
/** Signals that we are running inside a hosted build or runtime, where a reset must never happen. */
export const HOSTED_ENV = ["VERCEL", "VERCEL_ENV", "VERCEL_URL", "NOW_REGION", "AWS_LAMBDA_FUNCTION_NAME", "NETLIFY"] as const;

export type ResetTarget = { host: string; port: number; database: string; user: string; password?: string; url: string };
export type ResetCheck = { ok: true; target: ResetTarget } | { ok: false; reason: string };

type Env = Record<string, string | undefined>;

export function checkResetTarget(rawUrl: string | undefined, env: Env, allowedDatabases: readonly string[]): ResetCheck {
  const no = (reason: string): ResetCheck => ({ ok: false, reason });
  if (env[OPT_IN_VAR] !== "1") return no(`${OPT_IN_VAR}=1 is required to reset a test database`);
  for (const k of HOSTED_ENV) if (env[k]) return no(`hosted environment detected (${k} is set)`);
  for (const k of DANGEROUS_PG_ENV) if (env[k]) return no(`libpq override ${k} is set; unset it`);
  if (!rawUrl) return no("no database URL given");
  let u: URL;
  try { u = new URL(rawUrl); } catch { return no("the database URL does not parse"); }
  if (u.protocol !== "postgres:" && u.protocol !== "postgresql:") return no("not a postgres:// URL");
  if (!LOOPBACK_HOSTS.has(u.hostname)) return no("host is not a loopback address");
  const allowedPort = env.NEXUS_TEST_DB_PORT ?? "5432";
  if (!/^\d+$/.test(allowedPort)) return no("NEXUS_TEST_DB_PORT is not a number");
  const port = u.port || "5432";
  if (port !== allowedPort) return no(`port ${port} is not the allowed test port`);
  if (u.search || u.hash) return no("query parameters and fragments are not allowed");
  const database = decodeURIComponent(u.pathname.replace(/^\//, ""));
  if (!allowedDatabases.includes(database)) return no(`database is not one of: ${allowedDatabases.join(", ")}`);
  const user = decodeURIComponent(u.username);
  if (user !== TEST_DB_ROLE) return no(`user must be ${TEST_DB_ROLE}`);
  const host = u.hostname === "[::1]" ? "::1" : u.hostname;
  return { ok: true, target: { host, port: Number(port), database, user, password: u.password ? decodeURIComponent(u.password) : undefined, url: rawUrl } };
}

type Queryable = { query: (sql: string) => Promise<{ rows: Record<string, unknown>[] }> };

/** Must run inside the transaction that performs the destructive statement. Throws on any mismatch. */
export async function assertDisposableConnection(c: Queryable, expectedDatabase: string): Promise<void> {
  const { rows: [id] } = await c.query(
    `SELECT current_database() AS db, current_user AS cu, session_user AS su,
            (SELECT rolsuper FROM pg_roles WHERE rolname = current_user) AS superuser,
            COALESCE(host(inet_server_addr()), 'socket') AS addr,
            to_regclass('nexus_disposable.marker') IS NOT NULL AS has_marker`);
  if (id.db !== expectedDatabase) throw new Error("Refusing reset: connected to an unexpected database");
  if (id.cu !== TEST_DB_ROLE || id.su !== TEST_DB_ROLE) throw new Error(`Refusing reset: not connected as ${TEST_DB_ROLE}`);
  if (id.superuser !== false) throw new Error("Refusing reset: the test role must not be a superuser");
  if (!["127.0.0.1", "::1", "socket"].includes(String(id.addr))) throw new Error("Refusing reset: server address is not loopback");
  if (id.has_marker !== true) throw new Error("Refusing reset: nexus_disposable.marker is missing (run scripts/test-db/provision-local.sh)");
  // The database owner (the runner) can create its own nexus_disposable.marker. Only a marker owned by a superuser,
  // in a schema owned by a superuser, counts: the runner is not a superuser and cannot create objects as one.
  const { rows: [own] } = await c.query(
    `SELECT (SELECT rolsuper FROM pg_roles WHERE oid = cl.relowner) AS table_su,
            (SELECT rolsuper FROM pg_roles WHERE oid = ns.nspowner)  AS schema_su
       FROM pg_class cl JOIN pg_namespace ns ON ns.oid = cl.relnamespace
      WHERE cl.oid = 'nexus_disposable.marker'::regclass`);
  if (own?.table_su !== true || own?.schema_su !== true) throw new Error("Refusing reset: the disposable marker is not owned by a superuser");
  const { rows } = await c.query("SELECT database_name FROM nexus_disposable.marker");
  if (rows.length !== 1 || rows[0].database_name !== expectedDatabase) throw new Error("Refusing reset: the disposable marker does not name this database");
  // Positive evidence of provisioning (review QA-15): superuser-owned provenance written when the script CREATED this
  // database, with kind 'disposable'. A database that merely exists, or is merely owned by the runner, has none.
  const { rows: [prov] } = await c.query(
    `SELECT to_regclass('nexus_provision.provenance') IS NOT NULL AS present,
            COALESCE((SELECT (SELECT rolsuper FROM pg_roles WHERE oid = cl.relowner) AND (SELECT rolsuper FROM pg_roles WHERE oid = ns.nspowner)
                        FROM pg_class cl JOIN pg_namespace ns ON ns.oid = cl.relnamespace
                       WHERE cl.oid = to_regclass('nexus_provision.provenance')), false) AS owned`);
  if (prov.present !== true || prov.owned !== true) throw new Error("Refusing reset: no provenance from scripts/test-db/provision-local.sh (recreate the test databases with it)");
  const { rows: kinds } = await c.query("SELECT database_name, kind FROM nexus_provision.provenance");
  if (kinds.length !== 1 || kinds[0].database_name !== expectedDatabase || kinds[0].kind !== "disposable") throw new Error("Refusing reset: this database was not provisioned as disposable");
}

/** Environment for child processes after a reset: the validated URL, with every libpq override removed. */
export function sanitizedChildEnv(env: Env, url: string): NodeJS.ProcessEnv {
  const out: Env = { ...env, DATABASE_URL: url };
  for (const k of DANGEROUS_PG_ENV) delete out[k];
  // The migration runner's own guard (PR-0.11) requires an explicit non-production context and opt-in; the target must
  // also be one of the approved local databases in config/migration-targets.json.
  out.MIGRATION_CONTEXT = env.CI ? "ci" : "local";
  out.MIGRATE_ALLOW_NON_PRODUCTION = "1";
  return out as NodeJS.ProcessEnv;
}

/**
 * One test run per disposable database at a time. Two runs resetting and migrating the same database corrupt each
 * other's results (seen after a container restart left an earlier run alive). The lock is a file per database name
 * holding the owner's pid; a lock whose process no longer exists is stale and is taken over. Released at exit.
 */
export function acquireRunLock(database: string, dir = process.env.NEXUS_TEST_LOCK_DIR ?? "/tmp"): () => void {
  if (!/^[a-z0-9_]+$/.test(database)) throw new Error("invalid database name for the run lock");
  const file = path.join(dir, `nexus-test-run-${database}.lock`);
  const alive = (pid: number) => { try { process.kill(pid, 0); return true; } catch (e) { return (e as { code?: string }).code === "EPERM"; } };
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      const fd = openSync(file, "wx");
      writeSync(fd, String(process.pid));
      closeSync(fd);
      const release = () => { try { if (readFileSync(file, "utf8").trim() === String(process.pid)) unlinkSync(file); } catch { /* already gone */ } };
      process.once("exit", release);
      return release;
    } catch (e) {
      if ((e as { code?: string }).code !== "EEXIST") throw e;
      const owner = Number(readFileSync(file, "utf8").trim());
      if (Number.isInteger(owner) && owner > 0 && owner !== process.pid && alive(owner)) {
        throw new Error(`Refusing to reset ${database}: another test run (pid ${owner}) is using it. Wait for it or stop it.`);
      }
      unlinkSync(file); // stale: its process is gone
    }
  }
  throw new Error(`could not acquire the run lock for ${database}`);
}

/** Reset the `public` schema of a validated disposable database, then apply migrations to it. */
export async function resetAndMigrate(rawUrl: string | undefined, allowedDatabases: readonly string[], env: Env = process.env): Promise<void> {
  const check = checkResetTarget(rawUrl, env, allowedDatabases);
  if (!check.ok) throw new Error(`Refusing to reset the test database: ${check.reason}`);
  const t = check.target;
  // Connect with explicit fields, never the raw string, so nothing in the URL beyond what was validated is used.
  const c = new Client({ host: t.host, port: t.port, database: t.database, user: t.user, password: t.password, ssl: false });
  await c.connect();
  try {
    await c.query("BEGIN");
    await assertDisposableConnection(c, t.database);
    await c.query("DROP SCHEMA public CASCADE");
    await c.query("CREATE SCHEMA public");
    await c.query("COMMIT");
  } catch (e) {
    await c.query("ROLLBACK").catch(() => {});
    throw e;
  } finally {
    await c.end();
  }
  execFileSync("npx", ["tsx", "scripts/migrate.ts"], { env: sanitizedChildEnv(env, t.url), stdio: "inherit" });
}
