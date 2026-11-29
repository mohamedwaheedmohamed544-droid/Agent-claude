import { userRoute } from "@/lib/api";
import { leaveOrganization } from "@/lib/organizations";

export const dynamic = "force-dynamic";

/** The signed-in person leaves the organization (the last owner cannot). */
export const POST = userRoute(async ({ user, params, ip }) => {
  await leaveOrganization(params.id, user.id, ip);
  return { ok: true };
});
