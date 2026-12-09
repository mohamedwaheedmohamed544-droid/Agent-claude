/**
 * Task-level lease fencing (real PostgreSQL). The runner keeps its lease through consolidation and finalization, and a
 * runner that lost (or cannot confirm) its lease never writes task state, a final message, an audit record or an
 * office event.
 */
import { beforeAll, describe, expect, it, vi } from "vitest";
import { query, queryOne } from "@/lib/db";
import { ensureSystemAgents } from "@/lib/agents/store";
import { syncToolRegistry } from "@/lib/tools/registry";
import { AppError } from "@/lib/errors";
import { makeUser } from "./helpers";

vi.stubEnv("NEXUS_LEASE_HEARTBEAT_MS", "100");

/** Consolidation calls wait on these, in call order, so a test controls how long "the LLM" takes. */
const consolidations: Array<{ resolve: (text: string) => void; reject: (e: unknown) => void }> = [];
const failHeartbeat = { on: false };

vi.mock("@/lib/agents/runner", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/agents/runner")>();
  return {
    ...actual,
    runAgentStep: async (_agent: unknown, s: { title: string }) => ({
      output: `output of ${s.title}`, meta: { sources: [], artifacts: [], toolCalls: [], classification: "internal" },
    }),
  };
});
vi.mock("@/lib/ai/llm", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/ai/llm")>();
  return {
    ...actual,
    chat: (req: Parameters<typeof actual.chat>[0]) => req.ctx.purpose !== "consolidation" ? actual.chat(req) : new Promise((resolve, reject) => {
      consolidations.push({
        resolve: (text) => resolve({
          content: text, usage: { promptTokens: 0, completionTokens: 0, costUsd: 0, priceSar: 0, pricingStatus: "free" },
        } as Awaited<ReturnType<typeof actual.chat>>),
        reject,
      });
    }),
  };
});
// Simulates a database error on lease renewal only (the heartbeat statement), leaving every other query working.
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

async function makeTask() {
  const u = await makeUser();
  const conv = await queryOne<{ id: string }>("INSERT INTO conversations(workspace_id, user_id, title) VALUES ($1,$2,'c') RETURNING id", [u.workspaceId, u.userId]);
  const step = (key: string) => ({ key, agent: "operations", title: `Step ${key}`, instruction: "do it", expected_output: "", depends_on: [], condition: null });
  const taskId = await createTaskFromPlan({
    workspaceId: u.workspaceId, userId: u.userId, conversationId: conv!.id, objective: "fencing test",
    plan: { mode: "multi", title: "Fencing", reply: null, steps: [step("a"), step("b")] }, // two steps → consolidation calls the LLM
  });
  return { taskId, workspaceId: u.workspaceId };
}
const waitFor = async (cond: () => boolean | Promise<boolean>, ms = 8000) => {
  const end = Date.now() + ms;
  while (!(await cond())) { if (Date.now() > end) throw new Error("timeout"); await new Promise((r) => setTimeout(r, 20)); }
};
const lockedUntil = async (id: string) => new Date((await queryOne<{ t: string }>("SELECT locked_until::text AS t FROM tasks WHERE id=$1", [id]))!.t).getTime();
const finalState = async (taskId: string) => ({
  task: (await queryOne<{ status: string; result: string | null }>("SELECT status, result FROM tasks WHERE id=$1", [taskId]))!,
  results: await query<{ content: string }>("SELECT content FROM messages WHERE task_id=$1 AND metadata->>'kind'='task_result'", [taskId]),
  failures: (await query("SELECT 1 FROM messages WHERE task_id=$1 AND metadata->>'kind'='task_failed'", [taskId])).length,
  completedAudits: (await query("SELECT 1 FROM audit_logs WHERE target_id=$1 AND action='task.completed'", [taskId])).length,
  completedEvents: (await query("SELECT 1 FROM agent_activity_events WHERE task_id=$1 AND event_type='task_completed'", [taskId])).length,
});
/** Another runner takes over: the first runner's lease expires and is reassigned. */
const expireLease = (taskId: string) => query("UPDATE tasks SET lock_owner='frozen-runner', locked_until=now() - interval '1 second' WHERE id=$1", [taskId]);

