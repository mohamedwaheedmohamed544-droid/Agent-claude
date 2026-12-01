import { expect, test, type Browser, type Page } from "@playwright/test";
import { Client } from "pg";
import { randomUUID } from "node:crypto";
import { timeStep, totpAt } from "../src/lib/auth/totp";
import { PASSWORD } from "./helpers";

/** Owner-only admin panel at /admin-panel: its own sign-in, mandatory two-step verification, no customer access. */
const PORT = Number(process.env.E2E_PORT ?? 3100);
const ADMIN = `http://localhost:${PORT}`;
const ADMIN_USER = "e2e-owner";
const ADMIN_PASS = "e2e-admin-password-2026";
const SETUP_CODE = "e2e-owner-setup-code-2026";
const DB = process.env.E2E_DATABASE_URL ?? "postgres://postgres@127.0.0.1:5432/nexus_e2e";
const SECRET = `SECRET-${randomUUID()}`;

test.describe.configure({ mode: "serial" });

async function sql(text: string, params: unknown[] = []) {
  const c = new Client({ connectionString: DB });
  await c.connect();
  try { return (await c.query(text, params)).rows; } finally { await c.end(); }
}
async function resetPanel() {
  await sql("DELETE FROM admin_panel_sessions");
  await sql("DELETE FROM admin_panel_mfa");
  await sql("DELETE FROM admin_panel_recovery_codes");
  await sql("DELETE FROM login_failures WHERE email LIKE 'admin-panel:%'");
}
/** Calls the panel's API from inside the page, exactly as the panel's own screens do. */
async function adminApi(page: Page, path: string, init: { method?: string; body?: unknown } = {}) {
  if (!page.url().startsWith(ADMIN)) await page.goto(`${ADMIN}/admin-panel/login`);
  return page.evaluate(async ({ path, init }) => {
    const res = await fetch(path, { method: init.method ?? (init.body !== undefined ? "POST" : "GET"), credentials: "same-origin",
      headers: init.body !== undefined ? { "content-type": "application/json" } : undefined, body: init.body !== undefined ? JSON.stringify(init.body) : undefined });
    const text = await res.text();
    return { status: res.status, text, json: (() => { try { return JSON.parse(text); } catch { return null; } })() };
  }, { path, init });
}
/** Signs in to the panel through its API and turns the second factor on (fresh set-up). */
async function adminSession(page: Page) {
  await resetPanel();
  expect((await adminApi(page, "/api/admin/auth/session", { body: { username: ADMIN_USER, password: ADMIN_PASS } })).status).toBe(200);
  const setup = (await adminApi(page, "/api/admin/auth/mfa/setup", { body: { setupCode: SETUP_CODE } })).json;
  expect((await adminApi(page, "/api/admin/auth/mfa/enable", { body: { code: totpAt(setup.secret, timeStep() - 1) } })).status).toBe(200);
  return setup.secret as string;
}
/** A customer of the platform, in its own browser context, with planted content and some usage. */
async function customer(browser: Browser) {
  const ctx = await browser.newContext({ baseURL: `http://localhost:${PORT}` });
  const page = await ctx.newPage();
  const email = `e2e-${randomUUID().slice(0, 8)}@example.com`;
  const r = await page.request.post("/api/auth/signup", { data: { name: `Customer ${randomUUID().slice(0, 6)}`, email, password: PASSWORD } });
  expect(r.status(), await r.text()).toBe(200);
  const body = await r.json();
  const c = { ctx, page, email, userId: body.user.id as string, workspaceId: body.workspaceId as string };
  await sql("INSERT INTO tasks(workspace_id, created_by, title, objective, status) VALUES ($1,$2,$3,$3,'completed')", [c.workspaceId, c.userId, `${SECRET} task`]);
  await sql("INSERT INTO usage_records(workspace_id, model, purpose, prompt_tokens, completion_tokens, cost_usd, provider) VALUES ($1,'m','step',100,20,3.5,'anthropic')", [c.workspaceId]);
  return c;
}
/** The account-state cache lasts 10 seconds per server instance; wait it out before checking the customer's side. */
const settle = (page: Page) => page.waitForTimeout(10_500);
const chat = (p: Page) => p.request.post("/api/chat", { headers: { origin: `http://localhost:${PORT}` }, data: { message: "hello" } });

