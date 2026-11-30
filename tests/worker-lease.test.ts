/**
 * Task runner leases: a runner keeps its lease while a long step runs, and a runner that lost its lease cannot
 * overwrite the result of the runner that took over.
 */
import { beforeAll, describe, expect, it, vi } from "vitest";
import { query, queryOne } from "@/lib/db";
import { ensureSystemAgents } from "@/lib/agents/store";
import { syncToolRegistry } from "@/lib/tools/registry";
import { makeUser, taskState } from "./helpers";

vi.stubEnv("NEXUS_LEASE_HEARTBEAT_MS", "100");

const agentCalls: Array<{ release: (out: string) => void; stepId: string }> = [];
vi.mock("@/lib/agents/runner", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/agents/runner")>();
  return {
    ...actual,
    runAgentStep: (_agent: unknown, s: { stepId: string }) => new Promise((resolve) => {
      agentCalls.push({ stepId: s.stepId, release: (output) => resolve({ output, meta: { sources: [], artifacts: [], toolCalls: [], classification: "internal" } }) });
    }),
  };
});

const { createTaskFromPlan, runTask } = await import("@/lib/orchestrator/engine");

beforeAll(async () => {
  await ensureSystemAgents(true);
  await syncToolRegistry();
});

async function makeTask() {
  const u = await makeUser();
  const taskId = await createTaskFromPlan({
    workspaceId: u.workspaceId, userId: u.userId, conversationId: null, objective: "lease test",
    plan: { mode: "single", title: "Lease", reply: null, steps: [{ key: "a", agent: "operations", title: "Step A", instruction: "do it", expected_output: "", depends_on: [], condition: null }] },
  });
  return taskId;
}
const waitFor = async (cond: () => boolean | Promise<boolean>, ms = 5000) => {
  const end = Date.now() + ms;
  while (!(await cond())) { if (Date.now() > end) throw new Error("timeout"); await new Promise((r) => setTimeout(r, 20)); }
};

describe("Task runner lease", () => {
  it("renews the lease while a step is running", async () => {
    const taskId = await makeTask();
    const run = runTask(taskId);
    await waitFor(() => agentCalls.length > 0);
    const first = (await queryOne<{ t: string }>("SELECT locked_until::text AS t FROM tasks WHERE id=$1", [taskId]))!.t;
    await new Promise((r) => setTimeout(r, 400));
    const later = (await queryOne<{ t: string }>("SELECT locked_until::text AS t FROM tasks WHERE id=$1", [taskId]))!.t;
    expect(new Date(later).getTime()).toBeGreaterThan(new Date(first).getTime());
    // A second runner cannot take a live lease.
    expect(await runTask(taskId)).toBe("locked");
    agentCalls.pop()!.release("done");
    expect(await run).toBe("completed");
  });

  it("discards a late result from a runner whose lease was taken over", async () => {
    const taskId = await makeTask();
    agentCalls.length = 0;
    const stale = runTask(taskId);
    await waitFor(() => agentCalls.length === 1);
    // Runner A stalls (e.g. a frozen process): its lease expires and runner B takes over.
    await query("UPDATE tasks SET locked_until = now() - interval '1 second', lock_owner='frozen-runner' WHERE id=$1", [taskId]);
    const takeover = runTask(taskId);
    await waitFor(() => agentCalls.length === 2);
    agentCalls[1].release("result from B");
    expect(await takeover).toBe("completed");
    agentCalls[0].release("late result from A");
    expect(await stale).toBe("locked");
    const { task, steps } = await taskState(taskId);
    expect(task.status).toBe("completed");
    expect(steps[0].output).toBe("result from B");
    expect(steps[0].status).toBe("completed");
  });
});