describe("Task lease fencing", () => {
  it("keeps the lease during a long consolidation; a second runner cannot finalize meanwhile", async () => {
    const { taskId } = await makeTask();
    consolidations.length = 0;
    const run = runTask(taskId);
    await waitFor(() => consolidations.length === 1);
    const before = await lockedUntil(taskId);
    await new Promise((r) => setTimeout(r, 450));
    expect(await lockedUntil(taskId)).toBeGreaterThan(before); // renewed while the consolidation call is in flight
    expect(await runTask(taskId)).toBe("locked");
    consolidations[0].resolve("final deliverable");
    expect(await run).toBe("completed");
    const s = await finalState(taskId);
    expect(s.task).toMatchObject({ status: "completed", result: "final deliverable" });
    expect(s.results).toHaveLength(1);
    expect(s.completedAudits).toBe(1);
    expect(s.completedEvents).toBe(1);
  });

  it("a stale runner cannot overwrite a newer runner's completion or add a second final message", async () => {
    const { taskId } = await makeTask();
    consolidations.length = 0;
    const stale = runTask(taskId);
    await waitFor(() => consolidations.length === 1);
    await expireLease(taskId);
    const newer = runTask(taskId);
    await waitFor(() => consolidations.length === 2);
    consolidations[1].resolve("result from the newer runner");
    expect(await newer).toBe("completed");
    consolidations[0].resolve("late result from the stale runner");
    expect(await stale).toBe("locked");
    const s = await finalState(taskId);
    expect(s.task).toMatchObject({ status: "completed", result: "result from the newer runner" });
    expect(s.results.map((m) => m.content)).toEqual(["result from the newer runner"]);
    expect(s.completedAudits).toBe(1);
    expect(s.completedEvents).toBe(1);
  });

  it("a stale runner cannot mark the task failed after another runner completed it", async () => {
    const { taskId } = await makeTask();
    consolidations.length = 0;
    const stale = runTask(taskId);
    await waitFor(() => consolidations.length === 1);
    await expireLease(taskId);
    const newer = runTask(taskId);
    await waitFor(() => consolidations.length === 2);
    consolidations[1].resolve("done");
    expect(await newer).toBe("completed");
    // The stale runner's consolidation now fails with a non-recoverable error, which normally fails the task.
    consolidations[0].reject(new AppError(400, "bad_request", "provider rejected the request"));
    expect(await stale).toBe("locked");
    const s = await finalState(taskId);
    expect(s.task.status).toBe("completed");
    expect(s.failures).toBe(0);
    expect(await query("SELECT 1 FROM audit_logs WHERE target_id=$1 AND action='task.failed'", [taskId])).toHaveLength(0);
  });

  it("a heartbeat database error prevents finalization; a later runner completes the task once", async () => {
    const { taskId } = await makeTask();
    consolidations.length = 0;
    const run = runTask(taskId);
    await waitFor(() => consolidations.length === 1);
    failHeartbeat.on = true;
    try {
      consolidations[0].resolve("result that must not be saved yet");
      expect(await run).toBe("yielded"); // ownership could not be confirmed: stop without writing
    } finally {
      failHeartbeat.on = false;
    }
    let s = await finalState(taskId);
    expect(s.task.status).toBe("running");
    expect(s.results).toHaveLength(0);
    expect(s.completedAudits).toBe(0);
    const retry = runTask(taskId);
    await waitFor(() => consolidations.length === 2);
    consolidations[1].resolve("final deliverable");
    expect(await retry).toBe("completed");
    s = await finalState(taskId);
    expect(s.results.map((m) => m.content)).toEqual(["final deliverable"]);
    expect(s.completedAudits).toBe(1);
  });

  it("pause and cancellation still finalize normally under the fence", async () => {
    const p = await makeTask();
    await query("UPDATE tasks SET pause_requested=true WHERE id=$1", [p.taskId]);
    expect(await runTask(p.taskId)).toBe("paused");
    expect((await queryOne<{ status: string }>("SELECT status FROM tasks WHERE id=$1", [p.taskId]))!.status).toBe("paused");

    const c = await makeTask();
    await query("UPDATE tasks SET cancel_requested=true WHERE id=$1", [c.taskId]);
    expect(await runTask(c.taskId)).toBe("cancelled");
    expect((await queryOne<{ status: string }>("SELECT status FROM tasks WHERE id=$1", [c.taskId]))!.status).toBe("cancelled");
    expect(await query("SELECT 1 FROM messages WHERE task_id=$1 AND metadata->>'kind'='task_cancelled'", [c.taskId])).toHaveLength(1);
    expect(await query("SELECT 1 FROM task_steps WHERE task_id=$1 AND status<>'cancelled'", [c.taskId])).toHaveLength(0);
    expect(await runTask(c.taskId)).toBe("locked"); // terminal: no runner can claim it again
  });
});
