/** Stored workspace settings: one invalid field must not reset the others (safety controls stay on). Pure function. */
import { describe, expect, it, vi } from "vitest";
import { parseSettings } from "@/lib/settings";

describe("parseSettings", () => {
  it("keeps valid fields when one stored field is invalid", () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const s = parseSettings({ emergencyStop: true, dailyCreditLimit: 12000, disabledTools: ["web_search"], maxParallelSteps: "lots" });
    expect(s.emergencyStop).toBe(true);
    expect(s.dailyCreditLimit).toBe(12000);
    expect(s.disabledTools).toEqual(["web_search"]);
    expect(s.maxParallelSteps).toBe(parseSettings({}).maxParallelSteps); // only the invalid field fell back
    expect(warn).toHaveBeenCalledWith(expect.stringContaining("maxParallelSteps"));
    warn.mockRestore();
  });

  it("valid, empty and non-object input behave as before", () => {
    expect(parseSettings({ emergencyStop: true }).emergencyStop).toBe(true);
    expect(parseSettings(null)).toEqual(parseSettings({}));
    expect(parseSettings("garbage")).toEqual(parseSettings({}));
  });
});
