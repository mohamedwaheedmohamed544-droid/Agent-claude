/**
 * Two-step verification and sign-in lockout (Super Admin blueprint, Phase 1 step 2). TOTP against RFC 6238 vectors,
 * enrollment, the sign-in challenge, replay and attempt limits, recovery codes, lockout, and the rule that platform
 * permissions need an MFA-verified session. Real PostgreSQL.
 */
import { describe, expect, it } from "vitest";
import { query, queryOne } from "@/lib/db";
import { createSession, userFromToken } from "@/lib/auth/session";
import { base32Decode, base32Encode, matchTotp, timeStep, totpAt } from "@/lib/auth/totp";
import { completeChallenge, confirmEnrollment, createChallenge, disableMfa, mfaStatus, regenerateRecoveryCodes, startEnrollment, CHALLENGE_MAX_ATTEMPTS } from "@/lib/auth/mfa";
import { assertNotLocked, clearLoginFailures, MAX_FAILURES, pruneLoginFailures, recordLoginFailure } from "@/lib/auth/lockout";
import { grantPlatformRole } from "@/lib/platform/role-store";
import { canUsePlatform, requirePlatformPermission } from "@/lib/platform/roles";
import { randomUUID } from "node:crypto";
import { makeUser } from "./helpers";

const PASSWORD = "password12345";
const code = (secret: string, offset = 0) => totpAt(secret, timeStep() + offset);

async function enrolled() {
  const u = await makeUser("MFA user");
  const own = await createSession(u.userId);
  const other = await createSession(u.userId);
  const { secret } = await startEnrollment(u.userId, u.email, PASSWORD);
  const { recoveryCodes, otherSessionsRevoked } = await confirmEnrollment(u.userId, code(secret, -1), own.token);
  return { ...u, secret, recoveryCodes, otherSessionsRevoked, own, other };
}

describe("TOTP", () => {
  it("matches the RFC 6238 SHA-1 test vectors (last 6 digits)", () => {
    const key = Buffer.from("12345678901234567890");
    const at = (sec: number) => totpAt(key, Math.floor(sec / 30));
    expect(at(59)).toBe("287082");
    expect(at(1111111109)).toBe("081804");
    expect(at(1234567890)).toBe("005924");
    expect(at(2000000000)).toBe("279037");
  });
  it("base32 round-trips and accepts one step of clock drift either side, not more", () => {
    const key = Buffer.from("12345678901234567890");
    const secret = base32Encode(key);
    expect(base32Decode(secret).equals(key)).toBe(true);
    const now = 1_700_000_000_000;
    const step = timeStep(now);
    expect(matchTotp(secret, totpAt(secret, step), now)).toBe(step);
    expect(matchTotp(secret, totpAt(secret, step + 1), now)).toBe(step + 1);
    expect(matchTotp(secret, totpAt(secret, step - 1), now)).toBe(step - 1);
    expect(matchTotp(secret, totpAt(secret, step + 2), now)).toBeNull();
    expect(matchTotp(secret, "12345", now)).toBeNull();
    expect(matchTotp(secret, "abcdef", now)).toBeNull();
  });
});

describe("Enrollment", () => {
  it("needs the password, is inactive until confirmed, and refuses a wrong code", async () => {
    const u = await makeUser();
    await expect(startEnrollment(u.userId, u.email, "wrong-password")).rejects.toMatchObject({ status: 401 });
    const { secret, otpauthUri } = await startEnrollment(u.userId, u.email, PASSWORD);
    expect(otpauthUri).toContain(`secret=${secret}`);
    expect((await mfaStatus(u.userId)).enabled).toBe(false);
    const wrong = code(secret) === "000000" ? "111111" : "000000";
    await expect(confirmEnrollment(u.userId, wrong, null)).rejects.toMatchObject({ status: 401, code: "invalid_mfa_code" });
    expect((await mfaStatus(u.userId)).enabled).toBe(false);
  });

  it("confirming turns it on, gives 10 recovery codes, verifies this session and signs out the others", async () => {
    const e = await enrolled();
    expect(e.recoveryCodes).toHaveLength(10);
    expect(new Set(e.recoveryCodes).size).toBe(10);
    expect(e.otherSessionsRevoked).toBe(1);
    expect(await mfaStatus(e.userId)).toMatchObject({ enabled: true, recoveryCodesLeft: 10 });
    expect((await userFromToken(e.own.token))!.mfaVerified).toBe(true);
    expect(await userFromToken(e.other.token)).toBeNull();
    // The secret is stored encrypted, never in clear.
    const row = await queryOne<{ secret_enc: string }>("SELECT secret_enc FROM user_mfa WHERE user_id=$1", [e.userId]);
    expect(row!.secret_enc).not.toContain(e.secret);
    await expect(startEnrollment(e.userId, e.email, PASSWORD)).rejects.toMatchObject({ status: 409 });
  });
});