// Any uncaught browser error on a panel page fails the test.
test.beforeEach(async ({ page }) => { page.on("pageerror", (e) => { throw e; }); });

test.afterAll(async () => {
  await resetPanel();
  await sql("UPDATE platform_ai_policy SET disabled_providers='{}', blocked_models='{}' WHERE id=1");
  await sql("UPDATE tool_registry SET enabled=true WHERE name='web_search'");
});

test("a customer account gives no access to the panel, and the two sign-ins are unrelated", async ({ page }) => {
  await resetPanel();
  const email = `e2e-${randomUUID().slice(0, 8)}@example.com`;
  expect((await page.request.post("/api/auth/signup", { data: { name: "Curious customer", email, password: PASSWORD } })).status()).toBe(200);
  expect((await page.goto("/admin"))!.status()).toBe(404); // the old address is gone
  await page.goto("/admin-panel/customers");
  await expect(page).toHaveURL(`${ADMIN}/admin-panel/login`); // a customer session is not a panel session
  for (const path of ["/api/admin/overview", "/api/admin/customers", "/api/admin/encryption", "/api/admin/audit"]) {
    expect((await adminApi(page, path)).status, path).toBe(401);
  }
  expect((await adminApi(page, "/api/admin/auth/session", { body: { username: email, password: PASSWORD } })).status).toBe(401);
  expect((await page.request.post("/api/auth/login", { data: { email: ADMIN_USER, password: ADMIN_PASS } })).status()).toBe(400); // not an email: no customer account
  await page.goto("/");
  await expect(page.getByRole("link", { name: /Platform console|Admin panel/ })).toHaveCount(0);
  const me = await (await page.request.get("/api/auth/me")).json();
  expect(me.user.platformRole).toBeUndefined();
  expect(me.user.isPlatformAdmin).toBeUndefined();
});

