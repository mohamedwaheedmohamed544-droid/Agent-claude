import { z } from "zod";
import { readJson, userRoute } from "@/lib/api";
import { createOrganization, listOrganizations } from "@/lib/organizations";

export const dynamic = "force-dynamic";

/** Organizations the signed-in user belongs to. */
export const GET = userRoute(async ({ user }) => ({ organizations: await listOrganizations(user.id) }));

const Create = z.object({ name: z.string().trim().min(1).max(120) }).strict();

/** Creates an organization; the creator becomes its owner. */
export const POST = userRoute(async ({ req, user, ip }) => {
  const { name } = Create.parse(await readJson(req));
  return Response.json({ organization: await createOrganization(user.id, name, ip) }, { status: 201 });
}, { rate: { limit: 5, windowSec: 3600, bucket: "org-create" } });
