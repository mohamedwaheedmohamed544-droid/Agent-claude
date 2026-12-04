/**
 * Third QA review (QA-19 … QA-24): customer configuration is never silently overwritten, approval is bound to the
 * exact reviewed change set, cleanup is explicit and dependency-checked, and custom-only needs go to review.
 */
import { describe, expect, it } from "vitest";
import { query, queryOne } from "@/lib/db";
import { approveAndGenerate, createProposal, customizedDepartments, customizedSlugs, previewImpact, saveQuickAnswers } from "@/lib/onboarding/store";
import { getAgentRecord, listAgentRecords, listDepartments, updateAgent, updateDepartment } from "@/lib/agents/registry";
import { QuickAnswersSchema, expandQuick } from "@/lib/onboarding/schema";
import { generateBlueprint } from "@/lib/onboarding/engine";
import { makeUser } from "./helpers";
import { quickAnswers } from "./onboarding-fixtures";

type U = { workspaceId: string; userId: string };
async function propose(u: U, help: string[], extra: Record<string, unknown> = {}) {
  await saveQuickAnswers({ workspaceId: u.workspaceId, userId: u.userId, role: "owner", data: quickAnswers({ industry: "agency", help, email: "none", ...extra }) });
  return createProposal({ workspaceId: u.workspaceId, userId: u.userId, role: "owner" });
}
const approve = (u: U, v: { id: string; hash: string }, impactHash?: string) =>
  approveAndGenerate({ workspaceId: u.workspaceId, userId: u.userId, role: "owner", id: v.id, hash: v.hash, impactHash });
const sourceOf = async (slug: string, ws: string) => (await query<{ version: number; s: string | null }>(
  `SELECT v.version, v.config->'provenance'->>'source' AS s FROM agent_versions v JOIN agents a ON a.id=v.agent_id WHERE a.workspace_id=$1 AND a.slug=$2 ORDER BY v.version`, [ws, slug])).map((r) => r.s);

describe("QA-22: authoritative provenance, not editable notes", () => {
  it("blueprint, seed/starter and user versions are recorded by the server; clients cannot forge it", async () => {
    const u = await makeUser("QA22 Prov", { starter: false });
    await approve(u, await propose(u, ["people_ops"]));
    const hr = (await listAgentRecords(u.workspaceId, { lifecycle: "active" })).find((a) => a.workforce?.role === "hr_coordinator")!;
    expect((await sourceOf(hr.slug, u.workspaceId)).every((s) => s === "blueprint")).toBe(true);
    expect((await customizedSlugs(u.workspaceId)).has(hr.slug)).toBe(false);
    // A user edit that claims to be "blueprint" (in the note and in a forged field) is still a user edit.
    await updateAgent(u.workspaceId, u.userId, hr.slug, { description: "Ours", provenance: { source: "blueprint" } } as never, "Reconfigured by approved workforce blueprint");
    expect((await sourceOf(hr.slug, u.workspaceId)).at(-1)).toBe("user");
    expect((await customizedSlugs(u.workspaceId)).has(hr.slug)).toBe(true);
  });

  it("a later version without provenance (written before provenance existed) is conservatively customized", async () => {
    const u = await makeUser("QA22 Legacy");
    await updateAgent(u.workspaceId, u.userId, "analytics", { description: "x" }, "Reconfigured by approved workforce blueprint", undefined, "blueprint");
    expect((await customizedSlugs(u.workspaceId)).has("analytics")).toBe(false);
    await query(`UPDATE agent_versions v SET config = v.config - 'provenance' FROM agents a WHERE a.id=v.agent_id AND a.workspace_id=$1 AND a.slug='analytics' AND v.version>1`, [u.workspaceId]);
    expect((await customizedSlugs(u.workspaceId)).has("analytics")).toBe(true);
  });
});

describe("QA-19: a customized agent keeps its relationships through the second generation pass", () => {
  it("reporting lines and collaboration settings are not rewritten", async () => {
    const u = await makeUser("QA19 Rel"); // general-purpose team chosen
    const before = (await getAgentRecord(u.workspaceId, "research"))!;
    await updateAgent(u.workspaceId, u.userId, "research", { relationships: { ...before.relationships, collaboratesWith: [], canInitiateCollaboration: false } }, "Our own setup");
    const v = await propose(u, ["research", "reports"]);
    const applied = await approve(u, v, (await previewImpact(u.workspaceId, v.blueprint)).impactHash);
    expect(applied.report?.agents.find((a) => a.slug === "research")?.action).toBe("kept_customized");
    const after = (await getAgentRecord(u.workspaceId, "research"))!;
    expect(after.relationships.collaboratesWith).toEqual([]);
    expect(after.relationships.canInitiateCollaboration).toBe(false);
    expect((await sourceOf("research", u.workspaceId)).at(-1)).toBe("user"); // no blueprint version on top
  });
});

describe("QA-20: department names a person changed are never overwritten", () => {
  it("a renamed department keeps its name; a blueprint rename is not a customization", async () => {
    const u = await makeUser("QA20 Dept");
    await updateDepartment(u.workspaceId, u.userId, "research", { name: "Insights Lab", nameAr: "مختبر الرؤى" });
    expect((await customizedDepartments(u.workspaceId)).has("research")).toBe(true);
    const v = await propose(u, ["research"]);
    await approve(u, v, (await previewImpact(u.workspaceId, v.blueprint)).impactHash);
    expect((await listDepartments(u.workspaceId)).find((d) => d.key === "research")?.name).toBe("Insights Lab");
    await updateDepartment(u.workspaceId, u.userId, "analytics", { name: "Analytics 2" }, { source: "blueprint" });
    expect((await customizedDepartments(u.workspaceId)).has("analytics")).toBe(false);
  });
});

