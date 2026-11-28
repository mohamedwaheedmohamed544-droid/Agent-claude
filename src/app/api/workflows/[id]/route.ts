import { z } from "zod";
import { readJson, workspaceRoute } from "@/lib/api";
import { badRequest } from "@/lib/errors";
import { getWorkflow, listRuns, updateWorkflow } from "@/lib/workflows/store";

const uuid = (id: string) => { if (!z.string().uuid().safeParse(id).success) throw badRequest("Invalid id"); };

export const GET = workspaceRoute(async ({ workspaceId, params }) => {
  uuid(params.id);
  return { workflow: await getWorkflow(workspaceId, params.id), runs: await listRuns(workspaceId, params.id) };
});

export const PATCH = workspaceRoute(async ({ req, workspaceId, user, role, params, ip }) => {
  uuid(params.id);
  return { workflow: await updateWorkflow({ workspaceId, userId: user.id, role, id: params.id, body: await readJson(req, 128_000), ip }) };
}, { minRole: "admin" });
