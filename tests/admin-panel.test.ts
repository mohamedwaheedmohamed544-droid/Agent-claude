/**
 * Owner-only admin panel: configuration from the environment, its own domain, sign-in with the configured credentials,
 * per-address lockout, mandatory second factor set up in the panel (QR code), recovery codes, reset, and the audit trail.
 * Real PostgreSQL.
 */
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { randomUUID } from "node:crypto";
import { query, queryOne } from "@/lib/db";
import { adminPanelConfig, credentialsMatch } from "@/lib/admin-panel/config";
import { adminPanelHosts, isAdminHost, isAdminPath, normalizeHost } from "@/lib/admin-panel/hosts";
import {
  adminLogin, adminLogout, adminMfaState, enableAdminMfa, endAllAdminSessions, getAdminSession, regenerateAdminRecoveryCodes,
  resetAdminMfa, startAdminMfaSetup, verifyAdminMfa,
} from "@/lib/admin-panel/auth";
import { timeStep, totpAt } from "@/lib/auth/totp";
import { MAX_FAILURES } from "@/lib/auth/lockout";
import { verifyPlatformAudit } from "@/lib/platform/audit";
import { setCustomerAccountStatus } from "@/lib/platform/accounts";
import { makeUser } from "./helpers";

const USER = "owner";
const PASS = "a-very-long-admin-password";
const saved = { ...process.env };
const ip = () => `198.51.100.${Math.floor(Math.random() * 250)}-${randomUUID().slice(0, 4)}`;
const code = (secret: string, offset = 0) => totpAt(secret, timeStep() + offset);

beforeAll(() => {
  process.env.ADMIN_PANEL_HOST = "admin.example.test";
  process.env.ADMIN_PANEL_USERNAME = USER;
  process.env.ADMIN_PANEL_PASSWORD = PASS;
});
afterAll(() => {
  for (const k of ["ADMIN_PANEL_HOST", "ADMIN_PANEL_USERNAME", "ADMIN_PANEL_PASSWORD"]) {
    if (saved[k] === undefined) delete process.env[k]; else process.env[k] = saved[k];
  }
});
beforeEach(async () => {
  await query("DELETE FROM admin_panel_sessions");
  await query("DELETE FROM admin_panel_mfa");
  await query("DELETE FROM admin_panel_recovery_codes");
});

/** Signs in and turns the second factor on. Returns the secret and the verified session. */
async function enrolled() {
  const { token } = await adminLogin(USER, PASS, { ip: ip() });
  const { secret } = await startAdminMfaSetup();
  const session = (await getAdminSession(token))!;
  const { recoveryCodes } = await enableAdminMfa(session, code(secret, -1));
  return { token, secret, recoveryCodes };
}

describe("Configuration and domain", () => {
  it("stays closed unless host, username, a strong password and the encryption key are all set", () => {
    const base = { ADMIN_PANEL_HOST: "admin.example.com", ADMIN_PANEL_USERNAME: "me", ADMIN_PANEL_PASSWORD: "x".repeat(12), NEXUS_ENCRYPTION_KEY: "k" };
    expect(adminPanelConfig({ ...base }).ok).toBe(true);
    expect(adminPanelConfig({ ...base, ADMIN_PANEL_HOST: "" })).toEqual({ ok: false, problem: "no_host" });
    expect(adminPanelConfig({ ...base, ADMIN_PANEL_USERNAME: " " })).toEqual({ ok: false, problem: "no_credentials" });
    expect(adminPanelConfig({ ...base, ADMIN_PANEL_PASSWORD: "short-pass" })).toEqual({ ok: false, problem: "weak_password" });
    expect(adminPanelConfig({ ...base, NEXUS_ENCRYPTION_KEY: "" })).toEqual({ ok: false, problem: "no_encryption_key" });
  });

  it("matches only the configured domain(s), tolerating case, scheme, path and a trailing dot", () => {
    const hosts = adminPanelHosts("https://Admin.Example.com/login, admin-2.example.com.");
    expect(hosts).toEqual(["admin.example.com", "admin-2.example.com"]);
    expect(isAdminHost("ADMIN.example.com", hosts)).toBe(true);
    expect(isAdminHost("app.example.com", hosts)).toBe(false);
    expect(isAdminHost("anything", [])).toBe(false);
    expect(normalizeHost("localhost:3100")).toBe("localhost:3100");
    expect(["/admin", "/admin/customers", "/api/admin/overview"].every(isAdminPath)).toBe(true);
    expect(["/", "/administrator", "/api/administer", "/settings"].some(isAdminPath)).toBe(false);
  });

  it("compares credentials exactly (username trimmed)", () => {
    expect(credentialsMatch({ username: USER, password: PASS }, ` ${USER} `, PASS)).toBe(true);
    expect(credentialsMatch({ username: USER, password: PASS }, USER, `${PASS} `)).toBe(false);
    expect(credentialsMatch({ username: USER, password: PASS }, "Owner", PASS)).toBe(false);
  });
});

