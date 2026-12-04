import { expect, type Page } from "@playwright/test";
import { Client } from "pg";
import { timeStep, totpAt } from "../src/lib/auth/totp";

/** Shared helpers for the owner-only admin panel specs (sign-in with the mandatory second factor, direct SQL). */
export const PORT = Number(process.env.E2E_PORT ?? 3100);
export const ADMIN = `http://localhost:${PORT}`;
export const ADMIN_USER = "e2e-owner";
export const ADMIN_PASS = "e2e-admin-password-2026";
export const SETUP_CODE = "e2e-owner-setup-code-2026";
export const DB = process.env.E2E_DATABASE_URL ?? "postgres://nexus_test_runner@127.0.0.1:5432/nexus_e2e";

export async function sql(text: string, params: unknown[] = []) {
  const c = new Client({ connectionString: DB });
  await c.connect();
  try { return (await c.query(text, params)).rows; } finally { await c.end(); }
}

export async function resetPanel() {
  await sql("DELETE FROM admin_panel_sessions");
  await sql("DELETE FROM admin_panel_mfa");
  await sql("DELETE FROM admin_panel_recovery_codes");
  await sql("DELETE FROM login_failures WHERE email LIKE 'admin-panel:%'");
}

/** Calls the panel's API from inside the page, exactly as the panel's own screens do. */
export async function adminApi(page: Page, path: string, init: { method?: string; body?: unknown } = {}) {
  if (!page.url().startsWith(ADMIN)) {
    // The first visit can be interrupted by a second navigation to the same page (the dev server reloading after it
    // compiles the route); retry once rather than fail the test on that race.
    try { await page.goto(`${ADMIN}/admin-panel/login`); }
    catch (e) { if (!/interrupted by another navigation/.test(String(e))) throw e; await page.waitForLoadState("load"); }
    if (!page.url().startsWith(ADMIN)) await page.goto(`${ADMIN}/admin-panel/login`);
  }
  return page.evaluate(async ({ path, init }) => {
    const res = await fetch(path, { method: init.method ?? (init.body !== undefined ? "POST" : "GET"), credentials: "same-origin",
      headers: init.body !== undefined ? { "content-type": "application/json" } : undefined, body: init.body !== undefined ? JSON.stringify(init.body) : undefined });
    const text = await res.text();
    return { status: res.status, text, json: (() => { try { return JSON.parse(text); } catch { return null; } })() };
  }, { path, init });
}

/** Signs in to the panel through its API and turns the second factor on (fresh set-up). */
export async function adminSession(page: Page) {
  await resetPanel();
  expect((await adminApi(page, "/api/admin/auth/session", { body: { username: ADMIN_USER, password: ADMIN_PASS } })).status).toBe(200);
  const setup = (await adminApi(page, "/api/admin/auth/mfa/setup", { body: { setupCode: SETUP_CODE } })).json;
  expect((await adminApi(page, "/api/admin/auth/mfa/enable", { body: { code: totpAt(setup.secret, timeStep() - 1) } })).status).toBe(200);
  return setup.secret as string;
}
