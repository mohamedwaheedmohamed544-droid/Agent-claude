/**
 * Admin panel sign-in and second factor.
 *
 * - Sign-in: the username and password configured in the environment (config.ts). Wrong attempts are counted per IP
 *   address; five within 15 minutes lock that address for 15 minutes. A correct sign-in opens a session that is NOT yet
 *   allowed to do anything in the panel.
 * - Second factor (inside the panel, mandatory): the first enrollment needs the one-time setup code from the deployment
 *   environment (ADMIN_PANEL_SETUP_CODE), so knowing the password is not enough to claim the panel. The panel then shows
 *   a QR code to scan with an authenticator app; confirming a code turns it on and returns ten one-time recovery codes. On every later sign-in the
 *   panel asks for a current code (or a recovery code) before it shows anything. Codes cannot be replayed.
 * - Sessions last 12 hours, are stored hashed, and end when the configured credentials change, on sign-out, or when the
 *   second factor is reset.
 * - Every sign-in, failure, lock and second-factor change is written to the platform audit log.
 */
import { randomBytes } from "node:crypto";
import QRCode from "qrcode";
import { query, queryOne, transaction, type Queryable } from "../db";
import { AppError, conflict, notFound } from "../errors";
import { decryptSecret, encryptSecret, randomToken, sha256 } from "../security/crypto";
import { generateTotpSecret, matchTotp, otpauthUri } from "../auth/totp";
import { assertNotLocked, clearLoginFailures, recordLoginFailure } from "../auth/lockout";
import { platformAudit } from "../platform/audit";
import { ADMIN_SESSION_HOURS, adminPanelConfig, adminSetupCode, credentialFingerprint, credentialsMatch, setupCodeMatches } from "./config";

export const ADMIN_ACTOR = "admin-panel";
export const RECOVERY_CODE_COUNT = 10;

/** enrollAllowed: this session proved the setup code (or just reset the second factor itself) and may enroll. */
export interface AdminSession { tokenHash: string; mfaVerified: boolean; enrollAllowed: boolean; expiresAt: Date }

const invalidCode = () => new AppError(401, "invalid_mfa_code", "That code is not correct. Check your authenticator app and try again.");
const lockKey = (ip: string | null | undefined) => `admin-panel:${ip || "unknown"}`;

function requireConfig() {
  const cfg = adminPanelConfig();
  if (!cfg.ok) throw notFound();
  return cfg;
}

/** Checks the credentials and opens a session that still has to pass the second factor. */
export async function adminLogin(username: string, password: string, meta: { ip?: string | null; userAgent?: string | null } = {}) {
  const cfg = requireConfig();
  await assertNotLocked(lockKey(meta.ip));
  if (!credentialsMatch(cfg, username, password)) {
    const locked = await recordLoginFailure(lockKey(meta.ip), meta.ip);
    await platformAudit({ actorLabel: ADMIN_ACTOR, action: locked ? "platform.admin.locked" : "platform.admin.login_failed", ip: meta.ip ?? null });
    throw new AppError(401, "invalid_credentials", "Wrong username or password.");
  }
  await clearLoginFailures(lockKey(meta.ip));
  const token = randomToken(32);
  const expiresAt = new Date(Date.now() + ADMIN_SESSION_HOURS * 3600_000);
  await query("DELETE FROM admin_panel_sessions WHERE expires_at < now()");
  await query("INSERT INTO admin_panel_sessions(token_hash, credential_fp, expires_at, ip, user_agent) VALUES ($1,$2,$3,$4,$5)",
    [sha256(token), credentialFingerprint(cfg), expiresAt, meta.ip ?? null, meta.userAgent?.slice(0, 300) ?? null]);
  await platformAudit({ actorLabel: ADMIN_ACTOR, action: "platform.admin.login", ip: meta.ip ?? null });
  return { token, expiresAt };
}

/** The session for a cookie value, or null (unknown, expired, or opened with credentials that have since changed). */
export async function getAdminSession(token: string | null | undefined): Promise<AdminSession | null> {
  if (!token || token.length > 200) return null;
  const cfg = adminPanelConfig();
  if (!cfg.ok) return null;
  const r = await queryOne<{ token_hash: string; mfa_verified: boolean; enroll_allowed: boolean; expires_at: Date }>(
    "SELECT token_hash, mfa_verified, enroll_allowed, expires_at FROM admin_panel_sessions WHERE token_hash=$1 AND expires_at > now() AND credential_fp=$2",
    [sha256(token), credentialFingerprint(cfg)]);
  return r ? { tokenHash: r.token_hash, mfaVerified: r.mfa_verified, enrollAllowed: r.enroll_allowed, expiresAt: r.expires_at } : null;
}

export async function adminLogout(token: string | null | undefined, ip?: string | null): Promise<void> {
  if (!token) return;
  const gone = await query("DELETE FROM admin_panel_sessions WHERE token_hash=$1 RETURNING 1", [sha256(token)]);
  if (gone.length) await platformAudit({ actorLabel: ADMIN_ACTOR, action: "platform.admin.logout", ip: ip ?? null });
}

