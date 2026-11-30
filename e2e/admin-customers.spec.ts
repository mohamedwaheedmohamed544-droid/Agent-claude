import { expect, test, type Page } from "@playwright/test";
import { Client } from "pg";
import { randomUUID } from "node:crypto";
import { timeStep, totpAt } from "../src/lib/auth/totp";
import { PASSWORD } from "./helpers";

/** Customers & Tenants in the platform console: read-only, usage for owner/finance only, views audited, no content. */
const DB = process.env.E2E_DATABASE_URL ?? "postgres://postgres@127.0.0.1:5432/nexus_e2e";
const SECRET = `SECRET-${randomUUID()}`;

async function sql(text: string, params: unknown[] = []) {
  const c = new Client({ connectionString: DB });
  await c.connect();
  try { return (await c.query(text, params)).rows; } finally { await c.end(); }
}
async function signupIn(page: Page, name: string) {
  const email = `e2e-${randomUUID().slice(0, 8)}@example.com`;
  const r = await page.request.post("/api/auth/signup", { data: { name, email, password: PASSWORD } });
  expect(r.status(), await r.text()).toBe(200);
  const body = await r.json();
  return { email, userId: body.user.id as string, workspaceId: body.workspaceId as string };
}
async function staff(page: Page, role: string) {
  const me = await signupIn(page, `Staff ${role}`);
  await sql("INSERT INTO platform_roles(user_id, role) VALUES ($1,$2)", [me.userId, role]);
  const setup = await (await page.request.post("/api/auth/mfa/setup", { data: { password: PASSWORD } })).json();
  expect((await page.request.post("/api/auth/mfa/enable", { data: { code: totpAt(setup.secret, timeStep() - 1) } })).status()).toBe(200);
  return me;
}
/** A customer workspace with planted content and some usage. */
async function customer(browser: import("@playwright/test").Browser) {
  const ctx = await browser.newContext();
  const page = await ctx.newPage();
  const c = await signupIn(page, `Customer ${randomUUID().slice(0, 6)}`);
  await sql("INSERT INTO tasks(workspace_id, created_by, title, objective, status) VALUES ($1,$2,$3,$3,'completed')", [c.workspaceId, c.userId, `${SECRET} task`]);
  await sql("INSERT INTO usage_records(workspace_id, model, purpose, prompt_tokens, completion_tokens, cost_usd, provider) VALUES ($1,'m','step',100,20,3.5,'anthropic')", [c.workspaceId]);
  await ctx.close();
  return c;
}

test("customers have no access to the customer list", async ({ page }) => {
  await signupIn(page, "Plain customer");
  expect((await page.goto("/admin/customers"))!.status()).toBe(404);
  expect((await page.request.get("/api/admin/customers")).status()).toBe(403);
});

test("owner: finds a customer, opens it, sees usage; the view is audited and no content is exposed", async ({ page, browser }) => {
  const c = await customer(browser);
  const me = await staff(page, "owner");
  await page.goto("/admin");
  await page.getByRole("link", { name: "Customers" }).click();
  await page.getByLabel("Search by name or owner email").fill(c.email);
  const row = page.getByTestId("customer-row").filter({ hasText: c.email });
  await expect(row).toHaveCount(1);
  await expect(page.getByRole("columnheader", { name: "Cost (30 days)" })).toBeVisible();
  await row.getByRole("link").click();
  await expect(page).toHaveURL(new RegExp(`/admin/customers/workspace/${c.workspaceId}$`));
  await expect(page.getByTestId("customer-stats")).toBeVisible();
  await expect(page.getByText("$3.50").first()).toBeVisible();
  await expect(page.getByText(SECRET)).toHaveCount(0);

  const api = await (await page.request.get(`/api/admin/customers/workspace/${c.workspaceId}`)).text();
  expect(api).not.toContain(SECRET);
  const viewed = await sql("SELECT 1 FROM platform_audit_log WHERE action='platform.customer.viewed' AND actor_user_id=$1 AND target_id=$2", [me.userId, c.workspaceId]);
  expect(viewed.length).toBeGreaterThanOrEqual(1);
  expect((await page.request.get("/api/admin/customers/tenant/not-a-uuid")).status()).toBe(404);
  await sql("DELETE FROM platform_roles WHERE user_id=$1", [me.userId]);
});

test("support: sees customers but no money figures", async ({ page, browser }) => {
  const c = await customer(browser);
  const me = await staff(page, "support");
  await page.goto("/admin/customers");
  await page.getByLabel("Search by name or owner email").fill(c.email);
  await expect(page.getByTestId("customer-row").filter({ hasText: c.email })).toHaveCount(1);
  await expect(page.getByRole("columnheader", { name: "Cost (30 days)" })).toHaveCount(0);
  const list = await (await page.request.get(`/api/admin/customers?q=${encodeURIComponent(c.email)}`)).json();
  expect(list.customers[0].usage30d).toBeUndefined();
  const detail = await (await page.request.get(`/api/admin/customers/workspace/${c.workspaceId}`)).json();
  expect(detail.usage30d).toBeUndefined();
  expect(detail.usageByProvider30d).toBeUndefined();
  await sql("DELETE FROM platform_roles WHERE user_id=$1", [me.userId]);
});