describe("Sign-in", () => {
  it("wrong credentials are refused and audited; five from one address lock that address only", async () => {
    const a = ip();
    await expect(adminLogin(USER, "wrong-password-123", { ip: a })).rejects.toMatchObject({ status: 401, code: "invalid_credentials" });
    for (let i = 1; i < MAX_FAILURES; i++) await adminLogin("nobody", "x", { ip: a }).catch(() => {});
    await expect(adminLogin(USER, PASS, { ip: a })).rejects.toMatchObject({ status: 429, code: "account_locked" });
    expect((await adminLogin(USER, PASS, { ip: ip() })).token).toBeTruthy(); // another address is not affected
    const actions = (await query<{ action: string }>("SELECT action FROM platform_audit_log WHERE ip=$1 ORDER BY id", [a])).map((r) => r.action);
    expect(actions).toEqual([...Array(MAX_FAILURES - 1).fill("platform.admin.login_failed"), "platform.admin.locked"]);
  });

  it("a correct sign-in opens a session that has not passed the second factor; it ends when the password changes", async () => {
    const { token, expiresAt } = await adminLogin(USER, PASS, { ip: ip() });
    expect(expiresAt.getTime() - Date.now()).toBeLessThanOrEqual(12 * 3600_000);
    expect(await getAdminSession(token)).toMatchObject({ mfaVerified: false });
    expect(await queryOne("SELECT 1 FROM admin_panel_sessions WHERE token_hash=$1", [token])).toBeNull(); // stored hashed
    process.env.ADMIN_PANEL_PASSWORD = `${PASS}-rotated`;
    try { expect(await getAdminSession(token)).toBeNull(); } finally { process.env.ADMIN_PANEL_PASSWORD = PASS; }
    expect(await getAdminSession(token)).not.toBeNull();
    await adminLogout(token);
    expect(await getAdminSession(token)).toBeNull();
  });

  it("nothing works when the panel is not configured", async () => {
    delete process.env.ADMIN_PANEL_HOST;
    try {
      await expect(adminLogin(USER, PASS, { ip: ip() })).rejects.toMatchObject({ status: 404 });
      expect(await getAdminSession("anything")).toBeNull();
    } finally { process.env.ADMIN_PANEL_HOST = "admin.example.test"; }
  });
});

