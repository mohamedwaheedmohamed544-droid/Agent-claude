/** Sessions and credentials: expiry, revocation on password change, signing out other devices. */
import { describe, expect, it } from "vitest";
import { query, queryOne } from "@/lib/db";
import { createSession, userFromToken } from "@/lib/auth/session";
import { changePassword, revokeOtherSessions, sessionCount } from "@/lib/auth/credentials";
import { hashPassword, verifyPassword } from "@/lib/auth/password";
import { makeUser } from "./helpers";

describe("Sessions", () => {
  it("rejects expired sessions and unknown tokens", async () => {
    const u = await makeUser();
    const s = await createSession(u.userId);
    expect((await userFromToken(s.token))?.id).toBe(u.userId);
    await query("UPDATE sessions SET expires_at = now() - interval '1 minute' WHERE user_id=$1", [u.userId]);
    expect(await userFromToken(s.token)).toBeNull();
    expect(await userFromToken("not-a-real-token")).toBeNull();
    expect(await userFromToken("x".repeat(500))).toBeNull();
  });

  it("changing the password requires the current one and revokes every other session", async () => {
    const u = await makeUser();
    await query("UPDATE users SET password_hash=$2 WHERE id=$1", [u.userId, await hashPassword("Original-pass-123")]);
    const mine = await createSession(u.userId);
    const stolen = await createSession(u.userId);
    const laptop = await createSession(u.userId);
    await expect(changePassword(u.userId, mine.token, "wrong-password-1", "Brand-new-pass-456")).rejects.toMatchObject({ status: 401 });
    await expect(changePassword(u.userId, mine.token, "Original-pass-123", "short")).rejects.toMatchObject({ status: 400 });
    const r = await changePassword(u.userId, mine.token, "Original-pass-123", "Brand-new-pass-456");
    expect(r.otherSessionsRevoked).toBe(2);
    expect((await userFromToken(mine.token))?.id).toBe(u.userId);
    expect(await userFromToken(stolen.token)).toBeNull();
    expect(await userFromToken(laptop.token)).toBeNull();
    const row = await queryOne<{ password_hash: string }>("SELECT password_hash FROM users WHERE id=$1", [u.userId]);
    expect(await verifyPassword("Original-pass-123", row!.password_hash)).toBe(false);
    expect(await verifyPassword("Brand-new-pass-456", row!.password_hash)).toBe(true);
    expect(await queryOne("SELECT 1 FROM audit_logs WHERE user_id=$1 AND action='auth.password_changed'", [u.userId])).not.toBeNull();
  });

  it("signs out other devices but keeps the current one", async () => {
    const u = await makeUser();
    const mine = await createSession(u.userId);
    await createSession(u.userId);
    await createSession(u.userId);
    const before = await sessionCount(u.userId);
    const r = await revokeOtherSessions(u.userId, mine.token);
    expect(r.revoked).toBe(before - 1);
    expect(await sessionCount(u.userId)).toBe(1);
    expect((await userFromToken(mine.token))?.id).toBe(u.userId);
  });

});
