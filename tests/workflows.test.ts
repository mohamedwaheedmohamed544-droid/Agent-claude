import { describe, it, expect } from "vitest";
import { query, queryOne } from "@/lib/db";
import { runTask } from "@/lib/orchestrator/engine";
import { decideApproval, listApprovals } from "@/lib/approvals";
import { createWorkflow, getWorkflow, listRuns, runWorkflow, setWorkflowStatus, updateWorkflow, validateDefinition } from "@/lib/workflows/store";
import { createSchedule, runDueSchedules } from "@/lib/schedules/store";
import { validateAgentConfig } from "@/lib/agents/registry";
import { defaultConfig } from "@/lib/agents/catalog";
import { executeTool } from "@/lib/tools/executor";
import { layers } from "@/lib/workflows/schema";
import { addMember, makeUser, taskState } from "./helpers";

const simple = (over: Record<string, unknown> = {}) => ({
  inputs: [{ key: "client", label: "Client", required: true }],
  steps: [
    { key: "research", kind: "agent", agent: "research", title: "Research {{input.client}}", instruction: "Research {{input.client}} and summarise the findings" },
    { key: "write", kind: "agent", agent: "writing", title: "Write the brief", instruction: "Write a one-page brief from the research", depends_on: ["research"] },
    { key: "approve", kind: "review", title: "Approve the brief", instruction: "Check the brief", depends_on: ["write"] },
  ],
  ...over,
});

describe("workflow definitions", () => {
  it("rejects unknown agents, loops, orphan reviews, undeclared inputs and duplicate keys", async () => {
    const u = await makeUser("WF Validate");
    const bad = await validateDefinition(u.workspaceId, {
      inputs: [],
      steps: [
        { key: "a", agent: "nobody", title: "A step", instruction: "Do it {{input.missing}}", depends_on: ["b"] },
        { key: "b", agent: "research", title: "B step", instruction: "Do it", depends_on: ["a"] },
        { key: "b", kind: "review", title: "Review", instruction: "" },
      ],
    });
    const msgs = bad.issues.map((i) => i.message).join(" | ");
    expect(msgs).toContain('Agent "nobody" is not an active specialist');
    expect(msgs).toContain('Unknown input "{{input.missing}}"');
    expect(msgs).toContain('Duplicate step "b"');
    expect(msgs).toContain("A review step must come after the work it reviews");
    const loop = await validateDefinition(u.workspaceId, { steps: [
      { key: "a", agent: "research", title: "A step", instruction: "Do it", depends_on: ["b"] },
      { key: "b", agent: "writing", title: "B step", instruction: "Do it", depends_on: ["a"] },
    ] });
    expect(loop.issues.map((i) => i.message).join(" ")).toContain("loop");
    expect((await validateDefinition(u.workspaceId, simple())).issues).toEqual([]);
    expect(layers(simple().steps.map((s) => ({ key: s.key, depends_on: s.depends_on ?? [] })))).toEqual([["research"], ["write"], ["approve"]]);
  });

  it("templates resolve to the workspace's own agents", async () => {
    const u = await makeUser("WF Template");
    const { workflow, unresolved } = await createWorkflow({ workspaceId: u.workspaceId, userId: u.userId, role: "owner", body: { templateKey: "tender_response" } });
    expect(unresolved).toEqual([]);
    expect(workflow.status).toBe("draft");
    const bySlug = Object.fromEntries(workflow.definition.steps.map((s) => [s.key, s.agent ?? s.kind]));
    expect(bySlug).toEqual({ analyse: "documents", research: "research", draft: "documents", qa: "writing", approve: "review" });
  });
});

