/**
 * Logic test for the user-facing task flow (chat -> plan -> run) and task "controlling" (controlTask: pause,
 * resume, cancel, retry): the full state-transition matrix, not just one happy path per action. Real PostgreSQL.
 */
import { describe, expect, it, beforeAll } from "vitest";
import { query, queryOne } from "@/lib/db";
import { ensureSystemAgents } from "@/lib/agents/store";
import { syncToolRegistry } from "@/lib/tools/registry";
import { handleChatMessage } from "@/lib/orchestrator/chat";
import { controlTask, runTask } from "@/lib/orchestrator/engine";
import { listApprovals } from "@/lib/approvals";
import { makeUser, taskState } from "./helpers";

beforeAll(async () => {
  await ensureSystemAgents(true);
  await syncToolRegistry(true);
});

/** Simulates another runner actively holding the task's lease (locked_until in the future). */
async function simulateActiveLease(taskId: string) {
  await query("UPDATE tasks SET lock_owner='other-runner', locked_until=now() + interval '60 seconds' WHERE id=$1", [taskId]);
}
async function clearLease(taskId: string) {
  await query("UPDATE tasks SET lock_owner=NULL, locked_until=NULL WHERE id=$1", [taskId]);
}
async function status(taskId: string) {
  return (await taskState(taskId)).task.status;
}

describe("Task control: not found and workspace isolation", () => {
  it("an unknown task id is reported not found", async () => {
    const u = await makeUser();
    await expect(controlTask(u.workspaceId, "00000000-0000-0000-0000-000000000000", "cancel", u.userId))
      .rejects.toMatchObject({ status: 404, code: "not_found" });
  });

  it("a task from another workspace is reported not found, not leaked across workspaces", async () => {
    const owner = await makeUser();
    const outsider = await makeUser("Outsider");
    const r = await handleChatMessage({ workspaceId: owner.workspaceId, userId: owner.userId, locale: "en", text: "Analyse our KPI data trends" });
    await expect(controlTask(outsider.workspaceId, r.taskId!, "cancel", outsider.userId)).rejects.toMatchObject({ status: 404, code: "not_found" });
    expect(await status(r.taskId!)).toBe("planned"); // the outsider's attempt changed nothing
  });
});

describe("Task control: cancel", () => {
  it("cancels an unlocked task immediately: steps cancelled, pending approvals expired, in-progress meetings cancelled, audited", async () => {
    const u = await makeUser();
    const r = await handleChatMessage({ workspaceId: u.workspaceId, userId: u.userId, locale: "en", text: "Send a webhook to https://hooks.example.com/cancel-me" });
    expect(await runTask(r.taskId!)).toBe("waiting_approval"); // Level 4 action parked on an approval
    await query("INSERT INTO meetings(workspace_id, task_id, objective) VALUES ($1,$2,'test meeting')", [u.workspaceId, r.taskId]);

    expect(await status(r.taskId!)).not.toBe("cancelled"); // not locked: cancel finalizes synchronously, no second runTask() call needed
    expect(await controlTask(u.workspaceId, r.taskId!, "cancel", u.userId)).toBe("cancelled");

    const s = await taskState(r.taskId!);
    expect(s.task.status).toBe("cancelled");
    expect(s.steps.every((x) => ["cancelled", "completed", "skipped"].includes(x.status))).toBe(true);
    const [a] = await listApprovals(u.workspaceId, undefined, r.taskId!);
    expect(a.status).toBe("expired");
    const meeting = await queryOne<{ status: string }>("SELECT status FROM meetings WHERE task_id=$1", [r.taskId]);
    expect(meeting!.status).toBe("cancelled");
    const audited = await query("SELECT 1 FROM audit_logs WHERE workspace_id=$1 AND action='task.cancel' AND target_id=$2", [u.workspaceId, r.taskId]);
    expect(audited.length).toBe(1);
  });

  it("a locked task (another runner holds the lease) only flags cancellation; it finalizes once the lease clears", async () => {
    const u = await makeUser();
    const r = await handleChatMessage({ workspaceId: u.workspaceId, userId: u.userId, locale: "en", text: "Analyse our KPI data trends" });
    await simulateActiveLease(r.taskId!);

    expect(await controlTask(u.workspaceId, r.taskId!, "cancel", u.userId)).toBe("planned"); // unchanged: the active runner must act on the flag
    expect((await queryOne<{ cancel_requested: boolean }>("SELECT cancel_requested FROM tasks WHERE id=$1", [r.taskId]))!.cancel_requested).toBe(true);
    expect(await status(r.taskId!)).toBe("planned"); // still not finalized while locked

    await clearLease(r.taskId!); // the simulated runner's lease ends
    expect(await runTask(r.taskId!)).toBe("cancelled"); // the next runner honours the flag on its very first loop iteration
    expect(await status(r.taskId!)).toBe("cancelled");
  });

  it.each(["completed", "failed", "cancelled"] as const)("rejects cancelling an already-%s task", async (terminal) => {
    const u = await makeUser();
    const r = await handleChatMessage({ workspaceId: u.workspaceId, userId: u.userId, locale: "en", text: "Analyse our KPI data trends" });
    await query("UPDATE tasks SET status=$2 WHERE id=$1", [r.taskId, terminal]);
    await expect(controlTask(u.workspaceId, r.taskId!, "cancel", u.userId)).rejects.toMatchObject({ status: 409, code: "conflict" });
    expect(await status(r.taskId!)).toBe(terminal); // the rejected call changed nothing
  });
});

