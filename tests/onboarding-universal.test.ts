/**
 * ONB-2 (universal adaptive onboarding) and UP-8 (one context from any questionnaire). Parameterized over the whole
 * taxonomy: workspace types × industries × professions × teams, never one hard-coded path per category.
 */
import { describe, expect, it } from "vitest";
import { FUNCTIONS, INDUSTRIES, OBJECTIVES, PROFESSIONS, QuickAnswersSchema, expandQuick, type FunctionKey, type IndustryKey, type QuickAnswers } from "@/lib/onboarding/schema";
import { buildOperatingProfile, generateBlueprint } from "@/lib/onboarding/engine";
import { recommendHelpAreas } from "@/lib/onboarding/recommend";
import { CAPABILITIES, placementFor, rolesFor, functionFor, CAPABILITY_BY_KEY } from "@/lib/capabilities/registry";
import { contextFromAnswers, contextFromQuick, professionFunctions } from "@/lib/capabilities/context";

const IND = INDUSTRIES.map((i) => i.key) as IndustryKey[];
const TYPES = ["individual", "team", "organization"] as const;
const base = (o: Partial<QuickAnswers> & Record<string, unknown> = {}) => QuickAnswersSchema.parse({
  workspaceType: "organization", companyName: "Acme", industry: "other", size: "10-24", language: "en", help: ["admin"], ...o,
});

describe("taxonomy (D-I1): extensible, bilingual, with custom entries", () => {
  it("industries and professions are bilingual, unique and include a custom 'other'", () => {
    for (const list of [INDUSTRIES, PROFESSIONS] as const) {
      const keys = list.map((x) => x.key);
      expect(new Set(keys).size).toBe(keys.length);
      expect(keys).toContain("other");
      for (const x of list) { expect(x.label.en.trim()).not.toBe(""); expect(x.label.ar.trim()).not.toBe(""); }
    }
  });
  it.each(PROFESSIONS.map((p) => p.key))("profession %s maps only to known business functions", (k) => {
    for (const f of professionFunctions(k)) expect(FUNCTIONS.map((x) => x.key)).toContain(f);
  });
  it("custom industry and profession text is kept as the customer wrote it, never interpreted", () => {
    const a = expandQuick(base({ industry: "other", industryOther: "Falconry equipment", profession: "other", professionOther: "Falconer" }));
    expect(a.identity.subIndustry).toBe("Falconry equipment");
    expect(a.identity.professionOther).toBe("Falconer");
    // Nothing is inferred from free text: the only function is the one the chosen help area ("admin") asked for.
    expect(contextFromAnswers(a)).toMatchObject({ industry: "other", functions: ["operations"] });
  });
});

describe("ONB-2: who the workspace is for", () => {
  it("an individual needs no company name or size; teams and organizations do", () => {
    expect(QuickAnswersSchema.safeParse({ workspaceType: "individual", industry: "other", language: "en", help: ["admin"] }).success).toBe(true);
    for (const t of ["team", "organization"]) {
      expect(QuickAnswersSchema.safeParse({ workspaceType: t, industry: "other", language: "en", help: ["admin"], size: "1-9" }).success).toBe(false);
      expect(QuickAnswersSchema.safeParse({ workspaceType: t, companyName: "X", industry: "other", language: "en", help: ["admin"] }).success).toBe(false);
    }
  });
  it("legacy answers (saved before ONB-2) still validate and expand without guessed context", () => {
    const legacy = QuickAnswersSchema.parse({ companyName: "Old Co", industry: "consulting", size: "10-24", language: "en", help: ["proposals"], email: "microsoft_365" });
    const a = expandQuick(legacy);
    expect(a.identity.workspaceType).toBeUndefined();
    expect(a.identity.profession).toBeUndefined();
    expect(a.systems.email?.tools).toEqual(["microsoft_365"]);
    expect(contextFromAnswers(a).workspaceType).toBeUndefined();
  });
  it("email is optional: not answering records no system (not 'none')", () => {
    const a = expandQuick(base({}));
    expect(a.systems.email).toBeUndefined();
    expect(generateBlueprint(a).integrations).toEqual([]);
  });
  it("teams, objectives and custom needs are carried as provided answers", () => {
    const a = expandQuick(base({ functions: ["finance", "hr"], objectives: ["reduce_admin"], customNeeds: "Track supplier shipments" }));
    expect(a.structure.functions.finance?.status).toBe("internal");
    expect(a.structure.functions.hr?.status).toBe("internal");
    expect(a.structure.functions.operations?.status).toBe("help"); // the help area "admin" asked for help
    expect(a.business.objectives).toEqual(["reduce_admin"]);
    const facts = buildOperatingProfile(a).facts;
    expect(facts.find((f) => f.key === "custom_needs")?.statement.en).toContain("Track supplier shipments");
  });
});

