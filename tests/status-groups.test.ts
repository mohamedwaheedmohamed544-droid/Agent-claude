/** One definition of agent live status across pages, and the derived "partially completed" task status. */
import { describe, expect, it } from "vitest";
import { countByGroup, presenceGroup } from "@/lib/office/status-groups";
import { taskDisplayStatus } from "@/components/tasks/utils";

describe("presence groups", () => {
  it("puts every agent in exactly one group, so the counters add up to the total", () => {
    const statuses = ["working", "thinking", "collaborating", "waiting", "meeting", "idle", "paused", "error", "error", "error", null];
    const c = countByGroup(statuses);
    expect(c).toEqual({ working: 4, meeting: 1, idle: 3, error: 3 });
    expect(c.working + c.meeting + c.idle + c.error).toBe(statuses.length);
    expect(presenceGroup(undefined)).toBe("idle");
  });
});

describe("task display status", () => {
  it("shows a failed task with completed steps as partially completed", () => {
    expect(taskDisplayStatus("failed", 2)).toBe("partial");
    expect(taskDisplayStatus("failed", 0)).toBe("failed");
    expect(taskDisplayStatus("completed", 3)).toBe("completed");
  });
});
