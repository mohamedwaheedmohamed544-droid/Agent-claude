/**
 * NSIP phase 3 — Skill Discovery Engine: relevance and rejection (EN/AR), thresholds, permission filtering, lifecycle
 * and domain gating, tenant isolation, progressive loading through the real tool executor, the skill index in real
 * agent steps, gap signals, embeddings indexing, and decision D4 (equipped agents may use unassigned skills).
 */
import { afterEach, beforeAll, describe, expect, it } from "vitest";
import { query, queryOne } from "@/lib/db";
import { ensureWorkspaceSeeded, syncCatalog } from "@/lib/agents/registry";
import { getAgentRuntime } from "@/lib/agents/runtime";
import { getAgent } from "@/lib/agents/store";
import { syncToolRegistry } from "@/lib/tools/registry";
import { executeTool } from "@/lib/tools/executor";
import { handleChatMessage } from "@/lib/orchestrator/chat";
import { runTask } from "@/lib/orchestrator/engine";
import { runSkill } from "@/lib/skills/store";
import { activateVersion, createSkill, putResource, setSkillAvailability, setSkillEnabled, updateDomain, saveVersion, type Actor } from "@/lib/skills/library";
import { DISCOVERY, discoverSkills, indexPendingSkills, indexTokens, queryTerms, skillAccess, stem, type DiscoveringAgent } from "@/lib/skills/discovery";
import { makeUser } from "./helpers";

const owner: Actor = { label: "admin-panel", reason: "Phase 3 discovery test" };
const uid = () => Math.random().toString(36).slice(2, 8);

/** A specialist equipped like the research/documents agents (confidential clearance, common read tools). */
const agent = (over: Partial<DiscoveringAgent> = {}): DiscoveringAgent => ({
  slug: "tester", isOrchestrator: false,
  allowedTools: ["web_search", "fetch_url", "knowledge_search", "memory_search", "read_file", "list_files", "analyze_spreadsheet", "create_document", "create_spreadsheet", "draft_email"],
  permissions: { dataClearance: "confidential" }, skills: [], ...over,
});

async function globalSkill(over: Record<string, unknown> = {}, opts: { key?: string; activate?: boolean; contract?: unknown } = {}) {
  const key = opts.key ?? `sk_${uid()}`;
  await createSkill({ scope: null, key, contract: opts.contract, content: {
    name: "Hajj logistics planning", nameAr: "تخطيط لوجستيات الحج",
    summary: "Plans pilgrim transport, accommodation and crowd flow for Hajj and Umrah operators.",
    keywords: ["hajj", "umrah", "pilgrims", "crowd flow", "حج", "عمرة", "حجاج"],
    domainKey: "project_operations", instructions: "Map each pilgrim group's movements by day; size transport and camps; flag crowd peaks.",
    ...over } }, owner);
  await setSkillAvailability({ scope: null, key, availability: "all" }, owner); // new global skills start restricted
  if (opts.activate !== false) await activateVersion({ scope: null, key, version: 1, acknowledgeFindings: true }, owner);
  return key;
}

beforeAll(async () => {
  await syncCatalog();
  await syncToolRegistry(true);
});

afterEach(() => { delete process.env.NEXUS_SKILL_DISCOVERY; });

describe("query analysis", () => {
  it("stems English and Arabic consistently and drops stopwords", () => {
    expect(stem("requirements")).toBe("require");
    expect(stem("المناقصات")).toBe("مناقص");
    expect(stem("مناقصة")).toBe("مناقص");
    expect(stem("بريدا")).toBe("بريد");
    expect(queryTerms("Please write the report for the tender RFP and the RFP")).toEqual(["tender", "rfp"]);
  });
});

