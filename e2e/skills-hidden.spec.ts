import { test, expect } from "@playwright/test";
import { signup, waitForTask } from "./helpers";

/**
 * Skills are a backend capability (owner decision): a customer never sees skill tooling, even when their agents use the
 * skills library during a task. Checked through the real HTTP API of the production build as a signed-in owner.
 */
const HIDDEN = /find_skills|load_skill|use_skill|Skills library/;

test("customers never see the skills library, even after an agent used it", async ({ request }) => {
  await signup(request, "Skills Hidden");
  const r = await request.post("/api/chat", { data: { message: "Extract the mandatory requirements from the RFP contract clause [load-skill]" } });
  expect(r.status()).toBe(200);
  const { taskId } = await r.json();
  const detail = await waitForTask(request, taskId, ["completed", "failed"]);
  expect(detail.task.status).toBe("completed");
  // Everything the platform reports is free of skill tooling. (The answer text itself is written by the model, which is
  // instructed never to name skills; the deterministic test model echoes raw tool results, so it is excluded here.)
  const platformView = { ...detail, task: { ...detail.task, result: null }, steps: detail.steps.map((s: Record<string, unknown>) => ({ ...s, output: null })) };
  expect(JSON.stringify(platformView)).not.toMatch(HIDDEN);
  expect(detail.steps[0].meta.toolCalls).toEqual([]);
  expect(detail.toolExecutions).toEqual([]);

  for (const path of ["/api/tools", "/api/agents/documents", "/api/analytics", "/api/audit?limit=500", "/api/office/agents/documents"]) {
    const res = await request.get(path);
    expect(res.status(), path).toBe(200);
    expect(JSON.stringify(withoutModelText(await res.json())), path).not.toMatch(HIDDEN);
  }
});

/** Blanks text written by the model (answers and agent messages), keeping every platform-generated field. */
function withoutModelText(v: unknown): unknown {
  if (Array.isArray(v)) return v.map(withoutModelText);
  if (!v || typeof v !== "object") return v;
  const o = v as Record<string, unknown>;
  const modelMessage = (typeof o.type === "string" && /^message_/.test(o.type)) || ("from" in o && "to" in o && "content" in o);
  return Object.fromEntries(Object.entries(o).map(([k, x]) => [k, (modelMessage && (k === "summary" || k === "content")) || k === "output" || k === "result" ? null : withoutModelText(x)]));
}

/** Skill keys of the seeded documents agent and the built-in library, and skill fields; none may reach a customer. */
const SKILL_DATA = /document_analysis|tender_analysis|compliance_matrix|proposal_writing|web_research|requirement_extraction|Skills you apply|Executable skills|"skills"|"skillNames"|"missingSkills"/;

test("customers cannot reach skills: no skills API, no Skill Studio, no skill data in agent APIs, skill edits ignored", async ({ request }) => {
  await signup(request, "Skills Boundary");

  // The customer skills API and the Skill Studio page are gone (404), for every method.
  expect((await request.get("/api/skills")).status()).toBe(404);
  expect((await request.post("/api/skills", { data: { name: "X skill", nameAr: "س", description: "", category: "general", instructions: "x", requiredTools: [], dependsOn: [] } })).status()).toBe(404);
  expect((await request.get("/api/skills/requirement_extraction")).status()).toBe(404);
  expect((await request.patch("/api/skills/requirement_extraction", { data: { instructions: "x" } })).status()).toBe(404);
  expect((await request.delete("/api/skills/requirement_extraction")).status()).toBe(404);
  expect((await request.post("/api/skills/requirement_extraction/test", { data: {} })).status()).toBe(404);
  expect((await request.post("/api/skills/requirement_extraction/publish", { data: { version: 1 } })).status()).toBe(404);
  expect((await request.put("/api/skills/requirement_extraction/definition", { data: { definition: {} } })).status()).toBe(404);
  expect((await request.get("/skills/requirement_extraction")).status()).toBe(404);

  // Agent list, profile, templates and export carry no skill data — not even the system-prompt preview's skill sections.
  const detail = await (await request.get("/api/agents/documents")).json();
  expect(detail.runtime.systemPromptPreview).toContain("Permission ceiling");
  for (const path of ["/api/agents", "/api/agents?lifecycle=all", "/api/agents/documents", "/api/agent-templates", "/api/agents/documents/export"]) {
    const res = await request.get(path);
    expect(res.status(), path).toBe(200);
    expect(await res.text(), path).not.toMatch(SKILL_DATA);
  }
  const v = await request.post("/api/agents/validate", { data: { config: detail.agent, slug: "documents" } });
  expect(v.status()).toBe(200);
  expect(await v.text()).not.toMatch(/skill/i);

  // An edit that sends skills is accepted and changes only what else was asked: the `skills` field is ignored
  // (an unknown skill key would otherwise fail validation), so the agent keeps its backend-managed skills.
  // Row-level proof that assignments are unchanged: tests/skills-customer-boundary.test.ts.
  for (const skills of [[], [{ key: "no_such_skill", mandatory: true }]]) {
    const patch = await request.patch("/api/agents/documents", { data: { config: { personality: `Calm and exact (${skills.length}).`, skills }, changeNote: "customer edit" } });
    expect(patch.status(), await patch.text()).toBe(200);
    const patched = await patch.json();
    expect(patched.agent).not.toHaveProperty("skills");
    expect(patched.agent.personality).toBe(`Calm and exact (${skills.length}).`);
  }
  const after = await request.get("/api/agents/documents");
  expect((await after.json()).agent.version).toBe(detail.agent.version + 2);
  expect(await after.text()).not.toMatch(SKILL_DATA);

  // Creating an agent ignores submitted skills too.
  const created = await request.post("/api/agents", { data: { config: { ...detail.agent, nameEn: "Docs Copy", nameAr: "نسخة", skills: [{ key: "no_such_skill", mandatory: true }] }, lifecycle: "draft" } });
  expect(created.status(), await created.text()).toBe(201);
  expect(await created.text()).not.toMatch(SKILL_DATA);
});

test("the Agent Management page has no Skills tab, and ?tab=skills falls back to the agents list", async ({ page }) => {
  await signup(page.request, "Tab Owner");
  await page.goto("/agents");
  await expect(page.getByRole("heading", { name: "Agent Management" })).toBeVisible();
  await expect(page.getByRole("tab", { name: "Agents" })).toBeVisible();
  await expect(page.getByRole("tab", { name: "Templates" })).toBeVisible();
  await expect(page.getByRole("tab", { name: /Skills/ })).toHaveCount(0);

  await page.goto("/agents?tab=skills");
  await expect(page.getByRole("tab", { name: "Agents" })).toHaveAttribute("aria-selected", "true");
  await expect(page.getByRole("tab", { name: /Skills/ })).toHaveCount(0);
  await expect(page.getByText("راشد").first()).toBeVisible();

  // The agent profile and builder show no skills either.
  await page.goto("/agents/documents");
  await expect(page.getByRole("tab", { name: /Tools/ })).toBeVisible();
  await expect(page.getByRole("tab", { name: /Skills/ })).toHaveCount(0);
  await page.goto("/agents/documents/edit");
  await expect(page.getByRole("button", { name: /Tools & permissions/ })).toBeVisible();
  await expect(page.getByRole("navigation", { name: "Builder sections" }).getByRole("button", { name: /Skills/ })).toHaveCount(0);
  await expect(page.getByText(/document_analysis|Tender & RFP analysis/)).toHaveCount(0);
});
