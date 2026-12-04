import { test, expect, type Page } from "@playwright/test";
import { randomUUID } from "node:crypto";
import { PASSWORD } from "./helpers";

/** Documentation screenshots are only refreshed on request: UPDATE_SCREENSHOTS=1 npm run test:e2e */
const shot = (page: Page, name: string) => (process.env.UPDATE_SCREENSHOTS ? page.screenshot({ path: `docs/screenshots/${name}.png`, fullPage: true }) : Promise.resolve());

/**
 * Phase 1 exit criterion: a new customer registers, describes the business, reviews a recommended
 * workforce, edits and approves it, and receives a configured workspace with a live office.
 */

type Snapshot = { ready: boolean; characters: Record<string, unknown> };
const snap = (page: Page) => page.evaluate(() => (window as unknown as { __NEXUS_OFFICE__?: Snapshot }).__NEXUS_OFFICE__ ?? null);

test.describe.configure({ mode: "serial" });

test("3-step sign-up (account → company → team needs) → proposal → edit → approve → configured workforce", async ({ page }) => {
  test.setTimeout(180_000);
  await page.addInitScript(() => { try { localStorage.setItem("nexus-office-quality", "low"); } catch { /* ignore */ } });

  // Step 1 — account
  await page.goto("/signup");
  await expect(page.getByText("1. Your account")).toBeVisible();
  await page.getByLabel("Full name").fill("Sara Founder");
  await page.getByLabel("Email").fill(`onb-${randomUUID().slice(0, 8)}@example.com`);
  await page.getByLabel("Password").fill(PASSWORD);
  await page.getByRole("button", { name: "Continue" }).click();

  // Step 2 — company (4 questions); missing answers are caught before moving on
  await page.getByRole("button", { name: "Continue" }).click();
  await expect(page.getByText("Choose who this workspace is for.")).toBeVisible();
  await page.getByRole("radio", { name: /An organization/ }).click();
  await page.getByRole("button", { name: "Continue" }).click();
  await expect(page.getByText("Enter your company name.")).toBeVisible();
  await page.getByLabel("Company name").fill("Masar Advisory");
  await page.getByRole("radio", { name: "Consulting & professional services" }).click();
  await page.getByRole("radio", { name: "10–24 employees" }).click();
  await page.getByRole("radio", { name: "Arabic and English" }).click();
  await page.getByRole("button", { name: "Continue" }).click();

  // Step 3 — what the digital team should handle + email provider
  for (const name of ["Proposals & tenders", "Reports & KPIs", "Market & competitor research", "Meetings, scheduling & email follow-up", "Finding clients & sales follow-up"]) {
    await page.locator("[data-help-areas]").getByRole("button", { name }).click();
  }
  await page.getByRole("radio", { name: "Microsoft 365 (Outlook)" }).click();
  await page.getByRole("button", { name: "Create account & propose my team" }).click();

  // The account, company profile and proposal are created together; the user lands on the proposal.
  await page.waitForURL((u) => u.pathname === "/onboarding");
  await expect(page.getByRole("heading", { name: "Workforce proposal v1" })).toBeVisible({ timeout: 20_000 });

  // Quick path is offered first; details open on request.
  await expect(page.getByRole("button", { name: "Approve as is" })).toBeVisible();
  await expect(page.locator('[data-agent="proposal_specialist"]')).toHaveCount(0);
  await page.getByRole("button", { name: "Review details & customize" }).click();

  // Every recommendation explains itself; unsupported systems are labelled honestly.
  const proposal = page.locator('[data-agent="proposal_specialist"]');
  await expect(proposal).toContainText("Proposal & Tender Specialist");
  await expect(proposal).toContainText("You want help with: Proposals & tenders");
  await expect(page.locator('[data-department="research"]')).toContainText("You asked the digital team to help");
  await expect(page.locator('[data-integration="microsoft"]')).toContainText("Connector available");
  await expect(page.locator('[data-approval="external_send"]').getByRole("switch")).toBeDisabled();
  await expect(page.getByText(/Your answers point to a Marketing Strategist/)).toBeVisible(); // open question, not an agent
  await expect(page.locator('[data-agent="marketing_strategist"]')).toHaveCount(0);
  await shot(page, "onboarding-proposal");

  // Customer edits: remove an agent, add one, edit responsibilities.
  await page.locator('[data-agent="bd_specialist"]').getByRole("button", { name: /Remove/ }).click();
  await expect(page.locator('[data-agent="bd_specialist"]')).toHaveCount(0);
  await page.getByLabel("Role", { exact: true }).selectOption({ label: "Delivery Project Manager" });
  await page.getByLabel("Department", { exact: true }).selectOption({ label: "Client delivery & projects" });
  await page.getByRole("button", { name: "Add an agent" }).click();
  const pm = page.locator('[data-agent="project_manager"]');
  await expect(pm).toContainText("Your edit");
  await page.locator('[data-agent="executive_assistant"]').getByRole("button", { name: "Edit responsibilities" }).click();
  await page.locator('[data-agent="executive_assistant"]').getByLabel("Edit responsibilities").fill("Prepare the weekly management briefing\nTrack board actions");
  await page.locator('[data-agent="executive_assistant"]').getByRole("button", { name: "Save", exact: true }).click();
  await expect(page.locator('[data-agent="executive_assistant"]')).toContainText("Prepare the weekly management briefing");
  await expect(page.getByText("3 edits")).toBeVisible();

  // Approve: the dialog shows exactly what will change.
  await page.getByRole("button", { name: "Approve as is" }).click();
  const dialog = page.getByRole("dialog");
  await expect(dialog).toContainText("Create this workforce?");
  await expect(dialog.locator('[data-impact="onb.bp.willCreate"]')).toContainText("لينا");
  await expect(dialog.locator('[data-impact="onb.bp.willCreate"]')).toContainText("خالد");
  // WF-1: a new workspace has no generic starter agents, so approving deactivates nothing and reuses nothing.
  await expect(dialog.locator('[data-impact="onb.bp.willDeactivate"] dt')).toContainText("(0)");
  await expect(dialog.locator('[data-impact="onb.bp.willReconfigure"] dt')).toContainText("(0)");
  await dialog.getByRole("button", { name: "Approve & create workforce" }).click();

  await expect(page.getByRole("heading", { name: "Your digital workforce is ready" })).toBeVisible({ timeout: 60_000 });
  await expect(page.getByTestId("first-task")).toContainText("Competitor watch");
  // One-click connect is offered; this test server has no Microsoft OAuth app, so it explains what is missing.
  await expect(page.getByText("Connecting Microsoft 365 needs the platform administrator")).toBeVisible();
  await shot(page, "onboarding-done");

  // Schedule a starter workflow to recur weekly, straight from the result screen.
  await page.locator("li", { hasText: "Weekly KPI report" }).getByRole("link", { name: "Schedule weekly" }).click();
  await page.waitForURL(/\/schedules\?/);
  const dlg = page.getByRole("dialog");
  await expect(dlg.getByLabel("What should the team do?")).toHaveValue(/KPI/);
  await dlg.getByLabel("Day", { exact: true }).selectOption({ label: "Sunday" });
  await dlg.getByRole("button", { name: "Save schedule" }).click();
  const row = page.locator('[data-schedule="Weekly KPI report"]');
  await expect(row).toContainText("Every week · Sunday · 09:00");
  await row.getByRole("button", { name: "Run now" }).click();
  await expect(page.getByText("Started — see Tasks.")).toBeVisible();
  await expect(row.getByRole("link", { name: "Open result" })).toBeVisible({ timeout: 35_000 });

  // The workforce is real: agents, departments and approval policy via the API.
  const agents = await (await page.request.get("/api/agents")).json();
  const active = (agents.agents as Array<{ nameAr: string; lifecycle: string; office: { departmentKey: string } }>).filter((a) => a.lifecycle === "active");
  const names = active.map((a) => a.nameAr);
  expect(names).toEqual(expect.arrayContaining(["راشد", "بيان", "باحث", "بصيرة", "لينا", "خالد"]));
  expect(names).not.toContain("هدى"); // quality reviewer is only recommended when client documents need approval
  expect(names).not.toContain("رائد");
  expect(names).not.toContain("قلم");
  expect(active.find((a) => a.nameAr === "خالد")!.office.departmentKey).toBe("delivery");
  const settings = await (await page.request.get("/api/settings")).json();
  expect(settings.settings.autoApproveLevel3).toBe(false);
  const state = await (await page.request.get("/api/onboarding")).json();
  expect(state.status).toBe("active");
  expect(state.blueprint.status).toBe("applied");

  // The office reflects the approved workforce (orchestrator + 5 agents), driven by backend data.
  await page.goto("/office");
  const deadline = Date.now() + 60_000;
  let count = 0;
  while (Date.now() < deadline) {
    const s = await snap(page);
    count = s?.ready ? Object.keys(s.characters).length : 0;
    if (count === 6) break;
    await page.waitForTimeout(250);
  }
  expect(count).toBe(6);

  // The dashboard no longer nags once the workforce is active.
  await page.goto("/");
  await expect(page.getByTestId("onboarding-card")).toHaveCount(0);
});