describe("relevance and rejection", () => {
  it("finds the right built-in skill for English and Arabic requests, above the auto-selection threshold", async () => {
    const u = await makeUser();
    const cases: Array<[string, string]> = [
      ["Analyse the attached RFP and extract every mandatory requirement with its section reference", "requirement_extraction"],
      ["حلل كراسة الشروط للمناقصة واستخرج المتطلبات الإلزامية", "tender_analysis"],
      ["Score these three prospects against our ideal customer profile", "lead_qualification"],
      ["Prepare the weekly KPI digest: revenue up, tickets up, churn flat", "kpi_digest"],
      ["Research the top five competitors of a Riyadh event agency and compare their pricing", "competitor_analysis"],
      ["اكتب بريدا إلكترونيا للمتابعة مع العميل بعد الاجتماع", "email_drafting"],
    ];
    for (const [text, expected] of cases) {
      const r = await discoverSkills({ workspaceId: u.workspaceId, agent: agent(), text, minScore: DISCOVERY.autoSelect });
      expect(r.skills[0]?.key, text).toBe(expected);
      expect(r.skills[0].score, text).toBeGreaterThanOrEqual(DISCOVERY.autoSelect);
    }
  });

  it("offers nothing for unrelated requests, and a single generic word is never auto-selected", async () => {
    const u = await makeUser();
    for (const text of ["Write a Python function that parses JSON logs", "Plan a wedding menu for 200 guests", "Translate this poem into French", "ما هي عاصمة اليابان"]) {
      // Nothing is auto-offered (other suites may add library skills that weakly share a word, e.g. "planning").
      const r = await discoverSkills({ workspaceId: u.workspaceId, agent: agent(), text, minScore: DISCOVERY.autoSelect });
      expect(r.skills, text).toEqual([]);
    }
    const generic = await discoverSkills({ workspaceId: u.workspaceId, agent: agent(), text: "Help this customer", minScore: 0 });
    expect(generic.skills.every((s) => s.score < DISCOVERY.autoSelect)).toBe(true);
  });

  it("returns metadata only (L1) and keeps the index small", async () => {
    const u = await makeUser();
    const r = await discoverSkills({ workspaceId: u.workspaceId, agent: agent(), text: "Tender RFP compliance requirements KPI digest lead qualification competitors", minScore: 0.3, limit: DISCOVERY.maxIndex });
    expect(r.skills.length).toBeGreaterThan(3);
    expect(Object.keys(r.skills[0]).sort()).toEqual(["assigned", "domainPath", "executable", "key", "lexical", "name", "nameAr", "score", "semantic", "summary"]);
    expect(indexTokens(r.skills)).toBeLessThan(450);
  });
});

