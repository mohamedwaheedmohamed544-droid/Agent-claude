import { expect, test, type Locator, type Page } from "@playwright/test";
import { randomUUID } from "node:crypto";
import { PASSWORD } from "./helpers";
import { ADMIN, PORT, adminApi, adminSession, sql } from "./admin-helpers";

/** Admin panel → Billing: plans, top-up packages, settings, and a customer's subscription and wallets, through the UI. */
test.describe.configure({ mode: "serial" });
test.beforeEach(async ({ page }) => { page.on("pageerror", (e) => { throw e; }); });

const shots = process.env.E2E_SCREENSHOTS;
const snap = async (page: Page, name: string) => { if (shots) await page.screenshot({ path: `${shots}/${name}.png`, fullPage: true }); };

const suffix = randomUUID().slice(0, 6);

/** Selects, in whichever of `selects` offers it, the option whose text contains `text`. */
async function pick(selects: Locator, text: string) {
  const select = selects.filter({ has: selects.page().locator("option", { hasText: text }) });
  await select.selectOption((await select.locator("option", { hasText: text }).getAttribute("value"))!);
}

test("plans, packages, settings and a customer's subscription and credits", async ({ page, browser }) => {
  await adminSession(page);

  // Plans: create one through the dialog.
  await page.goto(`${ADMIN}/admin-panel/billing`);
  await expect(page.getByTestId("billing-overview")).toBeVisible();
  await page.getByRole("tab", { name: "Plans" }).click();
  await page.getByRole("button", { name: "New plan" }).click();
  const dialog = page.getByRole("dialog");
  await dialog.getByLabel("Key").fill(`pro-${suffix}`);
  await dialog.getByLabel("Name (English)").fill(`Pro ${suffix}`);
  await dialog.getByLabel("Name (Arabic)").fill("احترافي");
  await dialog.getByLabel("Price (SAR, excl. VAT)").fill("350");
  await dialog.getByLabel("Credits per cycle").fill("10000");
  await dialog.getByLabel("Trial days (0 = none)").fill("14");
  await dialog.getByLabel("Trial credits").fill("500");
  await dialog.getByLabel("Status").selectOption("active");
  await dialog.getByLabel("Reason").fill("Launch plan");
  await dialog.getByRole("button", { name: "Save" }).click();
  await expect(dialog).toBeHidden();
  const row = page.getByTestId("billing-plans").getByRole("row", { name: new RegExp(`Pro ${suffix}`) });
  await expect(row).toContainText("90.0% margin"); // SAR 0.035 per credit vs SAR 0.0035 maximum cost
  await snap(page, "billing-plans");

  // A package below the target margin cannot be activated without confirming.
  await page.getByRole("tab", { name: "Top-up packages" }).click();
  await page.getByRole("button", { name: "New package" }).click();
  await dialog.getByLabel("Key").fill(`boost-${suffix}`);
  await dialog.getByLabel("Name (English)").fill(`Boost ${suffix}`);
  await dialog.getByLabel("Credits").fill("5000");
  await dialog.getByLabel("Price (SAR, excl. VAT)").fill("40");
  await dialog.getByLabel("Status").selectOption("active");
  await dialog.getByLabel("Reason").fill("Launch package");
  await dialog.getByRole("button", { name: "Save" }).click();
  await expect(dialog.getByText(/below the 65% target/)).toBeVisible();
  await dialog.getByLabel("Price (SAR, excl. VAT)").fill("50");
  await dialog.getByRole("button", { name: "Save" }).click();
  await expect(dialog).toBeHidden();
  await expect(page.getByTestId("billing-packages")).toContainText(`Boost ${suffix}`);
  await snap(page, "billing-packages");

  await page.getByRole("tab", { name: "Settings" }).click();
  await expect(page.getByTestId("billing-settings")).toContainText("SAR 0.003500");
  await snap(page, "billing-settings");

  // A customer.
  const ctx = await browser.newContext({ baseURL: `http://localhost:${PORT}` });
  const r = await ctx.request.post("/api/auth/signup", { data: { name: `Billing ${suffix}`, email: `bill-${suffix}@example.com`, password: PASSWORD } });
  await ctx.request.post("/api/workforce/starter"); // WF-1: this fixture explicitly chooses the general-purpose team
  expect(r.status(), await r.text()).toBe(200);
  const workspaceId = (await r.json()).workspaceId as string;
  await ctx.close();

  await page.goto(`${ADMIN}/admin-panel/customers/workspace/${workspaceId}`);
  const card = page.getByTestId("customer-billing");
  await expect(card).toContainText("No subscription.");
  await pick(card.locator("select"), `Pro ${suffix}`);
  await card.getByLabel(/Start with the 14-day trial/).check();
  await card.getByLabel("Reason", { exact: true }).first().fill("Signed contract");
  await card.getByRole("button", { name: "Subscribe" }).click();
  await expect(card.getByTestId("subscription")).toContainText("Trial");
  await expect(card.getByTestId("wallet-balances")).toContainText("500");

  // Record a top-up paid by bank transfer.
  await card.locator("select").filter({ has: page.locator("option", { hasText: "Record top-up purchase" }) }).selectOption("topup");
  await pick(card.locator("select"), `Boost ${suffix}`);
  await card.getByLabel("Payment reference").fill("TRX-1001");
  await card.getByLabel("Reason", { exact: true }).last().fill("Bank transfer received");
  await card.getByRole("button", { name: "Apply" }).last().click();
  await expect(card.getByTestId("wallet-balances")).toContainText("5,500");
  await expect(card).toContainText("Ledger verified");
  await snap(page, "customer-billing");

  // Every change is in the platform audit log.
  const audit = await sql("SELECT action FROM platform_audit_log WHERE customer_ref=$1 AND action LIKE 'billing.%' ORDER BY id", [workspaceId]);
  expect(audit.map((a) => a.action)).toEqual(["billing.subscription.created", "billing.topup.recorded"]);

  // The API refuses unauthenticated calls.
  expect((await adminApi(page, "/api/admin/billing/overview")).status).toBe(200);
  const anon = await browser.newContext();
  const res = await anon.request.get(`${ADMIN}/api/admin/billing/overview`);
  expect(res.status()).toBe(401);
  await anon.close();
});