describe("Sign-in challenge", () => {
  it("a valid code completes sign-in with an MFA-verified session", async () => {
    const e = await enrolled();
    const { session } = await completeChallenge(await createChallenge(e.userId), code(e.secret), {});
    expect((await userFromToken(session.token))!.mfaVerified).toBe(true);
  });

  it("a code cannot be replayed, and an older step than the last accepted one is refused", async () => {
    const e = await enrolled(); // accepted step now-1 at enrollment
    await expect(completeChallenge(await createChallenge(e.userId), code(e.secret, -1), {})).rejects.toMatchObject({ code: "invalid_mfa_code" });
    await completeChallenge(await createChallenge(e.userId), code(e.secret, 0), {});
    await expect(completeChallenge(await createChallenge(e.userId), code(e.secret, 0), {})).rejects.toMatchObject({ code: "invalid_mfa_code" });
    await completeChallenge(await createChallenge(e.userId), code(e.secret, 1), {});
  });

  it("the challenge is single-use and stops accepting codes after the attempt limit", async () => {
    const e = await enrolled();
    const used = await createChallenge(e.userId);
    await completeChallenge(used, code(e.secret), {});
    await expect(completeChallenge(used, code(e.secret, 1), {})).rejects.toMatchObject({ code: "mfa_challenge_expired" });

    const ch = await createChallenge(e.userId);
    for (let i = 0; i < CHALLENGE_MAX_ATTEMPTS; i++) await expect(completeChallenge(ch, "000000", {})).rejects.toMatchObject({ status: 401 });
    await clearLoginFailures(e.email);
    await expect(completeChallenge(ch, code(e.secret, 1), {})).rejects.toMatchObject({ code: "mfa_challenge_expired" });
  });

  it("an expired challenge is refused", async () => {
    const e = await enrolled();
    const ch = await createChallenge(e.userId);
    await query("UPDATE mfa_challenges SET expires_at=now() - interval '1 second' WHERE user_id=$1", [e.userId]);
    await expect(completeChallenge(ch, code(e.secret), {})).rejects.toMatchObject({ code: "mfa_challenge_expired" });
  });

  it("a recovery code works once (with or without the dash, any case)", async () => {
    const e = await enrolled();
    const rc = e.recoveryCodes[0];
    await completeChallenge(await createChallenge(e.userId), rc.replace("-", "").toUpperCase(), {});
    await expect(completeChallenge(await createChallenge(e.userId), rc, {})).rejects.toMatchObject({ code: "invalid_mfa_code" });
    expect((await mfaStatus(e.userId)).recoveryCodesLeft).toBe(9);
  });

  it("regenerating recovery codes invalidates the old ones", async () => {
    const e = await enrolled();
    const { recoveryCodes } = await regenerateRecoveryCodes(e.userId, code(e.secret, 0));
    await expect(completeChallenge(await createChallenge(e.userId), e.recoveryCodes[1], {})).rejects.toMatchObject({ code: "invalid_mfa_code" });
    await completeChallenge(await createChallenge(e.userId), recoveryCodes[0], {});
  });

  it("wrong codes count towards the email's lockout", async () => {
    const e = await enrolled();
    for (let i = 0; i < MAX_FAILURES; i++) {
      await expect(completeChallenge(await createChallenge(e.userId), "000000", {})).rejects.toMatchObject({ status: 401 });
    }
    await expect(assertNotLocked(e.email)).rejects.toMatchObject({ status: 429, code: "account_locked" });
  });
});

describe("Lockout", () => {
  it("locks after the limit, for existing and unknown emails alike, and a success clears it", async () => {
    const existing = (await makeUser()).email;
    const unknown = `${randomUUID()}@nowhere.test`;
    for (const email of [existing, unknown]) {
      for (let i = 1; i < MAX_FAILURES; i++) expect(await recordLoginFailure(email)).toBe(false);
      await assertNotLocked(email);
      expect(await recordLoginFailure(email)).toBe(true);
      await expect(assertNotLocked(email)).rejects.toMatchObject({ status: 429, code: "account_locked" });
      await expect(assertNotLocked(email.toUpperCase())).rejects.toMatchObject({ status: 429 });
    }
    await clearLoginFailures(existing);
    await assertNotLocked(existing);
    expect(await query("SELECT 1 FROM audit_logs WHERE action='auth.account_locked' AND metadata->>'email'=$1", [existing])).toHaveLength(1);
  });

  it("the lock expires, and failures older than the window no longer count", async () => {
    const email = `${randomUUID()}@nowhere.test`;
    for (let i = 0; i < MAX_FAILURES; i++) await recordLoginFailure(email);
    await query("UPDATE login_failures SET locked_until=now() - interval '1 second' WHERE email=$1", [email]);
    await assertNotLocked(email);
    for (let i = 1; i < MAX_FAILURES; i++) await recordLoginFailure(email);
    await query("UPDATE login_failures SET last_failed_at=now() - interval '20 minutes' WHERE email=$1", [email]);
    expect(await recordLoginFailure(email)).toBe(false); // counter restarted at 1
  });

  it("concurrent failures lock exactly once", async () => {
    const email = `${randomUUID()}@nowhere.test`;
    const r = await Promise.all(Array.from({ length: MAX_FAILURES }, () => recordLoginFailure(email)));
    expect(r.filter(Boolean)).toHaveLength(1);
  });
});