test("sign-in, then two-step verification set up inside the panel with a QR code, recovery codes, sign-out and back in", async ({ page }) => {
  await resetPanel();
  await page.goto(`${ADMIN}/admin-panel`);
  await expect(page).toHaveURL(`${ADMIN}/admin-panel/login`);
  const login = page.getByTestId("admin-login");
  await login.getByLabel("Username").fill(ADMIN_USER);
  await login.getByLabel("Password").fill("not-the-password");
  await login.getByRole("button", { name: "Sign in" }).click();
  await expect(page.getByText("Wrong username or password.")).toBeVisible();
  await login.getByLabel("Password").fill(ADMIN_PASS);
  await login.getByRole("button", { name: "Sign in" }).click();

  // First sign-in: nothing but the set-up screen, which first asks for the setup code from the deployment.
  const setup = page.getByTestId("admin-2fa-setup");
  await expect(page.getByRole("heading", { name: "Set up two-step verification" })).toBeVisible();
  const gate = page.getByTestId("admin-setup-code");
  await expect(gate).toBeVisible();
  await expect(page.getByTestId("admin-2fa-qr")).toHaveCount(0); // no secret before the setup code
  expect((await adminApi(page, "/api/admin/auth/mfa/setup", { body: {} })).json.error.code).toBe("setup_code_required");
  await gate.getByLabel("Setup code").fill("not-the-setup-code-xx");
  await gate.getByRole("button", { name: "Continue" }).click();
  await expect(page.getByText("That setup code is not correct.")).toBeVisible();
  await gate.getByLabel("Setup code").fill(SETUP_CODE);
  await gate.getByRole("button", { name: "Continue" }).click();
  const qr = page.getByTestId("admin-2fa-qr");
  await expect(qr).toBeVisible();
  expect(await qr.evaluate((img: HTMLImageElement) => img.complete && img.naturalWidth >= 200)).toBe(true);
  expect(await qr.getAttribute("src")).toMatch(/^data:image\/png;base64,/);
  expect((await adminApi(page, "/api/admin/overview")).status).toBe(403); // the API agrees: not yet
  await page.getByText("Can't scan it? Enter this key in the app instead").click();
  const secret = (await page.getByTestId("admin-2fa-secret").innerText()).replace(/\s/g, "");
  await setup.getByLabel("6-digit code").fill("000000");
  await setup.getByRole("button", { name: "Turn on and continue" }).click();
  await expect(page.getByText("That code is not correct.", { exact: false })).toBeVisible();
  await setup.getByLabel("6-digit code").fill(totpAt(secret, timeStep()));
  await setup.getByRole("button", { name: "Turn on and continue" }).click();

  await expect(page.getByRole("heading", { name: "Save your recovery codes" })).toBeVisible();
  await expect(page.getByTestId("admin-recovery-codes").locator("li")).toHaveCount(10);
  const codes = (await page.getByTestId("admin-recovery-codes").locator("li").allInnerTexts()).map((c) => c.trim());
  expect(codes).toHaveLength(10);
  await page.getByRole("button", { name: "I saved them, continue" }).click();
  await expect(page.getByTestId("admin-counts")).toBeVisible();
  await expect(page.getByTestId("admin-subscriptions")).toBeVisible();

  // Sign out, sign in again: the panel asks for a code (here a recovery code) before showing anything.
  await page.getByRole("button", { name: "Sign out" }).click();
  await expect(page).toHaveURL(`${ADMIN}/admin-panel/login`);
  await login.getByLabel("Username").fill(ADMIN_USER);
  await login.getByLabel("Password").fill(ADMIN_PASS);
  await login.getByRole("button", { name: "Sign in" }).click();
  const verify = page.getByTestId("admin-2fa-verify");
  await expect(page.getByRole("heading", { name: "Two-step verification" })).toBeVisible();
  await expect(page.getByRole("link", { name: "Customers" })).toHaveCount(0);
  await verify.getByLabel("Authenticator code or recovery code").fill(codes[0]);
  await verify.getByRole("button", { name: "Continue" }).click();
  await expect(page.getByTestId("admin-counts")).toBeVisible();

  // Security page: new recovery codes need a current code; a reset sends the panel back to a new QR code.
  await page.getByRole("link", { name: "Security" }).click();
  const card = page.getByTestId("admin-2fa-card");
  await expect(card.getByTestId("admin-codes-left")).toHaveText("Unused recovery codes: 9");
  await card.getByRole("button", { name: "Get new recovery codes" }).click();
  await card.getByLabel("6-digit code").fill(totpAt(secret, timeStep() + 1));
  await card.getByRole("button", { name: "Get new recovery codes" }).click();
  await expect(card.getByTestId("admin-recovery-codes").locator("li")).toHaveCount(10);
  const fresh = (await card.getByTestId("admin-recovery-codes").locator("li").allInnerTexts()).map((c) => c.trim());
  expect(fresh).toHaveLength(10);
  await expect(card.getByTestId("admin-codes-left")).toHaveText("Unused recovery codes: 10");
  await expect(page.getByTestId("key-status")).toBeVisible();

  await card.getByRole("button", { name: "Set up on a new phone" }).click();
  await card.getByLabel("Authenticator code or recovery code").fill(fresh[0]);
  await card.getByRole("button", { name: "Remove and set up again" }).click();
  await expect(page.getByRole("heading", { name: "Set up two-step verification" })).toBeVisible();
  await expect(page.getByTestId("admin-2fa-qr")).toBeVisible(); // the session that reset it re-enrolls without the setup code
  await page.getByText("Can't scan it? Enter this key in the app instead").click();
  expect((await page.getByTestId("admin-2fa-secret").innerText()).replace(/\s/g, "")).not.toBe(secret);

  const actions = (await sql("SELECT action FROM platform_audit_log WHERE actor_label='admin-panel' AND action LIKE 'platform.admin.%' ORDER BY id DESC LIMIT 10")).map((r) => r.action).reverse();
  expect(actions).toEqual(expect.arrayContaining(["platform.admin.login_failed", "platform.admin.login", "platform.admin.setup_code_failed", "platform.admin.setup_code_accepted", "platform.admin.mfa_enabled", "platform.admin.logout",
    "platform.admin.mfa_verified", "platform.admin.recovery_codes_regenerated", "platform.admin.mfa_reset"]));
});

