/**
 * Multi-factor authentication (TOTP authenticator apps plus one-time recovery codes).
 *
 * - Enrollment: startEnrollment (password re-check) stores a new encrypted secret, not yet active; confirmEnrollment
 *   with a valid code activates it, returns recovery codes once, marks the current session MFA-verified and signs out
 *   every other session.
 * - Sign-in: when MFA is enabled, a correct password yields a short-lived challenge instead of a session;
 *   completeChallenge with a valid code (or an unused recovery code) creates the session.
 * - Codes cannot be replayed: a TOTP step at or below the last accepted one is refused.
 * - Platform roles require MFA: their permissions are only usable from an MFA-verified session (roles.ts), and MFA
 *   cannot be turned off while the user holds a platform role.
 */
import { randomBytes } from "node:crypto";
import { query, queryOne, transaction, type Queryable } from "../db";
import { AppError, conflict } from "../errors";
import { audit } from "../audit";
import { decryptSecret, encryptSecret, randomToken, sha256 } from "../security/crypto";
import { verifyPassword } from "./password";
import { generateTotpSecret, matchTotp, otpauthUri } from "./totp";
import { assertNotLocked, clearLoginFailures, recordLoginFailure } from "./lockout";
import { createSession, PLATFORM_SESSION_HOURS } from "./session";
import { getPlatformRole } from "../platform/role-store";
import { platformAudit } from "../platform/audit";

export const CHALLENGE_MINUTES = 5;
export const CHALLENGE_MAX_ATTEMPTS = 5;
export const RECOVERY_CODE_COUNT = 10;

const invalidCode = () => new AppError(401, "invalid_mfa_code", "That code is not correct. Check your authenticator app and try again.");

export async function mfaStatus(userId: string) {
  const r = await queryOne<{ enabled: boolean; left: number }>(
    `SELECT (m.enabled_at IS NOT NULL) AS enabled,
            (SELECT count(*)::int FROM mfa_recovery_codes rc WHERE rc.user_id=$1 AND rc.used_at IS NULL) AS left
       FROM (SELECT 1) one LEFT JOIN user_mfa m ON m.user_id=$1`, [userId]);
  return { enabled: !!r?.enabled, recoveryCodesLeft: r?.left ?? 0, requiredByPlatformRole: (await getPlatformRole(userId)) !== null };
}

export async function isMfaEnabled(userId: string, c?: Queryable): Promise<boolean> {
  return !!(await queryOne("SELECT 1 FROM user_mfa WHERE user_id=$1 AND enabled_at IS NOT NULL", [userId], c));
}

async function checkPassword(userId: string, password: string) {
  const u = await queryOne<{ password_hash: string }>("SELECT password_hash FROM users WHERE id=$1", [userId]);
  if (!u || !(await verifyPassword(password, u.password_hash))) throw new AppError(401, "invalid_credentials", "Your current password is not correct");
}

/** Starts (or restarts) enrollment. Refused while MFA is already enabled. */
export async function startEnrollment(userId: string, email: string, password: string) {
  await checkPassword(userId, password);
  const secret = generateTotpSecret();
  const res = await queryOne(
    `INSERT INTO user_mfa(user_id, secret_enc) VALUES ($1,$2)
     ON CONFLICT (user_id) DO UPDATE SET secret_enc=EXCLUDED.secret_enc, last_used_step=NULL, created_at=now() WHERE user_mfa.enabled_at IS NULL
     RETURNING 1`, [userId, encryptSecret(secret)]);
  if (!res) throw conflict("Two-step verification is already on");
  return { secret, otpauthUri: otpauthUri(secret, email) };
}

function newRecoveryCodes(): string[] {
  // 10 characters from an unambiguous alphabet, shown as xxxxx-xxxxx.
  const alphabet = "abcdefghjkmnpqrstuvwxyz23456789";
  return Array.from({ length: RECOVERY_CODE_COUNT }, () => {
    const b = randomBytes(10);
    const s = Array.from(b, (x) => alphabet[x % alphabet.length]).join("");
    return `${s.slice(0, 5)}-${s.slice(5)}`;
  });
}
const hashRecovery = (code: string) => sha256(code.trim().toLowerCase().replace(/[^a-z0-9]/g, ""));

