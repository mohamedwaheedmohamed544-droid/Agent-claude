/**
 * Read-only check of a database's migration state against db/migrations (for the target-bound initialization of the
 * development database, docs/personalization/MIGRATION_INIT_PROCEDURE.md). One READ ONLY transaction; reads only
 * schema_migrations and the catalog; never prints a URL or password.
 *
 *   npx tsx scripts/test-db/verify-migration-state.ts --env-file /tmp/dev.env --expect empty      # before
 *   npx tsx scripts/test-db/verify-migration-state.ts --env-file /tmp/dev.env --expect complete   # after
 * Optional pins (refuse before connecting): --expect-fingerprint <sha256>, --expect-count 46,
 * --expect-last 044_shadow_pricing.sql.
 */
import { createHash } from "node:crypto";
import { readFileSync, readdirSync } from "node:fs";
import path from "node:path";
import { Client } from "pg";
import { operatorPair } from "../../src/lib/db-env";
import { migrationUrl, parseTarget } from "../migration-guard";
import { parseEnvFile } from "./preview-target-evidence";

export interface RepoMigration { name: string; checksum: string }
export function repoMigrations(dir = path.join(process.cwd(), "db", "migrations")): RepoMigration[] {
  return readdirSync(dir).filter((f) => f.endsWith(".sql")).sort()
    .map((name) => ({ name, checksum: createHash("sha256").update(readFileSync(path.join(dir, name), "utf8")).digest("hex") }));
}

/** Compares applied rows with the repository: complete = same names, same order, same checksums. */
export function compareState(repo: RepoMigration[], applied: RepoMigration[]) {
  const byName = new Map(applied.map((a) => [a.name, a.checksum]));
  const missing = repo.filter((r) => !byName.has(r.name)).map((r) => r.name);
  const extra = applied.filter((a) => !repo.some((r) => r.name === a.name)).map((a) => a.name);
  const mismatched = repo.filter((r) => byName.has(r.name) && byName.get(r.name) !== r.checksum).map((r) => r.name);
  return { repoCount: repo.length, appliedCount: applied.length, last: applied.map((a) => a.name).sort().at(-1) ?? null, missing, extra, mismatched, complete: !missing.length && !extra.length && !mismatched.length };
}

async function main() {
  const arg = (n: string) => { const i = process.argv.indexOf(`--${n}`); return i > 0 ? process.argv[i + 1] : undefined; };
  const envFile = arg("env-file"), expect = arg("expect");
  if (!envFile || (expect !== "empty" && expect !== "complete")) { console.error("usage: --env-file <pulled env> --expect empty|complete"); process.exit(2); }
  const env = parseEnvFile(readFileSync(envFile, "utf8"));
  const sel = migrationUrl({ VERCEL: "1", VERCEL_ENV: "development", ...operatorPair(env) }) /* Vercel selection rules on the inspected pair */;
  if (sel.error || !sel.url) { console.error(sel.error ?? "DATABASE_URL_UNPOOLED missing"); process.exit(2); }
  const repo = repoMigrations();
  const pinFp = arg("expect-fingerprint"), pinCount = arg("expect-count"), pinLast = arg("expect-last");
  const fp = parseTarget(sel.url)?.fingerprint;
  if (pinFp && fp !== pinFp) { console.error("the target is not the pinned fingerprint; nothing was read"); process.exit(1); }
  if (pinCount && String(repo.length) !== pinCount) { console.error(`the repository has ${repo.length} migrations, not ${pinCount}`); process.exit(1); }
  if (pinLast && repo.at(-1)?.name !== pinLast) { console.error(`the last repository migration is ${repo.at(-1)?.name}, not ${pinLast}`); process.exit(1); }
  const c = new Client({ connectionString: sel.url, connectionTimeoutMillis: 15_000, statement_timeout: 15_000 });
  await c.connect();
  try {
    await c.query("BEGIN READ ONLY");
    const id = (await c.query<{ db: string; usr: string; v: string }>("SELECT current_database() AS db, current_user AS usr, current_setting('server_version') AS v")).rows[0];
    const tables = Number((await c.query<{ n: string }>("SELECT count(*)::text AS n FROM pg_tables WHERE schemaname='public'")).rows[0].n);
    const hasTable = (await c.query<{ ok: boolean }>("SELECT to_regclass('public.schema_migrations') IS NOT NULL AS ok")).rows[0].ok;
    const applied = hasTable ? (await c.query<RepoMigration>("SELECT name, checksum FROM schema_migrations ORDER BY name")).rows : [];
    await c.query("ROLLBACK");
    const state = compareState(repo, applied);
    const ok = expect === "empty" ? tables === 0 && !applied.length : state.complete;
    console.log(JSON.stringify({ check: "migration-state", expect, ok, targetFingerprint: fp, database: id.db, role: id.usr, serverVersion: id.v, publicTables: tables, ...state }, null, 2));
    process.exit(ok ? 0 : 1);
  } finally {
    await c.end().catch(() => {});
  }
}

if (process.argv[1]?.endsWith("verify-migration-state.ts")) main();
