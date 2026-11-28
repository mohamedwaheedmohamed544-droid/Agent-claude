import { describe, it, expect } from "vitest";
import { query, queryOne } from "@/lib/db";
import { createSchedule, deleteSchedule, listSchedules, nextRunAt, runDueSchedules, runScheduleNow, updateSchedule, zonedToUtc } from "@/lib/schedules/store";
import { addMember, makeUser } from "./helpers";

const due = (id: string) => query("UPDATE scheduled_tasks SET next_run_at = now() - interval '1 minute' WHERE id=$1", [id]);

describe("schedule timing", () => {
  it("computes runs in Riyadh time (UTC+3)", () => {
    const sun8 = new Date("2026-11-29T05:00:00Z"); // Sunday 08:00 Riyadh
    expect(nextRunAt({ frequency: "daily", timeOfDay: "09:00", timezone: "Asia/Riyadh" }, sun8).toISOString()).toBe("2026-11-29T06:00:00.000Z");
    expect(nextRunAt({ frequency: "daily", timeOfDay: "07:30", timezone: "Asia/Riyadh" }, sun8).toISOString()).toBe("2026-11-30T04:30:00.000Z");
  });

  it("workdays follow the Gulf week (Sunday–Thursday)", () => {
    const fri = new Date("2026-12-04T10:00:00Z"); // Friday
    const next = nextRunAt({ frequency: "weekdays", timeOfDay: "09:00", timezone: "Asia/Riyadh" }, fri);
    expect(next.toISOString()).toBe("2026-12-06T06:00:00.000Z"); // Sunday
  });

  it("weekly and monthly", () => {
    const mon = new Date("2026-11-30T12:00:00Z");
    expect(nextRunAt({ frequency: "weekly", weekday: 0, timeOfDay: "09:00", timezone: "Asia/Riyadh" }, mon).toISOString()).toBe("2026-12-06T06:00:00.000Z");
    expect(nextRunAt({ frequency: "monthly", dayOfMonth: 1, timeOfDay: "10:00", timezone: "Asia/Riyadh" }, mon).toISOString()).toBe("2026-12-01T07:00:00.000Z");
  });

  it("handles daylight saving in other zones", () => {
    expect(zonedToUtc(2026, 3, 30, 9, 0, "Europe/London").toISOString()).toBe("2026-03-30T08:00:00.000Z"); // BST
    expect(zonedToUtc(2026, 1, 15, 9, 0, "Europe/London").toISOString()).toBe("2026-01-15T09:00:00.000Z"); // GMT
  });
});

