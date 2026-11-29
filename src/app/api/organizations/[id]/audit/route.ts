import { userRoute } from "@/lib/api";
import { organizationAudit, requireOrgRole } from "@/lib/organizations";

export const dynamic = "force-dynamic";

/** Organization-level audit trail (owners and admins). */
export const GET = userRoute(async ({ user, params }) => {
  await requireOrgRole(params.id, user.id, "admin");
  return { events: await organizationAudit(params.id) };
});
