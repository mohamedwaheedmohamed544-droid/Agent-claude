import { beforeAll, describe, expect, it, vi } from "vitest";
import { NextRequest } from "next/server";
import { query } from "@/lib/db";
import { ensureSystemAgents } from "@/lib/agents/store";
import { syncToolRegistry } from "@/lib/tools/registry";
import { getAgentRecord, updateAgent } from "@/lib/agents/registry";
import { getAgentRuntime, invalidateRuntime } from "@/lib/agents/runtime";
import { createSession } from "@/lib/auth/session";
import { customerSystemPrompt, customerValidation, openDraftSkills, sealDraftSkills } from "@/lib/agents/customer-view";
import * as agentsRoute from "@/app/api/agents/route";
import * as agentRoute from "@/app/api/agents/[slug]/route";
import * as validateRoute from "@/app/api/agents/validate/route";
import * as draftRoute from "@/app/api/agents/draft/route";
import * as exportRoute from "@/app/api/agents/[slug]/export/route";
import * as templatesRoute from "@/app/api/agent-templates/route";
import * as skillsRoute from "@/app/api/skills/route";
import * as skillRoute from "@/app/api/skills/[key]/route";
import * as skillPublishRoute from "@/app/api/skills/[key]/publish/route";
import { makeUser } from "./helpers";

// Route handlers read cookies through next/headers; outside a request we authenticate with a bearer token instead.
vi.mock("next/headers", () => ({ cookies: async () => ({ get: () => undefined, set: () => {}, delete: () => {} }) }));

/**
 * Skills are a backend-only capability (owner decision): the customer HTTP API never shows skills, never accepts skill
 * changes, and keeps the skills agents already use. Exercised through the real route handlers as a workspace owner.
 */
type Handler = (req: NextRequest, args: { params: Promise<Record<string, string>> }) => Promise<Response>;
let token = "";
let workspaceId = "";
let userId = "";