export async function adminMfaState(): Promise<{ enabled: boolean; recoveryCodesLeft: number }> {
  const r = await queryOne<{ enabled: boolean; left: number }>(
    `SELECT EXISTS (SELECT 1 FROM admin_panel_mfa WHERE enabled_at IS NOT NULL) AS enabled,
            (SELECT count(*)::int FROM admin_panel_recovery_codes WHERE used_at IS NULL) AS left`);
  return { enabled: !!r?.enabled, recoveryCodesLeft: r?.left ?? 0 };
}

/**
 * Starts (or restarts) the second-factor set-up: a new secret, its otpauth link and a QR code image (PNG data URL) to
 * scan with an authenticator app. Refused once the second factor is on. A session that may not enroll yet must first
 * present the setup code; wrong codes count towards the same per-address lock as wrong passwords.
 */
export async function startAdminMfaSetup(session: AdminSession, setupCode?: string | null, ip?: string | null): Promise<{ secret: string; otpauthUri: string; qrCode: string }> {
  requireConfig();
  if ((await adminMfaState()).enabled) throw conflict("Two-step verification is already on");
  if (!session.enrollAllowed) {
    if (!adminSetupCode()) throw new AppError(403, "setup_code_not_configured", "Set ADMIN_PANEL_SETUP_CODE (at least 16 characters) in the deployment settings, redeploy, then enter it here.");
    if (!setupCode) throw new AppError(403, "setup_code_required", "Enter the setup code from the deployment settings to set up two-step verification.");
    await assertNotLocked(lockKey(ip));
    if (!setupCodeMatches(setupCode)) {
      const locked = await recordLoginFailure(lockKey(ip), ip);
      if (locked) await query("DELETE FROM admin_panel_sessions WHERE token_hash=$1", [session.tokenHash]);
      await platformAudit({ actorLabel: ADMIN_ACTOR, action: locked ? "platform.admin.locked" : "platform.admin.setup_code_failed", ip: ip ?? null });
      throw new AppError(403, "invalid_setup_code", "That setup code is not correct.");
    }
    await clearLoginFailures(lockKey(ip));
    await query("UPDATE admin_panel_sessions SET enroll_allowed=true WHERE token_hash=$1", [session.tokenHash]);
    await platformAudit({ actorLabel: ADMIN_ACTOR, action: "platform.admin.setup_code_accepted", ip: ip ?? null });
  }
  const secret = generateTotpSecret();
  const res = await queryOne(
    `INSERT INTO admin_panel_mfa(id, secret_enc) VALUES (1, $1)
     ON CONFLICT (id) DO UPDATE SET secret_enc=EXCLUDED.secret_enc, last_used_step=NULL, created_at=now() WHERE admin_panel_mfa.enabled_at IS NULL
     RETURNING 1`, [encryptSecret(secret)]);
  if (!res) throw conflict("Two-step verification is already on");
  const uri = otpauthUri(secret, "Admin panel", "Nexus AI Admin");
  const qrCode = await QRCode.toDataURL(uri, { errorCorrectionLevel: "M", margin: 1, width: 256 });
  return { secret, otpauthUri: uri, qrCode };
}

async function acceptTotp(code: string, enabled: boolean, c: Queryable): Promise<boolean> {
  const m = await queryOne<{ secret_enc: string; last_used_step: string | null }>(
    `SELECT secret_enc, last_used_step FROM admin_panel_mfa WHERE id=1 AND ${enabled ? "enabled_at IS NOT NULL" : "enabled_at IS NULL"} FOR UPDATE`, [], c);
  if (!m) return false;
  const step = matchTotp(decryptSecret(m.secret_enc), code);
  if (step === null || (m.last_used_step !== null && step <= Number(m.last_used_step))) return false;
  await query("UPDATE admin_panel_mfa SET last_used_step=$1 WHERE id=1", [step], c);
  return true;
}

const hashRecovery = (code: string) => sha256(`admin:${code.trim().toLowerCase().replace(/[^a-z0-9]/g, "")}`);

async function acceptRecoveryCode(code: string, c: Queryable): Promise<boolean> {
  if (!/^[a-z0-9]{5}-?[a-z0-9]{5}$/i.test(code.trim())) return false;
  return !!(await queryOne("UPDATE admin_panel_recovery_codes SET used_at=now() WHERE code_hash=$1 AND used_at IS NULL RETURNING 1", [hashRecovery(code)], c));
}

async function replaceRecoveryCodes(c: Queryable): Promise<string[]> {
  const alphabet = "abcdefghjkmnpqrstuvwxyz23456789";
  const codes = Array.from({ length: RECOVERY_CODE_COUNT }, () => {
    const s = Array.from(randomBytes(10), (x) => alphabet[x % alphabet.length]).join("");
    return `${s.slice(0, 5)}-${s.slice(5)}`;
  });
  await query("DELETE FROM admin_panel_recovery_codes", [], c);
  for (const rc of codes) await query("INSERT INTO admin_panel_recovery_codes(code_hash) VALUES ($1)", [hashRecovery(rc)], c);
  return codes;
}

