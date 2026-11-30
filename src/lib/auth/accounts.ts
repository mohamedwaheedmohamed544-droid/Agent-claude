import { queryOne, transaction } from "../db";
import { conflict, forbidden } from "../errors";
import { acceptInvitation } from "../invitations";
import { createWorkspace } from "./session";
import { lockPlatformRoles } from "../platform/role-store";
import { platformAudit } from "../platform/audit";
import type { Queryable } from "../db";

/** Grants the platform owner role to the bootstrap email's account if the platform has no owner yet. Caller holds the lock. */
async function bootstrapOwner(userId: string, email: string, c: Queryable): Promise<boolean> {
  const bootstrap = process.env.NEXUS_PLATFORM_OWNER_EMAIL?.trim().toLowerCase();
  if (!bootstrap || email.trim().toLowerCase() !== bootstrap) return false;
  if (await queryOne("SELECT 1 FROM platform_roles WHERE role='owner' LIMIT 1", [], c)) return false;
  await queryOne("INSERT INTO platform_roles(user_id, role) VALUES ($1,'owner')", [userId], c);
  await platformAudit({ actorLabel: "bootstrap", action: "platform.role.granted", targetType: "user", targetId: userId,
    reason: "NEXUS_PLATFORM_OWNER_EMAIL bootstrap", metadata: { from: null, to: "owner", email } }, c);
  return true;
}

/**
 * Creates a user and their workspace (or joins an invitation's workspace) in one transaction.
 *
 * Nobody becomes a platform administrator just by signing up first. The only automatic grant is the platform owner
 * bootstrap: when NEXUS_PLATFORM_OWNER_EMAIL is set and the platform has no owner yet, the account created with that
 * exact email becomes owner. That check and the grant run under a transaction-scoped advisory lock, so concurrent
 * sign-ups cannot create two owners; nothing in the request body can influence it. Otherwise roles are granted with
 * scripts/platform-role.ts. Duplicate emails racing past earlier checks are stopped by the unique constraint and
 * reported as a conflict.
 */
export async function createAccount(a: {
  email: string; name: string; passwordHash: string; locale: "en" | "ar"; workspaceName: string; inviteToken?: string; ip?: string | null;
}): Promise<{ userId: string; workspaceId: string; platformAdmin: boolean }> {
  return transaction(async (c) => {
    await lockPlatformRoles(c);
    if (process.env.NEXUS_DISABLE_SIGNUP === "1" && !a.inviteToken && (await queryOne("SELECT 1 FROM users LIMIT 1", [], c))) {
      throw forbidden("Sign-up is disabled. Ask an administrator for an invitation.");
    }
    let u: { id: string } | null;
    try {
      u = await queryOne<{ id: string }>(
        "INSERT INTO users(email, name, password_hash, locale) VALUES ($1,$2,$3,$4) RETURNING id",
        [a.email, a.name, a.passwordHash, a.locale], c,
      );
    } catch (e) {
      if ((e as { code?: string }).code === "23505") throw conflict("An account with this email already exists");
      throw e;
    }
    const first = await bootstrapOwner(u!.id, a.email, c);
    if (a.inviteToken) {
      // Joins the inviting company's workspace; rolls back the whole sign-up if the invitation is not valid for this email.
      const joined = await acceptInvitation({ token: a.inviteToken, userId: u!.id, userEmail: a.email, ip: a.ip ?? undefined }, c);
      return { userId: u!.id, workspaceId: joined.workspaceId, platformAdmin: first };
    }
    const ws = await createWorkspace(u!.id, a.workspaceName, c);
    await queryOne("UPDATE users SET last_workspace_id=$2 WHERE id=$1", [u!.id, ws], c);
    return { userId: u!.id, workspaceId: ws, platformAdmin: first };
  });
}
