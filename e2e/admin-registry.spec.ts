import { expect, test, type Page } from "@playwright/test";
import { Client } from "pg";
import { randomUUID } from "node:crypto";
import { timeStep, totpAt } from "../src/lib/auth/totp";
import { PASSWORD } from "./helpers";

/** Models & tools in the platform console: owner changes apply to customers, are audited, and others are read-only. */
const DB = process.env.E2E_DATABASE_URL ?? "postgres://postgres@127.0.0.1:5432/nexus_e2e";

async function sql(text: string, params: unknown[] = []) {
  const c = new Client({ connectionString: DB });
  await c.connect();
  try { return (await c.query(text, params)).rows; } finally { await c.end(); }
}
async function signupIn(page: Page, name: string) {
  const email = `e2e-${randomUUID().slice(0, 8)}@example.com`;
  const r = await page.request.post("/api/auth/signup", { data: { name, email, password: PASSWORD } });
  expect(r.status(), await r.text()).toBe(200);
  return { email, userId: (await r.json()).user.id as string };
}
async function staff(page: Page, role: string) {
  const me = await signupIn(page, `Staff ${role}`);
  await sql("INSERT INTO platform_roles(user_id, role) VALUES ($1,$2)", [me.userId, role]);
  const setup = await (await page.request.post("/api/auth/mfa/setup", { data: { password: PASSWORD } })).json();
  expect((await page.request.post("/api/auth/mfa/enable", { data: { code: totpAt(setup.secret, timeStep() - 1) } })).status()).toBe(200);
  return me;
}
const resetPlatform = () => Promise.all([
  sql("UPDATE platform_ai_policy SET disabled_providers='{}', blocked_models='{}' WHERE id=1"),
  sql("UPDATE tool_registry SET enabled=true WHERE name='web_search'"),
]);

test.afterAll(resetPlatform);

test("customers cannot see or change the registry", async ({ page }) => {
  await signupIn(page, "Customer");
  expect((await page.goto("/admin/registry"))!.status()).toBe(404);
  expect((await page.request.get("/api/admin/registry")).status()).toBe(403);
  expect((await page.request.put("/api/admin/registry/ai-policy", { headers: { origin: new URL(page.url()).origin }, data: { disabledProviders: ["anthropic"], blockedModels: [], reason: "nope" } })).status()).toBe(403);
});

test("owner disables a provider and a tool; customers see the effect; both are audited and reversible", async ({ page, browser }) => {
  const me = await staff(page, "owner");
  const custCtx = await browser.newContext();
  const cust = await custCtx.newPage();
  await signupIn(cust, "Customer watching");

  await page.goto("/admin");
  await page.getByRole("link", { name: "Models & tools" }).click();
  await expect(page.getByTestId("registry-model").first()).toBeVisible();
  await page.getByTestId("registry-providers").getByRole("switch", { name: "OpenAI" }).click();
  await page.getByLabel("Reason for this change").fill("vendor contract paused");
  await page.getByRole("button", { name: "Save AI policy" }).click();
  await expect(page.getByText(/AI policy saved/)).toBeVisible();
  await expect(page.getByTestId("registry-providers").getByText("Disabled for the platform")).toBeVisible();

  const settings = await (await cust.request.get("/api/settings")).json();
  expect(settings.providers.find((p: { id: string }) => p.id === "openai").platformDisabled).toBe(true);
  expect(settings.providers.find((p: { id: string }) => p.id === "anthropic").platformDisabled).toBe(false);

  const row = page.getByTestId("registry-tool").filter({ hasText: "web_search" });
  await row.getByRole("button", { name: "Turn off" }).click();
  const dialog = page.getByRole("dialog");
  await expect(dialog.getByRole("button", { name: "Turn off" })).toBeDisabled();
  await dialog.getByLabel("Reason").fill("abuse investigation");
  await dialog.getByRole("button", { name: "Turn off" }).click();
  await expect(row.getByText("Disabled for the platform")).toBeVisible();
  const tools = await (await cust.request.get("/api/tools")).json();
  expect(tools.tools.find((t: { name: string }) => t.name === "web_search").enabled).toBe(false);

  await row.getByRole("button", { name: "Turn on" }).click();
  await page.getByRole("dialog").getByLabel("Reason").fill("investigation closed");
  await page.getByRole("dialog").getByRole("button", { name: "Turn on" }).click();
  await expect(row.getByText("Enabled")).toBeVisible();

  const actions = (await sql("SELECT action, reason FROM platform_audit_log WHERE actor_user_id=$1 AND action LIKE 'platform.%' AND action <> 'platform.mfa.enabled' ORDER BY id", [me.userId]))
    .map((r) => `${r.action}:${r.reason}`);
  expect(actions).toEqual(["platform.ai_policy.changed:vendor contract paused", "platform.tool.disabled:abuse investigation", "platform.tool.enabled:investigation closed"]);
  await resetPlatform();
  await sql("DELETE FROM platform_roles WHERE user_id=$1", [me.userId]);
  await custCtx.close();
});

test("support views the registry read-only; changes are refused", async ({ page }) => {
  const me = await staff(page, "support");
  await page.goto("/admin/registry");
  await expect(page.getByText("You can view the registry; changes need the owner role.")).toBeVisible();
  await expect(page.getByRole("button", { name: "Save AI policy" })).toHaveCount(0);
  await expect(page.getByTestId("registry-tool").first().getByRole("button")).toHaveCount(0);
  const origin = new URL(page.url()).origin;
  expect((await page.request.put("/api/admin/registry/ai-policy", { headers: { origin }, data: { disabledProviders: [], blockedModels: [], reason: "try" } })).status()).toBe(403);
  expect((await page.request.post("/api/admin/registry/tools/web_search", { headers: { origin }, data: { enabled: false, reason: "try" } })).status()).toBe(403);
  await sql("DELETE FROM platform_roles WHERE user_id=$1", [me.userId]);
});
