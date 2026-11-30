import { expect, test, type Page } from "@playwright/test";
import { Client } from "pg";
import { randomUUID } from "node:crypto";
import { timeStep, totpAt } from "../src/lib/auth/totp";
import { PASSWORD } from "./helpers";

/** Platform health in the console; the customer's workspace health no longer exposes infrastructure. */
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

test("customer: no platform health; workspace health shows no infrastructure", async ({ page }) => {
  await signupIn(page, "Customer admin");
  expect((await page.request.get("/api/admin/platform-health")).status()).toBe(403);
  expect((await page.goto("/admin/health"))!.status()).toBe(404);
  const ws = await (await page.request.get("/api/admin/health")).json();
  expect(ws.queue).toBeDefined();
  for (const k of ["configuration", "runtime", "encryption"]) expect(ws[k]).toBeUndefined();
  expect(Object.keys(ws.database).sort()).toEqual(["latencyMs", "ok"]);
  // The workspace System health section still renders without the moved cards.
  await page.goto("/analytics");
  await expect(page.locator("#health")).toBeVisible();
  await expect(page.getByText("Which environment variables are set on the server.")).toHaveCount(0);
});

test("owner: full platform health with configuration and encryption, no secret values", async ({ page }) => {
  const me = await staff(page, "owner");
  await page.goto("/admin");
  await page.getByRole("link", { name: "Platform health" }).click();
  await expect(page.getByTestId("platform-activity")).toBeVisible();
  await expect(page.getByTestId("platform-providers")).toBeVisible();
  await expect(page.getByTestId("platform-queue")).toBeVisible();
  await expect(page.getByTestId("platform-encryption")).toBeVisible();
  await expect(page.getByText("DATABASE_URL")).toBeVisible();
  await expect(page.getByText("Which environment variables are set on the server.")).toBeVisible();
  const body = await (await page.request.get("/api/admin/platform-health")).text();
  expect(body).not.toContain("e2e-only-key");
  expect(body).not.toMatch(/postgres:\/\//);
  await sql("DELETE FROM platform_roles WHERE user_id=$1", [me.userId]);
});

test("support sees health without encryption; finance is refused", async ({ page, browser }) => {
  const sup = await staff(page, "support");
  await page.goto("/admin/health");
  await expect(page.getByTestId("platform-queue")).toBeVisible();
  await expect(page.getByTestId("platform-encryption")).toHaveCount(0);
  expect((await (await page.request.get("/api/admin/platform-health")).json()).encryption).toBeNull();
  await sql("DELETE FROM platform_roles WHERE user_id=$1", [sup.userId]);

  const ctx = await browser.newContext();
  const fin = await ctx.newPage();
  const f = await staff(fin, "finance");
  await fin.goto("/admin");
  await expect(fin.getByRole("link", { name: "Platform health" })).toHaveCount(0);
  await fin.goto("/admin/health");
  await expect(fin.getByText("Not available for your role")).toBeVisible();
  expect((await fin.request.get("/api/admin/platform-health")).status()).toBe(403);
  await sql("DELETE FROM platform_roles WHERE user_id=$1", [f.userId]);
  await ctx.close();
});
