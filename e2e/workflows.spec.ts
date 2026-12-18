import { guardedSql } from "./db-guard";
import { test, expect, type Page } from "@playwright/test";
import { randomUUID } from "node:crypto";
import { PASSWORD, waitForTask } from "./helpers";

/**
 * Phase 2 exit criterion: multiple agents complete a business workflow together with traceable decisions and
 * controlled data access — designed in the Workflow Studio, run with inputs, reviewed by a person, and traced.
 */

async function signup(page: Page, name: string) {
  const r = await page.request.post("/api/auth/signup", { data: { name, email: `wf-${randomUUID().slice(0, 8)}@example.com`, password: PASSWORD } });
  expect(r.status()).toBe(200);
}

test.describe.configure({ mode: "serial" });

test("design from a template → publish → run with inputs → agents collaborate → person reviews → full trace", async ({ page }) => {
  test.setTimeout(180_000);
  await signup(page, "Workflow Owner");

  // Template → draft in the studio, resolved to this workspace's agents and already valid.
  await page.goto("/workflows");
  await expect(page.getByRole("heading", { name: "Workflow Studio" })).toBeVisible();
  await page.locator("li", { hasText: "Tender response" }).getByRole("button", { name: "Use template" }).click();
  await page.waitForURL(/\/workflows\/[0-9a-f-]{36}$/);
  await expect(page.getByTestId("wf-validation")).toContainText("Ready to publish");
  const flow = page.getByTestId("wf-flow");
  await expect(flow).toContainText("Analyse the tender {{input.tender}}");
  await expect(flow).toContainText("Approve the proposal before submission");

  // Edit and save a new version; a broken dependency is caught live.
  const qa = page.locator('[data-step="qa"]');
  await qa.getByLabel("Title").fill("Quality check against every requirement");
  await page.getByRole("button", { name: "Save new version" }).click();
  await expect(page.getByText("Saved as version 2.")).toBeVisible();
  await page.getByRole("button", { name: "Publish" }).click();
  await expect(page.getByText("Published", { exact: true })).toBeVisible();

  // Run with inputs.
  await page.getByRole("button", { name: "Run", exact: true }).click();
  const dlg = page.getByRole("dialog");
  await dlg.getByLabel("Tender name or file *").fill("Riyadh Metro maintenance RFP");
  await dlg.getByLabel("Client / entity *").fill("Royal Commission for Riyadh City");
  await dlg.getByRole("button", { name: "Start" }).click();
  await expect(page.getByText("Started — follow it live.")).toBeVisible();
  await page.getByRole("button", { name: "Open run" }).click();
  await page.waitForURL(/\/tasks\/[0-9a-f-]{36}$/);
  const taskId = page.url().split("/").pop()!;

  // Four agent steps complete (analysis and research in parallel), then the run waits for a person.
  const waiting = await waitForTask(page.request, taskId, ["waiting_approval", "failed"], 90_000);
  expect(waiting.task.status).toBe("waiting_approval");
  expect(waiting.steps.filter((s: { status: string }) => s.status === "completed")).toHaveLength(4);
  expect(new Set(waiting.steps.slice(0, 4).map((s: { agent: string }) => s.agent)).size).toBeGreaterThan(1);

  // The reviewer sees exactly the work under review and approves it.
  await page.goto("/approvals");
  const review = page.getByTestId("review-content").first();
  await expect(review).toContainText("Quality check against every requirement");
  await page.getByRole("button", { name: "Approve" }).first().click();
  const done = await waitForTask(page.request, taskId, ["completed", "failed"], 60_000);
  expect(done.task.status).toBe("completed");

  // Traceability: delegations, permitted hand-offs with classification, the review decision.
  await page.goto(`/tasks/${taskId}`);
  const trace = page.getByTestId("task-trace");
  await expect(trace).toContainText("Run of workflow “Tender response” (version 2)");
  await expect(trace.locator('[data-trace="delegation"]').first()).toBeVisible();
  await expect(trace.locator('[data-trace="handoff"]').first()).toContainText("Permitted");
  await expect(trace.locator('[data-trace="handoff"]').first()).toContainText("Internal");
  await expect(trace.locator('[data-trace="review"]').last()).toContainText("Approved");
  const traceData = await (await page.request.get(`/api/tasks/${taskId}/trace`)).json();
  expect(traceData.entries.some((e: { type: string; target: string }) => e.type === "handoff" && e.target)).toBe(true);

  // The run is listed on the workflow with its version.
  await page.goto(`/workflows/${traceData.workflow.id}`);
  await expect(page.locator(`[data-run="${taskId}"]`)).toContainText("v2");
});

