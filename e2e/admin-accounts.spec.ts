import { expect, test, type Page } from "@playwright/test";
import { Client } from "pg";
import { randomUUID } from "node:crypto";
import { timeStep, totpAt } from "../src/lib/auth/totp";
import { PASSWORD } from "./helpers";

/** Account states: suspension blocks new work but keeps reading/export; past-due warns; owner and finance manage. */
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
  const b = await r.json();
  return { email, userId: b.user.id as string, workspaceId: b.workspaceId as string };
}
async function staff(page: Page, role: string) {
  const me = await signupIn(page, `Staff ${role}`);
  await sql("INSERT INTO platform_roles(user_id, role) VALUES ($1,$2)", [me.userId, role]);
  const setup = await (await page.request.post("/api/auth/mfa/setup", { data: { password: PASSWORD } })).json();
  expect((await page.request.post("/api/auth/mfa/enable", { data: { code: totpAt(setup.secret, timeStep() - 1) } })).status()).toBe(200);
  return me;
}
/** The account state cache lasts 10 seconds per server instance; wait it out between a change and the customer's view. */
const settle = (page: Page) => page.waitForTimeout(10_500);

test("owner suspends a customer: banner, writes refused, reads and export kept; reactivation restores work", async ({ page, browser }) => {
  const custCtx = await browser.newContext();
  const cust = await custCtx.newPage();
  const c = await signupIn(cust, "Suspended Co");
  const me = await staff(page, "owner");

  await page.goto(`/admin/customers/workspace/${c.workspaceId}`);
  const card = page.getByTestId("account-status");
  await expect(card.getByTestId("account-badge")).toHaveText("Active");
  await card.getByLabel("New state").selectOption("suspended");
  await expect(card.getByText(/pauses this customer's running tasks/)).toBeVisible();
  await card.getByLabel("Reason").fill("payment failed three times");
  await card.getByRole("button", { name: "Change state" }).click();
  await expect(card.getByText(/State changed/)).toBeVisible();
  await expect(card.getByTestId("account-badge")).toHaveText("Suspended");

  await settle(cust);
  await cust.goto("/");
  await expect(cust.getByTestId("account-banner")).toContainText("This account is suspended");
  const chat = await cust.request.post("/api/chat", { headers: { origin: new URL(cust.url()).origin }, data: { message: "hello" } });
  expect(chat.status()).toBe(403);
  expect((await chat.json()).error.code).toBe("account_suspended");
  expect((await cust.request.get("/api/tasks")).status()).toBe(200);
  expect((await cust.request.get("/api/workspaces/export")).status()).toBe(200);

  const audit = await sql("SELECT reason, metadata FROM platform_audit_log WHERE action='platform.account.status_changed' AND target_id=$1", [c.workspaceId]);
  expect(audit[0]).toMatchObject({ reason: "payment failed three times", metadata: { from: "active", to: "suspended" } });

  await card.getByLabel("New state").selectOption("active");
  await card.getByLabel("Reason").fill("payment received");
  await card.getByRole("button", { name: "Change state" }).click();
  await expect(card.getByTestId("account-badge")).toHaveText("Active");
  await settle(cust);
  await cust.goto("/");
  await expect(cust.getByTestId("account-banner")).toHaveCount(0);
  expect((await cust.request.post("/api/chat", { headers: { origin: new URL(cust.url()).origin }, data: { message: "hello" } })).status()).toBe(200);

  await sql("DELETE FROM platform_roles WHERE user_id=$1", [me.userId]);
  await custCtx.close();
});

test("past due warns without blocking; finance may change states; support may not", async ({ page, browser }) => {
  const custCtx = await browser.newContext();
  const cust = await custCtx.newPage();
  const c = await signupIn(cust, "Late payer");
  const fin = await staff(page, "finance");
  const put = (p: Page, status: string) => p.request.put(`/api/admin/customers/workspace/${c.workspaceId}/status`, {
    headers: { origin: new URL(p.url()).origin }, data: { status, reason: "invoice overdue" } }); // called after a page load
  await page.goto("/admin");
  expect((await put(page, "past_due")).status()).toBe(200);
  await settle(cust);
  await cust.goto("/");
  await expect(cust.getByTestId("account-banner")).toContainText("Your payment is overdue");
  expect((await cust.request.post("/api/chat", { headers: { origin: new URL(cust.url()).origin }, data: { message: "hello" } })).status()).toBe(200);
  await sql("DELETE FROM platform_roles WHERE user_id=$1", [fin.userId]);

  const supCtx = await browser.newContext();
  const sup = await supCtx.newPage();
  const s = await staff(sup, "support");
  await sup.goto(`/admin/customers/workspace/${c.workspaceId}`);
  await expect(sup.getByTestId("account-badge")).toHaveText("Payment overdue");
  await expect(sup.getByTestId("account-status").getByRole("button", { name: "Change state" })).toHaveCount(0);
  expect((await put(sup, "suspended")).status()).toBe(403);
  await sql("DELETE FROM platform_roles WHERE user_id=$1", [s.userId]);
  await sql("DELETE FROM customer_accounts WHERE customer_id=$1", [c.workspaceId]);
  await custCtx.close(); await supCtx.close();
});