describe("permission, lifecycle and tenant filtering", () => {
  it("never offers a skill the agent lacks tools or clearance for; skills grant nothing", async () => {
    const u = await makeUser();
    const tools = await globalSkill({ requiredTools: ["create_work_item"] });
    const restricted = await globalSkill({ requiredClearance: "restricted" });
    const classified = await globalSkill({ classification: "restricted" });
    const text = "Plan hajj pilgrim transport and crowd flow for umrah groups";
    const visible = (await discoverSkills({ workspaceId: u.workspaceId, agent: agent(), text, minScore: 0 })).skills.map((s) => s.key);
    expect(visible).not.toContain(tools);
    expect(visible).not.toContain(restricted);
    expect(visible).not.toContain(classified);
    const equipped = agent({ allowedTools: [...agent().allowedTools, "create_work_item"], permissions: { dataClearance: "restricted" } });
    const all = (await discoverSkills({ workspaceId: u.workspaceId, agent: equipped, text, minScore: 0, limit: 10 })).skills.map((s) => s.key);
    expect(all).toEqual(expect.arrayContaining([tools, restricted, classified]));
    expect(await skillAccess(u.workspaceId, agent(), tools)).toEqual({ ok: false, reason: "Needs tool(s) this agent may not use: create_work_item" });
    expect(await skillAccess(u.workspaceId, agent(), restricted)).toEqual({ ok: false, reason: "Needs restricted clearance" });
    expect(await skillAccess(u.workspaceId, agent({ isOrchestrator: true }), tools)).toMatchObject({ ok: false });
  });

  it("drafts, disabled skills and skills in a disabled domain are not offered", async () => {
    const u = await makeUser();
    const text = "Plan hajj pilgrim transport and crowd flow for umrah groups";
    const draft = await globalSkill({}, { activate: false });
    const off = await globalSkill();
    await setSkillEnabled({ scope: null, key: off, enabled: false }, owner);
    const keys = (await discoverSkills({ workspaceId: u.workspaceId, agent: agent(), text, minScore: 0, limit: 20 })).skills.map((s) => s.key);
    expect(keys).not.toContain(draft);
    expect(keys).not.toContain(off);

    const dom = `ops_${uid()}`;
    const { createDomain } = await import("@/lib/skills/library");
    await createDomain({ key: dom, name: "Pilgrim services", nameAr: "خدمات الحجاج", parentKey: "project_operations" }, owner);
    const inDomain = await globalSkill({ domainKey: dom });
    expect((await discoverSkills({ workspaceId: u.workspaceId, agent: agent(), text, minScore: 0, limit: 20 })).skills.map((s) => s.key)).toContain(inDomain);
    await updateDomain("project_operations", { enabled: false }, owner); // disabling a parent hides the whole subtree
    try {
      expect((await discoverSkills({ workspaceId: u.workspaceId, agent: agent(), text, minScore: 0, limit: 20 })).skills.map((s) => s.key)).not.toContain(inDomain);
      expect(await skillAccess(u.workspaceId, agent(), inDomain)).toMatchObject({ ok: false });
      // An explicitly assigned skill stays usable (assignment is a deliberate decision).
      expect(await skillAccess(u.workspaceId, agent({ skills: [{ key: inDomain }] }), inDomain)).toMatchObject({ ok: true });
    } finally {
      await updateDomain("project_operations", { enabled: true }, owner);
    }
  });

  it("a workspace's own skills are discoverable only inside that workspace", async () => {
    const a = await makeUser("Tenant A"), b = await makeUser("Tenant B");
    const key = `ws_${uid()}`;
    await createSkill({ scope: a.workspaceId, key, content: {
      name: "Zamzam bottling QA", nameAr: "جودة تعبئة زمزم", summary: "Quality checks for zamzam water bottling lines and batch release.",
      keywords: ["zamzam", "bottling", "زمزم"], domainKey: "project_operations", instructions: "Check seal, fill level and batch label for every lot." } }, { label: "owner@a", userId: a.userId });
    await activateVersion({ scope: a.workspaceId, key, version: 1 }, { label: "owner@a", userId: a.userId });
    const text = "Run the zamzam bottling quality checks for today's batch";
    expect((await discoverSkills({ workspaceId: a.workspaceId, agent: agent(), text })).skills.map((s) => s.key)).toContain(key);
    expect((await discoverSkills({ workspaceId: b.workspaceId, agent: agent(), text, minScore: 0 })).skills.map((s) => s.key)).not.toContain(key);
    expect(await skillAccess(b.workspaceId, agent(), key)).toMatchObject({ ok: false });
  });

  it("the platform switch turns discovery off and restores assigned-only use", async () => {
    const u = await makeUser();
    await ensureWorkspaceSeeded(u.workspaceId);
    process.env.NEXUS_SKILL_DISCOVERY = "off";
    expect((await discoverSkills({ workspaceId: u.workspaceId, agent: agent(), text: "Analyse the RFP and extract mandatory requirements" })).skills).toEqual([]);
    expect(await skillAccess(u.workspaceId, agent(), "requirement_extraction")).toMatchObject({ ok: false, reason: 'Skill "requirement_extraction" is not assigned to this agent' });
    const rt = await getAgentRuntime(u.workspaceId, "documents");
    expect(rt!.allowedTools).not.toContain("find_skills");
  });
});