test("Arabic interface renders the questionnaire right-to-left", async ({ page, context }) => {
  await context.addCookies([{ name: "nexus_locale", value: "ar", url: "http://localhost:3100" }]);
  const r = await page.request.post("/api/auth/signup", { data: { name: "Arabic User", email: `onb-ar-${randomUUID().slice(0, 8)}@example.com`, password: PASSWORD, locale: "ar" } });
  await page.request.post("/api/workforce/starter"); // WF-1: this fixture explicitly chooses the general-purpose team
  expect(r.status()).toBe(200);
  await page.goto("/onboarding");
  await expect(page.getByRole("heading", { name: "أعدّ القوى العاملة الرقمية" })).toBeVisible();
  await expect(page.getByRole("radio", { name: "الاستشارات والخدمات المهنية" })).toBeVisible();
  expect(await page.evaluate(() => document.documentElement.dir)).toBe("rtl");
  // The dashboard invites the admin to finish setup.
  await page.goto("/");
  await expect(page.getByTestId("onboarding-card")).toBeVisible();
});

test("sign-up with incomplete company details is refused and creates no account", async ({ request }) => {
  const email = `onb-bad-${randomUUID().slice(0, 8)}@example.com`;
  const r = await request.post("/api/auth/signup", { data: { name: "Bad", email, password: PASSWORD, onboarding: { companyName: "X", industry: "consulting", size: "10-24", language: "en", help: [], email: "none" } } });
  await request.post("/api/workforce/starter"); // WF-1: this fixture explicitly chooses the general-purpose team
  expect(r.status()).toBe(400);
  expect((await request.post("/api/auth/login", { data: { email, password: PASSWORD } })).status()).toBe(401);
});

