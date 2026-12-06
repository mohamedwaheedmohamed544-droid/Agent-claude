/**
 * Universal personalization — parameterized and combinatorial tests over the WHOLE capability registry.
 *
 * Nothing here is industry-specific: every assertion is an invariant checked for every capability and for every
 * combination in a grid of workspace types × industries × business functions × objectives, plus the
 * capability → blueprint path for every capability in every industry. Named scenarios at the end are examples of the
 * invariants, not separate code paths. Pure: no database, no model.
 */
import { describe, expect, it } from "vitest";
import { BUSINESS_TYPES, FUNCTIONS, INDUSTRIES, OBJECTIVES, REVENUE_CHANNELS, expandQuick, relevantFunctions, type FunctionKey, type IndustryKey, type ObjectiveKey, type PartialAnswers } from "@/lib/onboarding/schema";
import { FUNCTION_DEPARTMENTS, ROLE_BY_KEY, WORKFLOWS } from "@/lib/onboarding/catalog";
import { generateBlueprint } from "@/lib/onboarding/engine";
import { CAPABILITIES, CAPABILITY_BY_KEY, CAPABILITY_DOMAINS, WORKSPACE_TYPES, allPlacements, functionFor, placementFor, rolesFor, type WorkspaceType } from "@/lib/capabilities/registry";
import { MAX_SUGGESTED, WEIGHTS, hasContext, resolveCapabilities, type CapabilityContext } from "@/lib/capabilities/resolve";
import { quickAnswers } from "./onboarding-fixtures";

const IND = INDUSTRIES.map((i) => i.key) as IndustryKey[];
const FN = FUNCTIONS.map((f) => f.key) as FunctionKey[];
const OBJ = OBJECTIVES.map((o) => o.key) as ObjectiveKey[];
const keys = (xs: { capability: { key: string } }[]) => xs.map((x) => x.capability.key);
const GROWTH = new Set(CAPABILITIES.filter((c) => c.domain === "growth").map((c) => c.key));

// ───────────────────────── Registry integrity (every capability) ─────────────────────────

describe.each(CAPABILITIES.map((c) => [c.key, c] as const))("capability %s", (_k, c) => {
  it("has bilingual labels, a known domain, bounded weights and known objectives", () => {
    expect(c.label.en.trim()).not.toBe("");
    expect(c.label.ar.trim()).not.toBe("");
    expect(CAPABILITY_DOMAINS).toContain(c.domain);
    expect(c.meta.baseline).toBeGreaterThanOrEqual(0);
    expect(c.meta.baseline).toBeLessThanOrEqual(1);
    for (const [k, v] of Object.entries(c.meta.industries)) { expect(IND).toContain(k); expect(v).toBeGreaterThan(0); expect(v).toBeLessThanOrEqual(1); }
    for (const o of c.meta.objectives) expect(OBJ).toContain(o);
    expect(c.meta.workspaceTypes.length).toBeGreaterThan(0);
  });

  it("resolves to at least one role, and every derived role, workflow and department exists", () => {
    expect(c.roles.length, "no role can staff this capability").toBeGreaterThan(0);
    for (const r of c.roles) expect(ROLE_BY_KEY.has(r)).toBe(true);
    for (const w of c.workflows) expect(WORKFLOWS.some((x) => x.key === w)).toBe(true);
    for (const f of allPlacements(c)) expect(FUNCTION_DEPARTMENTS[f]).toBeDefined();
    expect(c.triggers.length).toBeGreaterThan(0);
    expect(c.maxRisk).toBeGreaterThan(0);
  });

  it("derived skills and tools are exactly the union of its roles' (no second source of truth)", () => {
    expect(c.skills).toEqual([...new Set(c.roles.flatMap((r) => ROLE_BY_KEY.get(r)!.skills))].sort());
    expect(c.tools).toEqual([...new Set(c.roles.flatMap((r) => ROLE_BY_KEY.get(r)!.tools))].sort());
  });
});

// ───────────────────────── Resolver invariants over a combinatorial grid ─────────────────────────

const FN_SETS: FunctionKey[][] = [[], ...FN.map((f) => [f]), ["finance", "delivery"], ["hr", "customer_support"], ["sales", "hr", "research"]];
const OBJ_SETS: ObjectiveKey[][] = [[], ...OBJ.map((o) => [o])];
const GRID: CapabilityContext[] = [];
for (const workspaceType of [undefined, ...WORKSPACE_TYPES] as (WorkspaceType | undefined)[])
  for (const industry of [undefined, ...IND] as (IndustryKey | undefined)[])
    for (const functions of FN_SETS) for (const objectives of OBJ_SETS) GRID.push({ workspaceType, industry, functions, objectives });