test("an agent asks a person; the answer is sent from the approvals inbox and the agent continues", async ({ page }) => {
  test.setTimeout(120_000);
  await signup(page, "Question Owner");
  const chat = await (await page.request.post("/api/chat", { data: { message: "[ask] research the specialty coffee market" } })).json();
  await waitForTask(page.request, chat.taskId, ["waiting_approval"], 60_000);
  await page.goto("/approvals");
  const q = page.getByTestId("agent-question");
  await expect(q).toContainText("Which region should the research focus on?");
  await q.getByRole("button", { name: "Riyadh" }).click(); // suggested option fills the answer
  await expect(page.getByLabel("Your answer")).toHaveValue("Riyadh");
  await page.getByLabel("Your answer").fill("Riyadh and Jeddah, cafés with 3+ branches");
  await page.getByRole("button", { name: "Send answer" }).click();
  const done = await waitForTask(page.request, chat.taskId, ["completed", "failed"], 60_000);
  expect(done.task.status).toBe("completed");
  expect(done.steps[0].output).toContain("Riyadh and Jeddah, cafés with 3+ branches");
  await page.goto(`/tasks/${chat.taskId}`);
  await expect(page.getByTestId("task-trace").locator('[data-trace="answer"]')).toContainText("Answered: Which region should the research focus on?");
});

test("files carry a classification and agents carry a clearance (controlled data access)", async ({ page }) => {
  await signup(page, "Data Owner");
  const up = await page.request.post("/api/files", { multipart: { file: { name: "pricing.txt", mimeType: "text/plain", buffer: Buffer.from("Our confidential pricing model. ".repeat(20)) } } });
  expect([200, 201]).toContain(up.status());
  await page.goto("/files");
  const select = page.getByLabel("Classification of pricing.txt");
  await expect(select).toHaveValue("internal");
  await select.selectOption("confidential");
  await expect(select).toHaveValue("confidential");
  const files = await (await page.request.get("/api/files")).json();
  expect(files.files.find((f: { filename: string }) => f.filename === "pricing.txt").classification).toBe("confidential");

  await page.goto("/agents/writing/edit");
  await page.getByRole("button", { name: /Tools & permissions/ }).click();
  await expect(page.getByLabel("Data clearance")).toHaveValue("confidential");
});