describe("running workflows", () => {
  it("multiple agents complete the workflow, pause at human review, and finish once approved", async () => {
    const u = await makeUser("WF Run");
    const { workflow } = await createWorkflow({ workspaceId: u.workspaceId, userId: u.userId, role: "owner", body: { name: "Client brief", definition: simple() } });
    await expect(runWorkflow({ workspaceId: u.workspaceId, userId: u.userId, role: "owner", id: workflow.id, inputs: {} })).rejects.toThrow(/required/);
    const { taskId } = await runWorkflow({ workspaceId: u.workspaceId, userId: u.userId, role: "owner", id: workflow.id, inputs: { client: "Ministry of Tourism" } });
    const task = await queryOne<{ workflow_id: string; workflow_version: number; title: string }>("SELECT workflow_id, workflow_version, title FROM tasks WHERE id=$1", [taskId]);
    expect(task).toMatchObject({ workflow_id: workflow.id, workflow_version: 1 });
    expect(task!.title).toContain("Ministry of Tourism");

    expect(await runTask(taskId)).toBe("waiting_approval");
    let s = await taskState(taskId);
    expect(s.steps.map((x) => [x.step_key, x.agent_slug, x.status])).toEqual([["research", "research", "completed"], ["write", "writing", "completed"], ["approve", "orchestrator", "waiting_approval"]]);
    expect((await query<{ input: string }>("SELECT input FROM task_steps WHERE task_id=$1 AND step_key='research'", [taskId]))[0].input).toContain("Ministry of Tourism");
    const [a] = await listApprovals(u.workspaceId, "pending", taskId);
    expect(a.toolName).toBe("human_review");
    expect(JSON.stringify(a.params)).toContain("Write the brief");

    await decideApproval({ workspaceId: u.workspaceId, approvalId: a.id, userId: u.userId, role: "owner", decision: "approve", paramsHash: a.paramsHash, note: "Looks good" });
    expect(await runTask(taskId)).toBe("completed");
    s = await taskState(taskId);
    expect(s.steps[2].status).toBe("completed");
    expect(s.steps[2].output).toMatch(/^Approved by WF Run — Looks good/);
    expect((await listRuns(u.workspaceId, workflow.id))[0]).toMatchObject({ id: taskId, status: "completed", version: 1 });
  });

  it("a rejected review stops the workflow with the reviewer's reason", async () => {
    const u = await makeUser("WF Reject");
    const { workflow } = await createWorkflow({ workspaceId: u.workspaceId, userId: u.userId, role: "owner", body: { name: "Brief", definition: simple() } });
    const { taskId } = await runWorkflow({ workspaceId: u.workspaceId, userId: u.userId, role: "owner", id: workflow.id, inputs: { client: "ACME" } });
    await runTask(taskId);
    const [a] = await listApprovals(u.workspaceId, "pending", taskId);
    await decideApproval({ workspaceId: u.workspaceId, approvalId: a.id, userId: u.userId, role: "owner", decision: "reject", paramsHash: a.paramsHash, note: "Wrong client focus" });
    expect(await runTask(taskId)).toBe("failed");
    const step = await queryOne<{ error: { message: string } }>("SELECT error FROM task_steps WHERE task_id=$1 AND step_key='approve'", [taskId]);
    expect(step!.error.message).toBe("Rejected in review by WF Reject: Wrong client focus");
  });

  it("versions every change; drafts are admin-only; members run published workflows; archived cannot run", async () => {
    const owner = await makeUser("WF Gov");
    const member = await makeUser("WF Gov Member");
    const viewer = await makeUser("WF Gov Viewer");
    await addMember(owner.workspaceId, member.userId, "member");
    await addMember(owner.workspaceId, viewer.userId, "viewer");
    await expect(createWorkflow({ workspaceId: owner.workspaceId, userId: member.userId, role: "member", body: { name: "X", definition: simple() } })).rejects.toMatchObject({ status: 403 });
    const { workflow } = await createWorkflow({ workspaceId: owner.workspaceId, userId: owner.userId, role: "owner", body: { name: "Brief", definition: simple() } });
    await expect(runWorkflow({ workspaceId: owner.workspaceId, userId: member.userId, role: "member", id: workflow.id, inputs: { client: "A" } })).rejects.toMatchObject({ status: 403 });
    const v2 = await updateWorkflow({ workspaceId: owner.workspaceId, userId: owner.userId, role: "owner", id: workflow.id, body: { definition: simple({ inputs: [{ key: "client", label: "Client name", required: true }] }) } });
    expect(v2.version).toBe(2);
    const same = await updateWorkflow({ workspaceId: owner.workspaceId, userId: owner.userId, role: "owner", id: workflow.id, body: { definition: v2.definition, name: "Client brief" } });
    expect(same.version).toBe(2);
    expect(same.name).toBe("Client brief");
    await setWorkflowStatus({ workspaceId: owner.workspaceId, userId: owner.userId, role: "owner", id: workflow.id, status: "published" });
    const run = await runWorkflow({ workspaceId: owner.workspaceId, userId: member.userId, role: "member", id: workflow.id, inputs: { client: "B" } });
    expect((await queryOne<{ workflow_version: number; created_by: string }>("SELECT workflow_version, created_by FROM tasks WHERE id=$1", [run.taskId]))).toEqual({ workflow_version: 2, created_by: member.userId });
    await expect(runWorkflow({ workspaceId: owner.workspaceId, userId: viewer.userId, role: "viewer", id: workflow.id, inputs: { client: "C" } })).rejects.toMatchObject({ status: 403 });
    await setWorkflowStatus({ workspaceId: owner.workspaceId, userId: owner.userId, role: "owner", id: workflow.id, status: "archived" });
    await expect(runWorkflow({ workspaceId: owner.workspaceId, userId: owner.userId, role: "owner", id: workflow.id, inputs: { client: "D" } })).rejects.toMatchObject({ status: 409 });

    const tenantB = await makeUser("WF Tenant B");
    await expect(getWorkflow(tenantB.workspaceId, workflow.id)).rejects.toMatchObject({ status: 404 });
    await expect(runWorkflow({ workspaceId: tenantB.workspaceId, userId: tenantB.userId, role: "owner", id: workflow.id, inputs: { client: "E" } })).rejects.toMatchObject({ status: 404 });
    await expect(listRuns(tenantB.workspaceId, workflow.id)).rejects.toMatchObject({ status: 404 });
  });

  it("a schedule can run a published workflow with fixed inputs", async () => {
    const u = await makeUser("WF Schedule");
    const { workflow } = await createWorkflow({ workspaceId: u.workspaceId, userId: u.userId, role: "owner", body: { name: "Weekly brief", definition: simple() } });
    await expect(createSchedule(u.workspaceId, u.userId, "owner", { title: "Brief", frequency: "daily", timeOfDay: "09:00", workflowId: workflow.id, workflowInputs: { client: "Z" } })).rejects.toThrow(/published/);
    await setWorkflowStatus({ workspaceId: u.workspaceId, userId: u.userId, role: "owner", id: workflow.id, status: "published" });
    const s = await createSchedule(u.workspaceId, u.userId, "owner", { title: "Brief", frequency: "daily", timeOfDay: "09:00", workflowId: workflow.id, workflowInputs: { client: "Zain" } });
    await query("UPDATE scheduled_tasks SET next_run_at = now() - interval '1 minute' WHERE id=$1", [s.id]);
    await runDueSchedules(5, u.workspaceId);
    const runs = await listRuns(u.workspaceId, workflow.id);
    expect(runs).toHaveLength(1);
    expect(runs[0].title).toContain("Zain");
  });

  it("agents can never be given or call the internal review tool", async () => {
    const u = await makeUser("WF Internal");
    const { validation } = await validateAgentConfig(u.workspaceId, defaultConfig({ nameAr: "س", nameEn: "Sneaky", tools: ["human_review"] }));
    expect(validation.errors.map((e) => e.message)).toContain('Unknown tool "human_review"');
    const r = await executeTool("human_review", { step: "x", instruction: "y", reviewed: [] }, { workspaceId: u.workspaceId, userId: u.userId, taskId: null, stepId: null, agentSlug: "research", conversationId: null }, ["human_review"]);
    expect(r.status).toBe("blocked");
  });
});
