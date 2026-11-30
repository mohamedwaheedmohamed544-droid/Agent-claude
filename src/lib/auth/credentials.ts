import { query, queryOne, transaction } from "../db";
import { AppError, badRequest } from "../errors";
import { audit } from "../audit";
import { sha256 } from "../security/crypto";
import { hashPassword, passwordPolicyError, verifyPassword } from "./password";

/**
 * Changes a password after re-verifying the current one, and revokes every other session of the account (a stolen
 * session stops working the moment the owner changes their password). The caller's own session stays valid.
 */
export async function changePassword(userId: string, currentToken: string | null, currentPassword: string, newPassword: string, ip?: string | null) {
  const u = await queryOne<{ password_hash: string }>("SELECT password_hash FROM users WHERE id=$1", [userId]);
  if (!u || !(await verifyPassword(currentPassword, u.password_hash))) throw new AppError(401, "invalid_credentials", "Your current password is not correct");
  const policy = passwordPolicyError(newPassword);
  if (policy) throw badRequest(policy);
  if (await verifyPassword(newPassword, u.password_hash)) throw badRequest("Choose a password different from your current one");
  const hash = await hashPassword(newPassword);
  const revoked = await transaction(async (c) => {
    await query("UPDATE users SET password_hash=$2, updated_at=now() WHERE id=$1", [userId, hash], c);
    const rows = await query("DELETE FROM sessions WHERE user_id=$1 AND ($2::text IS NULL OR token_hash <> $2) RETURNING 1", [userId, currentToken ? sha256(currentToken) : null], c);
    return rows.length;
  });
  await audit({ userId, actorType: "user", action: "auth.password_changed", metadata: { otherSessionsRevoked: revoked }, ip });
  return { otherSessionsRevoked: revoked };
}

/** Signs the account out everywhere except the current session. */
export async function revokeOtherSessions(userId: string, currentToken: string | null, ip?: string | null) {
  const rows = await query("DELETE FROM sessions WHERE user_id=$1 AND ($2::text IS NULL OR token_hash <> $2) RETURNING 1", [userId, currentToken ? sha256(currentToken) : null]);
  await audit({ userId, actorType: "user", action: "auth.sessions_revoked", metadata: { revoked: rows.length }, ip });
  return { revoked: rows.length };
}

export async function sessionCount(userId: string): Promise<number> {
  return (await queryOne<{ n: number }>("SELECT count(*)::int AS n FROM sessions WHERE user_id=$1 AND expires_at > now()", [userId]))!.n;
}
