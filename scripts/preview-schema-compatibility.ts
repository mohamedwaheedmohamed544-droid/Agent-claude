/**
 * Phase 2D — shared Preview schema-compatibility gate.
 *
 * Checksums and advisory locking (scripts/migrate.ts) make migration application safe for ONE deployment at a
 * time. They do not make a SHARED Preview database safe for several, differently-versioned application builds
 * accessing it at once: an older build can be serving traffic (or a smoke test) against a schema a newer PR's
 * build already changed, and a newer build can start before its own migration has actually run.
 *
 * This module answers one question, read-only, before a shared Preview deployment is allowed to serve traffic:
 * "is the schema this build was written against still what is actually live?" It is deliberately conservative —
 * any mismatch blocks, it never auto-resolves one.
 *
 * Not handled here (see docs/DEPLOYMENT_MIGRATIONS.md §Phase 2D for the full design and what remains a documented,
 * not an enforced, constraint):
 *  - Cross-PR *write* interference between two already-running, schema-compatible builds. That is an application-
 *    level backward/forward-compatibility discipline (expand/contract migrations), not something this read-only
 *    gate can detect or prevent.
 *  - Load testing and destructive E2E against the shared target: prevented separately, by the existing role-based
 *    restriction (db-reset-guard.ts requires the dedicated nexus_test_runner role and a database on the isolated
 *    allow-list; the shared Preview target is neither, so the existing guard already refuses it by construction).
 *  - No hosted shared-Preview database exists yet (no hosted provisioning was authorized this phase), so this is
 *    exercised in this phase only against local fixtures, never against a live target.
 */
import { readdirSync, readFileSync } from "node:fs";
import { createHash } from "node:crypto";
import path from "node:path";
import type { Client } from "pg";
import { fingerprintOf, parseTarget, type TargetConfig } from "./migration-guard";

/**
 * Phase 2F wiring: wherever a config/migration-targets.json isolated-target entry carries `shared: true`, this is
 * exercised in the actual migration runner (scripts/migrate.ts), not left unwired pending hosted provisioning. The
 * field is additive — validateConfig() in migration-guard.ts does not reject unknown properties on an entry, so
 * the ported, preserved guard file needed no change to carry it; this module owns interpreting it.
 */
export interface SharedTargetConfig { shared?: boolean }

/** Finds the matching isolated-target entry for `url` (if any) and reports whether it is marked `shared: true`. */
export function isSharedTarget(url: string, config: TargetConfig | null): boolean {
  if (!config) return false;
  const target = parseTarget(url);
  if (!target) return false;
  let u: URL;
  try { u = new URL(url); } catch { return false; }
  const fp = fingerprintOf(u.hostname, Number(u.port || 5432), decodeURIComponent(u.pathname.slice(1)));
  const entry = config.isolated.find((i) => i.fingerprint === fp);
  return Boolean(entry && (entry as IsolatedTargetWithShared).shared);
}
type IsolatedTargetWithShared = TargetConfig["isolated"][number] & SharedTargetConfig;

/**
 * Runs the compatibility gate against an already-connected, already-authorized client, inside the caller's existing
 * advisory-lock section (Phase 2F §6 "compatibility checks performed within the appropriate locking boundary" /
 * "protection against concurrent migration races" — reusing scripts/migrate.ts's existing lock rather than adding a
 * second one). Read-only: SELECTs from schema_migrations only. Throws on any block; never applies anything itself.
 */
export async function assertSharedPreviewCompatible(client: Pick<Client, "query">, migrationsDir: string): Promise<CompatibilityResult> {
  const expected = readExpectedMigrations(migrationsDir);
  const { rows } = await client.query<{ name: string; checksum: string }>("SELECT name, checksum FROM schema_migrations");
  const result = checkSchemaCompatibility(expected, rows);
  if (!result.compatible) throw new Error(`shared Preview schema compatibility gate blocked this deployment: ${result.detail}`);
  return result;
}

export interface MigrationRecord { name: string; checksum: string }

export type CompatibilityCode =
  | "compatible"            // live schema is a subset of (or equal to) what this build expects; safe to proceed
  | "live_ahead_unknown"    // live schema has a migration this build's migrations dir does not contain at all
  | "checksum_drift"        // live schema has a migration this build also has, but the content differs
  | "live_ahead_pending";   // live schema is ahead by migrations this build DOES recognize, but hasn't applied yet

export interface CompatibilityResult {
  code: CompatibilityCode;
  compatible: boolean;
  /** Present only for a block: what to tell an operator, with no SQL or connection info echoed back. */
  detail?: string;
  /** Migrations this build still needs to apply (compatible-but-behind case). Empty when fully caught up. */
  pendingForThisBuild: string[];
}

/**
 * Pure comparison: this build's own migrations directory (`expected`, in the same name/checksum shape
 * scripts/migrate.ts already computes) against what the shared target's `schema_migrations` table currently
 * reports (`live`). No I/O — callers do the (read-only) query and pass rows in.
 */
export function checkSchemaCompatibility(expected: MigrationRecord[], live: MigrationRecord[]): CompatibilityResult {
  const expectedByName = new Map(expected.map((m) => [m.name, m.checksum]));
  const liveByName = new Map(live.map((m) => [m.name, m.checksum]));

  for (const row of live) {
    const expectedChecksum = expectedByName.get(row.name);
    if (expectedChecksum === undefined) {
      return {
        code: "live_ahead_unknown",
        compatible: false,
        detail: `the shared target has applied a migration (${row.name}) this build's migrations directory does not contain — this build predates that schema change and must not serve traffic or apply further migrations against this target`,
        pendingForThisBuild: [],
      };
    }
    if (expectedChecksum !== row.checksum) {
      return {
        code: "checksum_drift",
        compatible: false,
        detail: `the shared target's applied migration ${row.name} has a different checksum than this build's copy of the same file — the migration's content diverged after being applied; this must be resolved as a migration conflict, not silently re-applied`,
        pendingForThisBuild: [],
      };
    }
  }

  const pendingForThisBuild = expected.filter((m) => !liveByName.has(m.name)).map((m) => m.name);
  return {
    code: pendingForThisBuild.length > 0 ? "live_ahead_pending" : "compatible",
    compatible: true,
    pendingForThisBuild,
  };
}

/** Same hashing scripts/migrate.ts uses, so the two can never disagree about what a migration's checksum is. */
export function readExpectedMigrations(dir: string): MigrationRecord[] {
  return readdirSync(dir)
    .filter((f) => f.endsWith(".sql"))
    .sort()
    .map((name) => ({ name, checksum: createHash("sha256").update(readFileSync(path.join(dir, name), "utf8")).digest("hex") }));
}
