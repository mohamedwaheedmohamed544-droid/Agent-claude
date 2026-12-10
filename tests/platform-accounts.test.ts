/**
 * Customer account states (Super Admin blueprint, Phase 1 step 8): suspension and cancellation stop all new work for
 * every workspace of the customer (tasks, AI calls, tools, schedules, resume/retry) and pause running tasks, without
 * deleting anything; trial and past-due change nothing; reactivation restores work. Real PostgreSQL, mock AI.
 */
import { describe, expect, it } from "vitest";
import { randomUUID } from "node:crypto";
import { query, queryOne } from "@/lib/db";
import { assertAccountActive, resetAccountStatusCache, setCustomerAccountStatus, workspaceAccount } from "@/lib/platform/accounts";
import { createTaskFromPlan, controlTask, runTask } from "@/lib/orchestrator/engine";
import { chat, webSearch, embed } from "@/lib/ai/llm";
import { executeTool } from "@/lib/tools/executor";
import { runDueSchedules } from "@/lib/schedules/store";
import { ensureSystemAgents } from "@/lib/agents/store";
import { syncToolRegistry } from "@/lib/tools/registry";
import { makeUser } from "./helpers";

const plan = () => ({ mode: "single" as const, title: "T", reply: null, steps: [{ key: "a", agent: "operations", title: "Step A", instruction: "do it", expected_output: "", depends_on: [], condition: null }] });
const newTask = (u: { workspaceId: string; userId: string }) => createTaskFromPlan({ workspaceId: u.workspaceId, userId: u.userId, conversationId: null, objective: "o", plan: plan() });
const set = (kind: "organization" | "workspace", id: string, status: "trial" | "active" | "past_due" | "suspended" | "cancelled", extra: { trialEndsAt?: Date } = {}) =>
  setCustomerAccountStatus({ kind, id, status, reason: "test", actorUserId: randomUUID(), ...extra });
const chatReq = (workspaceId: string) => ({ system: "s", messages: [{ role: "user" as const, content: "hi" }], ctx: { workspaceId, purpose: "chat" } });

async function orgWith2Workspaces() {
  const owner = await makeUser("Org owner");
  const org = (await queryOne<{ id: string }>("INSERT INTO organizations(name, created_by) VALUES ('Org', $1) RETURNING id", [owner.userId]))!.id;
  const other = await makeUser("Second ws");
  await query("UPDATE workspaces SET organization_id=$1 WHERE id = ANY($2::uuid[])", [org, [owner.workspaceId, other.workspaceId]]);
  return { org, a: owner, b: other };
}

describe("State resolution", () => {
  it("defaults to active; a workspace follows its organization, or its own state when it has none", async () => {
    const solo = await makeUser();
    expect((await workspaceAccount(solo.workspaceId)).status).toBe("active");
    const o = await orgWith2Workspaces();
    await set("organization", o.org, "past_due");
    expect((await workspaceAccount(o.a.workspaceId)).status).toBe("past_due");
    expect((await workspaceAccount(o.b.workspaceId)).status).toBe("past_due");
    await set("workspace", solo.workspaceId, "suspended");
    expect((await workspaceAccount(solo.workspaceId)).status).toBe("suspended");
  });

  it("validates: trial needs an end date; unknown customers and organization workspaces as standalone are refused", async () => {
    const o = await orgWith2Workspaces();
    await expect(set("organization", o.org, "trial")).rejects.toMatchObject({ status: 400 });
    await expect(set("organization", randomUUID(), "active")).rejects.toMatchObject({ status: 404 });
    await expect(set("workspace", o.a.workspaceId, "suspended")).rejects.toMatchObject({ status: 404 });
    const t = await set("organization", o.org, "trial", { trialEndsAt: new Date(Date.now() + 7 * 86400_000) });
    expect(t.status).toBe("trial");
    expect((await workspaceAccount(o.a.workspaceId)).trialEndsAt).not.toBeNull();
  });
});

