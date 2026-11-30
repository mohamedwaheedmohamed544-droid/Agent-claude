import { userRoute } from "@/lib/api";
import { queryOne } from "@/lib/db";
import { authorizePlatform } from "@/lib/platform/guard";
import { canUsePlatform } from "@/lib/platform/roles";
import { listPlatformAudit } from "@/lib/platform/audit";

export const dynamic = "force-dynamic";

/** Console home: platform-wide counts for every platform role; recent audit entries only for those who may read the audit log. */
export const GET = userRoute(async ({ user, ip }) => {
  await authorizePlatform(user, "platform.overview.view", { ip, route: "GET /api/admin/overview" });
  const counts = await queryOne<{ users: number; workspaces: number; organizations: number; platformUsers: number; activeSessions: number }>(
    `SELECT (SELECT count(*)::int FROM users) AS users,
            (SELECT count(*)::int FROM workspaces) AS workspaces,
            (SELECT count(*)::int FROM organizations) AS organizations,
            (SELECT count(*)::int FROM platform_roles) AS "platformUsers",
            (SELECT count(*)::int FROM sessions WHERE expires_at > now()) AS "activeSessions"`);
  const auditAllowed = canUsePlatform(user, "platform.audit.view");
  return {
    me: { role: user.platformRole, mfaVerified: user.mfaVerified },
    counts,
    // Recent entries only: the full chain check reads the whole log, so it runs on demand from the Audit log page.
    audit: auditAllowed ? { recent: await listPlatformAudit({ limit: 8 }) } : null,
  };
});
