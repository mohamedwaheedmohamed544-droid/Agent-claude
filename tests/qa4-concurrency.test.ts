/**
 * Fourth QA review: approval and customer edits are serialized (no gap between impact validation and mutation), and
 * department deletion is atomic, identity-bound and reported only when it actually happened.
 */
import { describe, expect, it } from "vitest";
import { query, queryOne } from "@/lib/db";
import { approveAndGenerate, createProposal, previewImpact, removeDepartmentIfStillSafe, saveQuickAnswers } from "@/lib/onboarding/store";
import { createDepartment, getAgentRecord, listAgentRecords, listDepartments, updateAgent, updateDepartment } from "@/lib/agents/registry";
import { withWorkforceLock } from "@/lib/agents/workforce-lock";
import { makeUser } from "./helpers";
import { quickAnswers } from "./onboarding-fixtures";

type U = { workspaceId: string; userId: string };
async function propose(u: U, help: string[]) {
  await saveQuickAnswers({ workspaceId: u.workspaceId, userId: u.userId, role: "owner", data: quickAnswers({ industry: "agency", help, email: "none" }) });
  return createProposal({ workspaceId: u.workspaceId, userId: u.userId, role: "owner" });
}
const approve = (u: U, v: { id: string; hash: string }, impactHash?: string) =>
  approveAndGenerate({ workspaceId: u.workspaceId, userId: u.userId, role: "owner", id: v.id, hash: v.hash, impactHash });
const deptId = async (ws: string, key: string) => (await queryOne<{ id: string }>("SELECT id FROM departments WHERE workspace_id=$1 AND key=$2", [ws, key]))?.id;

describe("approval and customer edits are serialized", () => {
  it("a customer edit waits while the workforce lock is held (e.g. during an approval)", async () => {
    const u = await makeUser("QA4 Wait");
    let release!: () => void;
    const holding = withWorkforceLock(u.workspaceId, () => new Promise<void>((r) => { release = r; }));
    await new Promise((r) => setTimeout(r, 50));
    let done = false;
    const edit = updateAgent(u.workspaceId, u.userId, "research", { description: "edited during approval" }, "edit").then(() => { done = true; });
    await new Promise((r) => setTimeout(r, 400));
    expect(done).toBe(false);
    release(); await holding; await edit;
    expect(done).toBe(true);
  });

  it.each([1, 2, 3, 4, 5])("customer edit racing an approval ends in one of the two serial outcomes (run %i)", async (n) => {
    const u = await makeUser(`QA4 Race ${n}`, { starter: false });
    await approve(u, await propose(u, ["people_ops"]));
    const hr = (await listAgentRecords(u.workspaceId, { lifecycle: "active" })).find((a) => a.workforce?.role === "hr_coordinator")!;
    const v2 = await propose(u, ["support"]);
    const reviewed = await previewImpact(u.workspaceId, v2.blueprint);
    expect(reviewed.deactivate.map((d) => d.slug)).toContain(hr.slug); // reviewed while HR was not customized
    const [a] = await Promise.allSettled([
      approve(u, v2, reviewed.impactHash),
      updateAgent(u.workspaceId, u.userId, hr.slug, { description: `edited ${n}` }, "edit"),
    ]);
    const after = (await getAgentRecord(u.workspaceId, hr.slug))!;
    expect(after.description).toBe(`edited ${n}`); // the customer's edit is never lost
    if (a.status === "fulfilled") {
      // approval first, then the edit: the reviewed change set (deactivate HR) was applied as shown
      expect(after.lifecycle).toBe("inactive");
      expect(a.value.report?.deactivated.map((d) => d.slug)).toContain(hr.slug);
    } else {
      // edit first: the reviewed change set is stale, nothing was applied
      expect((a.reason as { code?: string }).code).toBe("workforce_changed");
      expect(after.lifecycle).toBe("active");
      expect((await listAgentRecords(u.workspaceId, { lifecycle: "active" })).some((x) => x.workforce?.role === "support_specialist")).toBe(false);
    }
  });
});