describe("Suspension", () => {
  it("pauses running work across all the customer's workspaces and records the change", async () => {
    await ensureSystemAgents(true);
    const o = await orgWith2Workspaces();
    const t1 = await newTask(o.a);
    const t2 = await newTask(o.b);
    const r = await set("organization", o.org, "suspended");
    expect(r.pausedTasks).toBe(2);
    expect(await runTask(t1)).toBe("paused");
    expect(await runTask(t2)).toBe("paused");
    const entry = await queryOne<{ metadata: { from: string; to: string; pausedTasks: number } }>(
      "SELECT metadata FROM platform_audit_log WHERE action='platform.account.status_changed' AND target_id=$1 ORDER BY id DESC LIMIT 1", [o.org]);
    expect(entry!.metadata).toMatchObject({ from: "active", to: "suspended", pausedTasks: 2 });
    expect(await query("SELECT 1 FROM audit_logs WHERE action='account.status_changed' AND workspace_id = ANY($1::uuid[])", [[o.a.workspaceId, o.b.workspaceId]])).toHaveLength(2);
  });

  it("blocks new tasks, AI calls, tools, resume and retry; nothing is deleted", async () => {
    await ensureSystemAgents(true);
    await syncToolRegistry();
    const u = await makeUser();
    const before = await newTask(u);
    await set("workspace", u.workspaceId, "cancelled");
    await expect(assertAccountActive(u.workspaceId)).rejects.toMatchObject({ status: 403, code: "account_suspended" });
    await expect(newTask(u)).rejects.toMatchObject({ code: "account_suspended" });
    await expect(chat(chatReq(u.workspaceId))).rejects.toMatchObject({ code: "account_suspended" });
    // webSearch() and embed() bypass callModel() entirely (they call Anthropic/Voyage directly), so each needs its
    // own assertAccountActive check; a suspended/cancelled account must block them exactly like chat().
    await expect(webSearch("q", { workspaceId: u.workspaceId, purpose: "web_search" })).rejects.toMatchObject({ code: "account_suspended" });
    await expect(embed(["t"], { workspaceId: u.workspaceId, purpose: "embed" })).rejects.toMatchObject({ code: "account_suspended" });
    await expect(executeTool("list_files", {}, { workspaceId: u.workspaceId, userId: u.userId, agentSlug: "operations" } as never, ["list_files"]))
      .rejects.toMatchObject({ code: "account_suspended" });
    expect(await runTask(before)).toBe("paused");
    await expect(controlTask(u.workspaceId, before, "resume", u.userId)).rejects.toMatchObject({ code: "account_suspended" });
    expect(await queryOne("SELECT 1 FROM tasks WHERE id=$1", [before])).not.toBeNull(); // data kept
    expect(await controlTask(u.workspaceId, before, "cancel", u.userId)).toBeTruthy(); // stopping work is allowed
  });

  it("schedules of a suspended account are skipped and keep their timing", async () => {
    const u = await makeUser();
    const s = (await queryOne<{ id: string }>(
      `INSERT INTO scheduled_tasks(workspace_id, created_by, title, prompt, frequency, time_of_day, timezone, next_run_at, enabled)
       VALUES ($1,$2,'S','Summarize the week','daily','09:00','UTC', now() - interval '1 minute', true) RETURNING id`, [u.workspaceId, u.userId]))!.id;
    await set("workspace", u.workspaceId, "suspended");
    await runDueSchedules(5, u.workspaceId);
    const row = await queryOne<{ last_error: string; last_task_id: string | null; enabled: boolean; next_run_at: Date }>(
      "SELECT last_error, last_task_id, enabled, next_run_at FROM scheduled_tasks WHERE id=$1", [s]);
    expect(row).toMatchObject({ last_error: "Skipped: this account is suspended.", last_task_id: null, enabled: true });
    expect(row!.next_run_at.getTime()).toBeGreaterThan(Date.now());
  });

  it("trial and past-due change nothing; reactivation restores work", async () => {
    await ensureSystemAgents(true);
    const u = await makeUser();
    await set("workspace", u.workspaceId, "past_due");
    await newTask(u);
    await set("workspace", u.workspaceId, "trial", { trialEndsAt: new Date(Date.now() + 86400_000) });
    await newTask(u);
    await set("workspace", u.workspaceId, "suspended");
    await expect(newTask(u)).rejects.toMatchObject({ code: "account_suspended" });
    await set("workspace", u.workspaceId, "active");
    resetAccountStatusCache();
    expect(await newTask(u)).toMatch(/^[0-9a-f-]{36}$/);
  });
});

describe("External entry points", () => {
  it("a workflow webhook for a suspended account is refused, records the reason and creates no task", async () => {
    const { createWorkflow, setWorkflowStatus } = await import("@/lib/workflows/store");
    const { createTrigger, fireTrigger } = await import("@/lib/workflows/triggers");
    await ensureSystemAgents(true);
    const u = await makeUser("Hook owner");
    const definition = { inputs: [{ key: "company", label: "Company", required: true }], steps: [{ key: "r", agent: "research", title: "Research {{input.company}}", instruction: "Research {{input.company}}" }] };
    const { workflow } = await createWorkflow({ workspaceId: u.workspaceId, userId: u.userId, role: "owner", body: { name: "Lead intake", definition } });
    await setWorkflowStatus({ workspaceId: u.workspaceId, userId: u.userId, role: "owner", id: workflow.id, status: "published" });
    const { trigger, secret } = await createTrigger({ workspaceId: u.workspaceId, userId: u.userId, role: "owner", workflowId: workflow.id, name: "CRM", origin: "https://app.example" });
    await set("workspace", u.workspaceId, "suspended");
    await expect(fireTrigger({ triggerId: trigger.id, secret, body: { company: "ACME" } })).rejects.toMatchObject({ status: 403, code: "account_suspended" });
    expect((await queryOne<{ last_error: string }>("SELECT last_error FROM workflow_triggers WHERE id=$1", [trigger.id]))!.last_error).toMatch(/suspended/);
    expect(await query("SELECT 1 FROM tasks WHERE workspace_id=$1", [u.workspaceId])).toHaveLength(0);
    await set("workspace", u.workspaceId, "active");
    expect((await fireTrigger({ triggerId: trigger.id, secret, body: { company: "ACME" } })).taskId).toBeTruthy();
  });

  it("an account-state read error is not treated as active (fails closed)", async () => {
    const u = await makeUser();
    resetAccountStatusCache();
    const db = await import("@/lib/db");
    const { vi } = await import("vitest");
    const spy = vi.spyOn(db, "queryOne").mockRejectedValueOnce(new Error("connection terminated"));
    try {
      await expect(assertAccountActive(u.workspaceId)).rejects.toThrow(/connection terminated/);
      expect(spy).toHaveBeenCalled();
    } finally { spy.mockRestore(); }
  });
});
