import { test, expect } from "@playwright/test";
import { randomUUID } from "node:crypto";
import { PASSWORD, inviteAndAccept } from "./helpers";

/**
 * Handover §6 defect: after choosing HR, the capability step showed the whole generic list, sales and tenders first.
 * Now the step suggests areas for the industry, keeps every other area one click away, never drops a selection when
 * the customer goes back and changes the industry, and works in Arabic (RTL).
 */
async function toNeedsStep(page: import("@playwright/test").Page, industry: string) {
  await page.goto("/signup");
  await page.getByLabel("Full name").fill("Huda People");
  await page.getByLabel("Email").fill(`rel-${randomUUID().slice(0, 8)}@example.com`);
  await page.getByLabel("Password").fill(PASSWORD);
  await page.getByRole("button", { name: "Continue" }).click();
  await page.getByRole("radio", { name: /An organization/ }).click();
  await page.getByLabel("Company name").fill("Bina Construction");
  await page.getByRole("radio", { name: industry }).click();
  await page.getByRole("radio", { name: "50–100 employees" }).click();
  await page.getByRole("radio", { name: "Arabic and English" }).click();
  await page.getByRole("button", { name: "Continue" }).click();
}

test("HR context: HR areas first, sales and tenders behind 'Show all', selections survive going back", async ({ page }) => {
  test.setTimeout(120_000);
  await toNeedsStep(page, "Recruitment & HR services");
  const areas = page.locator("[data-help-areas]");
  await expect(page.getByText("Suggested for Recruitment & HR services")).toBeVisible();
  const labels = await areas.getByRole("button").allTextContents();
  expect(labels.slice(0, 2)).toEqual(["Hiring & CV screening", "Employee onboarding, HR policies & job descriptions"]);
  await expect(areas.getByRole("button", { name: "Proposals & tenders" })).toHaveCount(0);
  await expect(areas.getByRole("button", { name: "Finding clients & sales follow-up" })).toHaveCount(0);
  if (process.env.QA_SCREENSHOTS) await page.screenshot({ path: `${process.env.QA_SCREENSHOTS}/onboarding-hr-en.png`, fullPage: true });

  // Everything else is one click away, and keyboard-reachable.
  const more = page.getByRole("button", { name: /Show all areas \(\d+ more\)/ });
  await more.focus();
  await page.keyboard.press("Enter");
  await expect(areas.getByRole("button", { name: "Proposals & tenders" })).toBeVisible();
  await areas.getByRole("button", { name: "Invoices & financial reports" }).click();
  await areas.getByRole("button", { name: "Employee onboarding, HR policies & job descriptions" }).click();
  await page.getByRole("button", { name: "Show suggested areas only" }).click();
  // The selected non-suggested area stays visible after collapsing.
  await expect(areas.getByRole("button", { name: "Invoices & financial reports" })).toHaveAttribute("aria-pressed", "true");

  // Back to the company step, change industry, return: both selections are kept and shown.
  await page.getByRole("button", { name: "Back" }).click();
  await page.getByRole("radio", { name: "Technology & digital services" }).click();
  await page.getByRole("button", { name: "Continue" }).click();
  await expect(areas.getByRole("button", { name: "Invoices & financial reports" })).toHaveAttribute("aria-pressed", "true");
  await expect(areas.getByRole("button", { name: "Employee onboarding, HR policies & job descriptions" })).toHaveAttribute("aria-pressed", "true");

  // Finish: the proposal staffs HR, not business development or tenders.
  await page.getByRole("button", { name: "Back" }).click();
  await page.getByRole("radio", { name: "Recruitment & HR services" }).click();
  await page.getByRole("button", { name: "Continue" }).click();
  await areas.getByRole("button", { name: "Invoices & financial reports" }).click(); // deselect
  await page.getByRole("radio", { name: "No company email" }).click();
  await page.getByRole("button", { name: "Create account & propose my team" }).click();
  await expect(page.getByRole("heading", { name: "Workforce proposal v1" })).toBeVisible({ timeout: 30_000 });
  await expect(page.getByText("1 Agents")).toBeVisible();
  await expect(page.getByText("HR Coordinator")).toBeVisible();
  await page.getByRole("button", { name: "Review details & customize" }).click();
  await expect(page.locator('[data-agent="hr_coordinator"]')).toBeVisible();
  await expect(page.locator('[data-agent="hr_coordinator"]')).toContainText("Employee onboarding, HR policies & job descriptions");
  await expect(page.locator('[data-agent="bd_specialist"]')).toHaveCount(0);
  await expect(page.locator('[data-agent="proposal_specialist"]')).toHaveCount(0);

  // Approve: the dashboard's suggested prompts now follow the approved workforce, not a business-development default.
  await page.getByRole("button", { name: "Approve as is" }).click();
  await page.getByRole("dialog").getByRole("button", { name: "Approve & create workforce" }).click();
  await expect(page.getByRole("heading", { name: "Your digital workforce is ready" })).toBeVisible({ timeout: 60_000 });
  await page.goto("/");
  const prompts = page.locator("[data-suggested-prompts]").first();
  await expect(prompts.getByRole("button", { name: /Onboard a new employee/ })).toBeVisible({ timeout: 20_000 });
  await expect(prompts.getByRole("button", { name: /Analyze an RFP/ })).toHaveCount(0);
  await expect(prompts.getByRole("button", { name: /Build a lead list/ })).toHaveCount(0);

  // Refresh contract (QA-16): another workspace never shows these prompts, and switching back restores them.
  const hrWs = ((await (await page.request.get("/api/workspaces")).json()).workspaces as Array<{ workspaceId: string; workspaceName: string }>)
    .find((w) => w.workspaceName === "Bina Construction")!.workspaceId;
  const second = (await (await page.request.post("/api/workspaces", { data: { name: "Second Desk" } })).json()).id as string;
  await page.request.put("/api/workspaces", { data: { workspaceId: second } });
  // A request still keyed to the old workspace is refused, never answered with the new workspace's data.
  expect((await page.request.get(`/api/workspace/capabilities?ws=${hrWs}`)).status()).toBe(409);
  await page.goto("/");
  await expect(page.locator("[data-suggested-prompts]").first().getByRole("button").first()).toBeVisible({ timeout: 20_000 });
  await expect(page.locator("[data-suggested-prompts]").first().getByRole("button", { name: /Onboard a new employee/ })).toHaveCount(0);
  await page.request.put("/api/workspaces", { data: { workspaceId: hrWs } });
  await page.goto("/");
  await expect(page.locator("[data-suggested-prompts]").first().getByRole("button", { name: /Onboard a new employee/ })).toBeVisible({ timeout: 20_000 });

  // Workforce changes refresh the prompts without a reload. Deactivate the HR agent through the agents API (as another
  // tab would), then fire what the app relies on: the workforce-changed event (sent by api() after any change in this
  // tab) and window focus (changes made elsewhere).
  const caps = await (await page.request.get(`/api/workspace/capabilities?ws=${hrWs}`)).json() as { agents: Array<{ slug: string; capabilities: string[] }> };
  const hrAgent = caps.agents.find((a) => a.capabilities.includes("people_ops"))!;
  const prompts2 = page.locator("[data-suggested-prompts]").first();
  expect((await page.request.post(`/api/agents/${hrAgent.slug}/lifecycle`, { data: { action: "deactivate", force: true } })).ok()).toBe(true);
  await expect(prompts2.getByRole("button", { name: /Onboard a new employee/ })).toBeVisible(); // not yet refreshed
  await page.evaluate(() => window.dispatchEvent(new Event("nexus:workforce-changed")));
  await expect(prompts2.getByRole("button", { name: /Onboard a new employee/ })).toHaveCount(0, { timeout: 15_000 });
  expect((await page.request.post(`/api/agents/${hrAgent.slug}/lifecycle`, { data: { action: "activate" } })).ok()).toBe(true);
  await page.evaluate(() => window.dispatchEvent(new Event("focus")));
  await expect(prompts2.getByRole("button", { name: /Onboard a new employee/ })).toBeVisible({ timeout: 15_000 });
});

