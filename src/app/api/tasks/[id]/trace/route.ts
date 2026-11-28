import { z } from "zod";
import { workspaceRoute } from "@/lib/api";
import { badRequest } from "@/lib/errors";
import { taskTrace } from "@/lib/orchestrator/trace";

export const dynamic = "force-dynamic";

export const GET = workspaceRoute(async ({ workspaceId, params }) => {
  if (!z.string().uuid().safeParse(params.id).success) throw badRequest("Invalid id");
  return taskTrace(workspaceId, params.id);
});
