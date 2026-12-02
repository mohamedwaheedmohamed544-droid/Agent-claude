/**
 * Organization accounts (Product Master V1.1 §5).
 *
 *   Organization ─┬─ Workspace A (teams, agents, knowledge, workflows)
 *                 └─ Workspace B
 *
 * Roles: owner (everything, incl. owners and deleting the organization), admin (members, workspaces, usage),
 * member (sees the organization overview only). Owners and admins administer every workspace the organization
 * owns — enforced centrally in getMembership — but never become a workspace's owner. Workspace data stays in its
 * workspace: the overview shows names, counts and spend, never workspace content.
 * Every action is audited with organization_id.
 */
import { query, queryOne, transaction } from "./db";
import { AppError, badRequest, forbidden, notFound } from "./errors";
import { audit } from "./audit";
import { createWorkspace } from "./auth/session";

export type OrgRole = "owner" | "admin" | "member";
const RANK: Record<OrgRole, number> = { member: 0, admin: 1, owner: 2 };
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export async function orgRole(orgId: string, userId: string): Promise<OrgRole | null> {
  if (!UUID.test(orgId)) return null;
  return (await queryOne<{ role: OrgRole }>("SELECT role FROM organization_members WHERE organization_id=$1 AND user_id=$2", [orgId, userId]))?.role ?? null;
}

/** Non-members get 404 (an organization's existence is not disclosed); members below `min` get 403. */
export async function requireOrgRole(orgId: string, userId: string, min: OrgRole): Promise<OrgRole> {
  const role = await orgRole(orgId, userId);
  if (!role) throw notFound("Organization not found");
  if (RANK[role] < RANK[min]) throw forbidden(min === "owner" ? "Only an organization owner can do this" : "Only organization owners and admins can do this");
  return role;
}

export async function createOrganization(userId: string, name: string, ip?: string | null): Promise<{ id: string; name: string }> {
  const org = await transaction(async (c) => {
    const o = await queryOne<{ id: string }>("INSERT INTO organizations(name, created_by) VALUES ($1,$2) RETURNING id", [name, userId], c);
    await query("INSERT INTO organization_members(organization_id, user_id, role) VALUES ($1,$2,'owner')", [o!.id, userId], c);
    return o!;
  });
  await audit({ organizationId: org.id, userId, actorType: "user", action: "organization.created", targetType: "organization", targetId: org.id, metadata: { name }, ip });
  return { id: org.id, name };
}

export async function listOrganizations(userId: string) {
  return query<{ id: string; name: string; role: OrgRole; workspaces: number }>(
    `SELECT o.id, o.name, om.role, (SELECT count(*)::int FROM workspaces w WHERE w.organization_id=o.id) AS workspaces
       FROM organization_members om JOIN organizations o ON o.id=om.organization_id WHERE om.user_id=$1 ORDER BY o.created_at`, [userId]);
}

/** Overview: workspaces with counts and this month's credit usage (each workspace's budget time zone), members, totals. */
export async function organizationOverview(orgId: string) {
  const org = await queryOne<{ id: string; name: string; created_at: Date }>("SELECT id, name, created_at FROM organizations WHERE id=$1", [orgId]);
  if (!org) throw notFound("Organization not found");
  const workspaces = await query<{ id: string; name: string; owner: string | null; members: number; agents: number; tasks30d: number; monthCredits: number; monthlyCreditLimit: number }>(
    `SELECT w.id, w.name, u.name AS owner,
            (SELECT count(*)::int FROM workspace_members m WHERE m.workspace_id=w.id) AS members,
            (SELECT count(*)::int FROM agents a WHERE a.workspace_id=w.id AND a.deleted_at IS NULL) AS agents,
            (SELECT count(*)::int FROM tasks t WHERE t.workspace_id=w.id AND t.created_at > now() - interval '30 days') AS "tasks30d",
            (SELECT -COALESCE(sum(e.amount),0)::float8 FROM credit_ledger_entries e WHERE e.entry_type='consume' AND e.metadata->>'workspaceId' = w.id::text
               AND e.created_at >= (date_trunc('month', now() AT TIME ZONE tz.zone) AT TIME ZONE tz.zone)) AS "monthCredits",
            COALESCE((w.settings->'budgets'->>'monthlyCreditLimit')::float8, 0) AS "monthlyCreditLimit"
       FROM workspaces w LEFT JOIN users u ON u.id=w.owner_id
       CROSS JOIN LATERAL (SELECT COALESCE(NULLIF(w.settings->'budgets'->>'timezone',''), 'Asia/Riyadh') AS zone) tz
      WHERE w.organization_id=$1 ORDER BY w.created_at`, [orgId]);
  const members = await query<{ userId: string; name: string; email: string; role: OrgRole; joinedAt: Date }>(
    `SELECT u.id AS "userId", u.name, u.email, om.role, om.created_at AS "joinedAt" FROM organization_members om JOIN users u ON u.id=om.user_id
      WHERE om.organization_id=$1 ORDER BY CASE om.role WHEN 'owner' THEN 0 WHEN 'admin' THEN 1 ELSE 2 END, om.created_at`, [orgId]);
  return {
    organization: { id: org.id, name: org.name, createdAt: org.created_at },
    workspaces, members,
    totals: {
      workspaces: workspaces.length, agents: workspaces.reduce((s, w) => s + w.agents, 0), tasks30d: workspaces.reduce((s, w) => s + w.tasks30d, 0),
      monthCredits: workspaces.reduce((s, w) => s + w.monthCredits, 0),
    },
  };
}

