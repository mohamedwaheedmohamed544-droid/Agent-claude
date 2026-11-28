import { workspaceRoute } from "@/lib/api";
import { listInvitations } from "@/lib/invitations";

export const GET = workspaceRoute(async ({ workspaceId }) => ({ invitations: await listInvitations(workspaceId) }), { minRole: "admin" });
