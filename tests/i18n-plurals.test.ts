/** Plural forms follow each language's rules (Arabic: zero/one/two/few/many/other), with safe fallbacks. */
import { describe, expect, it } from "vitest";
import { createT } from "@/i18n";

describe("plurals", () => {
  it("uses the right Arabic and English forms", () => {
    const ar = createT("ar");
    expect(ar("dashboard.runs", { n: 0 })).toBe("لا تشغيل بعد");
    expect(ar("dashboard.runs", { n: 1 })).toBe("تشغيل واحد");
    expect(ar("dashboard.runs", { n: 2 })).toBe("تشغيلان");
    expect(ar("dashboard.runs", { n: 3 })).toBe("3 تشغيلات");
    expect(ar("dashboard.runs", { n: 11 })).toBe("11 تشغيلاً");
    expect(ar("dashboard.runs", { n: 100 })).toBe("100 تشغيل");
    const en = createT("en");
    expect(en("dashboard.runs", { n: 1 })).toBe("1 run");
    expect(en("dashboard.runs", { n: 2 })).toBe("2 runs");
  });

  it("falls back to the plain translation when a string has no plural forms", () => {
    const ar = createT("ar");
    expect(ar("agents.actions.activeTasks", { n: 2 })).not.toMatch(/^[A-Za-z]/); // Arabic text, not an English plural
  });
});