export async function renameOrganization(orgId: string, actorId: string, name: string, ip?: string | null) {
  await requireOrgRole(orgId, actorId, "admin");
  await query("UPDATE organizations SET name=$2, updated_at=now() WHERE id=$1", [orgId, name]);
  await audit({ organizationId: orgId, userId: actorId, actorType: "user", action: "organization.renamed", targetType: "organization", targetId: orgId, metadata: { name }, ip });
}

/** Only an owner, and only once the organization owns no workspaces (they must be detached first). */
export async function deleteOrganization(orgId: string, actorId: string, ip?: string | null) {
  await requireOrgRole(orgId, actorId, "owner");
  const n = await queryOne<{ n: number }>("SELECT count(*)::int AS n FROM workspaces WHERE organization_id=$1", [orgId]);
  if (n!.n > 0) throw new AppError(409, "organization_not_empty", "Detach or move this organization's workspaces before deleting it.");
  await audit({ organizationId: null, userId: actorId, actorType: "user", action: "organization.deleted", targetType: "organization", targetId: orgId, ip });
  await query("DELETE FROM organizations WHERE id=$1", [orgId]);
}

/** Adds an existing account by email. Admins may add members and admins; only owners may add owners. */
export async function addOrgMember(orgId: string, actorId: string, email: string, role: OrgRole, ip?: string | null) {
  const actor = await requireOrgRole(orgId, actorId, "admin");
  if (role === "owner" && actor !== "owner") throw forbidden("Only an organization owner can add owners");
  const u = await queryOne<{ id: string }>("SELECT id FROM users WHERE lower(email)=lower($1)", [email]);
  // Same answer whether the address is unknown or not: no account enumeration beyond "needs an account".
  if (!u) throw new AppError(404, "account_not_found", "No Nexus account uses this email. Ask the person to sign up first, then add them.");
  const inserted = await query("INSERT INTO organization_members(organization_id, user_id, role) VALUES ($1,$2,$3) ON CONFLICT DO NOTHING RETURNING 1", [orgId, u.id, role]);
  if (!inserted.length) throw new AppError(409, "already_member", "This person is already a member of the organization.");
  await audit({ organizationId: orgId, userId: actorId, actorType: "user", action: "organization.member_added", targetType: "user", targetId: u.id, metadata: { role }, ip });
  return { userId: u.id };
}

/** Changes a role or removes a member. Owners are managed only by owners; the last owner cannot leave. */
export async function updateOrgMember(orgId: string, actorId: string, userId: string, change: { role?: OrgRole; remove?: boolean }, ip?: string | null) {
  const actor = await requireOrgRole(orgId, actorId, "admin");
  if (!UUID.test(userId)) throw badRequest("Invalid user");
  const target = await orgRole(orgId, userId);
  if (!target) throw notFound("Member not found");
  if (userId === actorId && !change.remove) throw badRequest("You cannot change your own role");
  if ((target === "owner" || change.role === "owner") && actor !== "owner") throw forbidden("Only an organization owner can change owners");
  if (target === "owner" && (change.remove || (change.role && change.role !== "owner"))) {
    const owners = await queryOne<{ n: number }>("SELECT count(*)::int AS n FROM organization_members WHERE organization_id=$1 AND role='owner'", [orgId]);
    if (owners!.n <= 1) throw new AppError(409, "last_owner", "An organization needs at least one owner. Make someone else an owner first.");
  }
  if (change.remove) {
    await query("DELETE FROM organization_members WHERE organization_id=$1 AND user_id=$2", [orgId, userId]);
    await audit({ organizationId: orgId, userId: actorId, actorType: "user", action: "organization.member_removed", targetType: "user", targetId: userId, ip });
  } else if (change.role && change.role !== target) {
    await query("UPDATE organization_members SET role=$3 WHERE organization_id=$1 AND user_id=$2", [orgId, userId, change.role]);
    await audit({ organizationId: orgId, userId: actorId, actorType: "user", action: "organization.member_role_changed", targetType: "user", targetId: userId, metadata: { from: target, to: change.role }, ip });
  }
}

