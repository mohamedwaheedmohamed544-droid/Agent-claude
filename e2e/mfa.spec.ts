import { expect, request as pwRequest, test } from "@playwright/test";
import { randomUUID } from "node:crypto";
import { timeStep, totpAt } from "../src/lib/auth/totp";
import { PASSWORD, signup } from "./helpers";

/** Two-step verification and sign-in lockout against the running app (real HTTP, real database). */
const code = (secret: string, offset = 0) => totpAt(secret, timeStep() + offset);

test.describe("Two-step verification", () => {
  test("API: enroll, then sign-in needs the code; no session before it", async ({ baseURL }) => {
    const ctx = await pwRequest.newContext({ baseURL });
    const { email } = await signup(ctx);
    expect((await ctx.post("/api/auth/mfa/setup", { data: { password: "wrong-password-1" } })).status()).toBe(401);
    const setup = await (await ctx.post("/api/auth/mfa/setup", { data: { password: PASSWORD } })).json();
    expect(setup.otpauthUri).toContain("otpauth://totp/");
    const enable = await ctx.post("/api/auth/mfa/enable", { data: { code: code(setup.secret, -1) } });
    expect(enable.status(), await enable.text()).toBe(200);
    expect((await enable.json()).recoveryCodes).toHaveLength(10);
    expect(await (await ctx.get("/api/auth/mfa")).json()).toMatchObject({ enabled: true, sessionVerified: true, recoveryCodesLeft: 10 });

    const fresh = await pwRequest.newContext({ baseURL });
    const login = await (await fresh.post("/api/auth/login", { data: { email, password: PASSWORD } })).json();
    expect(login).toMatchObject({ mfaRequired: true });
    expect((await fresh.get("/api/auth/me")).status()).toBe(401); // password alone gives no session
    const wrong = await fresh.post("/api/auth/mfa/verify", { data: { challenge: login.challenge, code: "000000" } });
    expect(wrong.status()).toBe(401);
    expect((await wrong.json()).error.code).toBe("invalid_mfa_code");
    expect((await fresh.post("/api/auth/mfa/verify", { data: { challenge: login.challenge, code: code(setup.secret, 0) } })).status()).toBe(200);
    expect((await fresh.get("/api/auth/me")).status()).toBe(200);
    expect((await (await fresh.get("/api/auth/mfa")).json()).sessionVerified).toBe(true);
  });

  test("UI: turn on from Settings, then sign in with the code", async ({ page, baseURL }) => {
    const ctx = await pwRequest.newContext({ baseURL });
    const { email } = await signup(ctx);
    await page.goto("/login");
    await page.getByLabel(/email/i).fill(email);
    await page.getByLabel(/password/i).fill(PASSWORD);
    await page.getByRole("button", { name: /sign in/i }).click();
    await page.waitForURL((u) => !u.pathname.startsWith("/login"));

    await page.goto("/settings");
    await page.getByRole("button", { name: "Turn on" }).click();
    await page.getByLabel("Confirm your password").fill(PASSWORD);
    await page.getByRole("button", { name: "Continue" }).click();
    const secret = (await page.getByTestId("mfa-secret").innerText()).replace(/\s/g, "");
    await page.getByLabel("Code", { exact: true }).fill(code(secret, -1));
    await page.getByRole("button", { name: "Confirm and turn on" }).click();
    await expect(page.getByTestId("mfa-recovery-codes").locator("li")).toHaveCount(10);
    await page.getByRole("button", { name: "I saved them" }).click();
    await expect(page.getByText("10 recovery codes left.")).toBeVisible();

    await page.context().clearCookies();
    await page.goto("/login");
    await page.getByLabel(/email/i).fill(email);
    await page.getByLabel(/password/i).fill(PASSWORD);
    await page.getByRole("button", { name: /sign in/i }).click();
    await expect(page.getByRole("heading", { name: "Two-step verification" })).toBeVisible();
    await page.getByLabel("Verification code").fill("000000");
    await page.getByRole("button", { name: "Verify" }).click();
    await expect(page.getByText("That code is not correct.", { exact: false })).toBeVisible();
    await page.getByLabel("Verification code").fill(code(secret, 0));
    await page.getByRole("button", { name: "Verify" }).click();
    await page.waitForURL((u) => !u.pathname.startsWith("/login"));
    expect((await page.request.get("/api/auth/me")).status()).toBe(200);
  });
});

test.describe("Sign-in lockout", () => {
  test("five wrong passwords lock the email, even for the right password; unknown emails behave the same", async ({ baseURL }) => {
    const ctx = await pwRequest.newContext({ baseURL });
    const { email } = await signup(ctx);
    const attempt = async (e: string, password: string) => {
      const c = await pwRequest.newContext({ baseURL });
      return c.post("/api/auth/login", { data: { email: e, password } });
    };
    const unknown = `e2e-${randomUUID().slice(0, 8)}@example.com`;
    for (const e of [email, unknown]) {
      for (let i = 0; i < 5; i++) expect((await attempt(e, "wrong-password-1")).status()).toBe(401);
      const locked = await attempt(e, e === email ? PASSWORD : "wrong-password-1");
      expect(locked.status()).toBe(429);
      expect((await locked.json()).error.code).toBe("account_locked");
    }
  });
});
