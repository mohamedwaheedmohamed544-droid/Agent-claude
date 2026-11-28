/**
 * Workspace invitations. An admin invites an email address; the person joins only by opening the secret
 * link and accepting while signed in with that email (or by creating an account from the link).
 * Responses never reveal whether an email already has a Nexus account.
 */
import { randomBytes } from "node:crypto";
import { query, queryOne, type Queryable } from "./db";
import { audit } from "./audit";
import { conflict, forbidden, notFound } from "./errors";
import { sha256 } from "./security/crypto";

export type InviteRole = "admin" | "member" | "viewer";
const TTL_DAYS = 7;

export interface InvitationRow { id: string; email: string; role: InviteRole; createdAt: string; expiresAt: string; invitedByName: string | null }

export async function createInvitation(p: { workspaceId: string; invitedBy: string; email: string; role: InviteRole; ip?: string }): Promise<{ invitation: InvitationRow; token: string }> {
  const email = p.email.trim().toLowerCase();
  const member = await queryOne(
    "SELECT 1 FROM workspace_members m JOIN users u ON u.id=m.user_id WHERE m.workspace_id=$1 AND u.email=$2", [p.workspaceId, email]);
  if (member) throw conflict("This person is already a member of this workspace");
  // One live invitation per email: a new invitation replaces the old link.
  await query("UPDATE workspace_invitations SET revoked_at=now() WHERE workspace_id=$1 AND email=$2 AND accepted_at IS NULL AND revoked_at IS NULL", [p.workspaceId, email]);
  const token = randomBytes(24).toString("base64url");
  const row = await queryOne<{ id: string }>(
    `INSERT INTO workspace_invitations(workspace_id, email, role, token_hash, invited_by, expires_at)
     VALUES ($1,$2,$3,$4,$5, now() + make_interval(days => $6)) RETURNING id`,
    [p.workspaceId, email, p.role, sha256(token), p.invitedBy, TTL_DAYS],
  );
  await audit({ workspaceId: p.workspaceId, userId: p.invitedBy, actorType: "user", action: "member.invited", targetType: "invitation", targetId: row!.id, metadata: { role: p.role }, ip: p.ip });
  const invitation = (await listInvitations(p.workspaceId)).find((i) => i.id === row!.id)!;
  return { invitation, token };
}

export async function listInvitations(workspaceId: string): Promise<InvitationRow[]> {
  return query<InvitationRow>(
    `SELECT i.id, i.email, i.role, i.created_at AS "createdAt", i.expires_at AS "expiresAt", u.name AS "invitedByName"
       FROM workspace_invitations i LEFT JOIN users u ON u.id=i.invited_by
      WHERE i.workspace_id=$1 AND i.accepted_at IS NULL AND i.revoked_at IS NULL AND i.expires_at > now() ORDER BY i.created_at DESC`, [workspaceId]);
}

export async function revokeInvitation(workspaceId: string, id: string, userId: string, ip?: string): Promise<void> {
  const r = await queryOne<{ id: string }>(
    "UPDATE workspace_invitations SET revoked_at=now() WHERE workspace_id=$1 AND id=$2 AND accepted_at IS NULL AND revoked_at IS NULL RETURNING id", [workspaceId, id]);
  if (!r) throw notFound("Invitation not found");
  await audit({ workspaceId, userId, actorType: "user", action: "member.invitation_revoked", targetType: "invitation", targetId: id, ip });
}

type Lookup = { id: string; workspace_id: string; workspace_name: string; email: string; role: InviteRole; inviter: string | null; expires_at: Date; accepted_at: Date | null; revoked_at: Date | null };

async function lookup(token: string, client?: Queryable): Promise<Lookup | null> {
  if (!/^[A-Za-z0-9_-]{20,64}$/.test(token)) return null;
  return queryOne<Lookup>(
    `SELECT i.id, i.workspace_id, w.name AS workspace_name, i.email, i.role, u.name AS inviter, i.expires_at, i.accepted_at, i.revoked_at
       FROM workspace_invitations i JOIN workspaces w ON w.id=i.workspace_id LEFT JOIN users u ON u.id=i.invited_by WHERE i.token_hash=$1`,
    [sha256(token)], client);
}

/** Public view of an invitation link (the token is the secret). */
export async function describeInvitation(token: string) {
  const i = await lookup(token);
  if (!i) throw notFound("This invitation link is not valid");
  const status = i.accepted_at ? "accepted" : i.revoked_at ? "revoked" : i.expires_at < new Date() ? "expired" : "pending";
  return { workspaceName: i.workspace_name, email: i.email, role: i.role, invitedBy: i.inviter, status, expiresAt: i.expires_at.toISOString() };
}

/** Joins the workspace. The signed-in account's email must match the invited email. */
export async function acceptInvitation(p: { token: string; userId: string; userEmail: string; ip?: string }, client?: Queryable): Promise<{ workspaceId: string; role: InviteRole }> {
  const i = await lookup(p.token, client);
  if (!i) throw notFound("This invitation link is not valid");
  if (i.accepted_at || i.revoked_at) throw conflict("This invitation has already been used or was cancelled");
  if (i.expires_at < new Date()) throw conflict("This invitation has expired. Ask for a new one.");
  if (i.email !== p.userEmail.trim().toLowerCase()) throw forbidden(`This invitation is for ${i.email}. Sign in with that email to accept it.`);
  const claimed = await queryOne<{ id: string }>(
    "UPDATE workspace_invitations SET accepted_at=now(), accepted_by=$2 WHERE id=$1 AND accepted_at IS NULL AND revoked_at IS NULL RETURNING id", [i.id, p.userId], client);
  if (!claimed) throw conflict("This invitation has already been used");
  await query("INSERT INTO workspace_members(workspace_id, user_id, role) VALUES ($1,$2,$3) ON CONFLICT DO NOTHING", [i.workspace_id, p.userId, i.role], client);
  await query("UPDATE users SET last_workspace_id=$2 WHERE id=$1", [p.userId, i.workspace_id], client);
  await audit({ workspaceId: i.workspace_id, userId: p.userId, actorType: "user", action: "member.joined", targetType: "invitation", targetId: i.id, metadata: { role: i.role }, ip: p.ip }, client);
  return { workspaceId: i.workspace_id, role: i.role };
}