test("customers: list, detail with usage and cost, no customer content, every view audited", async ({ page, browser }) => {
  const c = await customer(browser);
  await adminSession(page);
  await page.goto(`${ADMIN}/admin-panel`);
  await page.getByRole("navigation").getByRole("link", { name: "Customers" }).click();
  await page.getByLabel("Search by name or owner email").fill(c.email);
  const row = page.getByTestId("customer-row").filter({ hasText: c.email });
  await expect(row).toHaveCount(1);
  await expect(page.getByRole("columnheader", { name: "Cost (30 days)" })).toBeVisible();
  await row.getByRole("link").click();
  await expect(page).toHaveURL(new RegExp(`/admin-panel/customers/workspace/${c.workspaceId}$`));
  await expect(page.getByTestId("customer-stats")).toBeVisible();
  await expect(page.getByText("$3.50").first()).toBeVisible();
  await expect(page.getByText(SECRET)).toHaveCount(0);
  expect((await adminApi(page, `/api/admin/customers/workspace/${c.workspaceId}`)).text).not.toContain(SECRET);
  expect((await sql("SELECT 1 FROM platform_audit_log WHERE action='platform.customer.viewed' AND actor_label='admin-panel' AND target_id=$1", [c.workspaceId])).length).toBeGreaterThanOrEqual(1);
  expect((await adminApi(page, "/api/admin/customers/tenant/not-a-uuid")).status).toBe(404);
  await c.ctx.close();
});

