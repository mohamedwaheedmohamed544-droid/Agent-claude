import { z } from "zod";
import { readJson, userRoute } from "@/lib/api";
import { deleteOrganization, organizationOverview, renameOrganization, requireOrgRole } from "@/lib/organizations";

export const dynamic = "force-dynamic";

/** Overview for any organization member: workspaces (counts and spend only), members, totals, and the caller's role. */
export const GET = userRoute(async ({ user, params }) => {
  const role = await requireOrgRole(params.id, user.id, "member");
  return { role, ...(await organizationOverview(params.id)) };
});

const Rename = z.object({ name: z.string().trim().min(1).max(120) }).strict();

export const PATCH = userRoute(async ({ req, user, params, ip }) => {
  const { name } = Rename.parse(await readJson(req));
  await renameOrganization(params.id, user.id, name, ip);
  return { ok: true };
});

export const DELETE = userRoute(async ({ user, params, ip }) => {
  await deleteOrganization(params.id, user.id, ip);
  return { ok: true };
});
