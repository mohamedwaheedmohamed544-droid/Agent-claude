import { z } from "zod";
import { readJson, userRoute } from "@/lib/api";
import { attachWorkspace, createOrgWorkspace, detachWorkspace } from "@/lib/organizations";

export const dynamic = "force-dynamic";

const Body = z.union([
  z.object({ name: z.string().trim().min(1).max(120) }).strict(),
  z.object({ workspaceId: z.string().uuid() }).strict(),
]);

/** Creates a new workspace in the organization ({ name }) or moves one you own into it ({ workspaceId }). */
export const POST = userRoute(async ({ req, user, params, ip }) => {
  const b = Body.parse(await readJson(req));
  if ("name" in b) return Response.json({ id: await createOrgWorkspace(params.id, user.id, b.name, ip) }, { status: 201 });
  await attachWorkspace(params.id, user.id, b.workspaceId, ip);
  return { ok: true };
}, { rate: { limit: 20, windowSec: 3600, bucket: "org-ws" } });

const Detach = z.object({ workspaceId: z.string().uuid() }).strict();

/** Detaches a workspace from the organization (organization owners or the workspace owner). */
export const DELETE = userRoute(async ({ req, user, params, ip }) => {
  const { workspaceId } = Detach.parse(await readJson(req));
  await detachWorkspace(params.id, user.id, workspaceId, ip);
  return { ok: true };
});