test("rate cards: review the seeded draft, publish it, and price a call in the calculator", async ({ page }) => {
  await adminSession(page);
  await page.goto(`${ADMIN}/admin-panel/billing`);
  await page.getByRole("tab", { name: "Rates" }).click();
  const rates = page.getByTestId("billing-rates");
  await expect(rates.getByTestId("rates-anthropic")).toContainText(/No published card|Version/);
  await expect(page.getByTestId("fx-card")).toContainText("1 USD = 3.75 SAR");

  // Open the Anthropic draft (seeded from the former estimates), correct one price, save, publish.
  await rates.getByTestId("rates-anthropic").getByRole("button", { name: /Edit draft/ }).click();
  const dialog = page.getByRole("dialog");
  await expect(dialog.getByLabel("claude-opus-5-5* Input")).toHaveValue("4"); // seeded from the former estimate
  await dialog.getByLabel("claude-opus-5-5* Input").fill("4");
  await dialog.getByLabel("claude-opus-5-5* Output").fill("20");
  // The end-to-end environment runs the deterministic "mock" model: price it like Opus so the preview has data.
  await dialog.getByRole("button", { name: "Add model" }).click();
  await dialog.getByLabel("Model (id or prefix*)").last().fill("mock");
  await dialog.getByLabel("mock Input").fill("4");
  await dialog.getByLabel("mock Output").fill("20");
  await dialog.getByLabel("Notes (e.g. source of the prices)").fill("Checked against the provider price list");
  await dialog.getByRole("button", { name: "Save" }).click();
  await expect(dialog.getByText("Draft saved.")).toBeVisible();
  await snap(page, "rates-draft");
  await dialog.getByTestId("publish-card").click();
  await dialog.getByLabel("Reason").fill("Verified prices");
  await dialog.getByTestId("confirm-publish").click();
  await expect(dialog).toBeHidden();
  await expect(rates.getByTestId("rates-anthropic")).toContainText("in force since");

  // 10,000 input + 2,000 output on Opus 5.5 → USD 0.08 → SAR 0.30 → ÷ 0.35 → 86 credits.
  const calc = page.getByTestId("calculator");
  await calc.getByLabel("Model").fill("claude-opus-5-5");
  await calc.getByRole("button", { name: "Calculate" }).click();
  await expect(calc.getByTestId("quote-credits")).toHaveText("86");
  await snap(page, "rates-calculator");

  // A customer uses AI: the calls are priced as they happen, the preview shows what they would be charged, nobody is charged.
  const ctx = await page.context().browser()!.newContext({ baseURL: `http://localhost:${PORT}` });
  const r = await ctx.request.post("/api/auth/signup", { data: { name: `Preview ${suffix}`, email: `prev-${suffix}@example.com`, password: PASSWORD } });
  await ctx.request.post("/api/workforce/starter"); // WF-1: this fixture explicitly chooses the general-purpose team
  const ws = (await r.json()).workspaceId as string;
  expect((await ctx.request.post("/api/chat", { headers: { origin: `http://localhost:${PORT}` }, data: { message: "Summarize our sales pipeline" } })).status()).toBeLessThan(300);
  await ctx.close();
  const priced = await sql("SELECT count(*)::int AS n FROM usage_records WHERE workspace_id=$1 AND pricing_status='priced'", [ws]);
  expect(priced[0].n).toBeGreaterThan(0);
  await page.getByRole("tab", { name: "Pricing preview" }).click();
  const preview = page.getByTestId("billing-preview");
  const row = preview.getByRole("row").filter({ has: page.locator(`a[href$="/workspace/${ws}"]`) });
  await expect(row).toBeVisible();
  expect(Number((await row.locator("td").nth(2).innerText()).replace(/,/g, ""))).toBeGreaterThan(0); // credits it would be charged
  await expect(preview).toContainText("Nobody is charged yet");
  await snap(page, "pricing-preview");
  expect(await sql("SELECT 1 FROM credit_ledger_entries WHERE entry_type='consume'")).toHaveLength(0);

  const audit = await sql("SELECT action FROM platform_audit_log WHERE action LIKE 'billing.rate_card.%' ORDER BY id");
  expect(audit.map((a) => a.action)).toEqual(expect.arrayContaining(["billing.rate_card.draft_saved", "billing.rate_card.published"]));
});
