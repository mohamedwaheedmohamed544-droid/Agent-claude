/**
 * WF-1 (decision D-P1): no specialist agents or departments before approval; the approved proposal alone decides the
 * workforce; the general-purpose starter team is an explicit, audited, non-destructive choice; existing workspaces
 * are never changed.
 */
import { describe, expect, it } from "vitest";
import { query, queryOne } from "@/lib/db";
import { applyStarterWorkforce, createAgent, deleteAgent, ensureWorkspaceSeeded, listAgentRecords, listDepartments, setLifecycle } from "@/lib/agents/registry";
import { defaultConfig, starterWorkforce } from "@/lib/agents/catalog";
import { approveAndGenerate, createProposal, saveQuickAnswers } from "@/lib/onboarding/store";
import { CAPABILITIES, placementFor } from "@/lib/capabilities/registry";
import { FUNCTION_DEPARTMENTS, ROLES } from "@/lib/onboarding/catalog";
import { getOfficeState } from "@/lib/office/state";
import { makeUser, taskState } from "./helpers";
import { handleChatMessage } from "@/lib/orchestrator/chat";
import { runTask } from "@/lib/orchestrator/engine";
import { quickAnswers } from "./onboarding-fixtures";

const STARTER_SLUGS = starterWorkforce().filter((a) => !a.isOrchestrator).map((a) => a.slug);
const activeSlugs = async (ws: string) => (await listAgentRecords(ws, { lifecycle: "active" })).map((a) => a.slug).sort();

describe("WF-1: a new workspace has no specialists before approval", () => {
  it("only the orchestrator, the Executive department and the office zones", async () => {
    const u = await makeUser("WF1 Fresh", { starter: false });
    await ensureWorkspaceSeeded(u.workspaceId);
    expect(await activeSlugs(u.workspaceId)).toEqual(["orchestrator"]);
    expect((await listDepartments(u.workspaceId)).map((d) => d.key)).toEqual(["executive"]);
    const zones = await query<{ key: string }>("SELECT key FROM office_zones WHERE workspace_id=$1 ORDER BY key", [u.workspaceId]);
    expect(zones.map((z) => z.key)).toEqual(["lounge", "meeting_room"]);
  });

  it("a manually created agent works without any specialist department (default: Executive)", async () => {
    const u = await makeUser("WF1 Manual", { starter: false });
    const a = await createAgent(u.workspaceId, u.userId, defaultConfig({ nameAr: "مساعد", nameEn: "Helper" }));
    expect(a.office.departmentKey).toBe("executive");
  });
});

describe("WF-1: the approved proposal alone decides agents and departments, for every capability", () => {
  it.each(CAPABILITIES.map((c) => c.key))("%s", async (k) => {
    const c = CAPABILITIES.find((x) => x.key === k)!;
    const u = await makeUser(`WF1 ${k}`, { starter: false });
    await saveQuickAnswers({ workspaceId: u.workspaceId, userId: u.userId, role: "owner", data: quickAnswers({ industry: "other", help: [k], email: "none" }) });
    const v = await createProposal({ workspaceId: u.workspaceId, userId: u.userId, role: "owner" });
    await approveAndGenerate({ workspaceId: u.workspaceId, userId: u.userId, role: "owner", id: v.id, hash: v.hash });
    const depts = (await listDepartments(u.workspaceId)).map((d) => d.key).sort();
    expect(depts).toEqual(["executive", FUNCTION_DEPARTMENTS[placementFor(c, "other")].key].sort());
    const agents = await listAgentRecords(u.workspaceId, { lifecycle: "active" });
    for (const a of agents) {
      if (a.isOrchestrator) continue;
      expect(c.roles, `${a.slug} (${a.workforce?.role}) is not a role of ${k}`).toContain(a.workforce?.role);
    }
    for (const s of STARTER_SLUGS) expect(agents.map((a) => a.slug)).not.toContain(s); // no generic starter agents
    // The office shows exactly the approved structure.
    const office = await getOfficeState(u.workspaceId);
    expect(office.profiles.map((p) => p.slug).sort()).toEqual(agents.map((a) => a.slug).sort());
    expect(office.layout.departments.map((d) => d.key).sort()).toEqual(depts);
  });
});

