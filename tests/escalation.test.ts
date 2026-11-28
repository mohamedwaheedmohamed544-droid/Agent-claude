import { describe, it, expect } from "vitest";
import { query } from "@/lib/db";
import { handleChatMessage } from "@/lib/orchestrator/chat";
import { runTask } from "@/lib/orchestrator/engine";
import { decideApproval, listApprovals } from "@/lib/approvals";
import { updateAgent } from "@/lib/agents/registry";
import { makeUser, taskState } from "./helpers";

describe("escalation to a person (ask_human)", () => {
  it("the agent pauses with a question, the person answers, and the agent continues with the answer", async () => {
    const u = await makeUser("Esc Owner");
    // Even a read-only agent may ask: asking never needs a higher ceiling.
    await updateAgent(u.workspaceId, u.userId, "research", { permissions: { maxRiskLevel: 1, alwaysApproveModify: true, restrictedCategories: ["operations"], memoryAccess: "own" } });
    const r = await handleChatMessage({ workspaceId: u.workspaceId, userId: u.userId, locale: "en", text: "[ask] research the coffee market" });
    expect(await runTask(r.taskId!)).toBe("waiting_approval");
    const [a] = await listApprovals(u.workspaceId, "pending", r.taskId!);
    expect(a.toolName).toBe("ask_human");
    expect(a.summary).toBe("Question: Which region should the research focus on?");
    expect(a.agentSlug).toBe("research");

    await decideApproval({ workspaceId: u.workspaceId, approvalId: a.id, userId: u.userId, role: "owner", decision: "approve", paramsHash: a.paramsHash, note: "Focus on Riyadh only" });
    expect(await runTask(r.taskId!)).toBe("completed");
    const s = await taskState(r.taskId!);
    expect(s.steps[0].output).toContain("Focus on Riyadh only");
    const audit = (await query<{ action: string }>("SELECT action FROM audit_logs WHERE workspace_id=$1", [u.workspaceId])).map((x) => x.action);
    expect(audit).toEqual(expect.arrayContaining(["approval.requested", "approval.approved"]));
  });

  it("if the person declines, the agent continues on stated assumptions instead of asking again", async () => {
    const u = await makeUser("Esc Decline");
    const r = await handleChatMessage({ workspaceId: u.workspaceId, userId: u.userId, locale: "en", text: "[ask] research the tea market" });
    await runTask(r.taskId!);
    const [a] = await listApprovals(u.workspaceId, "pending", r.taskId!);
    await decideApproval({ workspaceId: u.workspaceId, approvalId: a.id, userId: u.userId, role: "owner", decision: "reject", paramsHash: a.paramsHash });
    expect(await runTask(r.taskId!)).toBe("completed");
    expect((await taskState(r.taskId!)).steps[0].output).toContain("declined to answer");
    expect(await listApprovals(u.workspaceId, "pending", r.taskId!)).toEqual([]);
  });
});
