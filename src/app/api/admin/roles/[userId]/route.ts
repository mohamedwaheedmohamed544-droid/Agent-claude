import { z } from "zod";
import { readJson, userRoute } from "@/lib/api";
import { authorizePlatform } from "@/lib/platform/guard";
import { revokePlatformRole } from "@/lib/platform/role-store";

const Body = z.object({ reason: z.string().trim().min(3).max(1000) }).strict();

/** Removes a platform role. The last owner cannot be removed; the reason is recorded in the platform audit log. */
export const DELETE = userRoute(async ({ req, user, ip, params }) => {
  await authorizePlatform(user, "platform.roles.manage", { ip, route: "DELETE /api/admin/roles/:id" });
  const userId = z.string().uuid().parse(params.userId);
  const b = Body.parse(await readJson(req));
  await revokePlatformRole(userId, { actorUserId: user.id, reason: b.reason, ip });
  return { ok: true };
}, { rate: { limit: 30, windowSec: 600, bucket: "platform-roles" } });
