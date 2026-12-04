import { expect, test, type Browser, type Page } from "@playwright/test";
import { randomUUID } from "node:crypto";
import { PASSWORD } from "./helpers";
import { ADMIN, PORT, adminApi, adminSession, sql } from "./admin-helpers";

/**
 * Customer Billing page and token usage: a customer owner requests a plan and a top-up from /billing, the platform team
 * completes them in the admin panel, and the customer sees plan and credits — never tokens, AI call counts or provider costs.
 */
test.describe.configure({ mode: "serial" });
test.beforeEach(async ({ page }) => { page.on("pageerror", (e) => { throw e; }); });

const shots = process.env.E2E_SCREENSHOTS;
const snap = async (page: Page, name: string) => { if (shots) await page.screenshot({ path: `${shots}/${name}.png`, fullPage: true }); };
const suffix = randomUUID().slice(0, 6);

async function customer(browser: Browser, opts: { mobile?: boolean } = {}) {
  const ctx = await browser.newContext({ baseURL: `http://localhost:${PORT}`, ...(opts.mobile ? { viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true } : { viewport: { width: 1440, height: 900 } }) });
  const page = await ctx.newPage();
  page.on("pageerror", (e) => { throw e; });
  const email = `cb-${randomUUID().slice(0, 8)}@example.com`;
  const r = await page.request.post("/api/auth/signup", { data: { name: `Rania ${suffix}`, email, password: PASSWORD } });
  await page.request.post("/api/workforce/starter"); // WF-1: this fixture explicitly chooses the general-purpose team
  expect(r.status(), await r.text()).toBe(200);
  const body = await r.json();
  return { ctx, page, email, userId: body.user.id as string, workspaceId: body.workspaceId as string };
}