describe("Platform roles require MFA", () => {
  it("a platform role is unusable from a session without MFA, usable after; sessions are 12 hours", async () => {
    const u = await makeUser("Support");
    await grantPlatformRole({ userId: u.userId, role: "support", grantedBy: null });
    const plain = await createSession(u.userId);
    expect(plain.expires.getTime() - Date.now()).toBeLessThanOrEqual(12 * 3600_000);
    const user = (await userFromToken(plain.token))!;
    expect(canUsePlatform(user, "platform.health.view")).toBe(false);
    expect(() => requirePlatformPermission(user, "platform.health.view")).toThrow(expect.objectContaining({ status: 403, code: "mfa_required" }));

    const { secret } = await startEnrollment(u.userId, u.email, PASSWORD);
    await confirmEnrollment(u.userId, code(secret, -1), plain.token);
    const verified = (await userFromToken(plain.token))!;
    expect(canUsePlatform(verified, "platform.health.view")).toBe(true);
    expect(canUsePlatform(verified, "platform.roles.manage")).toBe(false); // MFA never widens the role
    await expect(disableMfa(u.userId, PASSWORD, code(secret, 0))).rejects.toMatchObject({ status: 409 });
    await query("DELETE FROM platform_roles WHERE user_id=$1", [u.userId]);
  });

  it("customer sessions keep the normal lifetime; a customer can turn MFA off with password and code", async () => {
    const e = await enrolled();
    expect(e.own.expires.getTime() - Date.now()).toBeGreaterThan(29 * 86400_000);
    await expect(disableMfa(e.userId, "wrong-password", code(e.secret, 0))).rejects.toMatchObject({ status: 401 });
    await expect(disableMfa(e.userId, PASSWORD, "000000")).rejects.toMatchObject({ code: "invalid_mfa_code" });
    await disableMfa(e.userId, PASSWORD, code(e.secret, 0));
    expect((await mfaStatus(e.userId)).enabled).toBe(false);
    expect((await userFromToken(e.own.token))!.mfaVerified).toBe(false);
  });
});

describe("Review fixes", () => {
  it("a locked email cannot finish sign-in, even with a challenge opened before the lock", async () => {
    const e = await enrolled();
    const opened = await Promise.all(Array.from({ length: 3 }, () => createChallenge(e.userId)));
    for (let i = 0; i < MAX_FAILURES; i++) await recordLoginFailure(e.email);
    // The lock voids the pending challenges, so they stay unusable even after it expires.
    await expect(completeChallenge(opened[0], code(e.secret, 0), {})).rejects.toMatchObject({ code: "mfa_challenge_expired" });
    // A challenge that slipped in at the moment of the lock is refused while the lock holds.
    const late = await createChallenge(e.userId);
    await expect(completeChallenge(late, code(e.secret, 0), {})).rejects.toMatchObject({ status: 429, code: "account_locked" });
    await clearLoginFailures(e.email);
    await expect(completeChallenge(opened[1], code(e.secret, 0), {})).rejects.toMatchObject({ code: "mfa_challenge_expired" });
    await completeChallenge(late, code(e.secret, 0), {}); // still valid once the lock is gone
  });
});

describe("Review fixes (sessions and housekeeping)", () => {
  it("granting a platform role caps the person's existing long sessions to 12 hours", async () => {
    const u = await makeUser("Promoted customer");
    const s = await createSession(u.userId);
    expect(s.expires.getTime() - Date.now()).toBeGreaterThan(29 * 86400_000);
    await grantPlatformRole({ userId: u.userId, role: "readonly", grantedBy: null });
    const row = await queryOne<{ ms: number }>("SELECT extract(epoch FROM expires_at - now()) * 1000 AS ms FROM sessions WHERE user_id=$1", [u.userId]);
    expect(Number(row!.ms)).toBeLessThanOrEqual(12 * 3600_000 + 1000);
    await query("DELETE FROM platform_roles WHERE user_id=$1", [u.userId]);
  });

  it("stale failure rows are pruned; active locks are kept", async () => {
    const stale = `${randomUUID()}@nowhere.test`;
    const locked = `${randomUUID()}@nowhere.test`;
    await recordLoginFailure(stale);
    await query("UPDATE login_failures SET last_failed_at=now() - interval '2 days' WHERE email=$1", [stale]);
    for (let i = 0; i < MAX_FAILURES; i++) await recordLoginFailure(locked);
    await query("UPDATE login_failures SET last_failed_at=now() - interval '2 days' WHERE email=$1", [locked]);
    await pruneLoginFailures();
    expect(await query("SELECT 1 FROM login_failures WHERE email=$1", [stale])).toHaveLength(0);
    await expect(assertNotLocked(locked)).rejects.toMatchObject({ status: 429 });
  });
});