describe("progressive loading through the real tool executor", () => {
  it("agents get the skills tools; find_skills returns L1, load_skill returns L2 and L3 on demand", async () => {
    const u = await makeUser();
    await ensureWorkspaceSeeded(u.workspaceId);
    const rt = (await getAgentRuntime(u.workspaceId, "documents"))!;
    expect(rt.allowedTools).toEqual(expect.arrayContaining(["find_skills", "load_skill", "use_skill"]));
    expect((await getAgentRuntime(u.workspaceId, "orchestrator"))?.allowedTools ?? []).not.toContain("load_skill");

    const key = await globalSkill({ methodology: "Day-by-day movement matrix (Mina, Arafat, Muzdalifah).", evaluationCriteria: ["Every group has transport each day"] });
    await saveVersion({ scope: null, key, content: { name: "Hajj logistics planning", nameAr: "تخطيط لوجستيات الحج", summary: "Plans pilgrim transport, accommodation and crowd flow for Hajj and Umrah operators.",
      keywords: ["hajj", "umrah", "pilgrims", "حج"], domainKey: "project_operations", instructions: "Use templates/movement.md to map each group's movements by day; size transport and camps.",
      methodology: "Day-by-day movement matrix (Mina, Arafat, Muzdalifah).", references: [{ title: "Movement template", resource: "templates/movement.md" }] } }, owner);
    await putResource({ scope: null, key, version: 2, path: "templates/movement.md", kind: "template", mediaType: "text/markdown", text: "| Day | Group | From | To | Transport |\n|---|---|---|---|---|" }, owner);
    await activateVersion({ scope: null, key, version: 2, acknowledgeFindings: true }, owner);

    const ctx = { workspaceId: u.workspaceId, userId: u.userId, taskId: null, stepId: null, agentSlug: "documents", conversationId: null };
    const found = await executeTool("find_skills", { query: "Plan pilgrim transport for hajj groups" }, ctx, rt.allowedTools);
    expect(found.status).toBe("ok");
    const hit = ((found as { output: unknown }).output as { skills: Array<Record<string, unknown>> }).skills.find((s) => s.key === key)!;
    expect(Object.keys(hit).sort()).toEqual(["executable", "key", "name", "score", "summary"]); // L1 only: no instructions

    const l2 = await executeTool("load_skill", { skill: key }, ctx, rt.allowedTools);
    expect((l2 as { output: unknown }).output).toMatchObject({ skill: key, version: 2, instructions: expect.stringContaining("movement"), methodology: expect.stringContaining("Mina"), resources: ["templates/movement.md"] });
    expect(((l2 as { output: unknown }).output as { tokens: number }).tokens).toBeGreaterThan(10);
    const l3 = await executeTool("load_skill", { skill: key, resource: "templates/movement.md" }, ctx, rt.allowedTools);
    expect((l3 as { output: unknown }).output).toMatchObject({ resource: "templates/movement.md", content: expect.stringContaining("| Day | Group |") });

    // A skill the agent is not equipped for cannot be loaded.
    expect(rt.allowedTools).not.toContain("http_post_webhook");
    const locked = await globalSkill({ requiredTools: ["http_post_webhook"] });
    const denied = await executeTool("load_skill", { skill: locked }, ctx, rt.allowedTools);
    expect(denied.status).not.toBe("ok");
    expect((denied as { error: string }).error).toContain("not available to you");
  });

  it("an agent step receives the skill index, loads an offered skill, and the step records what was offered and loaded", async () => {
    const u = await makeUser();
    const r = await handleChatMessage({ workspaceId: u.workspaceId, userId: u.userId, locale: "en", text: "Extract the mandatory requirements from the RFP contract clause [load-skill]" });
    expect(await runTask(r.taskId!)).toBe("completed");
    const step = await queryOne<{ agent_slug: string; checkpoint: { system: string; skills: { offered: string[]; loaded: string[]; indexTokens: number } } }>(
      "SELECT agent_slug, checkpoint FROM task_steps WHERE task_id=$1", [r.taskId]);
    expect(step!.agent_slug).toBe("documents");
    expect(step!.checkpoint.skills.offered).toContain("requirement_extraction");
    expect(step!.checkpoint.system).toContain("Skills library:");
    expect(step!.checkpoint.system).toContain("- requirement_extraction:");
    expect(step!.checkpoint.skills.loaded).toEqual([step!.checkpoint.skills.offered[0]]);
    expect(step!.checkpoint.skills.indexTokens).toBeGreaterThan(0);
    // Skills already assigned to the agent are in its prompt, not repeated in the index.
    const assigned = (await getAgent(u.workspaceId, "documents"))!.skills.map((s) => s.key);
    for (const k of assigned) expect(step!.checkpoint.skills.offered).not.toContain(k);
  });

  it("a step with no relevant skill gets no index and leaves a redacted gap signal", async () => {
    const u = await makeUser();
    const r = await handleChatMessage({ workspaceId: u.workspaceId, userId: u.userId, locale: "en", text: "Choose the wedding banquet seating for 200 guests; token Bearer abcdefghijklmnopqrstuvwxyz0123456789" });
    expect(await runTask(r.taskId!)).toBe("completed");
    const step = await queryOne<{ checkpoint: { system: string; skills: { offered: string[] } } }>("SELECT checkpoint FROM task_steps WHERE task_id=$1", [r.taskId]);
    expect(step!.checkpoint.skills.offered).toEqual([]);
    expect(step!.checkpoint.system).not.toContain("Skills library:");
    const gap = await queryOne<{ source: string; query_excerpt: string; best_score: number }>("SELECT source, query_excerpt, best_score FROM skill_gap_signals WHERE task_id=$1", [r.taskId]);
    expect(gap).toMatchObject({ source: "step" });
    expect(gap!.best_score).toBeLessThan(DISCOVERY.suggest);
    expect(gap!.query_excerpt).toContain("wedding banquet");
    expect(gap!.query_excerpt).not.toContain("abcdefghijklmnopqrstuvwxyz0123456789");

    const search = await executeTool("find_skills", { query: "Choreograph a wedding dance routine for the banquet" },
      { workspaceId: u.workspaceId, userId: u.userId, taskId: null, stepId: null, agentSlug: "writing", conversationId: null }, ["find_skills"]);
    expect(((search as { output: unknown }).output as { skills: unknown[] }).skills).toEqual([]);
    expect(await queryOne("SELECT 1 FROM skill_gap_signals WHERE workspace_id=$1 AND source='search'", [u.workspaceId])).not.toBeNull();
  });
});

