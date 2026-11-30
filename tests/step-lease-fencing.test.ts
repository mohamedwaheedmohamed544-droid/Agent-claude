/**
 * Stale-runner fencing for task state written by a newer runner (waiting_approval, paused) and for step-level side
 * effects, plus heartbeat failure and recovery. Real PostgreSQL. Agent calls are held open so a test can let a second
 * runner take over while the first is still mid-step.
 */
import { beforeAll, describe, expect, it, vi } from "vitest";
import { query, queryOne } from "@/lib/db";
import { ensureSystemAgents } from "@/lib/agents/store";
import { syncToolRegistry } from "@/lib/tools/registry";
import { AppError } from "@/lib/errors";
import { ApprovalRequiredError } from "@/lib/tools/executor";
import { makeUser } from "./helpers";

vi.stubEnv("NEXUS_LEASE_HEARTBEAT_MS", "100");

type Result = { output: string; meta: { sources: never[]; artifacts: never[]; toolCalls: never[]; classification: string } };
const agentCalls: Array<{ resolve: (output: string) => void; reject: (e: unknown) => void }> = [];
const failHeartbeat = { on: false };

vi.mock("@/lib/agents/runner", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/agents/runner")>();
  return {
    ...actual,
    runAgentStep: () => new Promise<Result>((resolve, reject) => {
      agentCalls.push({ resolve: (output) => resolve({ output, meta: { sources: [], artifacts: [], toolCalls: [], classification: "internal" } }), reject });
    }),
  };
});
vi.mock("@/lib/db", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/db")>();
  return {
    ...actual,
    queryOne: (...args: Parameters<typeof actual.queryOne>) =>
      failHeartbeat.on && String(args[0]).includes("UPDATE tasks SET locked_until=now()")
        ? Promise.reject(new Error("connection terminated unexpectedly"))
        : actual.queryOne(...args),
  };
});

const { createTaskFromPlan, runTask } = await import("@/lib/orchestrator/engine");

beforeAll(async () => {
  await ensureSystemAgents(true);
  await syncToolRegistry();
});

/** One-step task (its result needs no consolidation call). */
async function makeTask() {
  const u = await makeUser();
  const conv = await queryOne<{ id: string }>("INSERT INTO conversations(workspace_id, user_id, title) VALUES ($1,$2,'c') RETURNING id", [u.workspaceId, u.userId]);
  const taskId = await createTaskFromPlan({
    workspaceId: u.workspaceId, userId: u.userId, conversationId: conv!.id, objective: "step fencing",
    plan: { mode: "single", title: "Step fencing", reply: null, steps: [{ key: "a", agent: "operations", title: "Step A", instruction: "do it", expected_output: "", depends_on: [], condition: null }] },
  });
  const step = (await queryOne<{ id: string }>("SELECT id FROM task_steps WHERE task_id=$1", [taskId]))!.id;
  return { taskId, step };
}
const waitFor = async (cond: () => boolean | Promise<boolean>, ms = 8000) => {
  const end = Date.now() + ms;
  while (!(await cond())) { if (Date.now() > end) throw new Error("timeout"); await new Promise((r) => setTimeout(r, 20)); }
};
const expireLease = (taskId: string) => query("UPDATE tasks SET lock_owner='frozen-runner', locked_until=now() - interval '1 second' WHERE id=$1", [taskId]);
const count = async (sql: string, params: unknown[]) => (await query(sql, params)).length;
const effects = async (taskId: string, step: string) => ({
  task: (await queryOne<{ status: string; result: string | null }>("SELECT status, result FROM tasks WHERE id=$1", [taskId]))!,
  step: (await queryOne<{ status: string; output: string | null }>("SELECT status, output FROM task_steps WHERE id=$1", [step]))!,
  stepCompletedAudits: await count("SELECT 1 FROM audit_logs WHERE target_id=$1 AND action='step.completed'", [step]),
  stepFailedAudits: await count("SELECT 1 FROM audit_logs WHERE target_id=$1 AND action='step.failed'", [step]),
  taskCompletedAudits: await count("SELECT 1 FROM audit_logs WHERE target_id=$1 AND action='task.completed'", [taskId]),
  event: async (type: string) => count("SELECT 1 FROM agent_activity_events WHERE task_id=$1 AND event_type=$2", [taskId, type]),
  results: await query<{ content: string }>("SELECT content FROM messages WHERE task_id=$1 AND metadata->>'kind'='task_result'", [taskId]),
  resultHandoffs: await count("SELECT 1 FROM agent_messages WHERE step_id=$1 AND kind='result'", [step]),
});

/** Runner A is mid-step; its lease expires and runner B takes over and starts the same step again. */
async function staleAndNewer() {
  const t = await makeTask();
  agentCalls.length = 0;
  const stale = runTask(t.taskId);
  await waitFor(() => agentCalls.length === 1);
  await expireLease(t.taskId);
  const newer = runTask(t.taskId);
  await waitFor(() => agentCalls.length === 2);
  return { ...t, stale, newer, staleCall: agentCalls[0], newerCall: agentCalls[1] };
}

