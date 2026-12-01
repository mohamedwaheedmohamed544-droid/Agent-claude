/**
 * Admin panel configuration, read from the deployment's environment (set in Vercel → Settings → Environment Variables).
 * The panel is served at /admin-panel on the platform's domain.
 *
 *   ADMIN_PANEL_USERNAME   the administrator's username
 *   ADMIN_PANEL_PASSWORD   the administrator's password (at least 12 characters)
 *   ADMIN_PANEL_SETUP_CODE one-time code required to enroll the first authenticator (at least 16 characters); only
 *                          someone with access to the deployment's settings can claim the panel's second factor
 *
 * NEXUS_ENCRYPTION_KEY must also be set (it protects the authenticator secret). If anything is missing or too weak the
 * panel stays closed; nothing falls back to a default credential.
 */
import { createHmac, timingSafeEqual } from "node:crypto";

export const ADMIN_COOKIE = "nexus_admin";
export const ADMIN_MIN_PASSWORD_LENGTH = 12;
export const ADMIN_SESSION_HOURS = 12;
export const ADMIN_MIN_SETUP_CODE_LENGTH = 16;


export type AdminPanelConfig =
  | { ok: true; username: string; password: string }
  | { ok: false; problem: "no_credentials" | "weak_password" | "no_encryption_key" };

export function adminPanelConfig(env: Record<string, string | undefined> = process.env): AdminPanelConfig {
  const username = env.ADMIN_PANEL_USERNAME?.trim() ?? "";
  const password = env.ADMIN_PANEL_PASSWORD ?? "";
  if (!username || !password) return { ok: false, problem: "no_credentials" };
  if (password.length < ADMIN_MIN_PASSWORD_LENGTH) return { ok: false, problem: "weak_password" };
  if (!env.NEXUS_ENCRYPTION_KEY) return { ok: false, problem: "no_encryption_key" };
  return { ok: true, username, password };
}

const digest = (s: string) => createHmac("sha256", "nexus-admin-compare").update(s).digest();

/** The configured setup code, or null when it is missing or too short (enrollment then stays closed). */
export function adminSetupCode(env: Record<string, string | undefined> = process.env): string | null {
  const c = env.ADMIN_PANEL_SETUP_CODE?.trim() ?? "";
  return c.length >= ADMIN_MIN_SETUP_CODE_LENGTH ? c : null;
}

/** Constant-time comparison with the configured setup code. */
export function setupCodeMatches(submitted: string, env: Record<string, string | undefined> = process.env): boolean {
  const want = adminSetupCode(env);
  if (!want) return false;
  return timingSafeEqual(digest(submitted.trim()), digest(want));
}

/** Constant-time comparison of the submitted credentials with the configured ones. */
export function credentialsMatch(cfg: { username: string; password: string }, username: string, password: string): boolean {
  const userOk = timingSafeEqual(digest(username.trim()), digest(cfg.username));
  const passOk = timingSafeEqual(digest(password), digest(cfg.password));
  return userOk && passOk;
}

/**
 * Keyed fingerprint of the configured credentials, stored with each session. Changing the username or password in the
 * environment changes it, which ends every existing session. Keyed with the encryption key, so a database copy alone
 * cannot be used to test password guesses.
 */
export function credentialFingerprint(cfg: { username: string; password: string }, env: Record<string, string | undefined> = process.env): string {
  return createHmac("sha256", `nexus-admin-fp:${env.NEXUS_ENCRYPTION_KEY ?? ""}`).update(`${cfg.username}\u0000${cfg.password}`).digest("hex");
}
