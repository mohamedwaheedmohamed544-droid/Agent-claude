import { expect, test, type Page } from "@playwright/test";
import { Client } from "pg";
import { randomUUID } from "node:crypto";
import { timeStep, totpAt } from "../src/lib/auth/totp";
import { PASSWORD } from "./helpers";

/**
 * Responsive and RTL audit: every customer section and every admin panel page, on a phone and a tablet, in English and
 * Arabic. No page may scroll horizontally or throw a browser error. (Desktop is covered by ui.spec.ts.)
 */
const SECTIONS = ["/", "/activity", "/agents", "/agents/new", "/analytics", "/approvals", "/chat", "/files", "/integrations", "/knowledge",
  "/memory", "/organizations", "/schedules", "/settings", "/tasks", "/workflows"];
const ADMIN_PAGES = ["/admin-panel", "/admin-panel/customers", "/admin-panel/usage", "/admin-panel/health", "/admin-panel/registry", "/admin-panel/audit", "/admin-panel/security"];
const DB = process.env.E2E_DATABASE_URL ?? "postgres://nexus_test_runner@127.0.0.1:5432/nexus_e2e";
const VIEWPORTS = [{ name: "phone", width: 390, height: 844 }, { name: "tablet", width: 820, height: 1180 }];

async function sql(text: string, params: unknown[] = []) {
  const c = new Client({ connectionString: DB });
  await c.connect();
  try { return (await c.query(text, params)).rows; } finally { await c.end(); }
}
async function overflowOf(page: Page) {
  await page.waitForLoadState("networkidle");
  return page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth);
}
async function setLocale(page: Page, locale: string) {
  await page.context().addCookies([{ name: "nexus_locale", value: locale, url: "http://localhost" }]);
}

for (const vp of VIEWPORTS) {
  test(`${vp.name}: customer sections fit the screen without errors (EN + AR)`, async ({ page }) => {
    test.setTimeout(240_000);
    const errors: string[] = [];
    page.on("pageerror", (e) => errors.push(`${page.url()}: ${e.message}`));
    await page.setViewportSize(vp);
    const r = await page.request.post("/api/auth/signup", { data: { name: "Responsive User", email: `r-${randomUUID().slice(0, 8)}@example.com`, password: PASSWORD } });
    await page.request.post("/api/workforce/starter"); // WF-1: this fixture explicitly chooses the general-purpose team
    expect(r.status()).toBe(200);
    const bad: string[] = [];
    for (const locale of ["en", "ar"]) {
      await setLocale(page, locale);
      for (const path of SECTIONS) {
        await page.goto(path);
        const o = await overflowOf(page);
        if (o > 1) bad.push(`${path} (${locale}) +${o}px`);
        if (locale === "ar") expect(await page.locator("html").getAttribute("dir"), path).toBe("rtl");
      }
    }
    expect(bad, "pages that scroll horizontally").toEqual([]);
    expect(errors, "browser errors").toEqual([]);
  });

  test(`${vp.name}: admin panel pages fit the screen without errors (EN + AR)`, async ({ page }) => {
    test.setTimeout(180_000);
    const errors: string[] = [];
    page.on("pageerror", (e) => errors.push(`${page.url()}: ${e.message}`));
    await page.setViewportSize(vp);
    await sql("DELETE FROM admin_panel_sessions"); await sql("DELETE FROM admin_panel_mfa"); await sql("DELETE FROM admin_panel_recovery_codes");
    await sql("DELETE FROM login_failures WHERE email LIKE 'admin-panel:%'");
    // Wide tables (long tool and model names, every outcome column) must scroll inside their cards, not widen the page.
    const r = await page.request.post("/api/auth/signup", { data: { name: "Data owner", email: `d-${randomUUID().slice(0, 8)}@example.com`, password: PASSWORD } });
    await page.request.post("/api/workforce/starter"); // WF-1: this fixture explicitly chooses the general-purpose team
    const ws = (await r.json()).workspaceId as string;
    await sql("INSERT INTO usage_records(workspace_id, model, purpose, prompt_tokens, completion_tokens, cost_usd, provider) VALUES ($1,'claude-opus-5-5','step',100,20,3.5,'anthropic')", [ws]);
    for (const t of ["web_search", "send_webhook_notification_to_external_system"]) {
      await sql("INSERT INTO tool_executions(workspace_id, tool_name, risk_level, input, status, duration_ms) VALUES ($1,$2,1,'{}','failed',16200),($1,$2,1,'{}','blocked',10)", [ws, t]);
    }
    await sql("INSERT INTO api_request_logs(workspace_id, method, route, status, duration_ms) VALUES ($1,'GET','/x',500,10),($1,'GET','/x',404,10)", [ws]);
    await page.context().clearCookies();
    await page.goto("/admin-panel/login");
    const call = (path: string, body?: unknown) => page.evaluate(async ({ path, body }) => {
      const res = await fetch(path, { method: "POST", headers: body ? { "content-type": "application/json" } : undefined, body: body ? JSON.stringify(body) : undefined });
      return { status: res.status, json: await res.json().catch(() => null) };
    }, { path, body });
    expect((await call("/api/admin/auth/session", { username: "e2e-owner", password: "e2e-admin-password-2026" })).status).toBe(200);
    const setup = (await call("/api/admin/auth/mfa/setup", { setupCode: "e2e-owner-setup-code-2026" })).json;
    expect((await call("/api/admin/auth/mfa/enable", { code: totpAt(setup.secret, timeStep() - 1) })).status).toBe(200);
    const bad: string[] = [];
    for (const locale of ["en", "ar"]) {
      await setLocale(page, locale);
      for (const path of ADMIN_PAGES) {
        await page.goto(path);
        await expect(page.getByRole("navigation")).toBeVisible();
        const o = await overflowOf(page);
        if (o > 1) bad.push(`${path} (${locale}) +${o}px`);
      }
    }
    await sql("DELETE FROM admin_panel_sessions"); await sql("DELETE FROM admin_panel_mfa"); await sql("DELETE FROM admin_panel_recovery_codes");
    expect(bad, "pages that scroll horizontally").toEqual([]);
    expect(errors, "browser errors").toEqual([]);
  });
}
