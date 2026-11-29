import { z } from "zod";
import { readJson, workspaceRoute } from "@/lib/api";
import { badRequest } from "@/lib/errors";
import { requestOrigin } from "@/lib/integrations/providers";
import { createTrigger, listTriggers } from "@/lib/workflows/triggers";

const uuid = (id: string) => { if (!z.string().uuid().safeParse(id).success) throw badRequest("Invalid id"); };

export const GET = workspaceRoute(async ({ workspaceId, params }) => {
  uuid(params.id);
  return { triggers: await listTriggers(workspaceId, params.id) };
}, { minRole: "admin" });

/** Creates a webhook trigger. The secret is returned once. */
export const POST = workspaceRoute(async ({ req, workspaceId, user, role, params, ip }) => {
  uuid(params.id);
  const b = z.object({ name: z.string().max(80).default("Webhook") }).parse(await readJson(req));
  return Response.json(await createTrigger({ workspaceId, userId: user.id, role, workflowId: params.id, name: b.name, origin: requestOrigin(req), ip }), { status: 201 });
}, { minRole: "admin", rate: { limit: 20, windowSec: 600, bucket: "workflow-trigger" } });
