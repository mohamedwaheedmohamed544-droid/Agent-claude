/**
 * Onboarding relevance (handover §6): the capability step suggests areas from the context the customer already
 * gave, keeps every area reachable, never drops a selection, and does not push sales or tenders on everyone.
 * Pure tests: no database is touched by these assertions.
 */
import { describe, expect, it } from "vitest";
import { HELP_AREAS, HELP_BY_KEY, INDUSTRIES, QuickAnswersSchema, expandQuick, type IndustryKey } from "@/lib/onboarding/schema";
import { recommendHelpAreas, visibleHelpAreas } from "@/lib/onboarding/recommend";
import { CAPABILITY_META } from "@/lib/capabilities/registry";
import { generateBlueprint } from "@/lib/onboarding/engine";
import { quickAnswers } from "./onboarding-fixtures";

const keys = (xs: { key: string }[]) => xs.map((x) => x.key);
const INDUSTRY_KEYS = INDUSTRIES.map((i) => i.key) as IndustryKey[];

describe("help-area catalogue", () => {
  it("every capability has relevance metadata (and nothing else does), and keys are unique", () => {
    expect(Object.keys(CAPABILITY_META).sort()).toEqual(HELP_AREAS.map((h) => h.key).sort());
    expect(new Set(keys(HELP_AREAS)).size).toBe(HELP_AREAS.length);
  });

  it("every help area is bilingual and fits the stored-answer limit (40 chars)", () => {
    for (const h of HELP_AREAS) {
      expect(h.label.en.trim(), h.key).not.toBe("");
      expect(h.label.ar.trim(), h.key).not.toBe("");
      expect(h.key.length).toBeLessThanOrEqual(40);
    }
  });

  it("legacy keys are unchanged, so existing saved answers still validate", () => {
    for (const k of ["sales", "proposals", "reports", "research", "marketing", "admin", "projects", "operations", "finance", "hiring", "support"]) {
      expect(HELP_BY_KEY.has(k), k).toBe(true);
    }
  });
});

describe("recommendHelpAreas", () => {
  it.each(INDUSTRY_KEYS)("%s: suggestions and the rest together cover every area exactly once", (industry) => {
    const r = recommendHelpAreas({ industry });
    expect([...keys(r.recommended), ...keys(r.more)].sort()).toEqual(keys(HELP_AREAS).sort());
    expect(r.recommended.length).toBeGreaterThan(0);
  });

  it("Recruitment & HR: HR work first; sales and tenders are not suggested", () => {
    const r = recommendHelpAreas({ industry: "recruitment" });
    expect(keys(r.recommended).slice(0, 2)).toEqual(["hiring", "people_ops"]);
    expect(keys(r.recommended)).not.toContain("sales");
    expect(keys(r.recommended)).not.toContain("proposals");
    expect(keys(r.more)).toContain("sales"); // still reachable
  });

  it("no industry yet, or 'other': neutral suggestions without sales, tenders or marketing", () => {
    for (const r of [recommendHelpAreas({}), recommendHelpAreas({ industry: "other" })]) {
      expect(r.neutral).toBe(true);
      for (const k of ["sales", "proposals", "marketing"]) expect(keys(r.recommended)).not.toContain(k);
    }
  });

  it("only consulting has tenders among its suggestions", () => {
    for (const i of INDUSTRY_KEYS) expect(keys(recommendHelpAreas({ industry: i }).recommended).includes("proposals"), i).toBe(i === "consulting");
  });

  it("is deterministic", () => {
    expect(recommendHelpAreas({ industry: "agency", size: "10-24" })).toEqual(recommendHelpAreas({ industry: "agency", size: "10-24" }));
  });
});

describe("visibleHelpAreas (no silent loss of selections)", () => {
  it("collapsed: shows suggestions plus anything already selected; counts the rest", () => {
    const r = recommendHelpAreas({ industry: "recruitment" });
    const v = visibleHelpAreas(r, ["finance"], false);
    expect(keys(v.shown)).toEqual([...keys(r.recommended), "finance"]);
    expect(v.hiddenCount).toBe(r.more.length - 1);
  });

  it("a selection made under one industry stays visible after switching industry", () => {
    const selected = ["proposals", "hiring"]; // picked as consulting, then the customer went back and chose recruitment
    const v = visibleHelpAreas(recommendHelpAreas({ industry: "recruitment" }), selected, false);
    for (const k of selected) expect(keys(v.shown)).toContain(k);
  });

  it("expanded: shows every area", () => {
    const v = visibleHelpAreas(recommendHelpAreas({ industry: "technology" }), [], true);
    expect(v.shown).toHaveLength(HELP_AREAS.length);
    expect(v.hiddenCount).toBe(0);
  });
});

describe("server validation and the existing engine", () => {
  it("relevance is not authorization: the server accepts any valid area for any industry", () => {
    expect(QuickAnswersSchema.safeParse(quickAnswers({ industry: "technology", help: ["proposals", "people_ops"] })).success).toBe(true);
    expect(() => quickAnswers({ help: ["not_an_area"] })).toThrow();
  });

  it("internal HR work maps to the HR function, client recruitment to Recruitment Services", () => {
    const a = expandQuick(quickAnswers({ industry: "recruitment", help: ["hiring", "people_ops"], email: "none" }));
    expect(Object.keys(a.structure.functions).sort()).toEqual(["hr", "recruitment"]);
    const b = expandQuick(quickAnswers({ industry: "agency", help: ["people_ops"], email: "none" }));
    expect(Object.keys(b.structure.functions)).toEqual(["hr"]);
    expect(b.work.followUps).toEqual(["employees"]);
  });

  it("an HR-only selection proposes the HR coordinator and no sales or tender roles", () => {
    const bp = generateBlueprint(expandQuick(quickAnswers({ industry: "recruitment", help: ["people_ops"], email: "none" })));
    const roles = bp.agents.map((x) => x.key);
    expect(roles).toContain("hr_coordinator");
    for (const r of ["bd_specialist", "proposal_specialist"]) expect(roles).not.toContain(r);
    const hr = bp.agents.find((x) => x.key === "hr_coordinator")!;
    expect(JSON.stringify(hr.basis)).toContain("Employee onboarding");
  });
});