describe(`resolver invariants (${GRID.length} context combinations)`, () => {
  it("never hides a capability, and is deterministic", () => {
    for (const ctx of GRID) {
      const r = resolveCapabilities(ctx);
      expect(keys(r.ranked).sort()).toEqual(CAPABILITIES.map((c) => c.key).sort());
      expect(resolveCapabilities(ctx)).toEqual(r);
    }
  });

  it("explicit business functions are always suggested and outrank every industry or objective assumption", () => {
    for (const ctx of GRID) {
      if (!ctx.functions?.length) continue;
      const r = resolveCapabilities(ctx);
      const byFn = r.ranked.filter((s) => s.signals.some((x) => x.kind === "function"));
      const rest = r.ranked.filter((s) => !s.signals.some((x) => x.kind === "function"));
      for (const s of byFn) expect(keys(r.suggested), JSON.stringify(ctx)).toContain(s.capability.key);
      if (byFn.length && rest.length) expect(Math.min(...byFn.map((s) => s.score))).toBeGreaterThan(Math.max(...rest.map((s) => s.score)));
    }
  });

  it("suggestions are never empty: a context that matches nothing falls back to neutral", () => {
    for (const ctx of GRID) expect(resolveCapabilities(ctx).suggested.length, JSON.stringify(ctx)).toBeGreaterThan(0);
  });

  it("every suggestion carries a reason, and suggestions stay bounded", () => {
    for (const ctx of GRID) {
      const r = resolveCapabilities(ctx);
      const strong = r.suggested.filter((s) => s.signals.some((x) => x.kind === "function" || x.kind === "selected")).length;
      expect(r.suggested.length).toBeLessThanOrEqual(Math.max(MAX_SUGGESTED, strong));
      for (const s of r.suggested) expect(s.signals.some((x) => x.kind !== "not_for_workspace_type")).toBe(true);
    }
  });

  it("with no specific context the suggestion is neutral: no sales, tenders or marketing are assumed", () => {
    for (const ctx of GRID.filter((c) => !hasContext(c) || resolveCapabilities(c).neutral)) {
      const r = resolveCapabilities(ctx);
      expect(r.neutral).toBe(true);
      expect(r.suggested.length).toBeGreaterThan(0);
      for (const k of keys(r.suggested)) expect(GROWTH.has(k), `${k} in ${JSON.stringify(ctx)}`).toBe(false);
    }
  });

  it("industry alone never suggests a growth capability unless its metadata says the industry relates to it", () => {
    for (const industry of IND) {
      for (const k of keys(resolveCapabilities({ industry }).suggested))
        if (GROWTH.has(k)) expect(CAPABILITY_BY_KEY.get(k)!.meta.industries[industry] ?? 0).toBeGreaterThan(0);
    }
  });

  it("organization-only capabilities are not suggested to individuals unless the person asks for that function", () => {
    for (const ctx of GRID.filter((c) => c.workspaceType === "individual")) {
      const r = resolveCapabilities(ctx);
      for (const s of r.suggested) {
        if (!s.capability.meta.workspaceTypes.includes("individual")) expect(ctx.functions?.includes(placementFor(s.capability, ctx.industry))).toBe(true);
      }
    }
  });

  it.each(CAPABILITIES.map((c) => c.key))("an explicit selection of %s ranks first in every context", (k) => {
    for (const ctx of GRID.filter((_, i) => i % 7 === 0)) {
      const r = resolveCapabilities({ ...ctx, selected: [k] });
      expect(r.ranked[0].capability.key).toBe(k);
      expect(r.ranked[0].score).toBeGreaterThanOrEqual(WEIGHTS.selected);
    }
  });
});

// ───────────────────────── Capability → proposal, for every capability in every industry ─────────────────────────

const CAP_X_IND = CAPABILITIES.flatMap((c) => IND.map((i) => [c.key, i] as const));

