import { queryOne, transaction } from "../db";
import { conflict, forbidden } from "../errors";
import { acceptInvitation } from "../invitations";
import { createWorkspace } from "./session";

/**
 * Creates a user and their workspace (or joins an invitation's workspace) in one transaction.
 *
 * A customer account never grants any platform access: the admin panel has its own sign-in (src/lib/admin-panel).
 * Duplicate emails racing past earlier checks are stopped by the unique constraint and reported as a conflict.
 */
export async function createAccount(a: {
  email: string; name: string; passwordHash: string; locale: "en" | "ar"; workspaceName: string; inviteToken?: string; ip?: string | null;
}): Promise<{ userId: string; workspaceId: string }> {
  return transaction(async (c) => {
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
    if (a.inviteToken) {
      // Joins the inviting company's workspace; rolls back the whole sign-up if the invitation is not valid for this email.
      const joined = await acceptInvitation({ token: a.inviteToken, userId: u!.id, userEmail: a.email, ip: a.ip ?? undefined }, c);
      return { userId: u!.id, workspaceId: joined.workspaceId };
    }
    const ws = await createWorkspace(u!.id, a.workspaceName, c);
    await queryOne("UPDATE users SET last_workspace_id=$2 WHERE id=$1", [u!.id, ws], c);
    return { userId: u!.id, workspaceId: ws };
  });
}
