import { adminRoute } from "@/lib/admin-panel/route";
import { queryOne } from "@/lib/db";
import { listPlatformAudit } from "@/lib/platform/audit";

export const dynamic = "force-dynamic";

/** Panel home: platform-wide counts, subscription states and the latest audit entries. */
export const GET = adminRoute(async () => {
  const counts = await queryOne<{ users: number; workspaces: number; organizations: number; activeSessions: number }>(
    `SELECT (SELECT count(*)::int FROM users) AS users,
            (SELECT count(*)::int FROM workspaces) AS workspaces,
            (SELECT count(*)::int FROM organizations) AS organizations,
            (SELECT count(*)::int FROM sessions WHERE expires_at > now()) AS "activeSessions"`);
  const accounts = await queryOne<{ trial: number; past_due: number; suspended: number; cancelled: number }>(
    `SELECT count(*) FILTER (WHERE status='trial')::int AS trial, count(*) FILTER (WHERE status='past_due')::int AS past_due,
            count(*) FILTER (WHERE status='suspended')::int AS suspended, count(*) FILTER (WHERE status='cancelled')::int AS cancelled
       FROM customer_accounts`);
  // Recent entries only: the full chain check reads the whole log, so it runs on demand from the Audit log page.
  return { counts, accounts, audit: { recent: await listPlatformAudit({ limit: 8 }) } };
});
