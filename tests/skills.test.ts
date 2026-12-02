import { describe, it, expect } from "vitest";
import { query, queryOne } from "@/lib/db";
import { saveSkill, listSkills, updateAgent, getAgentRecord } from "@/lib/agents/registry";
import { getAgentRuntime } from "@/lib/agents/runtime";
import { handleChatMessage } from "@/lib/orchestrator/chat";
import { runTask } from "@/lib/orchestrator/engine";
import { checkDefinition, publishVersion, runSkill, runTests, saveDraft, skillDetail, skillMetrics } from "@/lib/skills/store";
import { toJsonSchema, validateFields, type Field } from "@/lib/skills/schema";
import { addMember, makeUser } from "./helpers";

const scoring = (over: Record<string, unknown> = {}) => ({
  inputs: [{ key: "proposal", label: "Proposal text", type: "string", required: true }],
  outputs: [
    { key: "score", label: "Score", type: "number", required: true },
    { key: "verdict", label: "Verdict", type: "string", required: true, options: ["go", "no_go"] },
    { key: "gaps", label: "Gaps", type: "string_list", required: true, minItems: 1 },
  ],
  procedure: "Score the proposal from 0 to 100 against completeness and compliance, decide go or no_go, and list concrete gaps.",
  requiredTools: [], requiredClearance: "internal",
  tests: [{ name: "Basic proposal", input: { proposal: "We will deliver the system in 6 months with a team of 5." } }],
  ...over,
});

async function customSkill(workspaceId: string, userId: string, key = "proposal_scoring") {
  await saveSkill(workspaceId, userId, { key, name: "Proposal scoring", nameAr: "تقييم العروض", description: "Scores proposals", category: "documents", instructions: "Score proposals objectively.", requiredTools: [], dependsOn: [] });
}

describe("skill contracts", () => {
  const fields: Field[] = [
    { key: "a", label: "A", description: "", type: "string", required: true, options: ["x", "y"] },
    { key: "b", label: "B", description: "", type: "string_list", required: true, minItems: 2 },
    { key: "c", label: "C", description: "", type: "object_list", required: false, itemFields: [{ key: "n", label: "N", type: "number", required: true }] },
  ];
  it("validates required fields, allowed values, list sizes and item types", () => {
    expect(validateFields(fields, { a: "z", b: ["one"], c: [{ n: "1" }] }).map((i) => `${i.field} ${i.message}`)).toEqual([
      "a must be one of: x, y", "b needs at least 2 item(s)", "c[0].n must be number",
    ]);
    expect(validateFields(fields, { a: "x", b: ["1", "2"] })).toEqual([]);
    expect(validateFields(fields, {}).map((i) => i.field)).toEqual(["a", "b"]);
  });
  it("produces a strict structured-output schema", () => {
    const s = toJsonSchema(fields) as { required: string[]; properties: Record<string, { enum?: string[]; items?: { required?: string[] } }> };
    expect(s.required).toEqual(["a", "b", "c"]);
    expect(s.properties.a.enum).toEqual(["x", "y"]);
    expect(s.properties.c.items!.required).toEqual(["n"]);
  });
  it("rejects unknown tools, internal tools and test inputs that break the input contract", () => {
    const bad = checkDefinition(scoring({ requiredTools: ["teleport", "human_review"], tests: [{ name: "Empty", input: {} }] }));
    expect(bad.issues.map((i) => i.message)).toEqual(['Unknown tool "teleport"', 'Unknown tool "human_review"', "Empty: proposal is required"]);
  });
});