describe("Second factor", () => {
  it("set-up returns a scannable QR code and the key; a wrong code is refused; confirming turns it on and ends other sessions", async () => {
    const other = await adminLogin(USER, PASS, { ip: ip() });
    const { token } = await adminLogin(USER, PASS, { ip: ip() });
    const setup = await startAdminMfaSetup();
    expect(setup.qrCode).toMatch(/^data:image\/png;base64,[A-Za-z0-9+/=]{200,}$/);
    expect(setup.otpauthUri).toContain(`secret=${setup.secret}`);
    expect(setup.otpauthUri).toMatch(/^otpauth:\/\/totp\/Nexus%20AI%20Admin/);
    const session = (await getAdminSession(token))!;
    await expect(enableAdminMfa(session, "000000")).rejects.toMatchObject({ code: "invalid_mfa_code" });
    const { recoveryCodes } = await enableAdminMfa(session, code(setup.secret, -1));
    expect(recoveryCodes).toHaveLength(10);
    expect(await getAdminSession(token)).toMatchObject({ mfaVerified: true });
    expect(await getAdminSession(other.token)).toBeNull();
    expect(await adminMfaState()).toEqual({ enabled: true, recoveryCodesLeft: 10 });
    await expect(startAdminMfaSetup()).rejects.toMatchObject({ status: 409 });
    const row = await queryOne<{ secret_enc: string }>("SELECT secret_enc FROM admin_panel_mfa");
    expect(row!.secret_enc).not.toContain(setup.secret); // stored encrypted
  });

  it("every later sign-in needs a code; codes cannot be replayed; recovery codes work once", async () => {
    const { secret, recoveryCodes } = await enrolled();
    const s1 = await adminLogin(USER, PASS, { ip: ip() });
    const sess1 = (await getAdminSession(s1.token))!;
    expect(sess1.mfaVerified).toBe(false);
    await expect(verifyAdminMfa(sess1, code(secret, -1))).rejects.toMatchObject({ code: "invalid_mfa_code" }); // used by enrolment
    await verifyAdminMfa(sess1, code(secret, 0));
    expect(await getAdminSession(s1.token)).toMatchObject({ mfaVerified: true });

    const s2 = await adminLogin(USER, PASS, { ip: ip() });
    const sess2 = (await getAdminSession(s2.token))!;
    expect(await verifyAdminMfa(sess2, recoveryCodes[0].toUpperCase())).toEqual({ usedRecoveryCode: true });
    const s3 = await adminLogin(USER, PASS, { ip: ip() });
    await expect(verifyAdminMfa((await getAdminSession(s3.token))!, recoveryCodes[0])).rejects.toMatchObject({ code: "invalid_mfa_code" });
    expect((await adminMfaState()).recoveryCodesLeft).toBe(9);
  });

  it("wrong codes count towards the address lock, and the lock ends that session", async () => {
    await enrolled();
    const a = ip();
    const s = await adminLogin(USER, PASS, { ip: a });
    const sess = (await getAdminSession(s.token))!;
    for (let i = 0; i < MAX_FAILURES; i++) await verifyAdminMfa(sess, "123456", a).catch(() => {});
    expect(await getAdminSession(s.token)).toBeNull();
    await expect(adminLogin(USER, PASS, { ip: a })).rejects.toMatchObject({ code: "account_locked" });
  });

  it("new recovery codes need a current code; a reset needs a code and sends every session back to set-up", async () => {
    const { token, secret } = await enrolled();
    await expect(regenerateAdminRecoveryCodes("000000")).rejects.toMatchObject({ code: "invalid_mfa_code" });
    expect((await regenerateAdminRecoveryCodes(code(secret, 0))).recoveryCodes).toHaveLength(10);
    await expect(resetAdminMfa("000000")).rejects.toMatchObject({ code: "invalid_mfa_code" });
    await resetAdminMfa(code(secret, 1));
    expect(await adminMfaState()).toEqual({ enabled: false, recoveryCodesLeft: 0 });
    expect(await getAdminSession(token)).toMatchObject({ mfaVerified: false });
    expect((await startAdminMfaSetup()).secret).not.toBe(secret);
  });

  it("the command line can reset the second factor and end every session (lost phone)", async () => {
    const { token } = await enrolled();
    await resetAdminMfa("", null, { label: "cli", skipCode: true, reason: "lost phone" });
    expect((await adminMfaState()).enabled).toBe(false);
    expect(await endAllAdminSessions("cli", "rotate")).toBe(1);
    expect(await getAdminSession(token)).toBeNull();
  });
});

describe("Audit trail", () => {
  it("panel actions are recorded under the panel's label and the chain stays intact", async () => {
    const { token } = await enrolled();
    const u = await makeUser("Customer");
    await setCustomerAccountStatus({ kind: "workspace", id: u.workspaceId, status: "past_due", reason: "invoice overdue", actorLabel: "admin-panel" });
    await adminLogout(token);
    const rows = await query<{ action: string; actor_label: string; actor_user_id: string | null }>(
      "SELECT action, actor_label, actor_user_id FROM platform_audit_log WHERE action LIKE 'platform.admin.%' OR (action='platform.account.status_changed' AND target_id=$1) ORDER BY id DESC LIMIT 4", [u.workspaceId]);
    expect(rows.map((r) => r.action).reverse()).toEqual(["platform.admin.login", "platform.admin.mfa_enabled", "platform.account.status_changed", "platform.admin.logout"]);
    expect(rows.every((r) => r.actor_label === "admin-panel" && r.actor_user_id === null)).toBe(true);
    expect((await verifyPlatformAudit()).ok).toBe(true);
  });
});