test("subscription lifecycle: trial → past due → suspended → cancelled → active, as the customer sees it", async ({ page, browser }) => {
  const c = await customer(browser);
  await adminSession(page);
  await page.goto(`${ADMIN}/admin-panel/customers/workspace/${c.workspaceId}`);
  const card = page.getByTestId("account-status");
  await expect(card.getByTestId("account-badge")).toHaveText("Active");
  const change = async (state: string, reason: string, trialEnds?: string) => {
    await card.getByLabel("New state").selectOption(state);
    if (trialEnds) await card.getByLabel("Trial ends").fill(trialEnds);
    await card.getByLabel("Reason").fill(reason);
    await card.getByRole("button", { name: "Change state" }).click();
    await expect(card.getByText(/State changed/)).toBeVisible();
  };

  // Trial: needs an end date; the customer sees the date; everything works.
  const end = new Date(Date.now() + 14 * 86400_000).toISOString().slice(0, 10);
  await card.getByLabel("New state").selectOption("trial");
  await card.getByLabel("Reason").fill("14-day trial");
  await expect(card.getByRole("button", { name: "Change state" })).toBeDisabled();
  await change("trial", "14-day trial", end);
  await expect(card.getByTestId("account-badge")).toHaveText("Trial");
  await settle(c.page);
  await c.page.goto("/");
  await expect(c.page.getByTestId("account-banner")).toContainText("You are on a trial until");
  expect((await chat(c.page)).status()).toBe(200);

  // Past due: a warning, nothing blocked.
  await change("past_due", "invoice overdue");
  await expect(card.getByTestId("account-badge")).toHaveText("Payment overdue");
  await settle(c.page);
  await c.page.goto("/");
  await expect(c.page.getByTestId("account-banner")).toContainText("Your payment is overdue");
  expect((await chat(c.page)).status()).toBe(200);

  // Suspended: running work paused, new work refused, reading and export still work.
  await sql("INSERT INTO tasks(workspace_id, created_by, title, objective, status) VALUES ($1,$2,'running job','x','running')", [c.workspaceId, c.userId]);
  await card.getByLabel("New state").selectOption("suspended");
  await expect(card.getByText(/pauses this customer's running tasks/)).toBeVisible();
  await card.getByLabel("Reason").fill("payment failed three times");
  await card.getByRole("button", { name: "Change state" }).click();
  await expect(card.getByText("State changed. 1 running task(s) were paused.")).toBeVisible();
  await expect(card.getByTestId("account-badge")).toHaveText("Suspended");
  await settle(c.page);
  await c.page.goto("/");
  await expect(c.page.getByTestId("account-banner")).toContainText("This account is suspended");
  const refused = await chat(c.page);
  expect(refused.status()).toBe(403);
  expect((await refused.json()).error.code).toBe("account_suspended");
  expect((await c.page.request.get("/api/tasks")).status()).toBe(200);
  expect((await c.page.request.get("/api/workspaces/export")).status()).toBe(200);

  // Cancelled: same protection, different message.
  await change("cancelled", "customer asked to cancel");
  await expect(card.getByTestId("account-badge")).toHaveText("Cancelled");
  await settle(c.page);
  await c.page.goto("/");
  await expect(c.page.getByTestId("account-banner")).toContainText("This account is cancelled");
  expect((await chat(c.page)).status()).toBe(403);

  // The overview counts the customer under its current state.
  await page.goto(`${ADMIN}/admin-panel`);
  await expect(page.getByTestId("admin-subscriptions")).toContainText("Cancelled");

  // Reactivated: banner gone, work allowed again.
  await page.goto(`${ADMIN}/admin-panel/customers/workspace/${c.workspaceId}`);
  await change("active", "payment received");
  await expect(card.getByTestId("account-badge")).toHaveText("Active");
  await settle(c.page);
  await c.page.goto("/");
  await expect(c.page.getByTestId("account-banner")).toHaveCount(0);
  expect((await chat(c.page)).status()).toBe(200);

  const audit = await sql("SELECT reason, metadata->>'from' AS f, metadata->>'to' AS t, actor_label FROM platform_audit_log WHERE action='platform.account.status_changed' AND target_id=$1 ORDER BY id", [c.workspaceId]);
  expect(audit.map((a) => `${a.f}->${a.t}:${a.reason}`)).toEqual([
    "active->trial:14-day trial", "trial->past_due:invoice overdue", "past_due->suspended:payment failed three times",
    "suspended->cancelled:customer asked to cancel", "cancelled->active:payment received",
  ]);
  expect(audit.every((a) => a.actor_label === "admin-panel")).toBe(true);
  await c.ctx.close();
});

test("models & tools: changes reach customers, are audited and reversible", async ({ page, browser }) => {
  const c = await customer(browser);
  await adminSession(page);
  await page.goto(`${ADMIN}/admin-panel`);
  await page.getByRole("navigation").getByRole("link", { name: "Models & tools" }).click();
  await expect(page.getByTestId("registry-model").first()).toBeVisible();
  await page.getByTestId("registry-providers").getByRole("switch", { name: "OpenAI" }).click();
  await page.getByLabel("Reason for this change").fill("vendor contract paused");
  await page.getByRole("button", { name: "Save AI policy" }).click();
  await expect(page.getByText(/AI policy saved/)).toBeVisible();
  const settings = await (await c.page.request.get("/api/settings")).json();
  expect(settings.providers.find((p: { id: string }) => p.id === "openai").platformDisabled).toBe(true);

  const row = page.getByTestId("registry-tool").filter({ hasText: "web_search" });
  await row.getByRole("button", { name: "Turn off" }).click();
  await page.getByRole("dialog").getByLabel("Reason").fill("abuse investigation");
  await page.getByRole("dialog").getByRole("button", { name: "Turn off" }).click();
  await expect(row.getByText("Disabled for the platform")).toBeVisible();
  const tools = await (await c.page.request.get("/api/tools")).json();
  expect(tools.tools.find((t: { name: string }) => t.name === "web_search").enabled).toBe(false);
  await row.getByRole("button", { name: "Turn on" }).click();
  await page.getByRole("dialog").getByLabel("Reason").fill("investigation closed");
  await page.getByRole("dialog").getByRole("button", { name: "Turn on" }).click();
  await expect(row.getByText("Enabled")).toBeVisible();

  const actions = (await sql("SELECT action, reason FROM platform_audit_log WHERE actor_label='admin-panel' AND action IN ('platform.ai_policy.changed','platform.tool.disabled','platform.tool.enabled') ORDER BY id DESC LIMIT 3"))
    .map((r) => `${r.action}:${r.reason}`).reverse();
  expect(actions).toEqual(["platform.ai_policy.changed:vendor contract paused", "platform.tool.disabled:abuse investigation", "platform.tool.enabled:investigation closed"]);
  await c.ctx.close();
});

test("AI models, tools and technical analytics are only in the panel; customers no longer see or change them", async ({ page, browser }) => {
  const c = await customer(browser);
  // Customer side: no Tools / AI models tabs, no technical analytics cards, and the settings API refuses those changes.
  await c.page.goto("/settings");
  await expect(c.page.getByRole("tab", { name: "Profile" })).toBeVisible();
  for (const name of [/^Tools$/, /AI models/]) await expect(c.page.getByRole("tab", { name })).toHaveCount(0);
  await c.page.goto("/settings#models");
  await expect(c.page.getByRole("tab", { name: "Profile", selected: true })).toBeVisible();
  await c.page.goto("/analytics");
  await expect(c.page.getByText("Agent quality")).toBeVisible();
  for (const title of ["Model usage", "Tool outcomes", "API requests", "System health"]) await expect(c.page.getByText(title, { exact: true })).toHaveCount(0);
  const origin = { origin: `http://localhost:${PORT}` };
  for (const data of [{ disabledTools: ["web_search"] }, { models: { primary: "x" } }, { ai: { approvedProviders: ["anthropic"] } }]) {
    const r = await c.page.request.patch("/api/settings", { headers: origin, data });
    expect(r.status(), JSON.stringify(data)).toBe(403);
    expect((await r.json()).error.code).toBe("managed_by_platform");
  }
  expect((await c.page.request.patch("/api/settings", { headers: origin, data: { autoApproveLevel3: false } })).status()).toBe(200); // other settings still work

  // Panel side: the Usage page shows model usage, tool results and API requests.
  await adminSession(page);
  await page.goto(`${ADMIN}/admin-panel`);
  await page.getByRole("navigation").getByRole("link", { name: "Usage" }).click();
  await expect(page.getByTestId("admin-usage")).toBeVisible();
  for (const title of ["Model usage", "Tool outcomes", "API requests"]) await expect(page.getByRole("heading", { name: title, exact: true })).toBeVisible();
  const usage = (await adminApi(page, `/api/admin/usage?days=7&workspace=${c.workspaceId}`)).json;
  expect(usage.models).toEqual([expect.objectContaining({ provider: "anthropic", model: "m", calls: 1, costUsd: 3.5 })]);
  expect((await adminApi(page, "/api/admin/usage?workspace=not-a-uuid")).status).toBe(400);
  await c.ctx.close();
});

test("platform health, audit log with integrity check, encryption keys", async ({ page, browser }) => {
  const c = await customer(browser);
  await adminSession(page);
  await page.goto(`${ADMIN}/admin-panel/health`);
  for (const id of ["platform-activity", "platform-providers", "platform-queue", "platform-encryption"]) await expect(page.getByTestId(id)).toBeVisible();
  const body = (await adminApi(page, "/api/admin/platform-health")).text;
  expect(body).not.toContain("e2e-only-key");
  expect(body).not.toContain(ADMIN_PASS);
  expect(body).not.toMatch(/postgres:\/\//);
  // The customer's own workspace health shows no infrastructure.
  const ws = await (await c.page.request.get("/api/health/workspace")).json();
  for (const k of ["configuration", "runtime", "encryption"]) expect(ws[k]).toBeUndefined();

  await page.getByRole("link", { name: "Security" }).click();
  await page.getByRole("button", { name: "Re-encrypt now" }).click();
  await expect(page.getByText(/values re-encrypted/)).toBeVisible();
  await page.getByRole("link", { name: "Audit log" }).click();
  await expect(page.getByTestId("audit-row").first()).toBeVisible();
  await page.getByRole("button", { name: "Verify integrity" }).click();
  await expect(page.getByText(/Audit log intact/)).toBeVisible();
  const audit = (await adminApi(page, "/api/admin/audit?verify=1&limit=50")).json;
  expect(audit.integrity).toMatchObject({ ok: true });
  expect(audit.entries.map((e: { action: string }) => e.action)).toEqual(expect.arrayContaining(["platform.encryption.reencrypted", "platform.admin.login"]));
  await c.ctx.close();
});

test("five wrong passwords lock the address for a while", async ({ page }) => {
  await resetPanel();
  for (let i = 0; i < 5; i++) {
    expect((await adminApi(page, "/api/admin/auth/session", { body: { username: ADMIN_USER, password: `wrong-${i}-password` } })).status).toBe(401);
  }
  const locked = await adminApi(page, "/api/admin/auth/session", { body: { username: ADMIN_USER, password: ADMIN_PASS } });
  expect(locked.status).toBe(429);
  expect(locked.json.error.code).toBe("account_locked");
  await resetPanel();
});