describe("department removal is atomic, identity-bound and reported only when it happened", () => {
  async function workspaceWithEmptyMarketing(name: string) {
    const u = await makeUser(name);
    await updateAgent(u.workspaceId, u.userId, "marketing", { office: { ...(await getAgentRecord(u.workspaceId, "marketing"))!.office, departmentKey: "research" } }, "moved");
    return u;
  }

  it("refuses when a dependency appeared, when it was customized, or when the identity does not match", async () => {
    const u = await workspaceWithEmptyMarketing("QA4 Dept");
    const id = (await deptId(u.workspaceId, "marketing"))!;
    // identity mismatch: right key, wrong id
    expect(await removeDepartmentIfStillSafe(u.workspaceId, { id: (await deptId(u.workspaceId, "research"))!, key: "marketing" })).toBe(false);
    // a dependency appears
    await updateAgent(u.workspaceId, u.userId, "writing", { office: { ...(await getAgentRecord(u.workspaceId, "writing"))!.office, departmentKey: "marketing" } }, "moved in");
    expect(await removeDepartmentIfStillSafe(u.workspaceId, { id, key: "marketing" })).toBe(false);
    await updateAgent(u.workspaceId, u.userId, "writing", { office: { ...(await getAgentRecord(u.workspaceId, "writing"))!.office, departmentKey: "research" } }, "moved out");
    // still has the tombstone-free state, but a customer customized it meanwhile
    await updateDepartment(u.workspaceId, u.userId, "marketing", { name: "Our Marketing" });
    expect(await removeDepartmentIfStillSafe(u.workspaceId, { id, key: "marketing" })).toBe(false);
    expect((await listDepartments(u.workspaceId)).map((d) => d.key)).toContain("marketing");
  });

  it("customer-created departments are never removable", async () => {
    const u = await makeUser("QA4 Own Dept", { starter: false });
    await createDepartment(u.workspaceId, u.userId, { key: "legal_desk", name: "Legal Desk", nameAr: "المكتب القانوني", color: "#334155" });
    const v = await propose(u, ["support"]);
    expect((await previewImpact(u.workspaceId, v.blueprint)).removeDepartments.map((d) => d.key)).not.toContain("legal_desk");
  });

  it("a listed department that gains an agent before approval makes the change set stale; nothing is removed or reported", async () => {
    const u = await workspaceWithEmptyMarketing("QA4 Stale Dept");
    const v = await propose(u, ["research"]);
    const reviewed = await previewImpact(u.workspaceId, v.blueprint);
    expect(reviewed.removeDepartments.map((d) => d.key)).toEqual(["marketing"]);
    await updateAgent(u.workspaceId, u.userId, "writing", { office: { ...(await getAgentRecord(u.workspaceId, "writing"))!.office, departmentKey: "marketing" } }, "moved in");
    await expect(approve(u, v, reviewed.impactHash)).rejects.toMatchObject({ code: "workforce_changed" });
    expect((await listDepartments(u.workspaceId)).map((d) => d.key)).toContain("marketing");
    expect(await queryOne("SELECT 1 FROM audit_logs WHERE workspace_id=$1 AND action='department.removed'", [u.workspaceId])).toBeNull();
  });

  it("an actual removal is reported and audited with the department's identity", async () => {
    const u = await workspaceWithEmptyMarketing("QA4 Removed");
    const id = await deptId(u.workspaceId, "marketing");
    const v = await propose(u, ["research"]);
    const applied = await approve(u, v, (await previewImpact(u.workspaceId, v.blueprint)).impactHash);
    expect(applied.report?.departmentsRemoved).toEqual(["marketing"]);
    const a = await queryOne<{ metadata: { id: string } }>("SELECT metadata FROM audit_logs WHERE workspace_id=$1 AND action='department.removed'", [u.workspaceId]);
    expect(a!.metadata.id).toBe(id);
    expect(await query("SELECT 1 FROM departments WHERE id=$1", [id])).toHaveLength(0);
  });
});

describe("the workforce lock never starves the application connection pool", () => {
  it("waiters hold no application connection: parallel edits in several workspaces finish within the pool timeout", async () => {
    const { createAgent } = await import("@/lib/agents/registry");
    const { defaultConfig } = await import("@/lib/agents/catalog");
    const users = await Promise.all([1, 2, 3, 4, 5, 6].map((i) => makeUser(`QA4 Pool ${i}`)));
    const started = Date.now();
    const made = await Promise.all(users.flatMap((u) => [0, 1, 2].map((i) => createAgent(u.workspaceId, u.userId, defaultConfig({
      nameAr: `مواز ${i}`, nameEn: `Pool ${i}`, office: { ...defaultConfig({ nameAr: "x", nameEn: "x" }).office, departmentKey: "research" },
    })))));
    expect(made).toHaveLength(18);
    expect(Date.now() - started).toBeLessThan(9_000); // the application pool's connection timeout is 10 s
  }, 30_000);

  it("a waiter queued behind a held lock uses no application connection", async () => {
    const { getPool } = await import("@/lib/db");
    const u = await makeUser("QA4 Idle Waiters");
    let release!: () => void;
    const holding = withWorkforceLock(u.workspaceId, () => new Promise<void>((r) => { release = r; }));
    await new Promise((r) => setTimeout(r, 50));
    const waiters = Array.from({ length: 10 }, () => withWorkforceLock(u.workspaceId, async () => 1));
    await new Promise((r) => setTimeout(r, 200));
    const pool = getPool();
    expect(pool.waitingCount).toBe(0);
    expect(await queryOne("SELECT 1 AS ok")).toEqual({ ok: 1 }); // the application pool is still usable
    release(); await holding;
    expect(await Promise.all(waiters)).toEqual(Array(10).fill(1));
  });
});
