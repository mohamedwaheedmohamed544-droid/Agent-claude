import { readJson, workspaceRoute } from "@/lib/api";
import { createWorkflow, listTemplates, listWorkflows } from "@/lib/workflows/store";
import { activeCapabilities } from "@/lib/capabilities/workspace";

export const dynamic = "force-dynamic";

export const GET = workspaceRoute(async ({ req, workspaceId }) => ({
  workflows: await listWorkflows(workspaceId, new URL(req.url).searchParams.get("archived") === "1"),
  templates: listTemplates((await activeCapabilities(workspaceId)).capabilities),
}));

export const POST = workspaceRoute(async ({ req, workspaceId, user, role, ip }) => {
  const r = await createWorkflow({ workspaceId, userId: user.id, role, body: await readJson(req, 128_000), ip });
  return Response.json(r, { status: 201 });
}, { minRole: "admin", rate: { limit: 30, windowSec: 60, bucket: "workflows" } });