/**
 * Accepts a TOTP code for the user's secret (pending or enabled, per `enabledOnly`), recording the step so it cannot be
 * reused. Returns false for a wrong or replayed code.
 */
async function acceptTotp(userId: string, code: string, enabledOnly: boolean, c: Queryable): Promise<boolean> {
  const m = await queryOne<{ secret_enc: string; last_used_step: string | null }>(
    `SELECT secret_enc, last_used_step FROM user_mfa WHERE user_id=$1 AND ${enabledOnly ? "enabled_at IS NOT NULL" : "enabled_at IS NULL"} FOR UPDATE`, [userId], c);
  if (!m) return false;
  const step = matchTotp(decryptSecret(m.secret_enc), code);
  if (step === null || (m.last_used_step !== null && step <= Number(m.last_used_step))) return false;
  await query("UPDATE user_mfa SET last_used_step=$2 WHERE user_id=$1", [userId, step], c);
  return true;
}

async function acceptRecoveryCode(userId: string, code: string, c: Queryable): Promise<boolean> {
  if (!/^[a-z0-9]{5}-?[a-z0-9]{5}$/i.test(code.trim())) return false;
  return !!(await queryOne("UPDATE mfa_recovery_codes SET used_at=now() WHERE user_id=$1 AND code_hash=$2 AND used_at IS NULL RETURNING 1",
    [userId, hashRecovery(code)], c));
}

/** Confirms enrollment with a code from the app. Returns the recovery codes (shown once). */
export async function confirmEnrollment(userId: string, code: string, currentToken: string | null, ip?: string | null) {
  const result = await transaction(async (c) => {
    if (!(await acceptTotp(userId, code, false, c))) throw invalidCode();
    await query("UPDATE user_mfa SET enabled_at=now() WHERE user_id=$1", [userId], c);
    const codes = newRecoveryCodes();
    await query("DELETE FROM mfa_recovery_codes WHERE user_id=$1", [userId], c);
    for (const rc of codes) await query("INSERT INTO mfa_recovery_codes(user_id, code_hash) VALUES ($1,$2)", [userId, hashRecovery(rc)], c);
    const tokenHash = currentToken ? sha256(currentToken) : null;
    const revoked = await query("DELETE FROM sessions WHERE user_id=$1 AND ($2::text IS NULL OR token_hash <> $2) RETURNING 1", [userId, tokenHash], c);
    if (tokenHash) {
      // This session just proved the second factor. Platform-role sessions are also capped at the shorter lifetime.
      const platform = (await getPlatformRole(userId, c)) !== null;
      await query(`UPDATE sessions SET mfa_verified=true${platform ? ", expires_at=LEAST(expires_at, now() + make_interval(hours => $3))" : ""} WHERE token_hash=$1 AND user_id=$2`,
        platform ? [tokenHash, userId, PLATFORM_SESSION_HOURS] : [tokenHash, userId], c);
    }
    if ((await getPlatformRole(userId, c)) !== null) {
      await platformAudit({ actorUserId: userId, action: "platform.mfa.enabled", targetType: "user", targetId: userId, metadata: { otherSessionsRevoked: revoked.length }, ip }, c);
    }
    return { recoveryCodes: codes, otherSessionsRevoked: revoked.length };
  });
  await audit({ userId, actorType: "user", action: "auth.mfa_enabled", metadata: { otherSessionsRevoked: result.otherSessionsRevoked }, ip });
  return result;
}

/** Turns MFA off (password and a current code required). Refused while the user holds a platform role. */
export async function disableMfa(userId: string, password: string, code: string, ip?: string | null) {
  await checkPassword(userId, password);
  if ((await getPlatformRole(userId)) !== null) throw conflict("Two-step verification is required for platform roles and cannot be turned off");
  await transaction(async (c) => {
    if (!(await acceptTotp(userId, code, true, c)) && !(await acceptRecoveryCode(userId, code, c))) throw invalidCode();
    await query("DELETE FROM user_mfa WHERE user_id=$1", [userId], c);
    await query("DELETE FROM mfa_recovery_codes WHERE user_id=$1", [userId], c);
    await query("UPDATE sessions SET mfa_verified=false WHERE user_id=$1", [userId], c);
  });
  await audit({ userId, actorType: "user", action: "auth.mfa_disabled", ip });
  return { ok: true };
}

