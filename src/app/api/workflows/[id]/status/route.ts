import { z } from "zod";
import { readJson, workspaceRoute } from "@/lib/api";
import { badRequest } from "@/lib/errors";
import { setWorkflowStatus } from "@/lib/workflows/store";

const Body = z.object({ status: z.enum(["draft", "published", "archived"]) });

export const POST = workspaceRoute(async ({ req, workspaceId, user, role, params, ip }) => {
  if (!z.string().uuid().safeParse(params.id).success) throw badRequest("Invalid id");
  const b = Body.parse(await readJson(req));
  return { workflow: await setWorkflowStatus({ workspaceId, userId: user.id, role, id: params.id, status: b.status, ip }) };
}, { minRole: "admin" });
