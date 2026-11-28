import { z } from "zod";
import { readJson, workspaceRoute } from "@/lib/api";
import { badRequest } from "@/lib/errors";
import { runWorkflow } from "@/lib/workflows/store";

export const POST = workspaceRoute(async ({ req, workspaceId, user, role, params, ip }) => {
  if (!z.string().uuid().safeParse(params.id).success) throw badRequest("Invalid id");
  const b = z.object({ inputs: z.record(z.string(), z.string().max(500)).default({}) }).parse(await readJson(req, 16_000));
  return runWorkflow({ workspaceId, userId: user.id, role, id: params.id, inputs: b.inputs, ip });
}, { minRole: "member", rate: { limit: 20, windowSec: 60, bucket: "workflow-run" } });