describe("WF-1: the general-purpose starter team is an explicit, safe choice", () => {
  it("adds the starter team once, audited; a second call adds nothing", async () => {
    const u = await makeUser("WF1 Starter", { starter: false });
    const first = await applyStarterWorkforce(u.workspaceId, u.userId);
    expect(first.added.sort()).toEqual([...STARTER_SLUGS].sort());
    const second = await applyStarterWorkforce(u.workspaceId, u.userId);
    expect(second.added).toEqual([]);
    const audit = await queryOne<{ n: number }>("SELECT count(*)::int AS n FROM audit_logs WHERE workspace_id=$1 AND action='workforce.starter_applied'", [u.workspaceId]);
    expect(audit!.n).toBe(2);
    // Each starter agent records the catalogue role it fills (declared metadata, not slug guessing).
    for (const a of (await listAgentRecords(u.workspaceId, { lifecycle: "active" })).filter((x) => !x.isOrchestrator))
      expect(ROLES.some((r) => r.key === a.workforce?.role && r.reuse === a.slug)).toBe(true);
  });

  it("never overwrites a customized agent, and never brings back an archived or deleted one", async () => {
    const u = await makeUser("WF1 Preserve", { starter: false });
    await ensureWorkspaceSeeded(u.workspaceId);
    await query("INSERT INTO departments(workspace_id, key, name, name_ar, color, kind, sort) VALUES ($1,'research','Research','البحث','#2563eb','department',1) ON CONFLICT DO NOTHING", [u.workspaceId]);
    const mine = await createAgent(u.workspaceId, u.userId, { ...defaultConfig({ nameAr: "بحثي", nameEn: "Research" }), description: "My own research agent", office: { ...defaultConfig({ nameAr: "x", nameEn: "x" }).office, departmentKey: "research" } });
    expect(mine.slug).toBe("research");
    const writing = await createAgent(u.workspaceId, u.userId, defaultConfig({ nameAr: "كاتب", nameEn: "Writing" }));
    expect(writing.slug).toBe("writing");
    await setLifecycle(u.workspaceId, u.userId, "writing", "archive", { force: true });
    await deleteAgent(u.workspaceId, u.userId, "writing", "writing");
    const r = await applyStarterWorkforce(u.workspaceId, u.userId);
    expect(r.skipped).toEqual(expect.arrayContaining(["research", "writing"]));
    const after = (await listAgentRecords(u.workspaceId, { lifecycle: "all" })).find((a) => a.slug === "research")!;
    expect(after.description).toBe("My own research agent");
    expect(await queryOne("SELECT 1 FROM agents WHERE workspace_id=$1 AND slug='writing' AND deleted_at IS NULL", [u.workspaceId])).toBeNull();
  });
});

describe("WF-1: existing workspaces are never changed", () => {
  it("a workspace seeded before WF-1 keeps every agent and department on later access", async () => {
    const u = await makeUser("WF1 Existing"); // the starter team, as every pre-WF-1 workspace has
    const before = { agents: await activeSlugs(u.workspaceId), depts: (await listDepartments(u.workspaceId)).map((d) => d.key).sort() };
    await ensureWorkspaceSeeded(u.workspaceId);
    expect(await activeSlugs(u.workspaceId)).toEqual(before.agents);
    expect((await listDepartments(u.workspaceId)).map((d) => d.key).sort()).toEqual(before.depts);
  });
});

describe("WF-1: the journey works with only the approved workforce (no starter agents)", () => {
  it.each([["reports", "Analyze our KPIs for this week and summarize the trends"], ["people_ops", "Draft an onboarding checklist for a new employee"], ["research", "Research three competitors and prepare a comparison report"]])(
    "%s: answers → proposal → approval → plan → execution → completed task, using approved agents only", async (cap, request) => {
      const u = await makeUser(`WF1 Journey ${cap}`, { starter: false });
      await saveQuickAnswers({ workspaceId: u.workspaceId, userId: u.userId, role: "owner", data: quickAnswers({ industry: "other", help: [cap], email: "none" }) });
      const v = await createProposal({ workspaceId: u.workspaceId, userId: u.userId, role: "owner" });
      await approveAndGenerate({ workspaceId: u.workspaceId, userId: u.userId, role: "owner", id: v.id, hash: v.hash });
      const approved = new Set(await activeSlugs(u.workspaceId));
      const r = await handleChatMessage({ workspaceId: u.workspaceId, userId: u.userId, locale: "en", text: request });
      expect(r.taskId).toBeTruthy();
      await runTask(r.taskId!);
      const { task, steps } = await taskState(r.taskId!);
      expect(task.status).toBe("completed");
      expect(steps.length).toBeGreaterThan(0);
      for (const s of steps) expect(approved.has(s.agent_slug), `${s.agent_slug} is not in the approved workforce`).toBe(true);
    });
});
