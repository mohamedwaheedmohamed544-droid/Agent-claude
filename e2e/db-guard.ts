/**
 * Shared guarded connection for e2e/admin-helpers.ts and e2e/responsive.spec.ts (Phase 2F Final Completion
 * Gate, Task 3). Both files ran arbitrary DML (DELETE, and implicitly any future query) against
 * `E2E_DATABASE_URL` with zero target verification -- a stale/misconfigured env var pointing at a hosted
 * database would have been obeyed silently. This reuses the same disposable-database authorization
 * primitives as tests/db-reset-guard.ts (not a parallel check), applied to the E2E allowlist, and verifies
 * the live connection on every single query rather than once at startup, since each `sql()` call opens and
 * closes its own client.
 */
import { Client } from "pg";
import { checkResetTarget, assertDisposableConnection, E2E_TEST_DATABASES } from "../tests/db-reset-guard";

export const DB = process.env.E2E_DATABASE_URL ?? "postgres://postgres@127.0.0.1:5432/nexus_e2e";

export async function guardedSql(text: string, params: unknown[] = []) {
  const check = checkResetTarget(DB, process.env, E2E_TEST_DATABASES);
  if (!check.ok) throw new Error(`Refusing e2e DB access: ${check.reason}`);
  const t = check.target;
  const c = new Client({ host: t.host, port: t.port, database: t.database, user: t.user, password: t.password, ssl: false });
  await c.connect();
  try {
    await assertDisposableConnection(c, t.database);
    return (await c.query(text, params)).rows;
  } finally {
    await c.end();
  }
}