describe("A stale runner cannot overwrite task state set by a newer runner", () => {
  it("waiting_approval set by the newer runner survives the stale runner's late result", async () => {
    const r = await staleAndNewer();
    r.newerCall.reject(new ApprovalRequiredError("00000000-0000-0000-0000-000000000abc", "send_email"));
    expect(await r.newer).toBe("waiting_approval");
    r.staleCall.resolve("late output from the stale runner");
    expect(await r.stale).toBe("locked");
    const e = await effects(r.taskId, r.step);
    expect(e.task.status).toBe("waiting_approval");
    expect(e.step).toMatchObject({ status: "waiting_approval", output: null });
    expect(e.stepCompletedAudits).toBe(0);
    expect(await e.event("step_completed")).toBe(0);
    expect(await e.event("waiting_approval")).toBe(1);
    expect(e.resultHandoffs).toBe(0);
    expect(e.results).toHaveLength(0);
  });

  it("paused set by the newer runner survives the stale runner's late result", async () => {
    const t = await makeTask();
    agentCalls.length = 0;
    const stale = runTask(t.taskId);
    await waitFor(() => agentCalls.length === 1);
    await expireLease(t.taskId);
    await query("UPDATE tasks SET pause_requested=true WHERE id=$1", [t.taskId]);
    expect(await runTask(t.taskId)).toBe("paused");
    agentCalls[0].resolve("late output from the stale runner");
    expect(await stale).toBe("locked");
    const e = await effects(t.taskId, t.step);
    expect(e.task.status).toBe("paused");
    expect(e.step.output).toBeNull();
    expect(e.stepCompletedAudits).toBe(0);
    expect(e.taskCompletedAudits).toBe(0);
    expect(await e.event("step_completed")).toBe(0);
    expect(await e.event("task_completed")).toBe(0);
    expect(e.results).toHaveLength(0);
  });
});

describe("Step-level side effects only follow a write that took effect", () => {
  it("a stale step completion is neither saved nor announced", async () => {
    const r = await staleAndNewer();
    r.newerCall.resolve("output from the newer runner");
    expect(await r.newer).toBe("completed");
    r.staleCall.resolve("late output from the stale runner");
    expect(await r.stale).toBe("locked");
    const e = await effects(r.taskId, r.step);
    expect(e.step.output).toBe("output from the newer runner");
    expect(e.stepCompletedAudits).toBe(1);
    expect(await e.event("step_completed")).toBe(1);
    expect(e.resultHandoffs).toBe(1);
    expect(e.results.map((m) => m.content)).toEqual(["output from the newer runner"]);
  });

  it("a stale approval request emits no waiting-approval event", async () => {
    const r = await staleAndNewer();
    r.newerCall.resolve("done");
    expect(await r.newer).toBe("completed");
    r.staleCall.reject(new ApprovalRequiredError("00000000-0000-0000-0000-000000000def", "send_email"));
    expect(await r.stale).toBe("locked");
    const e = await effects(r.taskId, r.step);
    expect(e.step.status).toBe("completed");
    expect(await e.event("waiting_approval")).toBe(0);
  });

  it("a stale failure records no step failure, audit or event", async () => {
    const r = await staleAndNewer();
    r.newerCall.resolve("done");
    expect(await r.newer).toBe("completed");
    r.staleCall.reject(new AppError(400, "bad_request", "provider rejected the request"));
    expect(await r.stale).toBe("locked");
    const e = await effects(r.taskId, r.step);
    expect(e.step.status).toBe("completed");
    expect(e.stepFailedAudits).toBe(0);
    expect(await e.event("step_failed")).toBe(0);
    expect(e.task.status).toBe("completed");
  });
});

describe("Heartbeat failure and recovery", () => {
  it("keeps ownership through a transient renewal error, recovers, and finalizes exactly once", async () => {
    const t = await makeTask();
    agentCalls.length = 0;
    const run = runTask(t.taskId);
    await waitFor(() => agentCalls.length === 1);
    const lockedUntil = async () => new Date((await queryOne<{ t: string }>("SELECT locked_until::text AS t FROM tasks WHERE id=$1", [t.taskId]))!.t).getTime();

    failHeartbeat.on = true;
    let during: number;
    try {
      await new Promise((r) => setTimeout(r, 350)); // several renewals fail
      during = await lockedUntil();
      await new Promise((r) => setTimeout(r, 250));
      expect(await lockedUntil()).toBe(during); // not renewed while the database errors
      expect(await runTask(t.taskId)).toBe("locked"); // the lease is still valid: nobody else may take over
    } finally {
      failHeartbeat.on = false;
    }
    await waitFor(async () => (await lockedUntil()) > during); // renewal recovered
    agentCalls[0].resolve("final output");
    expect(await run).toBe("completed");
    const e = await effects(t.taskId, t.step);
    expect(e.task).toMatchObject({ status: "completed", result: "final output" });
    expect(e.results.map((m) => m.content)).toEqual(["final output"]);
    expect(e.taskCompletedAudits).toBe(1);
    expect(await e.event("task_completed")).toBe(1);
  });

  it("does not finalize while ownership is unconfirmed; a later runner finalizes once", async () => {
    const t = await makeTask();
    agentCalls.length = 0;
    const run = runTask(t.taskId);
    await waitFor(() => agentCalls.length === 1);
    failHeartbeat.on = true;
    try {
      agentCalls[0].resolve("output");
      expect(await run).toBe("yielded"); // step saved (step-level fence held), but no task finalization
    } finally {
      failHeartbeat.on = false;
    }
    let e = await effects(t.taskId, t.step);
    expect(e.step.status).toBe("completed");
    expect(e.task.status).toBe("running");
    expect(e.results).toHaveLength(0);
    expect(e.taskCompletedAudits).toBe(0);
    expect(await runTask(t.taskId)).toBe("completed");
    e = await effects(t.taskId, t.step);
    expect(e.results.map((m) => m.content)).toEqual(["output"]);
    expect(e.taskCompletedAudits).toBe(1);
    expect(await e.event("task_completed")).toBe(1);
  });
});
