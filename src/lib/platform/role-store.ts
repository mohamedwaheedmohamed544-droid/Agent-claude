/**
 * Granting and revoking platform roles. Changes are serialized under one advisory lock so the platform can never be
 * left without an owner, even when two owners demote each other at the same time.
 */
import { query, queryOne, transaction, type Queryable } from "../db";
import { badRequest, conflict, notFound } from "../errors";
import { isPlatformRole, type PlatformRole } from "./roles";
import { platformAudit } from "./audit";

/** Who made a change and why; recorded in the platform audit log. */
export interface ChangeContext { actorUserId?: string | null; actorLabel?: string; reason?: string | null; ip?: string | null }

/** Same value as PLATFORM_SESSION_HOURS in auth/session.ts (not imported: session.ts imports this module). */
const PLATFORM_SESSION_HOURS_FOR_ROLES = 12;

const LOCK = "SELECT pg_advisory_xact_lock(hashtext('nexus:platform-roles'))";

export async function lockPlatformRoles(c: Queryable) { await queryOne(LOCK, [], c); }

export async function getPlatformRole(userId: string, c?: Queryable): Promise<PlatformRole | null> {
  const r = await queryOne<{ role: PlatformRole }>("SELECT role FROM platform_roles WHERE user_id=$1", [userId], c);
  return r?.role ?? null;
}

export async function listPlatformRoles(c?: Queryable) {
  return query<{ userId: string; email: string; name: string; role: PlatformRole; grantedBy: string | null; grantedAt: Date }>(
    `SELECT p.user_id AS "userId", u.email, u.name, p.role, p.granted_by AS "grantedBy", p.granted_at AS "grantedAt"
       FROM platform_roles p JOIN users u ON u.id = p.user_id ORDER BY p.granted_at`, [], c);
}

async function ownerCount(c: Queryable) {
  return (await queryOne<{ n: number }>("SELECT count(*)::int AS n FROM platform_roles WHERE role='owner'", [], c))!.n;
}

/** Sets (or changes) a user's platform role. Demoting the last owner is refused. */
export async function grantPlatformRole(a: { userId: string; role: PlatformRole; grantedBy: string | null } & Omit<ChangeContext, "actorUserId">): Promise<void> {
  if (!isPlatformRole(a.role)) throw badRequest("Unknown platform role");
  await transaction(async (c) => {
    await lockPlatformRoles(c);
    if (!(await queryOne("SELECT 1 FROM users WHERE id=$1", [a.userId], c))) throw notFound("User not found");
    const current = await getPlatformRole(a.userId, c);
    if (current === "owner" && a.role !== "owner" && (await ownerCount(c)) <= 1) throw conflict("The platform must keep at least one owner");
    await query(
      `INSERT INTO platform_roles(user_id, role, granted_by) VALUES ($1,$2,$3)
       ON CONFLICT (user_id) DO UPDATE SET role=EXCLUDED.role, granted_by=EXCLUDED.granted_by, granted_at=now()`,
      [a.userId, a.role, a.grantedBy], c);
    // Sessions opened as a customer may last 30 days; platform access must not outlive the platform session lifetime.
    await query("UPDATE sessions SET expires_at = LEAST(expires_at, now() + make_interval(hours => $2)) WHERE user_id=$1", [a.userId, PLATFORM_SESSION_HOURS_FOR_ROLES], c);
    await platformAudit({ actorUserId: a.grantedBy, actorLabel: a.actorLabel, action: current ? "platform.role.changed" : "platform.role.granted",
      targetType: "user", targetId: a.userId, reason: a.reason, metadata: { from: current, to: a.role }, ip: a.ip }, c);
  });
}

/** Removes a user's platform role. Removing the last owner is refused. */
export async function revokePlatformRole(userId: string, ctx: ChangeContext = {}): Promise<void> {
  await transaction(async (c) => {
    await lockPlatformRoles(c);
    const current = await getPlatformRole(userId, c);
    if (!current) return;
    if (current === "owner" && (await ownerCount(c)) <= 1) throw conflict("The platform must keep at least one owner");
    await query("DELETE FROM platform_roles WHERE user_id=$1", [userId], c);
    await platformAudit({ ...ctx, action: "platform.role.revoked", targetType: "user", targetId: userId, metadata: { from: current } }, c);
  });
}