test("webhook trigger: an external system starts a published workflow with a secret; wrong secrets are refused", async ({ page, playwright, baseURL }) => {
  test.setTimeout(120_000);
  await signup(page, "Hook Owner");
  const wf = await (await page.request.post("/api/workflows", { data: { name: "Lead intake", definition: {
    inputs: [{ key: "company", label: "Company", required: true }],
    steps: [{ key: "research", agent: "research", title: "Research {{input.company}}", instruction: "Research {{input.company}} and summarise" }],
  } } })).json();
  await page.request.post(`/api/workflows/${wf.workflow.id}/status`, { data: { status: "published" } });
  await page.goto(`/workflows/${wf.workflow.id}`);
  const card = page.getByTestId("wf-triggers");
  await card.getByRole("button", { name: "Create webhook" }).click();
  const secretBox = page.getByTestId("wf-trigger-secret");
  await expect(secretBox).toContainText("shown only once");
  const url = await secretBox.getByLabel("Webhook URL").inputValue();
  const secret = await secretBox.getByLabel("Webhook secret").inputValue();

  // A different client with no session — like a CRM or a form backend.
  const external = await playwright.request.newContext({ baseURL });
  expect((await external.post(url, { headers: { authorization: "Bearer nxh_wrong" }, data: { company: "ACME" } })).status()).toBe(401);
  const ok = await external.post(url, { headers: { authorization: `Bearer ${secret}` }, data: { inputs: { company: "Najd Logistics" } } });
  expect(ok.status(), await ok.text()).toBe(202);
  const { taskId } = await ok.json();
  await external.dispose();
  const done = await waitForTask(page.request, taskId, ["completed", "failed"], 60_000);
  expect(done.task.status).toBe("completed");
  expect(done.task.title).toContain("Najd Logistics");
  await page.reload();
  await expect(page.getByTestId("wf-triggers")).toContainText("1 runs");
});

test("legacy tender QA can become a separate human review without changing a customized agent", async ({ page }) => {
  await signup(page, "Legacy owner");
  const me = await (await page.request.get("/api/auth/me")).json();
  const workspace = me.currentWorkspace.workspaceId;
  const create = async () => {
    const response = await page.request.post("/api/workflows", { data: { templateKey: "tender_response" } });
    expect(response.status()).toBe(201);
    return response.json();
  };
  const fresh = await create();
  expect(fresh.unresolved).toEqual([]);
  expect(fresh.workflow.definition.steps.find((s: { key: string }) => s.key === "qa").agent).toBe("writing");
  // Simulate a pre-upgrade workspace, retaining its original seed marker.
  const snapshot = () => guardedSql(`SELECT a.current_version_id, v.config, w.agents_seeded_at
    FROM agents a JOIN agent_versions v ON v.id=a.current_version_id JOIN workspaces w ON w.id=a.workspace_id
    WHERE a.workspace_id=$1 AND a.slug='writing'`, [workspace]);
  await guardedSql(`UPDATE agent_versions v SET config=jsonb_set(jsonb_set(v.config,'{skills}',
    (SELECT jsonb_agg(item) FROM jsonb_array_elements(v.config->'skills') item WHERE item->>'key'<>'quality_review')),
    '{nameEn}', '"Custom writer"'::jsonb)
    FROM agents a WHERE a.workspace_id=$1 AND a.slug='writing' AND v.id=a.current_version_id`, [workspace]);
  await guardedSql("DELETE FROM agent_skills x USING agents a WHERE a.id=x.agent_id AND a.workspace_id=$1 AND a.slug='writing' AND x.skill_key='quality_review'", [workspace]);
  const before = await snapshot();
  expect(before[0].agents_seeded_at).toBeTruthy();
  expect(before[0].config.nameEn).toBe("Custom writer");
  const legacy = await create();
  expect(legacy.unresolved).toEqual(["qa"]);
  await page.goto("/workflows/" + legacy.workflow.id);
  const convert = page.getByRole("button", { name: "Use human quality review" });
  await convert.click();
  const read = async () => (await (await page.request.get("/api/workflows/" + legacy.workflow.id)).json()).workflow;
  expect((await read()).version).toBe(1);
  await page.getByRole("button", { name: "Save new version" }).click();
  await expect(page.getByText("Saved as version 2.")).toBeVisible();
  const saved = await read();
  expect(saved.status).toBe("draft");
  expect(saved.definition.steps.filter((s: {kind:string}) => s.kind==="review")).toMatchObject([
    {key:"qa", agent:null, depends_on:["draft"]}, {key:"approve", depends_on:["qa"]},
  ]);
  expect(await snapshot()).toEqual(before);
  expect((await create()).unresolved).toEqual(["qa"]);
  await page.reload();
  await expect(page.getByTestId("wf-validation")).toContainText("Ready to publish");
  await expect(convert).toHaveCount(0);
});