describe("test-before-publish and versioning", () => {
  it("a draft cannot be published until all its tests pass; agents keep using the published version", async () => {
    const u = await makeUser("Skill Owner");
    await customSkill(u.workspaceId, u.userId);
    const v1 = await saveDraft({ workspaceId: u.workspaceId, userId: u.userId, role: "owner", key: "proposal_scoring", definition: scoring() });
    expect(v1).toMatchObject({ version: 1, status: "draft" });
    await expect(publishVersion({ workspaceId: u.workspaceId, userId: u.userId, role: "owner", key: "proposal_scoring", version: 1 })).rejects.toMatchObject({ code: "untested" });
    // Agents cannot use an unpublished skill.
    await expect(runSkill({ workspaceId: u.workspaceId, key: "proposal_scoring", input: { proposal: "x" }, userId: u.userId , trusted: true })).rejects.toMatchObject({ status: 409 });

    const t = await runTests({ workspaceId: u.workspaceId, userId: u.userId, role: "owner", key: "proposal_scoring" });
    expect(t).toMatchObject({ version: 1, passed: true });
    await publishVersion({ workspaceId: u.workspaceId, userId: u.userId, role: "owner", key: "proposal_scoring", version: 1 });
    expect((await listSkills(u.workspaceId)).find((s) => s.key === "proposal_scoring")).toMatchObject({ executable: true, publishedVersion: 1 });

    // Editing opens v2 as a draft; runs still use v1 until v2 is tested and published.
    const v2 = await saveDraft({ workspaceId: u.workspaceId, userId: u.userId, role: "owner", key: "proposal_scoring", definition: scoring({ procedure: "Version two procedure: score strictly against the tender requirements and list gaps." }) });
    expect(v2).toMatchObject({ version: 2, status: "draft" });
    const run = await runSkill({ workspaceId: u.workspaceId, key: "proposal_scoring", input: { proposal: "Delivery in 3 months" }, userId: u.userId , trusted: true });
    expect(run).toMatchObject({ status: "succeeded", version: 1 });
    expect(run.output).toMatchObject({ verdict: "go" });
    const d = await skillDetail(u.workspaceId, "proposal_scoring");
    expect(d.versions.map((v) => [v.version, v.status])).toEqual([[2, "draft"], [1, "published"]]);
  });

  it("a test whose output breaks the contract blocks publishing and names the test", async () => {
    const u = await makeUser("Skill Strict");
    await customSkill(u.workspaceId, u.userId, "strict_scoring");
    const strict = scoring({ outputs: [{ key: "gaps", label: "Gaps", type: "string_list", required: true, minItems: 5 }] });
    await saveDraft({ workspaceId: u.workspaceId, userId: u.userId, role: "owner", key: "strict_scoring", definition: strict });
    const t = await runTests({ workspaceId: u.workspaceId, userId: u.userId, role: "owner", key: "strict_scoring" });
    expect(t.passed).toBe(false);
    expect(t.results[0].issues[0]).toEqual({ field: "output.gaps", message: "needs at least 5 item(s)" });
    await expect(publishVersion({ workspaceId: u.workspaceId, userId: u.userId, role: "owner", key: "strict_scoring", version: 1 }))
      .rejects.toThrow(/Basic proposal/);
  });

  it("built-in skills are published, platform-tested and read-only", async () => {
    const u = await makeUser("Skill Builtin");
    const s = (await listSkills(u.workspaceId)).find((x) => x.key === "requirement_extraction")!;
    expect(s).toMatchObject({ builtin: true, executable: true, publishedVersion: 1 });
    for (const key of ["requirement_extraction", "lead_qualification", "kpi_digest"]) {
      expect((await runTests({ workspaceId: u.workspaceId, userId: u.userId, role: "owner", key })).passed).toBe(true);
    }
    await expect(saveDraft({ workspaceId: u.workspaceId, userId: u.userId, role: "owner", key: "kpi_digest", definition: scoring() })).rejects.toMatchObject({ status: 403 });
  });
});