describe("decision D4 and embeddings", () => {
  it("an equipped agent may run an executable skill it was not assigned; an unequipped one is blocked with the reason", async () => {
    const u = await makeUser();
    const ok = await runSkill({ workspaceId: u.workspaceId, key: "requirement_extraction", input: { text: "3.1 The supplier must deliver within 30 days." }, userId: u.userId, agentSlug: "writing" });
    expect(ok.status).toBe("succeeded");
    const contract = {
      inputs: [{ key: "groups", label: "Groups", type: "string", required: true }], outputs: [{ key: "plan", label: "Plan", type: "string", required: true }],
      procedure: "Produce a day-by-day transport plan for the pilgrim groups.", requiredTools: ["http_post_webhook"], requiredClearance: "internal",
      tests: [{ name: "One group", input: { groups: "Group A, 40 pilgrims" } }],
    };
    const key = await globalSkill({ requiredTools: ["http_post_webhook"] }, { contract });
    const writing = (await getAgent(u.workspaceId, "writing"))!;
    expect(writing.allowedTools).not.toContain("http_post_webhook");
    const blocked = await runSkill({ workspaceId: u.workspaceId, key, input: { groups: "A" }, userId: u.userId, agentSlug: "writing" });
    expect(blocked.status).toBe("blocked");
    expect(blocked.issues.map((i) => i.message).join(" ")).toContain("http_post_webhook");
  });

  it("embeds skill metadata once and re-embeds only when it changes; discovery is then hybrid", async () => {
    const u = await makeUser();
    const key = await globalSkill();
    await indexPendingSkills({ workspaceId: u.workspaceId }, { force: true, limit: 1000 });
    const first = await queryOne<{ embedded_hash: string; embedding_model: string }>("SELECT embedded_hash, embedding_model FROM skills WHERE key=$1", [key]);
    expect(first).toMatchObject({ embedding_model: "mock-embedding" });
    expect(await indexPendingSkills({ workspaceId: u.workspaceId }, { force: true, limit: 1000 })).toBe(0);
    await query("UPDATE skills SET summary = summary || ' Includes Madinah visits.' WHERE key=$1", [key]);
    expect(await indexPendingSkills({ workspaceId: u.workspaceId }, { force: true, limit: 1000 })).toBe(1);
    expect((await queryOne<{ embedded_hash: string }>("SELECT embedded_hash FROM skills WHERE key=$1", [key]))!.embedded_hash).not.toBe(first!.embedded_hash);
    const r = await discoverSkills({ workspaceId: u.workspaceId, agent: agent(), text: "Plan hajj pilgrim transport" });
    expect(r.method).toBe("hybrid");
    expect(r.skills.find((s) => s.key === key)?.semantic).not.toBeNull();
  });
});
