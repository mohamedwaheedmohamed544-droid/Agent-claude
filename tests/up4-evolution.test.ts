/**
 * UP-4 controlled workforce evolution: when the customer's context changes, a NEW proposal is generated and shown
 * with its impact; nothing changes before approval; agents a person customized are never overwritten or deactivated;
 * manual agents and departments are never touched.
 */
import { describe, expect, it } from "vitest";
import { approveAndGenerate, createProposal, customizedSlugs, previewImpact, saveQuickAnswers } from "@/lib/onboarding/store";
import { createAgent, getAgentRecord, listAgentRecords, listDepartments, updateAgent } from "@/lib/agents/registry";
import { defaultConfig } from "@/lib/agents/catalog";
import { makeUser } from "./helpers";
import { quickAnswers } from "./onboarding-fixtures";

async function propose(u: { workspaceId: string; userId: string }, help: string[]) {
  await saveQuickAnswers({ workspaceId: u.workspaceId, userId: u.userId, role: "owner", data: quickAnswers({ industry: "agency", help, email: "none" }) });
  return createProposal({ workspaceId: u.workspaceId, userId: u.userId, role: "owner" });
}
const approve = (u: { workspaceId: string; userId: string }, v: { id: string; hash: string }) =>
  approveAndGenerate({ workspaceId: u.workspaceId, userId: u.userId, role: "owner", id: v.id, hash: v.hash });
const active = async (ws: string) => (await listAgentRecords(ws, { lifecycle: "active" })).filter((a) => !a.isOrchestrator);

describe("UP-4: a context change produces a proposal, not a silent change", () => {
  it("changing answers and proposing changes nothing until approval", async () => {
    const u = await makeUser("UP4 Pending", { starter: false });
    await approve(u, await propose(u, ["people_ops"]));
    const before = (await active(u.workspaceId)).map((a) => `${a.slug}:${a.version}`).sort();
    const v2 = await propose(u, ["support"]);
    expect((await active(u.workspaceId)).map((a) => `${a.slug}:${a.version}`).sort()).toEqual(before);
    const impact = await previewImpact(u.workspaceId, v2.blueprint);
    expect(impact.create.length).toBeGreaterThan(0);
    expect(impact.deactivate.map((d) => d.slug).length).toBeGreaterThan(0); // the uncustomized HR agent would be replaced
  });

  it("a customized agent is listed as kept, and approval neither deactivates nor overwrites it", async () => {
    const u = await makeUser("UP4 Customized", { starter: false });
    await approve(u, await propose(u, ["people_ops"]));
    const hr = (await active(u.workspaceId)).find((a) => a.workforce?.role === "hr_coordinator")!;
    expect((await customizedSlugs(u.workspaceId)).has(hr.slug)).toBe(false); // system versions only
    await updateAgent(u.workspaceId, u.userId, hr.slug, { description: "Our onboarding lead (edited by us)" }, "Our own wording");
    expect((await customizedSlugs(u.workspaceId)).has(hr.slug)).toBe(true);

    const v2 = await propose(u, ["support"]);
    const impact = await previewImpact(u.workspaceId, v2.blueprint);
    expect(impact.deactivate.map((d) => d.slug)).not.toContain(hr.slug);
    expect(impact.keepCustomized.map((k) => k.slug)).toContain(hr.slug);

    await approve(u, v2);
    const after = await getAgentRecord(u.workspaceId, hr.slug);
    expect(after!.lifecycle).toBe("active");
    expect(after!.description).toBe("Our onboarding lead (edited by us)");
    expect((await active(u.workspaceId)).some((a) => a.workforce?.role === "support_specialist")).toBe(true);
  });

  it("a customized starter agent the new proposal would reuse is kept as it is, not reconfigured", async () => {
    const u = await makeUser("UP4 Reuse"); // general-purpose team chosen
    await updateAgent(u.workspaceId, u.userId, "research", { description: "Our market researcher" }, "Tuned by us");
    const v = await propose(u, ["research"]);
    const impact = await previewImpact(u.workspaceId, v.blueprint);
    expect(impact.reconfigure.map((r) => r.slug)).not.toContain("research");
    expect(impact.keepCustomized.map((k) => k.slug)).toContain("research");
    const applied = await approve(u, v);
    expect(applied.report?.agents.find((a) => a.slug === "research")?.action).toBe("kept_customized");
    expect((await getAgentRecord(u.workspaceId, "research"))!.description).toBe("Our market researcher");
  });

  it("manual agents and departments are never touched by a new approval", async () => {
    const u = await makeUser("UP4 Manual", { starter: false });
    const mine = await createAgent(u.workspaceId, u.userId, defaultConfig({ nameAr: "خاص", nameEn: "Our Own Helper" }));
    await approve(u, await propose(u, ["people_ops"]));
    await approve(u, await propose(u, ["support"]));
    expect((await getAgentRecord(u.workspaceId, mine.slug))!.lifecycle).toBe("active");
    expect((await listDepartments(u.workspaceId)).map((d) => d.key)).toContain("executive");
  });
});
