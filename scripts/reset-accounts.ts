/**
 * Deletes ALL user accounts and ALL workspace data (conversations, tasks, files, agents, onboarding,
 * integrations, audit history). Keeps the schema, migrations and built-in catalogue (system agents,
 * skills, templates). The admin panel (its own sign-in, docs/ADMIN_PANEL.md) is not affected.
 *
 *   Dry run (counts only):   DATABASE_URL=... npx tsx scripts/reset-accounts.ts
 *   Delete everything:       DATABASE_URL=... npx tsx scripts/reset-accounts.ts --confirm "DELETE ALL ACCOUNTS"
 *
 * Irreversible except through a database backup / Neon point-in-time restore.
 * Runs in one transaction: either everything is deleted or nothing is.
 *
 * Phase 2F Final Completion Gate (Task 3): merely rejecting known Production fingerprints (the Phase 2F
 * remediation check this replaces) is insufficient — it treats every non-Production target as safe, including
 * an unknown database, a shared Preview target, or a hosted Development target reached by credential leakage or
 * misconfiguration. This now reuses the SAME positive-allowlist mechanism scripts/migrate.ts already uses
 * (migration-guard's evaluateGuard: explicit MIGRATION_CONTEXT=local|ci, explicit MIGRATE_ALLOW_NON_PRODUCTION=1
 * opt-in, and an entry in config/migration-targets.json's `isolated` list approved for that exact context and
 * role) rather than a second, competing check — the same config file and the same decision table authorize both
 * migrations and this script. A second pass then verifies, on the live connection itself (endpoint-bound
 * identity signals: current_database/current_user/session_user, empirically confirmed stable across PgBouncer
 * backend-session rotation in Phase 2F's Task 2 experiment — see docs/DEPLOYMENT_MIGRATIONS.md), that the
 * database actually connected to is the one the guard authorized, and that the role is not a superuser.
 * Production is always refused by the guard; running against it requires that it NOT be this script at all
 * (a reviewed, audited, operator-run procedure instead).
 */
import { Client } from "pg";
import { checkMigrationAuthorization, fingerprintOf, parseTarget } from "./migration-guard";

const PHRASE = "DELETE ALL ACCOUNTS";

function assertAuthorizedTarget(): void {
  // "destructive" — deliberately its own operation, never inherited from the migration role's "migrate"
  // authorization (Phase 3B.1 Task 2). A role that may run migrations is not thereby authorized to run this.
  const decision = checkMigrationAuthorization("direct", process.env, "destructive");
  if (decision.code !== 0) {
    throw new Error(
      `refusing: target is not an explicitly authorized isolated database for destructive operations (${decision.rule}: ${decision.reason})` +
        ` — scripts/reset-accounts.ts requires MIGRATION_CONTEXT=local|ci, MIGRATE_ALLOW_NON_PRODUCTION=1, and an` +
        ` approved entry in config/migration-targets.json's isolated list with this role in destructiveRoles for this exact context`
    );
  }
}

/** Must run on the connection that performs the deletes. Refuses unless the live identity matches the authorized target. */
async function assertLiveIdentityMatches(c: Client, url: string): Promise<void> {
  const target = parseTarget(url);
  if (!target) throw new Error("refusing: DATABASE_URL is malformed or ambiguous");
  const u = new URL(url);
  const { rows: [id] } = await c.query<{ db: string; cu: string; su: string; superuser: boolean }>(
    `SELECT current_database() AS db, current_user AS cu, session_user AS su,
            (SELECT rolsuper FROM pg_roles WHERE rolname = current_user) AS superuser`
  );
  const liveFingerprint = fingerprintOf(u.hostname, Number(u.port || 5432), id.db);
  if (liveFingerprint !== target.fingerprint) throw new Error("refusing: live database identity does not match the authorized target");
  if (id.cu !== target.user || id.su !== target.user) throw new Error("refusing: live role does not match the authorized target");
  if (id.superuser !== false) throw new Error("refusing: the connected role must not be a superuser");
}

async function main() {
  const url = process.env.DATABASE_URL;
  if (!url) throw new Error("DATABASE_URL is not set");
  assertAuthorizedTarget();
  const u = new URL(url);
  const target = `${u.hostname}${u.pathname}`; // never print credentials
  const i = process.argv.indexOf("--confirm");
  const confirmed = i > 0 && process.argv[i + 1] === PHRASE;

  const c = new Client({ connectionString: url, ssl: /localhost|127\.0\.0\.1/.test(u.hostname) ? undefined : { rejectUnauthorized: true } });
  await c.connect();
  try {
    await assertLiveIdentityMatches(c, url);
    const count = async (sql: string) => Number((await c.query<{ n: string }>(sql)).rows[0].n);
    const before = {
      users: await count("SELECT count(*) AS n FROM users"),
      workspaces: await count("SELECT count(*) AS n FROM workspaces"),
      sessions: await count("SELECT count(*) AS n FROM sessions"),
      tasks: await count("SELECT count(*) AS n FROM tasks"),
      files: await count("SELECT count(*) AS n FROM knowledge_files"),
      workspaceAgents: await count("SELECT count(*) AS n FROM agents WHERE workspace_id IS NOT NULL"),
    };
    console.log(`Database: ${target}`);
    console.log("Will delete:", before);
    if (!confirmed) {
      console.log(`\nDry run only. To delete, re-run with: --confirm "${PHRASE}"`);
      return;
    }
    await c.query("BEGIN");
    // Workspaces first (users.owner_id has no cascade); this cascades to every workspace-scoped table.
    await c.query("UPDATE users SET last_workspace_id = NULL");
    await c.query("DELETE FROM workspaces");
    await c.query("DELETE FROM users"); // cascades sessions, memberships, oauth states
    // Account-related rows not tied to a workspace.
    await c.query("DELETE FROM audit_logs");
    await c.query("DELETE FROM usage_records");
    await c.query("DELETE FROM api_request_logs");
    await c.query("DELETE FROM rate_limits");
    await c.query("COMMIT");
    console.log("\nDone. Remaining:", {
      users: await count("SELECT count(*) AS n FROM users"),
      workspaces: await count("SELECT count(*) AS n FROM workspaces"),
      builtinAgents: await count("SELECT count(*) AS n FROM agents WHERE workspace_id IS NULL"),
      builtinSkills: await count("SELECT count(*) AS n FROM skills WHERE workspace_id IS NULL"),
    });
  } catch (e) {
    await c.query("ROLLBACK").catch(() => {});
    throw e;
  } finally {
    await c.end();
  }
}

main().catch((e) => { console.error("Failed — nothing was deleted:", e instanceof Error ? e.message : e); process.exit(1); });