test("'Other' industry: the suggestion is neutral (no sales, tenders or marketing)", async ({ page }) => {
  // On sign-up the industry is required before this step; the no-industry case is covered by the unit tests.
  await toNeedsStep(page, "Other");
  const areas = page.locator("[data-help-areas]");
  await expect(areas).toHaveAttribute("data-neutral", "1");
  for (const name of ["Proposals & tenders", "Finding clients & sales follow-up", "Marketing & social media content"]) {
    await expect(areas.getByRole("button", { name })).toHaveCount(0);
  }
});

test("Arabic: suggestions, toggle and direction", async ({ page }) => {
  await page.context().addCookies([{ name: "nexus_locale", value: "ar", url: "http://localhost" }]);
  await page.goto("/signup");
  await expect(page.locator("html")).toHaveAttribute("dir", "rtl");
  await page.getByRole("textbox").first().fill("هدى");
  await page.getByRole("textbox").nth(1).fill(`ar-${randomUUID().slice(0, 8)}@example.com`);
  await page.locator('input[type="password"]').fill(PASSWORD);
  await page.getByRole("button", { name: "متابعة" }).click();
  await page.getByRole("radio", { name: /جهة أو شركة/ }).click();
  await page.getByRole("textbox").first().fill("بناء");
  await page.getByRole("radio", { name: "التوظيف والموارد البشرية" }).click();
  await page.getByRole("radio", { name: "٥٠–١٠٠ موظف" }).click();
  await page.getByRole("radio", { name: "العربية", exact: true }).click();
  await page.getByRole("button", { name: "متابعة" }).click();
  await expect(page.getByText("مقترحة لقطاع التوظيف والموارد البشرية")).toBeVisible();
  await expect(page.getByRole("button", { name: /عرض كل المجالات/ })).toBeVisible();
  if (process.env.QA_SCREENSHOTS) await page.screenshot({ path: `${process.env.QA_SCREENSHOTS}/onboarding-hr-ar.png`, fullPage: true });
  await expect(page.locator("[data-help-areas]").getByRole("button", { name: "انضمام الموظفين وسياسات الموارد البشرية والأوصاف الوظيفية" })).toBeVisible();
});

