import { expect, request as pwRequest, test, type Page } from "@playwright/test";
import { Client } from "pg";
import { randomUUID } from "node:crypto";
import { timeStep, totpAt } from "../src/lib/auth/totp";
import { PASSWORD, signup } from "./helpers";

/** Platform console (/admin): hidden from customers, MFA-gated for staff, menu and pages limited by role, actions audited. */
const DB = process.env.E2E_DATABASE_URL ?? "postgres://postgres@127.0.0.1:5432/nexus_e2e";

async function sql(text: string, params: unknown[] = []) {
  const c = new Client({ connectionString: DB });
  await c.connect();
  try { return (await c.query(text, params)).rows; } finally { await c.end(); }
}
/** Signs up in the page's browser context (cookies shared with page.request). */
async function signupIn(page: Page, name: string) {
  const email = `e2e-${randomUUID().slice(0, 8)}@example.com`;
  const r = await page.request.post("/api/auth/signup", { data: { name, email, password: PASSWORD } });
  expect(r.status(), await r.text()).toBe(200);
  return { email, userId: (await r.json()).user.id as string };
}
async function enableMfa(page: Page) {
  const setup = await (await page.request.post("/api/auth/mfa/setup", { data: { password: PASSWORD } })).json();
  expect((await page.request.post("/api/auth/mfa/enable", { data: { code: totpAt(setup.secret, timeStep() - 1) } })).status()).toBe(200);
}

test("customers cannot see the console: 404 page, 403 API, no menu link", async ({ page }) => {
  await signupIn(page, "Customer");
  const res = await page.goto("/admin");
  expect(res!.status()).toBe(404);
  expect((await page.request.get("/api/admin/overview")).status()).toBe(403);
  await page.goto("/");
  await expect(page.getByRole("link", { name: "Platform console" })).toHaveCount(0);
});

test("platform staff without two-step verification see only the MFA notice", async ({ page }) => {
  const me = await signupIn(page, "Staff no MFA");
  await sql("INSERT INTO platform_roles(user_id, role) VALUES ($1,'support')", [me.userId]);
  await page.goto("/admin");
  await expect(page.getByText("Two-step verification required")).toBeVisible();
  await expect(page.getByRole("link", { name: "Overview" })).toHaveCount(0);
  await sql("DELETE FROM platform_roles WHERE user_id=$1", [me.userId]);
});

test("owner: overview, grant and remove a role with a reason, audit trail, encryption keys", async ({ page, baseURL }) => {
  const me = await signupIn(page, "Platform Owner");
  await sql("INSERT INTO platform_roles(user_id, role) VALUES ($1,'owner')", [me.userId]);
  await enableMfa(page);
  const other = (await signup(await pwRequest.newContext({ baseURL }), "Future Support")).email; // separate context: keeps the owner signed in

  await page.goto("/");
  await page.getByRole("link", { name: "Platform console" }).click();
  await expect(page).toHaveURL(/\/admin$/);
  await expect(page.getByTestId("admin-counts")).toBeVisible();
  await expect(page.getByText("Recent platform activity")).toBeVisible();
  for (const name of ["Overview", "Audit log", "Platform roles", "Encryption keys"]) await expect(page.getByRole("link", { name })).toBeVisible();

  await page.getByRole("link", { name: "Platform roles" }).click();
  await page.getByLabel("Account email").fill(other);
  await page.getByLabel("Reason").fill("joins the support team");
  await page.getByRole("button", { name: "Save role" }).click();
  await expect(page.getByText("Role saved.")).toBeVisible();
  const row = page.getByTestId("role-row").filter({ hasText: other });
  await expect(row.getByText("Support", { exact: true })).toBeVisible();
  await expect(row.getByText("Not set up")).toBeVisible();

  await page.getByRole("link", { name: "Audit log" }).click();
  const granted = page.getByTestId("audit-row").filter({ hasText: "joins the support team" });
  await expect(granted.getByText("Role granted")).toBeVisible();
  await page.getByRole("button", { name: "Verify integrity" }).click();
  await expect(page.getByText(/Audit log intact/)).toBeVisible();

  await page.getByRole("link", { name: "Platform roles" }).click();
  await page.getByTestId("role-row").filter({ hasText: other }).getByRole("button", { name: "Remove" }).click();
  const dialog = page.getByRole("dialog");
  await expect(dialog.getByRole("button", { name: "Remove" })).toBeDisabled();
  await dialog.getByLabel("Reason").fill("moved to another team");
  await dialog.getByRole("button", { name: "Remove" }).click();
  await expect(page.getByText("Role removed.")).toBeVisible();
  await expect(page.getByTestId("role-row").filter({ hasText: other })).toHaveCount(0);

  await page.getByRole("link", { name: "Encryption keys" }).click();
  await expect(page.getByTestId("key-status")).toBeVisible();
  await page.getByRole("button", { name: "Re-encrypt now" }).click();
  await expect(page.getByText(/values re-encrypted/)).toBeVisible();

  await sql("DELETE FROM platform_roles WHERE user_id=$1", [me.userId]);
});

test("support role: overview only; other pages and APIs refused and recorded", async ({ page }) => {
  const me = await signupIn(page, "Support Staff");
  await sql("INSERT INTO platform_roles(user_id, role) VALUES ($1,'support')", [me.userId]);
  await enableMfa(page);
  await page.goto("/admin");
  await expect(page.getByTestId("admin-counts")).toBeVisible();
  await expect(page.getByRole("link", { name: "Platform roles" })).toHaveCount(0);
  await expect(page.getByText("Recent platform activity")).toHaveCount(0); // audit is owner-only
  await page.goto("/admin/roles");
  await expect(page.getByText("Not available for your role")).toBeVisible();
  expect((await page.request.get("/api/admin/roles")).status()).toBe(403);
  expect((await page.request.post("/api/admin/roles", { data: { email: me.email, role: "owner", reason: "self-promotion" } })).status()).toBe(403);
  const denied = await sql("SELECT metadata->>'route' AS route FROM platform_audit_log WHERE action='platform.access.denied' AND actor_user_id=$1", [me.userId]);
  expect(denied.map((d) => d.route)).toEqual(expect.arrayContaining(["page /admin/roles", "GET /api/admin/roles", "POST /api/admin/roles"]));
  expect((await sql("SELECT role FROM platform_roles WHERE user_id=$1", [me.userId]))[0].role).toBe("support");
  await sql("DELETE FROM platform_roles WHERE user_id=$1", [me.userId]);
});
