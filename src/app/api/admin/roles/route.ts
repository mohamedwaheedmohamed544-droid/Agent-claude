import { z } from "zod";
import { readJson, userRoute } from "@/lib/api";
import { queryOne } from "@/lib/db";
import { notFound } from "@/lib/errors";
import { authorizePlatform } from "@/lib/platform/guard";
import { grantPlatformRole, listPlatformRoles } from "@/lib/platform/role-store";
import { PLATFORM_ROLES } from "@/lib/platform/roles";

export const dynamic = "force-dynamic";

/** Platform role holders, with whether each has two-step verification on (owners only). */
export const GET = userRoute(async ({ user, ip }) => {
  await authorizePlatform(user, "platform.roles.manage", { ip, route: "GET /api/admin/roles" });
  const roles = await listPlatformRoles();
  const mfa = await queryOne<{ ids: string[] }>("SELECT coalesce(array_agg(user_id::text), '{}') AS ids FROM user_mfa WHERE enabled_at IS NOT NULL AND user_id = ANY($1::uuid[])",
    [roles.map((r) => r.userId)]);
  const withMfa = new Set(mfa?.ids ?? []);
  return { roles: roles.map((r) => ({ ...r, mfaEnabled: withMfa.has(r.userId) })), me: user.id };
});

const Grant = z.object({
  email: z.string().trim().toLowerCase().email().max(254),
  role: z.enum(PLATFORM_ROLES),
  reason: z.string().trim().min(3).max(1000),
}).strict();

/** Grants or changes a platform role (by the account's email). The reason is recorded in the platform audit log. */
export const POST = userRoute(async ({ req, user, ip }) => {
  await authorizePlatform(user, "platform.roles.manage", { ip, route: "POST /api/admin/roles" });
  const b = Grant.parse(await readJson(req));
  const target = await queryOne<{ id: string }>("SELECT id FROM users WHERE email=$1", [b.email]);
  if (!target) throw notFound("No account with this email. The person must sign up first.");
  await grantPlatformRole({ userId: target.id, role: b.role, grantedBy: user.id, reason: b.reason, ip });
  return { ok: true, userId: target.id };
}, { rate: { limit: 30, windowSec: 600, bucket: "platform-roles" } });
