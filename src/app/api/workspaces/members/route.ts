import { z } from "zod";
import { readJson, workspaceRoute } from "@/lib/api";
import { query, queryOne } from "@/lib/db";
import { audit } from "@/lib/audit";
import { badRequest, forbidden, notFound } from "@/lib/errors";
import { createInvitation } from "@/lib/invitations";
import { requestOrigin } from "@/lib/integrations/providers";

export const GET = workspaceRoute(async ({ workspaceId }) => ({
  members: await query(
    `SELECT u.id, u.name, u.email, m.role, m.created_at AS "joinedAt" FROM workspace_members m JOIN users u ON u.id=m.user_id
      WHERE m.workspace_id=$1 ORDER BY m.created_at`, [workspaceId],
  ),
  // People with admin access through the organization that owns this workspace (managed on the Organization page).
  organizationAccess: await query(
    `SELECT u.id, u.name, u.email, om.role AS "organizationRole", o.name AS "organizationName"
       FROM workspaces w JOIN organizations o ON o.id=w.organization_id JOIN organization_members om ON om.organization_id=o.id JOIN users u ON u.id=om.user_id
      WHERE w.id=$1 AND om.role IN ('owner','admin')
        AND NOT EXISTS (SELECT 1 FROM workspace_members m WHERE m.workspace_id=w.id AND m.user_id=om.user_id)
      ORDER BY u.name`, [workspaceId],
  ),
}));

const Add = z.object({ email: z.string().trim().toLowerCase().email(), role: z.enum(["admin", "member", "viewer"]) });

/**
 * Invites someone by email (admins only). Nobody is added without accepting: the response is an invitation
 * link to share, identical whether or not the email already has a Nexus account.
 */
export const POST = workspaceRoute(async ({ req, workspaceId, user, ip }) => {
  const b = Add.parse(await readJson(req));
  const { invitation, token } = await createInvitation({ workspaceId, invitedBy: user.id, email: b.email, role: b.role, ip });
  return Response.json({ invitation, link: `${requestOrigin(req)}/invite/${token}` }, { status: 201 });
}, { minRole: "admin", rate: { limit: 30, windowSec: 600, bucket: "invite" } });

const Update = z.object({ userId: z.string().uuid(), role: z.enum(["admin", "member", "viewer"]).optional(), remove: z.boolean().optional() });

export const PATCH = workspaceRoute(async ({ req, workspaceId, user, ip }) => {
  const b = Update.parse(await readJson(req));
  const target = await queryOne<{ role: string }>("SELECT role FROM workspace_members WHERE workspace_id=$1 AND user_id=$2", [workspaceId, b.userId]);
  if (!target) throw notFound("Member not found");
  if (target.role === "owner") throw forbidden("The workspace owner cannot be changed or removed");
  if (b.userId === user.id) throw badRequest("You cannot change your own membership");
  if (b.remove) {
    await query("DELETE FROM workspace_members WHERE workspace_id=$1 AND user_id=$2", [workspaceId, b.userId]);
    await audit({ workspaceId, userId: user.id, actorType: "user", action: "member.removed", targetType: "user", targetId: b.userId, ip });
  } else if (b.role) {
    await query("UPDATE workspace_members SET role=$3 WHERE workspace_id=$1 AND user_id=$2", [workspaceId, b.userId, b.role]);
    await audit({ workspaceId, userId: user.id, actorType: "user", action: "member.role_changed", targetType: "user", targetId: b.userId, metadata: { role: b.role }, ip });
  }
  return { ok: true };
}, { minRole: "admin" });