test("mobile width: the step fits without horizontal scrolling and the toggle works", async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await toNeedsStep(page, "Recruitment & HR services");
  await page.getByRole("button", { name: /Show all areas/ }).click();
  const overflow = await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth);
  expect(overflow).toBeLessThanOrEqual(0);
  if (process.env.QA_SCREENSHOTS) await page.screenshot({ path: `${process.env.QA_SCREENSHOTS}/onboarding-hr-mobile.png`, fullPage: true });
});

test("WF-1: a new workspace has only the orchestrator; the admin explicitly chooses how the team is built", async ({ page, browser }) => {
  test.setTimeout(120_000);
  const email = `wf1-${randomUUID().slice(0, 8)}@example.com`;
  const signed = await page.request.post("/api/auth/signup", { data: { name: "Team Owner", email, password: PASSWORD } });
  expect(signed.status()).toBe(200);
  const ownerWs = (await signed.json()).workspaceId as string;
  const agents = async () => ((await (await page.request.get("/api/agents?lifecycle=active")).json()).agents as Array<{ slug: string }>).map((a) => a.slug);
  expect(await agents()).toEqual(["orchestrator"]);
  await page.goto("/");
  const choice = page.locator("[data-team-choice]");
  await expect(choice).toBeVisible({ timeout: 20_000 });
  await expect(choice.getByRole("link", { name: "Set up from my company profile" })).toHaveAttribute("href", "/onboarding");

  // Members cannot make this choice for the workspace (explicitly targeting the owner's workspace).
  const memberCtx = await browser.newContext({ baseURL: `http://localhost:${process.env.E2E_PORT ?? 3100}` });
  const member = memberCtx.request;
  const memberEmail = `m-${randomUUID().slice(0, 8)}@example.com`;
  expect((await member.post("/api/auth/signup", { data: { name: "Member", email: memberEmail, password: PASSWORD } })).status()).toBe(200);
  await inviteAndAccept(page.request, member, memberEmail, "member");
  expect((await member.post("/api/workforce/starter", { headers: { "x-nexus-workspace": ownerWs } })).status()).toBe(403);
  await memberCtx.close();
  expect(await agents()).toEqual(["orchestrator"]); // unchanged

  await choice.getByRole("button", { name: "Start with a general-purpose team" }).click();
  await expect(choice).toHaveCount(0, { timeout: 20_000 });
  expect((await agents()).length).toBeGreaterThan(1);
});
