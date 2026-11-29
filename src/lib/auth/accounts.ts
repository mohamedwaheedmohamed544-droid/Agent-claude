import { queryOne, transaction } from "../db";
import { conflict, forbidden } from "../errors";
import { acceptInvitation } from "../invitations";
import { createWorkspace } from "./session";

/**
 * Creates a user and their workspace (or joins an invitation's workspace) in one transaction.
 *
 * The first account on a deployment becomes platform administrator. "Is this the first account?" and the insert run
 * under a transaction-scoped advisory lock, so concurrent sign-ups on an empty database cannot both become
 * administrator; the database alone decides, nothing in the request can influence it. Duplicate emails racing past
 * earlier checks are stopped by the unique constraint and reported as a conflict.
 */
export async function createAccount(a: {
  email: string; name: string; passwordHash: string; locale: "en" | "ar"; workspaceName: string; inviteToken?: string; ip?: string | null;
}): Promise<{ userId: string; workspaceId: string; platformAdmin: boolean }> {
  return transaction(async (c) => {
    await queryOne("SELECT pg_advisory_xact_lock(hashtext('nexus:first-platform-admin'))", [], c);
    if (process.env.NEXUS_DISABLE_SIGNUP === "1" && !a.inviteToken && (await queryOne("SELECT 1 FROM users LIMIT 1", [], c))) {
      throw forbidden("Sign-up is disabled. Ask an administrator for an invitation.");
    }
    const first = !(await queryOne("SELECT 1 FROM users LIMIT 1", [], c));
    let u: { id: string } | null;
    try {
      u = await queryOne<{ id: string }>(
        "INSERT INTO users(email, name, password_hash, locale, is_platform_admin) VALUES ($1,$2,$3,$4,$5) RETURNING id",
        [a.email, a.name, a.passwordHash, a.locale, first], c,
      );
    } catch (e) {
      if ((e as { code?: string }).code === "23505") throw conflict("An account with this email already exists");
      throw e;
    }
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
