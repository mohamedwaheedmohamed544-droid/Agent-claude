import { test, expect, type Page } from "@playwright/test";
import { randomUUID } from "node:crypto";
import { PASSWORD } from "./helpers";

/**
 * ONB-2 universal onboarding, end to end in a real browser: one adaptive flow for every kind of customer, no
 * per-industry screens. Each scenario goes from registration to an approved workforce and checks what the platform
 * then shows. Patterns, not industries: an individual professional, the same industry with different teams, an
 * unknown industry with explicit needs.
 */
async function account(page: Page, name: string) {
  await page.goto("/signup");
  await page.getByLabel("Full name").fill(name);
  await page.getByLabel("Email").fill(`u-${randomUUID().slice(0, 8)}@example.com`);
  await page.getByLabel("Password").fill(PASSWORD);
  await page.getByRole("button", { name: "Continue" }).click();
}
async function approve(page: Page) {
  await expect(page.getByRole("heading", { name: /Workforce proposal v1/ }).first()).toBeVisible({ timeout: 30_000 });
  await page.getByRole("button", { name: "Approve as is" }).click();
  await page.getByRole("dialog").getByRole("button", { name: "Approve & create workforce" }).click();
  await expect(page.getByRole("heading", { name: "Your digital workforce is ready" })).toBeVisible({ timeout: 60_000 });
}
const workforce = async (page: Page) => {
  const agents = (await (await page.request.get("/api/agents?lifecycle=active")).json()).agents as Array<{ slug: string; office: { departmentKey: string }; workforce?: { role: string | null } }>;
  const depts = (await (await page.request.get("/api/agents")).json()).departments as Array<{ key: string }> | undefined;
  return { agents, depts };
};

test.describe.configure({ mode: "serial" });

test("individual professional: no company questions, no departments, finance work first", async ({ page }) => {
  test.setTimeout(150_000);
  await account(page, "Lina Freelancer");
  await page.getByRole("radio", { name: /Just me/ }).click();
  await expect(page.getByLabel("Workspace name (optional)")).toBeVisible();
  await expect(page.getByRole("radiogroup", { name: "Company size" })).toHaveCount(0);
  await page.getByRole("radio", { name: "Other (tell us)" }).first().click();
  await page.getByLabel("Tell us your industry or field").fill("Independent bookkeeping");
  await page.getByLabel("What is your role? (optional)").selectOption({ label: "Finance or accounting" });
  await page.getByRole("radio", { name: "English", exact: true }).click();
  await page.getByRole("button", { name: "Continue" }).click();

  // No "teams" question for one person; the profession drives the suggestions.
  await expect(page.locator("[data-teams]")).toHaveCount(0);
  const areas = page.locator("[data-help-areas]");
  await expect(areas.getByRole("button").first()).toHaveText(/Invoices & financial reports/);
  await expect(areas.getByRole("button", { name: "Hiring & CV screening" })).toHaveCount(0); // organization-only
  await areas.getByRole("button", { name: "Invoices & financial reports" }).click();
  // Email is optional: create without answering it.
  await page.getByRole("button", { name: "Create account & propose my team" }).click();
  await approve(page);

  const w = await workforce(page);
  expect(w.agents.some((a) => a.slug === "orchestrator")).toBe(true);
  for (const a of w.agents) expect(a.office.departmentKey).toBe("executive"); // no departments for an individual
  expect(w.agents.length).toBeGreaterThan(1);
});

test("same industry, different teams: the suggestions follow the teams, not the industry", async ({ page }) => {
  test.setTimeout(90_000);
  await account(page, "Omar Builder");
  await page.getByRole("radio", { name: /An organization/ }).click();
  await page.getByLabel("Company name").fill("Build Co");
  await page.getByRole("radio", { name: "Construction & engineering" }).click();
  await page.getByRole("radio", { name: "50–100 employees" }).click();
  await page.getByRole("radio", { name: "Arabic and English" }).click();
  await page.getByRole("button", { name: "Continue" }).click();
  const areas = page.locator("[data-help-areas]");
  await page.locator("[data-teams]").getByRole("button", { name: "Finance & accounting" }).click();
  await expect(areas.getByRole("button").first()).toHaveText(/Invoices & financial reports/);
  await page.locator("[data-teams]").getByRole("button", { name: "Finance & accounting" }).click();
  await page.locator("[data-teams]").getByRole("button", { name: "Client delivery & projects" }).click();
  await expect(areas.getByRole("button").first()).toHaveText(/Client projects & delivery tracking/);
});

test("unknown industry with explicit needs: nothing invented, the selection decides", async ({ page }) => {
  test.setTimeout(150_000);
  await account(page, "Sam Unknown");
  await page.getByRole("radio", { name: /A team/ }).click();
  await page.getByLabel("Company name").fill("Unusual Ventures");
  await page.getByRole("radio", { name: "Other (tell us)" }).first().click();
  await page.getByLabel("Tell us your industry or field").fill("Falconry equipment");
  await page.getByRole("radio", { name: "1–9 employees" }).click();
  await page.getByRole("radio", { name: "English", exact: true }).click();
  await page.getByRole("button", { name: "Continue" }).click();
  const areas = page.locator("[data-help-areas]");
  await expect(areas).toHaveAttribute("data-neutral", "1");
  await page.getByRole("button", { name: /Show all areas/ }).click();
  await areas.getByRole("button", { name: "Answering customer inquiries" }).click();
  await page.getByLabel("Anything else your digital team should handle? (optional)").fill("Track supplier shipments");
  await page.getByRole("radio", { name: "No company email" }).click();
  await page.getByRole("button", { name: "Create account & propose my team" }).click();
  await expect(page.getByRole("heading", { name: "Workforce proposal v1" })).toBeVisible({ timeout: 30_000 });
  await page.getByRole("button", { name: "Review details & customize" }).click();
  await expect(page.getByText("You also mentioned: Track supplier shipments")).toBeVisible();
  await approve(page);
  const w = await workforce(page);
  for (const a of w.agents.filter((x) => x.slug !== "orchestrator")) expect(a.workforce?.role).toBe("support_specialist");
});
