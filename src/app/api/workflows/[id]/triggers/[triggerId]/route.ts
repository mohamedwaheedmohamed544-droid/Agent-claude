import { z } from "zod";
import { workspaceRoute } from "@/lib/api";
import { badRequest } from "@/lib/errors";
import { revokeTrigger } from "@/lib/workflows/triggers";

export const DELETE = workspaceRoute(async ({ workspaceId, user, role, params, ip }) => {
  if (!z.string().uuid().safeParse(params.id).success || !z.string().uuid().safeParse(params.triggerId).success) throw badRequest("Invalid id");
  await revokeTrigger({ workspaceId, userId: user.id, role, workflowId: params.id, triggerId: params.triggerId, ip });
  return { ok: true };
}, { minRole: "admin" });