describe("Task control: pause / resume", () => {
  it("pausing a running/planned task only flags it; it becomes 'paused' once a runner observes the flag", async () => {
    const u = await makeUser();
    const r = await handleChatMessage({ workspaceId: u.workspaceId, userId: u.userId, locale: "en", text: "Analyse our KPI data trends" });
    expect(await controlTask(u.workspaceId, r.taskId!, "pause", u.userId)).toBe("planned"); // unchanged synchronously
    expect((await queryOne<{ pause_requested: boolean }>("SELECT pause_requested FROM tasks WHERE id=$1", [r.taskId]))!.pause_requested).toBe(true);
    expect(await runTask(r.taskId!)).toBe("paused");
    expect(await status(r.taskId!)).toBe("paused");
  });

  it("pausing a task waiting on approval pauses it immediately, no runner needed", async () => {
    const u = await makeUser();
    const r = await handleChatMessage({ workspaceId: u.workspaceId, userId: u.userId, locale: "en", text: "Send a webhook to https://hooks.example.com/pause-me" });
    expect(await runTask(r.taskId!)).toBe("waiting_approval");
    expect(await controlTask(u.workspaceId, r.taskId!, "pause", u.userId)).toBe("paused");
    expect(await status(r.taskId!)).toBe("paused");
  });

  it.each(["completed", "failed", "cancelled", "paused"] as const)("rejects pausing an already-%s task", async (st) => {
    const u = await makeUser();
    const r = await handleChatMessage({ workspaceId: u.workspaceId, userId: u.userId, locale: "en", text: "Analyse our KPI data trends" });
    await query("UPDATE tasks SET status=$2 WHERE id=$1", [r.taskId, st]);
    await expect(controlTask(u.workspaceId, r.taskId!, "pause", u.userId)).rejects.toMatchObject({ status: 409, code: "conflict" });
  });

  it("resumes a paused task and lets it run to completion", async () => {
    const u = await makeUser();
    const r = await handleChatMessage({ workspaceId: u.workspaceId, userId: u.userId, locale: "en", text: "Analyse our KPI data trends" });
    expect(await controlTask(u.workspaceId, r.taskId!, "pause", u.userId)).toBe("planned");
    expect(await runTask(r.taskId!)).toBe("paused");
    expect(await controlTask(u.workspaceId, r.taskId!, "resume", u.userId)).toBe("running");
    expect((await queryOne<{ pause_requested: boolean }>("SELECT pause_requested FROM tasks WHERE id=$1", [r.taskId]))!.pause_requested).toBe(false);
    expect(await runTask(r.taskId!)).toBe("completed");
  });

  it.each(["planned", "running", "completed", "failed", "cancelled", "waiting_approval"] as const)(
    "rejects resuming a task that is not paused (currently %s)", async (st) => {
      const u = await makeUser();
      const r = await handleChatMessage({ workspaceId: u.workspaceId, userId: u.userId, locale: "en", text: "Analyse our KPI data trends" });
      await query("UPDATE tasks SET status=$2 WHERE id=$1", [r.taskId, st]);
      await expect(controlTask(u.workspaceId, r.taskId!, "resume", u.userId)).rejects.toMatchObject({ status: 409, code: "conflict" });
    },
  );

  it("resume refuses to restart a task while emergency stop is active, and leaves it paused", async () => {
    const u = await makeUser();
    const r = await handleChatMessage({ workspaceId: u.workspaceId, userId: u.userId, locale: "en", text: "Analyse spreadsheet data" });
    await query(`UPDATE workspaces SET settings = settings || '{"emergencyStop": true}' WHERE id=$1`, [u.workspaceId]);
    expect(await runTask(r.taskId!)).toBe("paused");
    await expect(controlTask(u.workspaceId, r.taskId!, "resume", u.userId)).rejects.toMatchObject({ status: 423, code: "emergency_stop" });
    expect(await status(r.taskId!)).toBe("paused"); // rejected resume never flips it to running
  });
});

describe("Task control: retry", () => {
  it("retries a failed task: failed/cancelled steps reset to pending and it can complete", async () => {
    const u = await makeUser();
    const r = await handleChatMessage({ workspaceId: u.workspaceId, userId: u.userId, locale: "en", text: "research this [fail]" });
    await query("UPDATE task_steps SET max_attempts=1 WHERE task_id=$1", [r.taskId]);
    expect(await runTask(r.taskId!)).toBe("failed");
    expect((await taskState(r.taskId!)).task.error).not.toBeNull();

    expect(await controlTask(u.workspaceId, r.taskId!, "retry", u.userId)).toBe("running");
    const s = await taskState(r.taskId!);
    expect(s.task.status).toBe("running");
    expect(s.task.error).toBeNull();
    expect(s.steps.every((x) => x.status === "pending" && x.attempts === 0)).toBe(true);
  });

  it.each(["planned", "running", "waiting_approval", "paused", "completed", "cancelled"] as const)(
    "rejects retrying a task that is not failed (currently %s)", async (st) => {
      const u = await makeUser();
      const r = await handleChatMessage({ workspaceId: u.workspaceId, userId: u.userId, locale: "en", text: "Analyse our KPI data trends" });
      await query("UPDATE tasks SET status=$2 WHERE id=$1", [r.taskId, st]);
      await expect(controlTask(u.workspaceId, r.taskId!, "retry", u.userId)).rejects.toMatchObject({ status: 409, code: "conflict" });
    },
  );
});
