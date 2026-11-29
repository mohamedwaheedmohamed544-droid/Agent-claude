/**
 * Learning stage 1 (Product Master V1.1 §8): feedback on results and steps, corrections that become agent lessons only
 * after approval (inheriting the step's classification), agent quality and insights, and owner-only central-learning
 * consent that is recorded with history and transmits nothing.
 */
import { describe, expect, it } from "vitest";
import { query, queryOne } from "@/lib/db";
import { agentQuality, consentState, learningInsights, setConsent, submitFeedback } from "@/lib/learning";
import { searchMemory } from "@/lib/memory/store";
import { addMember, makeUser } from "./helpers";

async function finishedTask(workspaceId: string, userId: string, status = "completed") {
  const t = await queryOne<{ id: string }>("INSERT INTO tasks(workspace_id, created_by, title, objective, status, mode) VALUES ($1,$2,'Quarterly report','Write it',$3,'multi') RETURNING id", [workspaceId, userId, status]);
  const s = await queryOne<{ id: string }>(
    `INSERT INTO task_steps(task_id, workspace_id, step_key, position, agent_slug, title, input, status, output, output_meta)
     VALUES ($1,$2,'s1',0,'writer','Draft the report','x','completed','draft', '{"classification":"confidential"}') RETURNING id`, [t!.id, workspaceId]);
  return { taskId: t!.id, stepId: s!.id };
}

describe("Feedback and lessons", () => {
  it("turns a correction into a proposed lesson for that agent, inert until approved", async () => {
    const u = await makeUser();
    const { taskId, stepId } = await finishedTask(u.workspaceId, u.userId);
    const r = await submitFeedback(u.workspaceId, u.userId, "member", { taskId, stepId, rating: -1, correction: "Always state figures in SAR, not USD." });
    expect(r.lesson).toMatchObject({ status: "proposed" });
    const m = await queryOne<{ scope: string; agent_slug: string; status: string; classification: string; content: string }>(
      "SELECT scope, agent_slug, status, classification, content FROM memory_items WHERE id=$1", [r.lesson!.id]);
    expect(m).toMatchObject({ scope: "agent", agent_slug: "writer", status: "proposed", classification: "confidential" });
    expect(m!.content).toContain("SAR");
    // Proposed lessons are never retrieved by the agent.
    const seen = await searchMemory(u.workspaceId, u.userId, "figures SAR", { agentSlug: "writer", includeOwnAgent: true, clearance: "confidential" });
    expect(seen.find((x) => x.id === r.lesson!.id)).toBeUndefined();
    // Approving it (the existing Memory flow) makes it available to that agent within its clearance.
    await query("UPDATE memory_items SET status='active' WHERE id=$1", [r.lesson!.id]);
    const after = await searchMemory(u.workspaceId, u.userId, "figures SAR", { agentSlug: "writer", includeOwnAgent: true, clearance: "confidential" });
    expect(after.some((x) => x.id === r.lesson!.id)).toBe(true);
    const lowClearance = await searchMemory(u.workspaceId, u.userId, "figures SAR", { agentSlug: "writer", includeOwnAgent: true, clearance: "internal" });
    expect(lowClearance.some((x) => x.id === r.lesson!.id)).toBe(false);
  });

  it("updates one person's feedback instead of duplicating it, and only admins can apply a lesson immediately", async () => {
    const u = await makeUser();
    const member = await makeUser("Member");
    await addMember(u.workspaceId, member.userId, "member");
    const { taskId, stepId } = await finishedTask(u.workspaceId, u.userId);
    await submitFeedback(u.workspaceId, member.userId, "member", { taskId, stepId, rating: -1, correction: "Use the 2026 template." });
    await submitFeedback(u.workspaceId, member.userId, "member", { taskId, stepId, rating: 1, correction: "Use the 2026 template." });
    const rows = await query<{ rating: number }>("SELECT rating FROM output_feedback WHERE task_id=$1 AND created_by=$2", [taskId, member.userId]);
    expect(rows).toEqual([{ rating: 1 }]);
    expect((await query("SELECT 1 FROM memory_items WHERE workspace_id=$1 AND scope='agent'", [u.workspaceId])).length).toBe(1);
    await expect(submitFeedback(u.workspaceId, member.userId, "member", { taskId, rating: 1, applyNow: true })).rejects.toMatchObject({ status: 403 });
    const r = await submitFeedback(u.workspaceId, u.userId, "owner", { taskId, stepId, rating: -1, correction: "Add an executive summary.", applyNow: true });
    expect(r.lesson).toMatchObject({ status: "active" });
  });

  it("refuses feedback on unfinished results and on other workspaces' tasks", async () => {
    const u = await makeUser();
    const other = await makeUser("Other");
    const running = await finishedTask(u.workspaceId, u.userId, "running");
    await expect(submitFeedback(u.workspaceId, u.userId, "owner", { taskId: running.taskId, rating: 1 })).rejects.toMatchObject({ status: 400 });
    const foreign = await finishedTask(other.workspaceId, other.userId);
    await expect(submitFeedback(u.workspaceId, u.userId, "owner", { taskId: foreign.taskId, rating: 1 })).rejects.toMatchObject({ status: 404 });
    await expect(submitFeedback(u.workspaceId, u.userId, "owner", { taskId: running.taskId, stepId: foreign.stepId, rating: 1 })).rejects.toMatchObject({ status: 404 });
  });
});