describe("capability → workforce proposal", () => {
  it.each(CAP_X_IND)("%s in %s: proposes only roles that serve it, in its departments, with no extra tools", (k, industry) => {
    const c = CAPABILITY_BY_KEY.get(k)!;
    const fn = functionFor(c.area, industry);
    const allowed = new Set(rolesFor(c.area, [fn]).map((r) => r.key));
    const bp = generateBlueprint(expandQuick(quickAnswers({ industry, help: [k], email: "none" })));
    expect(bp.agents.length, "the capability produced no agent").toBeGreaterThan(0);
    for (const a of bp.agents) {
      expect(allowed.has(a.roleKey), `${a.roleKey} does not serve ${k}`).toBe(true);
      expect(a.function).toBe(fn);
      // Personalization never widens what a role may do.
      const role = ROLE_BY_KEY.get(a.roleKey)!;
      for (const t of a.tools) expect(role.tools).toContain(t);
      expect(a.roleRisk).toBeLessThanOrEqual(role.risk);
    }
    for (const d of bp.departments) expect(d.key).toBe(FUNCTION_DEPARTMENTS[fn].key);
  });

  const PAIRS = CAPABILITIES.flatMap((a, i) => CAPABILITIES.slice(i + 1).map((b) => [a.key, b.key] as const));
  // Two capabilities may justify a role together (one supplies the demand, the other the team it works in, e.g.
  // management briefings placed in Operations). Allowed = roles triggered by ANY selected demand signal AND working in
  // ANY selected function. A role neither capability justifies is a failure.
  it.each(PAIRS)("multi-capability %s + %s: only roles the selected demand and teams justify", (a, b) => {
    for (const industry of ["other", "consulting"] as IndustryKey[]) {
      const areas = [a, b].map((k) => CAPABILITY_BY_KEY.get(k)!.area);
      const fns = areas.map((x) => functionFor(x, industry));
      const allowed = new Set(areas.flatMap((x) => rolesFor(x, fns)).map((r) => r.key));
      const bp = generateBlueprint(expandQuick(quickAnswers({ industry, help: [a, b], email: "none" })));
      for (const ag of bp.agents) expect(allowed.has(ag.roleKey), `${ag.roleKey} for ${a}+${b} in ${industry}`).toBe(true);
    }
  });
});

// ───────────────────────── Named combinations (examples of the invariants) ─────────────────────────

describe("dimension combinations", () => {
  const top = (ctx: CapabilityContext) => keys(resolveCapabilities(ctx).suggested);

  it("same industry, different business functions → different suggestions", () => {
    const fin = top({ industry: "business_services", functions: ["finance"] });
    const del = top({ industry: "business_services", functions: ["delivery"] });
    expect(fin[0]).toBe("finance");
    expect(del[0]).toBe("projects");
  });

  it("same business function, different industries → the capabilities PLACED in that function lead in each", () => {
    for (const industry of IND) {
      const s = top({ industry, functions: ["hr"] });
      // In a recruitment business, CV screening is client work (Recruitment Services), so an internal HR team
      // gets internal people work only; everywhere else both HR capabilities lead.
      const expected = CAPABILITIES.filter((c) => placementFor(c, industry) === "hr").map((c) => c.key).sort();
      expect(s.slice(0, expected.length).sort(), industry).toEqual(expected);
    }
    expect(top({ industry: "recruitment", functions: ["recruitment"] })[0]).toBe("hiring");
  });

  it("several functions in one workspace are all served", () => {
    const s = top({ industry: "agency", functions: ["finance", "customer_support"] });
    expect(s).toContain("finance");
    expect(s).toContain("support");
  });

  it("an individual with a professional need gets it, without organization-only suggestions", () => {
    const s = top({ workspaceType: "individual", functions: ["research"] });
    expect(s.slice(0, 2).sort()).toEqual(["reports", "research"]); // both capabilities of the research function
    expect(s).not.toContain("hiring");
    expect(s).not.toContain("people_ops");
  });

  it("unknown industry with explicit selections: the selections come first, nothing is invented", () => {
    const r = resolveCapabilities({ industry: "other", selected: ["finance", "support"] });
    expect(keys(r.ranked).slice(0, 2).sort()).toEqual(["finance", "support"]);
  });

  it("an explicit objective can add capabilities the industry would not suggest", () => {
    expect(top({ industry: "recruitment" })).not.toContain("sales");
    expect(top({ industry: "recruitment", objectives: ["grow_revenue"] })).toContain("sales");
  });

  it("incomplete context → neutral", () => {
    expect(resolveCapabilities({}).neutral).toBe(true);
    expect(resolveCapabilities({ industry: "other" }).neutral).toBe(true);
    expect(resolveCapabilities({ workspaceType: "organization" }).neutral).toBe(true);
  });

  it("a function signal always names the function the proposal will staff (placement, not a union of placements)", () => {
    for (const ctx of GRID) for (const s of resolveCapabilities(ctx).ranked)
      for (const sig of s.signals) if (sig.kind === "function") expect(sig.key).toBe(placementFor(s.capability, ctx.industry));
    // A client-recruitment team in a consulting firm does not pull CV screening: there it would be staffed in HR.
    expect(resolveCapabilities({ industry: "consulting", functions: ["recruitment"] }).ranked.find((s) => s.capability.key === "hiring")!.signals.some((x) => x.kind === "function")).toBe(false);
  });
});