describe("QA-21: approval is bound to the exact reviewed change set and configuration revision", () => {
  it("a stale change set is rejected; the fresh one is accepted", async () => {
    const u = await makeUser("QA21 Stale", { starter: false });
    await approve(u, await propose(u, ["people_ops"]));
    const v2 = await propose(u, ["support"]);
    const reviewed = await previewImpact(u.workspaceId, v2.blueprint);
    const hr = (await listAgentRecords(u.workspaceId, { lifecycle: "active" })).find((a) => a.workforce?.role === "hr_coordinator")!;
    await updateAgent(u.workspaceId, u.userId, hr.slug, { description: "changed after review" }, "edit");
    await expect(approve(u, v2, reviewed.impactHash)).rejects.toMatchObject({ code: "workforce_changed" });
    const fresh = await previewImpact(u.workspaceId, v2.blueprint);
    expect(fresh.impactHash).not.toBe(reviewed.impactHash);
    expect(fresh.keepCustomized.map((k) => k.slug)).toContain(hr.slug); // the new edit is now visible in the change set
    await approve(u, v2, fresh.impactHash);
  });

  it("concurrent approvals: exactly one applies; a retry after success applies nothing twice", async () => {
    const u = await makeUser("QA21 Race", { starter: false });
    const v = await propose(u, ["support"]);
    const h = (await previewImpact(u.workspaceId, v.blueprint)).impactHash;
    const results = await Promise.allSettled([approve(u, v, h), approve(u, v, h), approve(u, v, h)]);
    expect(results.filter((r) => r.status === "fulfilled")).toHaveLength(1);
    const count = async () => (await listAgentRecords(u.workspaceId, { lifecycle: "all" })).length;
    const n = await count();
    await expect(approve(u, v, h)).rejects.toBeTruthy();
    expect(await count()).toBe(n);
  });
});

describe("QA-23: cleanup only of shown, unused, system-created departments", () => {
  async function emptyMarketing(u: U) {
    await updateAgent(u.workspaceId, u.userId, "marketing", { office: { ...(await getAgentRecord(u.workspaceId, "marketing"))!.office, departmentKey: "research" } }, "moved");
  }
  it("an empty seeded department is listed, then removed on approval of that exact change set", async () => {
    const u = await makeUser("QA23 Remove");
    await emptyMarketing(u);
    const v = await propose(u, ["research"]);
    const impact = await previewImpact(u.workspaceId, v.blueprint);
    expect(impact.removeDepartments.map((d) => d.key)).toEqual(["marketing"]); // others still have agents
    const applied = await approve(u, v, impact.impactHash);
    expect(applied.report?.departmentsRemoved).toEqual(["marketing"]);
    expect((await listDepartments(u.workspaceId)).map((d) => d.key)).not.toContain("marketing");
    expect(await queryOne("SELECT 1 FROM audit_logs WHERE workspace_id=$1 AND action='department.removed' AND target_id='marketing'", [u.workspaceId])).toBeTruthy();
  });

  it("nothing is removed without a verified change set, and never a customized or populated department", async () => {
    const u = await makeUser("QA23 Keep");
    await emptyMarketing(u);
    await updateDepartment(u.workspaceId, u.userId, "writing", { name: "Our Writers" });
    const v = await propose(u, ["research"]);
    const impact = await previewImpact(u.workspaceId, v.blueprint);
    expect(impact.removeDepartments.map((d) => d.key)).not.toContain("writing");   // customized
    expect(impact.removeDepartments.map((d) => d.key)).not.toContain("analytics"); // still has an agent
    await approve(u, v); // internal call without the reviewed change set
    expect((await listDepartments(u.workspaceId)).map((d) => d.key)).toContain("marketing");
  });
});

describe("QA-24: needs no capability covers go to a controlled review", () => {
  it("custom-only requirements are valid, invent nothing, and appear for review", async () => {
    const q = QuickAnswersSchema.parse({ workspaceType: "organization", companyName: "X", industry: "other", size: "1-9", language: "en", help: [], customNeeds: "Coordinate falconry permits" });
    const bp = generateBlueprint(expandQuick(q));
    expect(bp.agents).toEqual([]);
    expect(bp.openQuestions.find((o) => o.key === "custom_requirements")?.text.en).toContain("Coordinate falconry permits");
    expect(QuickAnswersSchema.safeParse({ workspaceType: "organization", companyName: "X", industry: "other", size: "1-9", language: "en", help: [] }).success).toBe(false);

    const u = await makeUser("QA24 Custom", { starter: false });
    const v = await propose(u, [], { help: [], customNeeds: "Coordinate falconry permits" });
    expect(v.blueprint.agents).toEqual([]);
    expect(await queryOne(`SELECT 1 FROM audit_logs WHERE workspace_id=$1 AND action='blueprint.proposed' AND (metadata->>'customRequirementForReview')::boolean`, [u.workspaceId])).toBeTruthy();
  });
});