test("customer requests a plan and a top-up, the team completes them, the customer sees plan and credits only", async ({ page, browser }) => {
  // Catalogue (admin panel API).
  await adminSession(page);
  const plans: Record<string, string> = {};
  for (const [k, name, nameAr, interval, price, credits, trial] of [
    ["starter", "Starter", "المبتدئ", "month", 199, 20_000, 0], ["pro", "Pro", "الاحترافي", "month", 499, 60_000, 14], ["business", "Business", "الأعمال", "month", 1299, 180_000, 0],
    ["pro-annual", "Pro (annual)", "الاحترافي (سنوي)", "year", 4990, 720_000, 0],
  ] as const) {
    const r = await adminApi(page, "/api/admin/billing/plans", { body: { key: `${k}-${suffix}`, name: `${name} ${suffix}`, nameAr, interval, priceSar: price, creditsPerCycle: credits,
      trialDays: trial, trialCredits: trial ? 5_000 : 0, status: "active", sort: Math.round(price / 10), reason: "catalogue", acceptBelowTarget: true } });
    expect(r.status, r.text).toBe(200);
    plans[k] = r.json.id;
  }
  const pkg = await adminApi(page, "/api/admin/billing/packages", { body: { key: `boost-${suffix}`, name: `Boost ${suffix}`, nameAr: "دفعة", credits: 25_000, priceSar: 250, validityDays: 180, status: "active", reason: "catalogue" } });
  expect(pkg.status, pkg.text).toBe(200);

  const c = await customer(browser);
  // AI usage recorded internally (tokens and provider cost); none of it may reach the customer.
  for (const [purpose, i, o] of [["agent_step", 42_000, 9_500], ["planning", 6_000, 1_200], ["retrieval", 3_000, 0], ["web_search", 2_500, 800], ["skill:summarize", 4_000, 1_100]] as const) {
    await sql("INSERT INTO usage_records(workspace_id, model, purpose, prompt_tokens, completion_tokens, cost_usd) VALUES ($1,'m',$2,$3,$4,0.77)", [c.workspaceId, purpose, i, o]);
  }

  // Billing in the sidebar for the owner; the page before any plan.
  await c.page.goto("/billing");
  await expect(c.page.getByRole("link", { name: "Billing" })).toBeVisible();
  await expect(c.page.getByTestId("plan-card")).toContainText("No plan yet");
  await expect(c.page.getByTestId("usage-card")).toContainText("Credit usage");
  await expect(c.page.getByTestId("credit-runway")).toContainText("No credits used yet");
  const raw = await (await c.page.request.get("/api/billing")).text();
  expect(raw).not.toMatch(/token|calls|usd|cost|margin|economics/i);

  // Request the Pro plan with its trial.
  await c.page.getByTestId(`plan-pro-${suffix}`).getByRole("button", { name: "Choose plan" }).click();
  const dialog = c.page.getByRole("dialog");
  await expect(dialog).toContainText(`Subscribe to Pro ${suffix}`);
  await dialog.getByLabel(/Message to our team/).fill("PO-2026-118");
  await dialog.getByTestId("send-request").click();
  await expect(c.page.getByText("Request sent")).toBeVisible();
  await expect(c.page.getByTestId("open-requests")).toContainText(`Subscribe to Pro ${suffix}`);

  // The team completes it in the admin panel.
  await page.goto(`${ADMIN}/admin-panel/billing`);
  await page.getByRole("tab", { name: /Requests/ }).click();
  const row = page.getByTestId("billing-requests").getByRole("row", { name: new RegExp(`Pro ${suffix}`) });
  await expect(row).toContainText("PO-2026-118");
  await snap(page, "admin-requests");
  await row.getByRole("button", { name: "Complete" }).click();
  await page.getByRole("dialog").getByLabel("Reason").fill("Invoice paid");
  await page.getByRole("dialog").getByRole("button", { name: "Complete" }).click();
  await expect(page.getByRole("dialog")).toBeHidden();

  // Then a top-up.
  await c.page.reload();
  await expect(c.page.getByTestId("plan-card")).toContainText("Trial");
  await c.page.getByTestId(`package-boost-${suffix}`).getByRole("button", { name: "Buy" }).click();
  await c.page.getByRole("dialog").getByTestId("send-request").click();
  await expect(c.page.getByTestId("open-requests")).toContainText(`Buy Boost ${suffix}`);
  const reqs = await adminApi(page, "/api/admin/billing/requests?status=pending");
  const topup = reqs.json.requests.find((x: { packageName: string }) => x.packageName === `Boost ${suffix}`);
  expect((await adminApi(page, `/api/admin/billing/requests/${topup.id}`, { body: { decision: "complete", reason: "Paid", reference: "TRX-77" } })).status).toBe(200);

  await c.page.reload();
  await expect(c.page.getByTestId("credits-total")).toHaveText("30,000");
  await expect(c.page.getByTestId("credit-history")).toContainText("Credits added");
  await expect(c.page.getByTestId("plans")).toContainText("Current");
  await snap(c.page, "customer-billing-en");

  // Arabic, right-to-left.
  await c.ctx.addCookies([{ name: "nexus_locale", value: "ar", url: `http://localhost:${PORT}` }]);
  await c.page.reload();
  await expect(c.page.getByTestId("plan-card")).toContainText("خطتك");
  await snap(c.page, "customer-billing-ar");
  await c.ctx.addCookies([{ name: "nexus_locale", value: "en", url: `http://localhost:${PORT}` }]);

  // Token usage everywhere the customer used to see cost.
  await c.page.goto("/analytics");
  await expect(c.page.getByRole("heading", { name: "Daily credits used" })).toBeVisible();
  await expect(c.page.getByText("Credits per completed task")).toBeVisible();
  await snap(c.page, "customer-analytics");
  await c.page.goto("/");
  await expect(c.page.getByText("Credits used").first()).toBeVisible();
  await c.page.goto("/settings#budgets");
  const analytics = await (await c.page.request.get("/api/analytics?days=30")).text();
  expect(analytics).not.toMatch(/token|usd|cost/i);
  // Nothing about tokens or AI calls on the customer's pages (usage is in credits).
  for (const path of ["/", "/analytics", "/billing", "/settings#budgets", "/organizations"]) {
    await c.page.goto(path);
    await c.page.waitForLoadState("networkidle");
    const text = await c.page.locator("main").innerText();
    expect(text, path).not.toMatch(/\btokens?\b|AI calls|AI requests|model calls/i);
  }

  // Members do not see billing.
  const m = await customer(browser);
  await sql("INSERT INTO workspace_members(workspace_id, user_id, role) VALUES ($1,$2,'member')", [c.workspaceId, m.userId]);
  await m.ctx.addCookies([{ name: "nexus_ws", value: c.workspaceId, url: `http://localhost:${PORT}` }]);
  const asMember = await m.page.request.get("/api/billing");
  expect(asMember.status()).toBe(403);
  expect((await asMember.json()).error.code).toBe("billing_forbidden");
  await m.page.goto("/");
  await expect(m.page.getByRole("link", { name: "Billing" })).toHaveCount(0);
  await m.ctx.close();

  // Phone layout.
  const phone = await customer(browser, { mobile: true });
  await phone.page.goto("/billing");
  await expect(phone.page.getByTestId("plan-card")).toBeVisible();
  const overflow = await phone.page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth);
  expect(overflow).toBeLessThanOrEqual(1);
  await snap(phone.page, "customer-billing-mobile");
  await phone.ctx.close();
  await c.ctx.close();
});
