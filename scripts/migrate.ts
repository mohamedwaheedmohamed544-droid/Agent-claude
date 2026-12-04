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
import { checkMigrationAuthorization } from "./migration-guard";

async function main() {
  // Pre-connection check. A build "skip" (78) is not a permission to run, so only 0 proceeds.
  if (checkMigrationAuthorization("direct").code !== 0) throw new Error("migration not authorized for this context and target (see the guard line above)");
  const url = process.env.DATABASE_URL;
  if (!url) throw new Error("DATABASE_URL is not set");
  const client = new Client({ connectionString: url });
  await client.connect();
  try {
    await client.query("SELECT pg_advisory_lock(7262871)");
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

/** db/migrations. Tests may use another directory only in a local or CI test context (DP3 failure fixtures). */
function migrationsDir(): string {
  const o = process.env.NEXUS_MIGRATIONS_DIR;
  if (o && process.env.NODE_ENV === "test" && !process.env.VERCEL && (process.env.MIGRATION_CONTEXT === "local" || process.env.MIGRATION_CONTEXT === "ci")) return o;
  return path.join(process.cwd(), "db", "migrations");
}

main().catch((e) => {
  console.error("[migrate] ERROR:", e.message);
  process.exit(1);
});