describe("agents executing skills", () => {
  it("an agent uses its skill during a task; the run is recorded with metrics; permissions are enforced per run", async () => {
    const u = await makeUser("Skill Agent");
    const research = (await getAgentRecord(u.workspaceId, "research"))!;
    await updateAgent(u.workspaceId, u.userId, "research", { skills: [...research.skills, { key: "requirement_extraction", mandatory: false }] });
    const rt = (await getAgentRuntime(u.workspaceId, "research"))!;
    expect(rt.allowedTools).toContain("use_skill");
    expect(rt.systemPrompt).toContain("requirement_extraction (Requirement extraction). Inputs: text (string, required)");

    const r = await handleChatMessage({ workspaceId: u.workspaceId, userId: u.userId, locale: "en", text: "[skill:requirement_extraction] research the tender clause [ask-none]" });
    expect(await runTask(r.taskId!)).toBe("completed");
    const run = await queryOne<{ agent_slug: string; task_id: string; status: string; skill_version: number }>(
      "SELECT agent_slug, task_id, status, skill_version FROM skill_runs WHERE workspace_id=$1 AND skill_key='requirement_extraction' AND NOT is_test", [u.workspaceId]);
    expect(run).toEqual({ agent_slug: "research", task_id: r.taskId, status: "succeeded", skill_version: 1 });
    const m = await skillMetrics(u.workspaceId, "requirement_extraction");
    expect(m).toMatchObject({ runs: 1, succeeded: 1, successRate: 100, byAgent: [{ agent: "research", runs: 1 }] });

    // With skills discovery switched off, an agent without the skill is blocked (recorded, not executed).
    // (With discovery on, decision D4 lets any equipped agent use it — covered in tests/skills-discovery.test.ts.)
    process.env.NEXUS_SKILL_DISCOVERY = "off";
    try {
      const blocked = await runSkill({ workspaceId: u.workspaceId, key: "requirement_extraction", input: { text: "x" }, userId: u.userId, agentSlug: "writing" });
      expect(blocked.status).toBe("blocked");
      expect(blocked.issues[0].message).toContain("not assigned");
    } finally {
      delete process.env.NEXUS_SKILL_DISCOVERY;
    }
    // Invalid input is refused before the model is called.
    const invalid = await runSkill({ workspaceId: u.workspaceId, key: "requirement_extraction", input: {}, userId: u.userId, agentSlug: "research" });
    expect(invalid).toMatchObject({ status: "invalid", issues: [{ field: "input.text", message: "is required" }] });
    expect((await skillMetrics(u.workspaceId, "requirement_extraction")).successRate).toBe(50);
  });

  it("a skill that needs Restricted clearance is blocked for agents without it", async () => {
    const u = await makeUser("Skill Clearance");
    await customSkill(u.workspaceId, u.userId, "id_check");
    await saveDraft({ workspaceId: u.workspaceId, userId: u.userId, role: "owner", key: "id_check", definition: scoring({ requiredClearance: "restricted" }) });
    await runTests({ workspaceId: u.workspaceId, userId: u.userId, role: "owner", key: "id_check" });
    await publishVersion({ workspaceId: u.workspaceId, userId: u.userId, role: "owner", key: "id_check", version: 1 });
    const research = (await getAgentRecord(u.workspaceId, "research"))!;
    await updateAgent(u.workspaceId, u.userId, "research", { skills: [...research.skills, { key: "id_check", mandatory: false }] });
    const r = await runSkill({ workspaceId: u.workspaceId, key: "id_check", input: { proposal: "x" }, userId: u.userId, agentSlug: "research" });
    expect(r).toMatchObject({ status: "blocked", issues: [{ field: "agent", message: "Needs restricted clearance" }] });
  });

  it("only admins design, test and publish; other tenants cannot see a workspace skill", async () => {
    const owner = await makeUser("Skill Gov");
    const member = await makeUser("Skill Gov Member");
    await addMember(owner.workspaceId, member.userId, "member");
    await customSkill(owner.workspaceId, owner.userId, "gov_skill");
    await expect(saveDraft({ workspaceId: owner.workspaceId, userId: member.userId, role: "member", key: "gov_skill", definition: scoring() })).rejects.toMatchObject({ status: 403 });
    await saveDraft({ workspaceId: owner.workspaceId, userId: owner.userId, role: "owner", key: "gov_skill", definition: scoring() });
    await expect(runTests({ workspaceId: owner.workspaceId, userId: member.userId, role: "member", key: "gov_skill" })).rejects.toMatchObject({ status: 403 });
    await expect(publishVersion({ workspaceId: owner.workspaceId, userId: member.userId, role: "member", key: "gov_skill", version: 1 })).rejects.toMatchObject({ status: 403 });
    const other = await makeUser("Skill Tenant B");
    await expect(skillDetail(other.workspaceId, "gov_skill")).rejects.toMatchObject({ status: 404 });
    expect((await query("SELECT 1 FROM skill_runs WHERE workspace_id=$1", [other.workspaceId])).length).toBe(0);
  });
});
