import { expect, request as pwRequest, test } from "@playwright/test";
import { randomUUID } from "node:crypto";
import { PASSWORD, signup } from "./helpers";

/** Engineering hardening checks against the running app (real HTTP, real database). */
test.describe("Security hardening", () => {
  test("a signup payload cannot grant platform admin", async ({ baseURL }) => {
    await signup(await pwRequest.newContext({ baseURL })); // ensures this is not the platform's first account
    const ctx = await pwRequest.newContext({ baseURL });
    const email = `e2e-${randomUUID().slice(0, 8)}@example.com`;
    const res = await ctx.post("/api/auth/signup", { data: { name: "Escalation Attempt", email, password: PASSWORD, is_platform_admin: true, isPlatformAdmin: true, role: "owner" } });
    await ctx.post("/api/workforce/starter"); // WF-1: this fixture explicitly chooses the general-purpose team
    if (res.status() === 200) {
      const me = await (await ctx.get("/api/auth/me")).json();
      expect(me.user.isPlatformAdmin).toBeUndefined();
      expect(me.user.platformRole).toBeUndefined();
    } else {
      expect(res.status()).toBe(400); // strict schema rejecting unknown keys is equally acceptable
    }
  });

  test("a workspace owner has no platform access: a customer session is not an admin panel session", async ({ baseURL }) => {
    const ctx = await pwRequest.newContext({ baseURL });
    await signup(ctx); // owner of their own workspace
    expect((await ctx.get("/api/admin/encryption")).status()).toBe(401);
    expect((await ctx.post("/api/admin/encryption", { headers: { origin: baseURL! } })).status()).toBe(401);
    const health = await ctx.get("/api/health/workspace");
    expect(health.status()).toBe(200);
    expect((await health.json()).encryption ?? null).toBeNull(); // encryption status lives in the admin panel only
  });

  test("saving one setting leaves the others untouched (emergency stop and the daily limit survive a rename)", async ({ baseURL }) => {
    const ctx = await pwRequest.newContext({ baseURL });
    await signup(ctx);
    const h = { origin: baseURL! };
    expect((await ctx.patch("/api/settings", { headers: h, data: { dailyCreditLimit: 7000 } })).status()).toBe(200);
    expect((await ctx.post("/api/settings/emergency-stop", { data: { active: true } })).status()).toBe(200);
    expect((await ctx.patch("/api/settings", { headers: h, data: { workspaceName: "Renamed Co" } })).status()).toBe(200);
    const s = (await (await ctx.get("/api/settings")).json()).settings;
    expect(s).toMatchObject({ dailyCreditLimit: 7000, emergencyStop: true });
    expect((await ctx.post("/api/settings/emergency-stop", { data: { active: false } })).status()).toBe(200);
  });

  test("changing the password signs out other sessions, and the old password stops working", async ({ baseURL }) => {
    const a = await pwRequest.newContext({ baseURL });
    const { email } = await signup(a);
    const b = await pwRequest.newContext({ baseURL });
    expect((await b.post("/api/auth/login", { data: { email, password: PASSWORD } })).status()).toBe(200);
    expect((await (await a.get("/api/auth/sessions")).json()).activeSessions).toBe(2);

    expect((await a.post("/api/auth/password", { data: { currentPassword: "wrong-password-123", newPassword: "New-e2e-pass-2026!" } })).status()).toBeGreaterThanOrEqual(400);
    const ok = await a.post("/api/auth/password", { data: { currentPassword: PASSWORD, newPassword: "New-e2e-pass-2026!" } });
    expect(ok.status(), await ok.text()).toBe(200);
    expect((await b.get("/api/auth/me")).status()).toBe(401);
    expect((await a.get("/api/auth/me")).status()).toBe(200);
    const c = await pwRequest.newContext({ baseURL });
    expect((await c.post("/api/auth/login", { data: { email, password: PASSWORD } })).status()).toBe(401);
    expect((await c.post("/api/auth/login", { data: { email, password: "New-e2e-pass-2026!" } })).status()).toBe(200);
  });

  test("pages use a per-request script nonce and API responses carry a correlation id", async ({ request }) => {
    const p1 = await request.get("/login");
    const p2 = await request.get("/login");
    const csp1 = p1.headers()["content-security-policy"] ?? "";
    expect(csp1).toMatch(/script-src 'self' 'nonce-[^']+' 'strict-dynamic'/);
    expect(csp1).not.toMatch(/script-src[^;]*'unsafe-inline'/);
    expect(/nonce-([^']+)/.exec(csp1)?.[1]).not.toBe(/nonce-([^']+)/.exec(p2.headers()["content-security-policy"] ?? "")?.[1]);
    const api = await request.get("/api/auth/me");
    expect(api.headers()["x-request-id"]).toMatch(/^[0-9a-f-]{36}$/);
    expect(api.headers()["content-security-policy"]).toContain("default-src 'none'");
  });
});
