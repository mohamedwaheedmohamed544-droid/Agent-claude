import { z } from "zod";
import { workspaceRoute } from "@/lib/api";
import { badRequest } from "@/lib/errors";
import { revokeInvitation } from "@/lib/invitations";

export const DELETE = workspaceRoute(async ({ workspaceId, user, params, ip }) => {
  if (!z.string().uuid().safeParse(params.id).success) throw badRequest("Invalid id");
  await revokeInvitation(workspaceId, params.id, user.id, ip);
  return { ok: true };
}, { minRole: "admin" });