describe("Agent quality and insights", () => {
  it("reports success rate, ratings and corrections per agent, and flags recurring problems", async () => {
    const u = await makeUser();
    for (let i = 0; i < 3; i++) {
      const { taskId, stepId } = await finishedTask(u.workspaceId, u.userId);
      await submitFeedback(u.workspaceId, u.userId, "owner", { taskId, stepId, rating: -1, correction: i === 0 ? "Cite the source of every number." : null });
    }
    const t = await queryOne<{ id: string }>("INSERT INTO tasks(workspace_id, created_by, title, objective, status, mode) VALUES ($1,$2,'x','y','failed','single') RETURNING id", [u.workspaceId, u.userId]);
    for (let i = 0; i < 4; i++) {
      await query("INSERT INTO task_steps(task_id, workspace_id, step_key, position, agent_slug, title, input, status) VALUES ($1,$2,$3,$4,'research','r','x','failed')", [t!.id, u.workspaceId, `f${i}`, i]);
    }
    await query("INSERT INTO task_steps(task_id, workspace_id, step_key, position, agent_slug, title, input, status) VALUES ($1,$2,'ok',9,'research','r','x','completed')", [t!.id, u.workspaceId]);

    const q = await agentQuality(u.workspaceId);
    expect(q.find((a) => a.agent === "writer")).toMatchObject({ steps: 3, completed: 3, successRate: 1, ratings: 3, positive: 0, corrections: 1, lessonsPending: 1 });
    expect(q.find((a) => a.agent === "research")).toMatchObject({ completed: 1, failed: 4, successRate: 0.2 });
    const kinds = (await learningInsights(u.workspaceId)).map((i) => `${i.kind}:${i.subject}`);
    expect(kinds).toEqual(expect.arrayContaining(["negative_feedback:writer", "pending_lessons:writer", "low_success:research"]));
  });
});

describe("Central learning consent", () => {
  it("is off by default, owner-only, scoped, withdrawable, recorded with history, and transmits nothing", async () => {
    const u = await makeUser();
    expect(await consentState(u.workspaceId)).toMatchObject({ enabled: false, scopes: [], transmitting: false });
    await expect(setConsent(u.workspaceId, u.userId, "admin", true, ["quality_signals"])).rejects.toMatchObject({ status: 403 });
    await expect(setConsent(u.workspaceId, u.userId, "owner", true, [])).rejects.toMatchObject({ status: 400 });
    expect(await setConsent(u.workspaceId, u.userId, "owner", true, ["quality_signals"])).toMatchObject({ enabled: true, scopes: ["quality_signals"] });
    const off = await setConsent(u.workspaceId, u.userId, "owner", false, []);
    expect(off).toMatchObject({ enabled: false, scopes: [] });
    expect(off.history.map((h) => h.action)).toEqual(["withdrawn", "granted"]);
    expect((await query("SELECT action FROM audit_logs WHERE workspace_id=$1 AND action LIKE 'learning.consent_%' ORDER BY created_at", [u.workspaceId])).length).toBe(2);
  });
});