test("invite a colleague: link → colleague creates account from it → joins the workspace (no company questions)", async ({ page, browser }) => {
  const owner = await page.request.post("/api/auth/signup", { data: { name: "Team Owner", email: `own-${randomUUID().slice(0, 8)}@example.com`, password: PASSWORD } });
  await page.request.post("/api/workforce/starter"); // WF-1: this fixture explicitly chooses the general-purpose team
  expect(owner.status()).toBe(200);
  const colleagueEmail = `col-${randomUUID().slice(0, 8)}@example.com`;
  await page.goto("/settings");
  await page.getByRole("tab", { name: "Workspace & members" }).click();
  await page.getByPlaceholder("name@company.com").fill(colleagueEmail);
  await page.getByRole("button", { name: "Invite", exact: true }).click();
  const box = page.getByTestId("invite-link");
  await expect(box).toContainText(colleagueEmail);
  const link = await box.getByLabel("Invitation link").inputValue();
  expect(await box.getByRole("link").getAttribute("href")).toContain("wa.me");
  await expect(page.locator(`[data-invitation="${colleagueEmail}"]`)).toBeVisible();
  // Not a member until they accept.
  expect(JSON.stringify(await (await page.request.get("/api/workspaces/members")).json())).not.toContain(colleagueEmail);

  const ctx = await browser.newContext();
  const col = await ctx.newPage();
  await col.goto(link);
  await expect(col.getByRole("heading", { name: /Join Team's Workspace on Nexus/ })).toBeVisible();
  await col.getByRole("link", { name: "Create my account" }).click();
  await expect(col.getByText("You're joining Team's Workspace")).toBeVisible();
  await expect(col.getByLabel("Email")).toHaveValue(colleagueEmail);
  await col.getByLabel("Full name").fill("Colleague");
  await col.getByLabel("Password").fill(PASSWORD);
  await col.getByRole("button", { name: "Create account & join" }).click();
  await col.waitForURL((u) => u.pathname === "/");
  const me = await (await col.request.get("/api/auth/me")).json();
  expect(me.currentWorkspace.workspaceName).toBe("Team's Workspace");
  expect(me.currentWorkspace.role).toBe("member");
  expect(me.workspaces).toHaveLength(1); // no extra workspace was created for them
  // The link is single-use.
  await col.goto(link);
  await expect(col.getByText("This invitation has already been used.")).toBeVisible();
  await ctx.close();
  expect(JSON.stringify(await (await page.request.get("/api/workspaces/members")).json())).toContain(colleagueEmail);
});