/** Any member may leave; the last owner must first make someone else an owner (or delete the organization). */
export async function leaveOrganization(orgId: string, userId: string, ip?: string | null) {
  const role = await requireOrgRole(orgId, userId, "member");
  if (role === "owner") {
    const owners = await queryOne<{ n: number }>("SELECT count(*)::int AS n FROM organization_members WHERE organization_id=$1 AND role='owner'", [orgId]);
    if (owners!.n <= 1) throw new AppError(409, "last_owner", "You are the only owner. Make someone else an owner first, or delete the organization.");
  }
  await query("DELETE FROM organization_members WHERE organization_id=$1 AND user_id=$2", [orgId, userId]);
  await audit({ organizationId: orgId, userId, actorType: "user", action: "organization.member_left", targetType: "user", targetId: userId, ip });
}

/** Creates a workspace owned by the organization; the creator is its owner. */
export async function createOrgWorkspace(orgId: string, actorId: string, name: string, ip?: string | null): Promise<string> {
  await requireOrgRole(orgId, actorId, "admin");
  const id = await transaction(async (c) => {
    const wsId = await createWorkspace(actorId, name, c);
    await query("UPDATE workspaces SET organization_id=$2 WHERE id=$1", [wsId, orgId], c);
    return wsId;
  });
  await audit({ organizationId: orgId, workspaceId: id, userId: actorId, actorType: "user", action: "organization.workspace_created", targetType: "workspace", targetId: id, metadata: { name }, ip });
  return id;
}

/**
 * Moves an existing workspace into the organization. Needs both sides' consent: the actor must own the workspace
 * (direct owner) and be an owner/admin of the organization. Its admins gain access, so this is audited on both.
 */
export async function attachWorkspace(orgId: string, actorId: string, workspaceId: string, ip?: string | null) {
  await requireOrgRole(orgId, actorId, "admin");
  if (!UUID.test(workspaceId)) throw badRequest("Invalid workspace");
  const ws = await queryOne<{ organization_id: string | null; role: string | null }>(
    `SELECT w.organization_id, m.role FROM workspaces w LEFT JOIN workspace_members m ON m.workspace_id=w.id AND m.user_id=$2 WHERE w.id=$1`, [workspaceId, actorId]);
  if (!ws || ws.role !== "owner") throw forbidden("Only the workspace owner can move it into an organization");
  if (ws.organization_id === orgId) return;
  if (ws.organization_id) throw new AppError(409, "already_in_organization", "This workspace already belongs to another organization. Detach it there first.");
  await query("UPDATE workspaces SET organization_id=$2, updated_at=now() WHERE id=$1", [workspaceId, orgId]);
  await audit({ organizationId: orgId, workspaceId, userId: actorId, actorType: "user", action: "organization.workspace_attached", targetType: "workspace", targetId: workspaceId, ip });
}

/** Detaches a workspace (it becomes an individual workspace again). Organization owners or the workspace owner. */
export async function detachWorkspace(orgId: string, actorId: string, workspaceId: string, ip?: string | null) {
  if (!UUID.test(workspaceId)) throw badRequest("Invalid workspace");
  const ws = await queryOne<{ organization_id: string | null; role: string | null }>(
    `SELECT w.organization_id, m.role FROM workspaces w LEFT JOIN workspace_members m ON m.workspace_id=w.id AND m.user_id=$2 WHERE w.id=$1`, [workspaceId, actorId]);
  if (!ws || ws.organization_id !== orgId) throw notFound("Workspace not found in this organization");
  const role = await orgRole(orgId, actorId);
  if (ws.role !== "owner" && role !== "owner") throw forbidden("Only an organization owner or the workspace owner can detach it");
  await query("UPDATE workspaces SET organization_id=NULL, updated_at=now() WHERE id=$1", [workspaceId]);
  await audit({ organizationId: orgId, workspaceId, userId: actorId, actorType: "user", action: "organization.workspace_detached", targetType: "workspace", targetId: workspaceId, ip });
}

export async function organizationAudit(orgId: string, limit = 50) {
  return query<{ action: string; actor: string | null; targetType: string | null; targetId: string | null; metadata: unknown; createdAt: Date }>(
    `SELECT a.action, u.name AS actor, a.target_type AS "targetType", a.target_id AS "targetId", a.metadata, a.created_at AS "createdAt"
       FROM audit_logs a LEFT JOIN users u ON u.id=a.user_id WHERE a.organization_id=$1 ORDER BY a.created_at DESC LIMIT $2`, [orgId, limit]);
}