async function call(handler: Handler, method: string, path: string, body?: unknown, params: Record<string, string> = {}) {
  const req = new NextRequest(`http://localhost${path}`, {
    method, headers: { authorization: `Bearer ${token}`, "content-type": "application/json", "x-nexus-workspace": workspaceId },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const res = await handler(req, { params: Promise.resolve(params) });
  const text = await res.text();
  return { status: res.status, text, json: text ? JSON.parse(text) : null };
}

const SKILL_KEYS = /web_research|document_analysis|tender_analysis|compliance_matrix|proposal_writing|source_verification/;
const assignments = async (slug: string) => (await query<{ skill_key: string; mandatory: boolean }>(
  `SELECT x.skill_key, x.mandatory FROM agent_skills x JOIN agents a ON a.id=x.agent_id WHERE a.workspace_id=$1 AND a.slug=$2 ORDER BY x.skill_key`,
  [workspaceId, slug])).map((r) => `${r.skill_key}:${r.mandatory}`);

beforeAll(async () => {
  await ensureSystemAgents(true);
  await syncToolRegistry(true);
  const u = await makeUser("Skills Boundary Owner");
  workspaceId = u.workspaceId;
  userId = u.userId;
  token = (await createSession(u.userId)).token;
  await getAgentRecord(workspaceId, "documents"); // seeds the starter workforce (documents has 4 skills)
});

describe("customer boundary: skills are backend-only", () => {
  it("every /api/skills route answers 404 for every method", async () => {
    expect((await call(skillsRoute.GET as Handler, "GET", "/api/skills")).status).toBe(404);
    expect((await call(skillsRoute.POST as Handler, "POST", "/api/skills", { name: "X", nameAr: "س", description: "", category: "x", instructions: "x", requiredTools: [], dependsOn: [] })).status).toBe(404);
    expect((await call(skillRoute.GET as Handler, "GET", "/api/skills/web_research", undefined, { key: "web_research" })).status).toBe(404);
    expect((await call(skillRoute.PATCH as Handler, "PATCH", "/api/skills/web_research", { instructions: "x" }, { key: "web_research" })).status).toBe(404);
    expect((await call(skillRoute.DELETE as Handler, "DELETE", "/api/skills/web_research", undefined, { key: "web_research" })).status).toBe(404);
    expect((await call(skillPublishRoute.POST as Handler, "POST", "/api/skills/web_research/publish", { version: 1 }, { key: "web_research" })).status).toBe(404);
  });

  it("agent list, profile, validation and export contain no skill data", async () => {
    const list = await call(agentsRoute.GET as Handler, "GET", "/api/agents");
    expect(list.status).toBe(200);
    expect(list.json.agents.length).toBeGreaterThan(5);
    for (const a of list.json.agents) { expect(a).not.toHaveProperty("skills"); expect(a).not.toHaveProperty("skillNames"); }
    expect(list.text).not.toMatch(SKILL_KEYS);

    const detail = await call(agentRoute.GET as Handler, "GET", "/api/agents/documents", undefined, { slug: "documents" });
    expect(detail.status).toBe(200);
    expect(detail.json).not.toHaveProperty("skills");
    expect(detail.json.agent).not.toHaveProperty("skills");
    expect(detail.json.validation).not.toHaveProperty("missingSkills");
    expect(detail.json.runtime.systemPromptPreview).toContain("Permission ceiling");
    expect(detail.text).not.toMatch(/Skills you apply|Executable skills/);
    expect(detail.text).not.toMatch(SKILL_KEYS);
    // …while the runtime keeps using them.
    expect((await getAgentRuntime(workspaceId, "documents"))!.systemPrompt).toContain("Skills you apply");

    const v = await call(validateRoute.POST as Handler, "POST", "/api/agents/validate", { config: detail.json.agent, slug: "documents" });
    expect(v.status).toBe(200);
    expect(Object.keys(v.json).sort()).toEqual(["errors", "warnings"]);
    expect(v.text).not.toMatch(/skill/i);

    const exp = await call(exportRoute.GET as Handler, "GET", "/api/agents/documents/export", undefined, { slug: "documents" });
    expect(exp.status).toBe(200);
    expect(exp.json.config).not.toHaveProperty("skills");
  });

  it("an edit that sends skills: [] keeps the agent's skill assignments (and the runtime still uses them)", async () => {
    const before = await assignments("documents");
    expect(before).toHaveLength(4);
    const r = await call(agentRoute.PATCH as Handler, "PATCH", "/api/agents/documents", { config: { personality: "Calm and exact.", skills: [] }, changeNote: "edit" }, { slug: "documents" });
    expect(r.status, r.text).toBe(200);
    expect(r.json.agent).not.toHaveProperty("skills");
    expect(r.json.agent.personality).toBe("Calm and exact.");
    expect(await assignments("documents")).toEqual(before);
    const rec = await getAgentRecord(workspaceId, "documents");
    expect(rec!.skills.map((s) => s.key).sort()).toEqual(["compliance_matrix", "document_analysis", "proposal_writing", "tender_analysis"]);
    invalidateRuntime(workspaceId, "documents");
    expect((await getAgentRuntime(workspaceId, "documents"))!.skills.map((s) => s.key).sort()).toEqual(["compliance_matrix", "document_analysis", "proposal_writing", "tender_analysis"]);

    // A customer cannot add skills either.
    const add = await call(agentRoute.PATCH as Handler, "PATCH", "/api/agents/documents", { config: { skills: [{ key: "web_research", mandatory: true }] } }, { slug: "documents" });
    expect(add.status, add.text).toBe(200);
    expect(await assignments("documents")).toEqual(before);
  });

  it("a validation error caused by a skill is reported without naming skills", async () => {
    // Backend makes tender_analysis mandatory; it needs read_file. The customer then removes read_file.
    const rec = (await getAgentRecord(workspaceId, "documents"))!;
    await updateAgent(workspaceId, userId, "documents", { skills: rec.skills.map((s) => ({ ...s, mandatory: s.key === "tender_analysis" })) });
    const r = await call(agentRoute.PATCH as Handler, "PATCH", "/api/agents/documents", { config: { tools: rec.tools.filter((t) => t !== "read_file") } }, { slug: "documents" });
    expect(r.status).toBe(400);
    expect(r.text).not.toMatch(/skill/i);
    expect(r.json.error.details.errors[0].field).toBe("tools");
    expect(r.json.error.message).toContain("read_file");
  });

  it("templates hide their skills, and agents created from them still get them", async () => {
    const tpls = await call(templatesRoute.GET as Handler, "GET", "/api/agent-templates");
    expect(tpls.status).toBe(200);
    const tpl = tpls.json.templates.find((t: { key: string }) => t.key === "research_analyst");
    expect(tpl.config).not.toHaveProperty("skills");
    expect(tpls.text).not.toMatch(SKILL_KEYS);
    const created = await call(agentsRoute.POST as Handler, "POST", "/api/agents", { config: { ...tpl.config, nameEn: "Template Analyst", nameAr: "محلل قالب", skills: [{ key: "tender_analysis", mandatory: true }] }, templateKey: "research_analyst" });
    expect(created.status, created.text).toBe(201);
    expect(created.json.agent).not.toHaveProperty("skills");
    expect(await assignments(created.json.agent.slug)).toEqual(["source_verification:false", "web_research:true"]);
  });

  it("AI drafts hide their skills; the sealed draft token applies them on create, and a blank create gets none", async () => {
    const d = await call(draftRoute.POST as Handler, "POST", "/api/agents/draft", { prompt: "Create a procurement research agent called مشتري that analyses tender documents and does web research." });
    expect(d.status, d.text).toBe(200);
    expect(d.json.config).not.toHaveProperty("skills");
    expect(d.json).not.toHaveProperty("missingCapabilities");
    expect(d.json.validation).not.toHaveProperty("missingSkills");
    expect(typeof d.json.draftToken).toBe("string");
    expect(d.text).not.toMatch(SKILL_KEYS);
    const created = await call(agentsRoute.POST as Handler, "POST", "/api/agents", { config: { ...d.json.config, skills: [] }, draftToken: d.json.draftToken });
    expect(created.status, created.text).toBe(201);
    expect(await assignments(created.json.agent.slug)).toEqual(["document_analysis:false", "tender_analysis:false", "web_research:false"]);

    const blank = await call(agentsRoute.POST as Handler, "POST", "/api/agents", { config: { ...d.json.config, nameEn: "Blank Copy", skills: [{ key: "web_research", mandatory: true }] } });
    expect(blank.status, blank.text).toBe(201);
    expect(await assignments(blank.json.agent.slug)).toEqual([]);
  });

  it("draft tokens are bound to their workspace and are not readable", () => {
    const tok = sealDraftSkills("ws-a", [{ key: "web_research", mandatory: true }])!;
    expect(tok).not.toContain("web_research");
    expect(openDraftSkills(tok, "ws-a")).toEqual([{ key: "web_research", mandatory: true }]);
    expect(openDraftSkills(tok, "ws-b")).toEqual([]);
    expect(openDraftSkills(`${tok}x`, "ws-a")).toEqual([]);
    expect(openDraftSkills("garbage", "ws-a")).toEqual([]);
  });

  it("prompt previews and validation are sanitised", () => {
    const prompt = "SAFETY\n\nYou are X.\n\nSkills you apply:\n- A: do a\n\nmore a\n\nExecutable skills — call use_skill with {}:\n- k (K).\n\nYou report to Y.\n\nPermission ceiling: 2.";
    expect(customerSystemPrompt(prompt)).toBe("SAFETY\n\nYou are X.\n\nYou report to Y.\n\nPermission ceiling: 2.");
    expect(customerSystemPrompt("A\n\nPermission ceiling: 1.")).toBe("A\n\nPermission ceiling: 1.");
    const v = customerValidation({
      errors: [{ field: "skills", message: "Unknown skill \"x\"" }, { field: "nameEn", message: "Required" }],
      warnings: [{ field: "skills", message: "A skill depends on \"y\", which is not assigned" }, { field: "tools", message: "\"web_search\" is above the risk ceiling" }],
      missingTools: ["web_search"], missingSkills: ["y"],
    });
    expect(v).toEqual({
      errors: [{ field: "config", message: "This agent's built-in capabilities need attention from the platform team" }, { field: "nameEn", message: "Required" }],
      warnings: [{ field: "tools", message: "\"web_search\" is above the risk ceiling" }],
    });
  });
});