/** Confirms the set-up with a code from the app: turns the second factor on, verifies this session, ends all others. */
export async function enableAdminMfa(session: AdminSession, code: string, ip?: string | null): Promise<{ recoveryCodes: string[] }> {
  requireConfig();
  return transaction(async (c) => {
    const allowed = await queryOne<{ ok: boolean }>("SELECT enroll_allowed AS ok FROM admin_panel_sessions WHERE token_hash=$1 FOR UPDATE", [session.tokenHash], c);
    if (!allowed?.ok) throw new AppError(403, "enrollment_not_allowed", "Enter the setup code before setting up two-step verification.");
    if (!(await acceptTotp(code, false, c))) throw invalidCode();
    await query("UPDATE admin_panel_mfa SET enabled_at=now() WHERE id=1", [], c);
    const recoveryCodes = await replaceRecoveryCodes(c);
    await query("UPDATE admin_panel_sessions SET mfa_verified=true, enroll_allowed=false WHERE token_hash=$1", [session.tokenHash], c);
    const ended = await query("DELETE FROM admin_panel_sessions WHERE token_hash <> $1 RETURNING 1", [session.tokenHash], c);
    await platformAudit({ actorLabel: ADMIN_ACTOR, action: "platform.admin.mfa_enabled", metadata: { otherSessionsEnded: ended.length }, ip: ip ?? null }, c);
    return { recoveryCodes };
  });
}

/**
 * The second step of every sign-in once the second factor is on: a current code or an unused recovery code. Wrong codes
 * count towards the same per-address lock as wrong passwords; a lock also ends this session.
 */
export async function verifyAdminMfa(session: AdminSession, code: string, ip?: string | null): Promise<{ usedRecoveryCode: boolean }> {
  requireConfig();
  await assertNotLocked(lockKey(ip));
  const outcome = await transaction(async (c) => {
    if (await acceptTotp(code, true, c)) return "totp" as const;
    if (await acceptRecoveryCode(code, c)) return "recovery" as const;
    return null;
  });
  if (!outcome) {
    const locked = await recordLoginFailure(lockKey(ip), ip);
    if (locked) await query("DELETE FROM admin_panel_sessions WHERE token_hash=$1", [session.tokenHash]);
    await platformAudit({ actorLabel: ADMIN_ACTOR, action: locked ? "platform.admin.locked" : "platform.admin.mfa_failed", ip: ip ?? null });
    throw invalidCode();
  }
  await clearLoginFailures(lockKey(ip));
  await query("UPDATE admin_panel_sessions SET mfa_verified=true WHERE token_hash=$1", [session.tokenHash]);
  await platformAudit({ actorLabel: ADMIN_ACTOR, action: "platform.admin.mfa_verified", metadata: { recoveryCode: outcome === "recovery" }, ip: ip ?? null });
  return { usedRecoveryCode: outcome === "recovery" };
}

/** New recovery codes (a current authenticator code is required). */
export async function regenerateAdminRecoveryCodes(code: string, ip?: string | null): Promise<{ recoveryCodes: string[] }> {
  return transaction(async (c) => {
    if (!(await acceptTotp(code, true, c))) throw invalidCode();
    const recoveryCodes = await replaceRecoveryCodes(c);
    await platformAudit({ actorLabel: ADMIN_ACTOR, action: "platform.admin.recovery_codes_regenerated", ip: ip ?? null }, c);
    return { recoveryCodes };
  });
}

/**
 * Removes the second factor (a current code or recovery code is required) so it can be set up again, e.g. on a new
 * phone. Every session, this one included, must pass the new set-up before using the panel again.
 */
export async function resetAdminMfa(code: string, ip?: string | null, opts: { label?: string; skipCode?: boolean; reason?: string; sessionTokenHash?: string } = {}): Promise<void> {
  await transaction(async (c) => {
    if (!opts.skipCode && !(await acceptTotp(code, true, c)) && !(await acceptRecoveryCode(code, c))) throw invalidCode();
    await query("DELETE FROM admin_panel_mfa", [], c);
    await query("DELETE FROM admin_panel_recovery_codes", [], c);
    await query("UPDATE admin_panel_sessions SET mfa_verified=false, enroll_allowed=false", [], c);
    // The session that just proved the old factor may enroll the new one without the setup code; nobody else may.
    if (opts.sessionTokenHash) await query("UPDATE admin_panel_sessions SET enroll_allowed=true WHERE token_hash=$1", [opts.sessionTokenHash], c);
    await platformAudit({ actorLabel: opts.label ?? ADMIN_ACTOR, action: "platform.admin.mfa_reset", reason: opts.reason ?? null, ip: ip ?? null }, c);
  });
}

/** Ends every admin panel session (command line). */
export async function endAllAdminSessions(label = "cli", reason?: string): Promise<number> {
  const n = (await query("DELETE FROM admin_panel_sessions RETURNING 1")).length;
  await platformAudit({ actorLabel: label, action: "platform.admin.sessions_ended", reason: reason ?? null, metadata: { sessions: n } });
  return n;
}