describe("scheduled tasks", () => {
  it("validates input and rejects unknown timezones", async () => {
    const u = await makeUser("Sched Validate");
    await expect(createSchedule(u.workspaceId, u.userId, "owner", { title: "x", prompt: "Prepare the report", frequency: "weekly", timeOfDay: "09:00" })).rejects.toThrow();
    await expect(createSchedule(u.workspaceId, u.userId, "owner", { title: "Report", prompt: "Prepare the report", frequency: "daily", timeOfDay: "25:00" })).rejects.toThrow();
    await expect(createSchedule(u.workspaceId, u.userId, "owner", { title: "Report", prompt: "Prepare the report", frequency: "daily", timeOfDay: "09:00", timezone: "Mars/Base" })).rejects.toThrow();
  });

  it("runs a due schedule exactly once as its creator, then waits for the next slot", async () => {
    const u = await makeUser("Sched Owner");
    const s = await createSchedule(u.workspaceId, u.userId, "owner", { title: "Weekly KPI", prompt: "Research and write a short report on our KPIs", frequency: "weekly", weekday: 0, timeOfDay: "09:00" });
    expect(new Date(s.nextRunAt).getTime()).toBeGreaterThan(Date.now());
    expect(await runDueSchedules(10, u.workspaceId)).toEqual([]);

    await due(s.id);
    // Two scheduler ticks at the same moment: only one may run it.
    const [a, b] = await Promise.all([runDueSchedules(10, u.workspaceId), runDueSchedules(10, u.workspaceId)]);
    expect([...a, ...b]).toEqual([s.id]);
    const after = (await listSchedules(u.workspaceId))[0];
    expect(after.runCount).toBe(1);
    expect(after.lastTaskId).toBeTruthy();
    expect(new Date(after.nextRunAt).getTime()).toBeGreaterThan(Date.now());
    const task = await queryOne<{ created_by: string; workspace_id: string }>("SELECT created_by, workspace_id FROM tasks WHERE id=$1", [after.lastTaskId]);
    expect(task).toEqual({ created_by: u.userId, workspace_id: u.workspaceId });
    expect(await runDueSchedules(10, u.workspaceId)).toEqual([]);
  });

  it("disabled schedules do not run; run-now works without changing the timing", async () => {
    const u = await makeUser("Sched Toggle");
    const s = await createSchedule(u.workspaceId, u.userId, "owner", { title: "Daily brief", prompt: "Research today's industry news briefly", frequency: "daily", timeOfDay: "08:00" });
    await updateSchedule(u.workspaceId, s.id, u.userId, "owner", { enabled: false });
    await due(s.id);
    expect(await runDueSchedules(10, u.workspaceId)).toEqual([]);
    const before = (await listSchedules(u.workspaceId))[0].nextRunAt;
    const r = await runScheduleNow(u.workspaceId, s.id, u.userId, "owner");
    expect(r.taskId).toBeTruthy();
    expect((await listSchedules(u.workspaceId))[0].nextRunAt).toEqual(before);
  });

  it("pauses itself when its creator loses permission", async () => {
    const owner = await makeUser("Sched WS");
    const member = await makeUser("Sched Member");
    await addMember(owner.workspaceId, member.userId, "member");
    const s = await createSchedule(owner.workspaceId, member.userId, "member", { title: "Leads", prompt: "Research new leads in Riyadh", frequency: "daily", timeOfDay: "10:00" });
    await query("UPDATE workspace_members SET role='viewer' WHERE workspace_id=$1 AND user_id=$2", [owner.workspaceId, member.userId]);
    await due(s.id);
    await runDueSchedules(10, owner.workspaceId);
    const after = (await listSchedules(owner.workspaceId))[0];
    expect(after.enabled).toBe(false);
    expect(after.lastError).toContain("no longer has permission");
    expect(after.runCount).toBe(0);
  });

  it("enforces roles and tenant isolation", async () => {
    const owner = await makeUser("Sched Iso");
    const viewer = await makeUser("Sched Viewer");
    const member = await makeUser("Sched Other Member");
    await addMember(owner.workspaceId, viewer.userId, "viewer");
    await addMember(owner.workspaceId, member.userId, "member");
    await expect(createSchedule(owner.workspaceId, viewer.userId, "viewer", { title: "Nope", prompt: "Do something useful", frequency: "daily", timeOfDay: "09:00" })).rejects.toMatchObject({ status: 403 });
    const s = await createSchedule(owner.workspaceId, owner.userId, "owner", { title: "Owner's", prompt: "Summarise the week", frequency: "daily", timeOfDay: "09:00" });
    await expect(updateSchedule(owner.workspaceId, s.id, member.userId, "member", { enabled: false })).rejects.toMatchObject({ status: 403 });
    const other = await makeUser("Sched Tenant B");
    await expect(updateSchedule(other.workspaceId, s.id, other.userId, "owner", { enabled: false })).rejects.toMatchObject({ status: 404 });
    await expect(deleteSchedule(other.workspaceId, s.id, other.userId, "owner")).rejects.toMatchObject({ status: 404 });
    await expect(runScheduleNow(other.workspaceId, s.id, other.userId, "owner")).rejects.toMatchObject({ status: 404 });
    expect(await listSchedules(other.workspaceId)).toEqual([]);
    await deleteSchedule(owner.workspaceId, s.id, owner.userId, "owner");
    expect(await listSchedules(owner.workspaceId)).toEqual([]);
  });
});
