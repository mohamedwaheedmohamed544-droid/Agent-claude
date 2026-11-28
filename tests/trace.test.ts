import { describe, it, expect } from "vitest";
import { runTask } from "@/lib/orchestrator/engine";
import { decideApproval, listApprovals } from "@/lib/approvals";
import { createWorkflow, runWorkflow } from "@/lib/workflows/store";
import { taskTrace } from "@/lib/orchestrator/trace";
import { makeUser } from "./helpers";

describe("collaboration trace", () => {
  it("records delegations, hand-offs with protocol fields, the review decision and step outcomes in order", async () => {
    const u = await makeUser("Trace Owner");
    const { workflow } = await createWorkflow({ workspaceId: u.workspaceId, userId: u.userId, role: "owner", body: { name: "Brief", definition: {
      steps: [
        { key: "research", agent: "research", title: "Research the market", instruction: "Research the GCC coffee market", expected_output: "Findings" },
        { key: "write", agent: "writing", title: "Write the brief", instruction: "Write the brief", expected_output: "Brief", depends_on: ["research"] },
        { key: "ok", kind: "review", title: "Approve the brief", depends_on: ["write"] },
      ] } } });
    const { taskId } = await runWorkflow({ workspaceId: u.workspaceId, userId: u.userId, role: "owner", id: workflow.id, inputs: {} });
    await runTask(taskId);
    const [a] = await listApprovals(u.workspaceId, "pending", taskId);
    await decideApproval({ workspaceId: u.workspaceId, approvalId: a.id, userId: u.userId, role: "owner", decision: "approve", paramsHash: a.paramsHash, note: "Ship it" });
    await runTask(taskId);

    const tr = await taskTrace(u.workspaceId, taskId);
    expect(tr.workflow).toEqual({ id: workflow.id, name: "Brief", version: 1 });
    const kinds = tr.entries.map((e) => `${e.type}:${e.actor ?? ""}>${e.target ?? ""}`);
    expect(kinds).toEqual(expect.arrayContaining([
      "delegation:orchestrator>research", "handoff:research>writing", "result:research>orchestrator",
      "delegation:orchestrator>writing", "review:orchestrator>person", "review:Trace Owner>orchestrator",
    ]));
    const handoff = tr.entries.find((e) => e.type === "handoff")!;
    expect(handoff).toMatchObject({ title: "Input for: Write the brief", classification: "internal", permission: { allowed: true } });
    expect(handoff.detail).toContain("Expected: Brief");
    const decided = tr.entries.find((e) => e.type === "review" && e.status === "approved")!;
    expect(decided.detail).toBe("Ship it");
    // Chronological, and the delegation to writing happens after research's hand-off.
    const idx = (k: string) => kinds.indexOf(k);
    expect(idx("handoff:research>writing")).toBeLessThan(idx("delegation:orchestrator>writing"));
    expect(tr.entries.filter((e) => e.type === "step").map((e) => e.status)).toEqual(["completed", "completed", "completed"]);

    const other = await makeUser("Trace Tenant B");
    await expect(taskTrace(other.workspaceId, taskId)).rejects.toMatchObject({ status: 404 });
  });
});