/** Replaces all recovery codes (a current authenticator code is required). */
export async function regenerateRecoveryCodes(userId: string, code: string, ip?: string | null) {
  const codes = await transaction(async (c) => {
    if (!(await acceptTotp(userId, code, true, c))) throw invalidCode();
    const fresh = newRecoveryCodes();
    await query("DELETE FROM mfa_recovery_codes WHERE user_id=$1", [userId], c);
    for (const rc of fresh) await query("INSERT INTO mfa_recovery_codes(user_id, code_hash) VALUES ($1,$2)", [userId, hashRecovery(rc)], c);
    if ((await getPlatformRole(userId, c)) !== null) {
      await platformAudit({ actorUserId: userId, action: "platform.mfa.recovery_codes_regenerated", targetType: "user", targetId: userId, ip }, c);
    }
    return fresh;
  });
  await audit({ userId, actorType: "user", action: "auth.mfa_recovery_regenerated", ip });
  return { recoveryCodes: codes };
}

/** After a correct password for an MFA-enabled account: a challenge token for the second step (no session yet). */
export async function createChallenge(userId: string): Promise<string> {
  await query("DELETE FROM mfa_challenges WHERE expires_at < now()");
  const token = randomToken(32);
  await query("INSERT INTO mfa_challenges(token_hash, user_id, expires_at) VALUES ($1,$2, now() + make_interval(mins => $3))",
    [sha256(token), userId, CHALLENGE_MINUTES]);
  return token;
}

/**
 * Second sign-in step. A wrong code counts towards both the challenge's attempt limit and the email's lockout.
 * Returns the new session on success.
 */
export async function completeChallenge(token: string, code: string, meta: { ip?: string | null; userAgent?: string | null }) {
  if (!token || token.length > 200) throw new AppError(401, "mfa_challenge_expired", "Your sign-in expired. Please sign in again.");
  // A locked email cannot finish signing in, whatever challenges were opened before the lock.
  const owner = await queryOne<{ email: string }>("SELECT u.email FROM mfa_challenges ch JOIN users u ON u.id=ch.user_id WHERE ch.token_hash=$1", [sha256(token)]);
  if (owner) await assertNotLocked(owner.email);
  const outcome = await transaction(async (c) => {
    const ch = await queryOne<{ user_id: string; attempts: number; email: string; last_workspace_id: string | null }>(
      `SELECT ch.user_id, ch.attempts, u.email, u.last_workspace_id FROM mfa_challenges ch JOIN users u ON u.id=ch.user_id
        WHERE ch.token_hash=$1 AND ch.expires_at > now() FOR UPDATE OF ch`, [sha256(token)], c);
    if (!ch || ch.attempts >= CHALLENGE_MAX_ATTEMPTS) return { kind: "expired" as const };
    const ok = (await acceptTotp(ch.user_id, code, true, c)) || (await acceptRecoveryCode(ch.user_id, code, c));
    if (!ok) {
      await query("UPDATE mfa_challenges SET attempts=attempts+1 WHERE token_hash=$1", [sha256(token)], c);
      return { kind: "wrong" as const, email: ch.email };
    }
    await query("DELETE FROM mfa_challenges WHERE token_hash=$1", [sha256(token)], c);
    return { kind: "ok" as const, userId: ch.user_id, email: ch.email, workspaceId: ch.last_workspace_id };
  });
  if (outcome.kind === "expired") throw new AppError(401, "mfa_challenge_expired", "Your sign-in expired. Please sign in again.");
  if (outcome.kind === "wrong") {
    await recordLoginFailure(outcome.email, meta.ip);
    throw invalidCode();
  }
  await clearLoginFailures(outcome.email);
  const session = await createSession(outcome.userId, meta, { mfaVerified: true });
  const role = await getPlatformRole(outcome.userId);
  if (role) await platformAudit({ actorUserId: outcome.userId, action: "platform.session.started", targetType: "user", targetId: outcome.userId, metadata: { role }, ip: meta.ip });
  await audit({ workspaceId: outcome.workspaceId, userId: outcome.userId, actorType: "user", action: "auth.login", metadata: { mfa: true }, ip: meta.ip });
  return { session, userId: outcome.userId };
}