describe("ONB-2: individuals get no departments, for every capability", () => {
  it.each(CAPABILITIES.map((c) => c.key))("%s", (k) => {
    const bp = generateBlueprint(expandQuick(QuickAnswersSchema.parse({ workspaceType: "individual", industry: "other", language: "en", help: [k] })));
    expect(bp.departments).toEqual([]);
    for (const ag of bp.agents) expect(ag.departmentKey).toBe("executive");
  });
});

describe("combinations: workspace type × industry × profession (one flow, no per-category logic)", () => {
  const cases = TYPES.flatMap((t) => IND.flatMap((i) => PROFESSIONS.map((p) => [t, i, p.key] as const)));
  it(`${cases.length} combinations: suggestions follow the profession, proposals follow the selection`, () => {
    for (const [workspaceType, industry, profession] of cases) {
      const fns = professionFunctions(profession);
      const rec = recommendHelpAreas({ workspaceType, industry, profession });
      // Every capability placed in one of the profession's functions is suggested (organization-only ones are
      // suggested to individuals too, because the person said this is their work).
      for (const c of CAPABILITIES) if (fns.includes(placementFor(c, industry))) expect(rec.recommended.map((h) => h.key), `${workspaceType}/${industry}/${profession}`).toContain(c.key);
      // Choose the first suggestion and check the proposal stays within what it justifies.
      const pick = rec.recommended[0].key;
      const q = QuickAnswersSchema.parse({ workspaceType, companyName: workspaceType === "individual" ? "" : "Acme", industry, size: workspaceType === "individual" ? undefined : "10-24", language: "en", profession, help: [pick] });
      const bp = generateBlueprint(expandQuick(q));
      const area = CAPABILITY_BY_KEY.get(pick)!.area;
      const allowed = new Set(rolesFor(area, [functionFor(area, industry)]).map((r) => r.key));
      for (const ag of bp.agents) expect(allowed.has(ag.roleKey), `${ag.roleKey} for ${pick} in ${workspaceType}/${industry}/${profession}`).toBe(true);
      if (workspaceType === "individual") expect(bp.departments).toEqual([]);
    }
  });

  it("same industry, different professions → different first suggestions", () => {
    const a = recommendHelpAreas({ workspaceType: "organization", industry: "construction", profession: "finance" }).recommended[0].key;
    const b = recommendHelpAreas({ workspaceType: "organization", industry: "construction", profession: "project_manager" }).recommended[0].key;
    expect(a).toBe("finance");
    expect(b).toBe("projects");
  });

  it("same profession, different industries → the profession's work leads in each", () => {
    for (const industry of IND) expect(recommendHelpAreas({ workspaceType: "team", industry, profession: "finance" }).recommended[0].key, industry).toBe("finance");
  });
});

describe("UP-8: one capability context from any questionnaire", () => {
  const fnSets: FunctionKey[][] = [[], ["finance"], ["hr", "customer_support"], ["sales", "delivery", "research"]];
  it("quick sign-up and its expanded answers produce the same context", () => {
    for (const workspaceType of TYPES) for (const industry of IND) for (const functions of fnSets) for (const profession of ["finance", "other", undefined]) {
      const q = QuickAnswersSchema.parse({ workspaceType, companyName: "Acme", industry, size: "10-24", language: "en", profession, functions, objectives: ["better_reporting"], help: ["admin"] });
      const fromQuick = contextFromQuick(q);
      const fromAnswers = contextFromAnswers(expandQuick(q));
      expect(fromAnswers.workspaceType).toBe(fromQuick.workspaceType);
      expect(fromAnswers.industry).toBe(fromQuick.industry);
      expect(fromAnswers.objectives).toEqual(fromQuick.objectives);
      // The expanded answers also contain the functions the chosen help areas asked for.
      for (const f of fromQuick.functions ?? []) expect(fromAnswers.functions).toContain(f);
    }
  });

  it("the full questionnaire's functions count only when they are in use (internal, missing or help)", () => {
    const ctx = contextFromAnswers({
      identity: { industry: "consulting" },
      structure: { functions: { sales: { status: "internal", teamSize: null, notes: "" }, finance: { status: "outsourced", teamSize: null, notes: "" }, hr: { status: "not_needed", teamSize: null, notes: "" }, delivery: { status: "missing", teamSize: null, notes: "" } } },
      business: { objectives: ["faster_delivery"] },
    });
    expect([...(ctx.functions ?? [])].sort()).toEqual(["delivery", "sales"]);
    expect(ctx.objectives).toEqual(["faster_delivery"]);
  });

  it("objectives are part of the context and change the suggestions", () => {
    for (const o of OBJECTIVES.map((x) => x.key)) {
      const r = recommendHelpAreas({ industry: "other", objectives: [o] });
      for (const c of CAPABILITIES) if (c.meta.objectives.includes(o)) expect(r.recommended.map((h) => h.key), o).toContain(c.key);
    }
  });
});