describe("precedence edge cases (review finding 3)", () => {
  it("explicit selections count as context and are always suggested, even with a low baseline and no other context", () => {
    for (const k of CAPABILITIES.map((c) => c.key)) {
      for (const ctx of [{ selected: [k] }, { industry: "other" as IndustryKey, selected: [k] }, { workspaceType: "individual" as WorkspaceType, selected: [k] }]) {
        const r = resolveCapabilities(ctx);
        expect(hasContext(ctx)).toBe(true);
        expect(r.neutral).toBe(false);
        expect(keys(r.suggested), `${k} ${JSON.stringify(ctx)}`).toContain(k);
        expect(keys(r.suggested)[0]).toBe(k);
      }
    }
  });

  it("unknown industry + explicit selections: selections first, the rest neutral (no growth assumptions)", () => {
    const r = resolveCapabilities({ industry: "other", selected: ["finance"] });
    expect(keys(r.suggested)[0]).toBe("finance");
    for (const k of keys(r.suggested).slice(1)) expect(GROWTH.has(k)).toBe(false);
  });

  it("multiple objectives are all served, and a capability serving two gets both signals", () => {
    const r = resolveCapabilities({ objectives: ["grow_revenue", "hire_faster"] });
    for (const k of ["sales", "proposals", "hiring", "people_ops"]) expect(keys(r.suggested)).toContain(k);
    const po = resolveCapabilities({ objectives: ["hire_faster", "reduce_admin"] }).ranked.find((s) => s.capability.key === "people_ops")!;
    expect(po.signals.filter((x) => x.kind === "objective")).toHaveLength(2);
  });

  it("duplicate signals count once", () => {
    const once = resolveCapabilities({ industry: "agency", functions: ["finance"], objectives: ["better_reporting"], selected: ["support"] });
    const dup = resolveCapabilities({ industry: "agency", functions: ["finance", "finance"], objectives: ["better_reporting", "better_reporting"], selected: ["support", "support"] });
    expect(dup).toEqual(once);
  });

  it("conflicting context: explicit function beats industry affinity and workspace type", () => {
    const s = keys(resolveCapabilities({ workspaceType: "individual", industry: "recruitment", functions: ["finance"] }).suggested);
    expect(s[0]).toBe("finance");
    expect(s).not.toContain("hiring");      // organization-only, not asked for
    expect(s).not.toContain("people_ops");
    // An explicit objective outside the industry's affinities still counts.
    expect(keys(resolveCapabilities({ industry: "agency", objectives: ["hire_faster"] }).suggested)).toContain("hiring");
  });
});


// ───────────────────────── UP-2: questionnaire rules as metadata (behaviour unchanged) ─────────────────────────


/** The pre-UP-2 implementation, kept verbatim as the oracle. */
function legacyRelevantFunctions(a: PartialAnswers): FunctionKey[] {
  const industry = a.identity?.industry;
  const type = a.identity?.businessType;
  const channels = a.business?.revenueChannels ?? [];
  const out: FunctionKey[] = ["sales", "marketing", "operations", "finance", "hr", "research"];
  if (industry !== "other" || channels.includes("retainers")) out.splice(2, 0, "delivery");
  if (industry === "recruitment") out.push("recruitment");
  if (type === "b2c" || type === "mixed" || industry === "technology" || industry === "business_services") out.push("customer_support");
  if (type === "b2g" || channels.includes("tenders") || industry === "consulting") out.push("proposals");
  return out;
}

describe("UP-2: relevantFunctions from metadata equals the previous code for every combination", () => {
  const CH = REVENUE_CHANNELS.map((c) => c.key);
  const subsets = (xs: string[]) => xs.reduce<string[][]>((acc, x) => acc.concat(acc.map((s) => [...s, x])), [[]]);
  it("industry × business type × every subset of revenue channels", () => {
    let n = 0;
    for (const industry of [undefined, ...IND]) for (const businessType of [undefined, ...BUSINESS_TYPES.map((b) => b.key)]) for (const revenueChannels of subsets(CH)) {
      const a = { identity: { industry, businessType }, business: { revenueChannels } } as PartialAnswers;
      expect(relevantFunctions(a), JSON.stringify(a)).toEqual(legacyRelevantFunctions(a));
      n++;
    }
    expect(n).toBe((IND.length + 1) * (BUSINESS_TYPES.length + 1) * 64);
  });
});
