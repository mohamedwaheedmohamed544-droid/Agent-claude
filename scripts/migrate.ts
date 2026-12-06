/**
 * Applies SQL migrations in db/migrations in lexical order.
 * - Each migration runs in its own transaction.
 * - A Postgres advisory lock prevents concurrent runners (e.g. parallel deploys).
 * - Applied migrations are recorded with a checksum; a changed, already-applied file aborts the run.
 * - The shared migration authorization guard (scripts/migration-guard.ts, COP V7.5 §6.5, PR-0.11) runs first, before any
 *   connection, for every invocation (npm run db:migrate, direct tsx, and the build orchestrator). Anything but "run"
 *   exits 1 without connecting.
 * Never prints the connection string.
 */
import { readdirSync, readFileSync } from "node:fs";
import { createHash } from "node:crypto";
import path from "node:path";
import { Client } from "pg";
import { checkMigrationAuthorization, migrationUrl, parseTarget } from "./migration-guard";

async function main() {
  // Pre-connection check. A build "skip" (78) is not a permission to run, so only 0 proceeds.
  if (checkMigrationAuthorization("direct").code !== 0) throw new Error("migration not authorized for this context and target (see the guard line above)");
  // Exactly the connection the guard validated (MIG-D1 option B: DATABASE_URL_UNPOOLED on Vercel).
  const url = migrationUrl(process.env).url;
  if (!url) throw new Error("no migration URL is set");
  // Optional pins for target-bound runs (docs/personalization/MIGRATION_INIT_PROCEDURE.md). They can only refuse.
  const pinError = checkPins(process.env, url, migrationsDir());
  if (pinError) throw new Error(pinError);
  const client = new Client({ connectionString: url });
  await client.connect();
  try {
    // Bounded wait for the runner lock (fail closed). A runner that never gets the lock reports it instead of hanging:
    // that is another runner, or a lock leaked on a pooled server session by a run through a transaction pooler.
    const waitMs = Math.max(1_000, Number(process.env.MIGRATE_LOCK_WAIT_MS ?? 120_000));
    await client.query(`SET lock_timeout = '${Math.floor(waitMs)}ms'`);
    try {
      await client.query("SELECT pg_advisory_lock(7262871)");
    } catch (e) {
      if ((e as { code?: string }).code === "55P03") throw new Error(`the migration lock was not acquired within ${Math.round(waitMs / 1000)} s (another runner, or a lock held by a pooled session); nothing was applied`);
      throw e;
    }
    await client.query("RESET lock_timeout");
    // Defense in depth for the direct-endpoint requirement (the guard refuses pooled identities): the lock and every
    // migration must run on ONE server session. A changed backend pid, or the lock not held by this session, means a
    // transaction pooler is in the path; stop before applying anything further. Not a proof: a pooler can keep handing
    // back the same session, which is why the guard's endpoint check is the primary control.
    const { rows: [{ pid }] } = await client.query<{ pid: number }>("SELECT pg_backend_pid() AS pid");
    const assertSameSession = async () => {
      const { rows: [r] } = await client.query<{ pid: number; held: boolean }>(
        "SELECT pg_backend_pid() AS pid, EXISTS (SELECT 1 FROM pg_locks WHERE locktype='advisory' AND granted AND objid=7262871 AND pid=pg_backend_pid()) AS held");
      if (r.pid !== pid || !r.held) throw new Error("the migration session is not stable (a connection pooler is in the path); use the verified direct endpoint");
    };
    await assertSameSession();
    await client.query(`CREATE TABLE IF NOT EXISTS schema_migrations (
      name text PRIMARY KEY, checksum text NOT NULL, applied_at timestamptz NOT NULL DEFAULT now())`);
    const dir = migrationsDir();
    const files = readdirSync(dir).filter((f) => f.endsWith(".sql")).sort();
    const { rows } = await client.query<{ name: string; checksum: string }>("SELECT name, checksum FROM schema_migrations");
    const applied = new Map(rows.map((r) => [r.name, r.checksum]));
    let count = 0;
    for (const file of files) {
      const sql = readFileSync(path.join(dir, file), "utf8");
      const checksum = createHash("sha256").update(sql).digest("hex");
      if (applied.has(file)) {
        if (applied.get(file) !== checksum) throw new Error(`Migration ${file} was modified after being applied`);
        continue;
      }
      await assertSameSession();
      console.log(`[migrate] applying ${file}`);
      await client.query("BEGIN");
      try {
        await client.query(sql);
        await client.query("INSERT INTO schema_migrations(name, checksum) VALUES ($1,$2)", [file, checksum]);
        await client.query("COMMIT");
        count++;
      } catch (e) {
        await client.query("ROLLBACK");
        throw new Error(`Migration ${file} failed: ${(e as Error).message}`);
      }
    }
    console.log(`[migrate] done — ${count} applied, ${files.length - count} already up to date`);
  } finally {
    await client.query("SELECT pg_advisory_unlock(7262871)").catch(() => {});
    await client.end();
  }
}

/**
 * Pins for a target-bound run, checked before any connection; each can only add a refusal:
 *  MIGRATE_EXPECT_FINGERPRINT  the exact target fingerprint (sha256 of host:port/database) the owner authorized
 *  MIGRATE_EXPECT_COUNT        the exact number of migration files in the repository
 *  MIGRATE_EXPECT_LAST         the exact name of the last migration file
 */
export function checkPins(env: Record<string, string | undefined>, url: string, dir: string): string | null {
  const fp = env.MIGRATE_EXPECT_FINGERPRINT?.trim();
  if (fp) {
    const t = parseTarget(url);
    if (!t || t.fingerprint !== fp) return "the migration target is not the pinned, authorized target (MIGRATE_EXPECT_FINGERPRINT); nothing was applied";
  }
  const count = env.MIGRATE_EXPECT_COUNT?.trim();
  const last = env.MIGRATE_EXPECT_LAST?.trim();
  if (count || last) {
    const files = readdirSync(dir).filter((f) => f.endsWith(".sql")).sort();
    if (count && String(files.length) !== count) return `the repository has ${files.length} migrations, not the pinned ${count}; nothing was applied`;
    if (last && files[files.length - 1] !== last) return `the last repository migration is ${files[files.length - 1]}, not the pinned ${last}; nothing was applied`;
  }
  return null;
}

/** db/migrations. Tests may use another directory only in a local or CI test context (DP3 failure fixtures). */
function migrationsDir(): string {
  const o = process.env.NEXUS_MIGRATIONS_DIR;
  if (o && process.env.NODE_ENV === "test" && !process.env.VERCEL && (process.env.MIGRATION_CONTEXT === "local" || process.env.MIGRATION_CONTEXT === "ci")) return o;
  return path.join(process.cwd(), "db", "migrations");
}

if (process.argv[1]?.endsWith("migrate.ts")) {
  main().catch((e) => {
    console.error("[migrate] ERROR:", e.message);
    process.exit(1);
  });
}
