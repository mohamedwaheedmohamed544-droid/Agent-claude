/** COP V7.5 §1, §2, §3.5 builder rules and §8.20 G1–G3 (PR-1.1): P1-D2, P1-D2a, P1-D26. */
import { readFileSync, readdirSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { CopInputError, buildCop, computeNeedsConfirmation, inputsWithinContract } from "@/lib/intelligence/cop/build";
import { FACT_KEYS, parseFactValue } from "@/lib/intelligence/cop/facts-schema";
import { diffCop, hashCop } from "@/lib/intelligence/cop/hash";
import { isUserConfirmed } from "@/lib/intelligence/cop/provenance";
import { ATTRIBUTE_KEYS, CopProfileSchema } from "@/lib/intelligence/cop/schema";
import { ORIGIN_CONFIDENCE } from "@/lib/intelligence/cop/types";
import { quickAnswers } from "../onboarding-fixtures";
import { FACTS, PROFILES, T0, factRows, fact, inputs } from "./fixtures";

const ctx = (over: Parameters<typeof inputs>[0] = {}) => buildCop(inputs(over)).attributes.workspaceContext;

describe("§1 workspaceContext: only from a confirmed Fact", () => {
  it.each([
    ["ONB-2 workspace type 'organization'", { answers: quickAnswers({ workspaceType: "organization" }) }],
    ["ONB-2 workspace type 'individual'", { answers: quickAnswers({ workspaceType: "individual", companyName: "", size: undefined }) }],
    ["organization size 100+", { answers: quickAnswers({ size: "100+" }) }],
    ["member count 1", { memberCount: 1 }],
    ["member count 400", { memberCount: 400 }],
    ["organization link", { organizationLinked: true }],
    ["no answers at all", { answers: null }],
  ] as const)("never inferred from %s", (_n, over) => {
    expect(ctx(over as never)).toMatchObject({ value: "unspecified", origin: "default", confidence: 0 });
  });
  it("a confirmed Fact sets it, with origin confirmed and confidence 1", () => {
    expect(ctx({ facts: factRows([fact("workspaceContext", "Team ")]) })).toMatchObject({ value: "team", origin: "confirmed", confidence: 1, source: "facts", updatedAt: T0 });
  });
  it("withdrawing returns it to unspecified", () => {
    expect(ctx({ facts: factRows([fact("workspaceContext", null, { state: "withdrawn" })]) })).toMatchObject({ value: "unspecified", origin: "default" });
  });
});

describe("§2 provenance rules", () => {
  const a = PROFILES.organization().attributes;
  it("default-equal rule: country SA and timezone Asia/Riyadh are unverified, never provided", () => {
    expect(a.country).toMatchObject({ value: "SA", origin: "unverified", confidence: 0.5 });
    expect(buildCop(inputs({ timezone: "Asia/Riyadh" })).attributes.timezone).toMatchObject({ origin: "unverified", source: "settings" });
    expect(buildCop(inputs({ answers: quickAnswers({ country: "AE" }) })).attributes.country.origin).toBe("provided");
    expect(a.timezone).toMatchObject({ value: "Asia/Dubai", origin: "provided" });
    expect(buildCop(inputs({ timezone: null })).attributes.timezone).toMatchObject({ value: null, origin: "default" });
  });
  it("required fields with no default are provided", () => {
    for (const k of ["industry", "organizationSize", "language", "focusAreas", "systems"] as const) expect(a[k].origin, k).toBe("provided");
  });
  it("fields the quick sign-up leaves empty are default", () => {
    for (const k of ["offerings", "targetCustomers", "priorities", "sensitiveData"] as const) expect(a[k]).toMatchObject({ origin: "default", confidence: 0, source: "none" });
  });
  it("tasks (from help areas) and functions derived from help areas are inferred at 0.6; the calendar copy is inferred", () => {
    expect(a.tasks).toMatchObject({ origin: "inferred", confidence: 0.6 });
    expect(a.functions).toMatchObject({ origin: "inferred", confidence: 0.6 });
    expect(a.systems.value).toEqual([{ category: "email", tool: "microsoft_365", origin: "provided" }, { category: "calendar", tool: "microsoft_365", origin: "inferred" }]);
  });
  it("functions the customer chose themselves are provided", () => {
    const f = buildCop(inputs({ answers: quickAnswers({ functions: ["sales"], help: [], customNeeds: "Bespoke reporting" }) })).attributes.functions;
    expect(f).toMatchObject({ value: [{ key: "sales", status: "internal" }], origin: "provided" });
  });
  it("an individual without a size gets no invented size", () => {
    expect(PROFILES.individual().attributes.organizationSize).toMatchObject({ value: null, origin: "default" });
  });
  it("platform observations are system at 1.0 and never in needsConfirmation", () => {
    for (const k of ["connectedIntegrations", "departments", "memberCount", "organizationLinked", "completeness"] as const) expect(a[k]).toMatchObject({ origin: "system", confidence: 1 });
    expect(computeNeedsConfirmation(PROFILES.organization())).toEqual(["country", "functions", "tasks"]);
  });
  it("confidence is fixed by origin everywhere", () => {
    for (const f of Object.values(PROFILES)) for (const k of ATTRIBUTE_KEYS) {
      const x = f().attributes[k];
      expect(x.confidence, k).toBe(ORIGIN_CONFIDENCE[x.origin]);
    }
  });
  it("an 'other' industry keeps the customer's words as industry.detail (class BT)", () => {
    expect(PROFILES.otherIndustry().attributes.industry.value).toEqual({ key: "other", detail: "Marine surveying" });
  });
});

describe("§3.5 Facts values", () => {
  it.each([
    ["workspaceContext", " TEAM ", "team"], ["country", "sa", "SA"], ["language", " EN", "en"], ["organizationSize", " 10-24 ", "10-24"],
    ["timezone", "asia/riyadh", "Asia/Riyadh"], ["industry", { key: " Consulting ", detail: "  public   sector " }, { key: "consulting", detail: "public sector" }],
    ["industry", { key: "consulting", detail: "   " }, { key: "consulting" }],
  ])("%s %o normalizes to %o", (k, v, out) => {
    expect(parseFactValue(k, v)).toEqual(out);
  });
  it.each([
    ["workspaceContext", "unspecified"], ["workspaceContext", "organization"], ["country", "US"], ["timezone", "Mars/Base"],
    ["industry", { key: "consulting", extra: 1 }], ["industry", { key: "consulting", detail: "a\u0007b" }], ["industry", { key: "consulting", detail: "x".repeat(121) }],
    ["industry", "consulting"], ["language", "fr"], ["organizationSize", 10], ["seventhKey", "x"],
  ])("%s %o is invalid", (k, v) => {
    expect(parseFactValue(k, v)).toBeNull();
  });
  it("the allow-list is the six proposed keys (P1-D8)", () => {
    expect([...FACT_KEYS]).toEqual(["workspaceContext", "country", "timezone", "language", "industry", "organizationSize"]);
  });
  it("a stored value that is no longer valid is treated as absent, flagged and logged — never thrown (normal build, LIM-5)", () => {
    const flagged: string[] = [];
    const p = buildCop(inputs({ facts: factRows([fact("country", "ZZ")]) }), { onInvalidFact: (k) => flagged.push(k) });
    expect(p.attributes.country).toMatchObject({ value: "SA", origin: "unverified" });
    expect(flagged).toEqual(["country"]);
    expect(computeNeedsConfirmation(p, factRows([fact("organizationSize", "huge")]))).toContain("organizationSize");
  });
});

describe("§8.20 provenance semantics", () => {
  it("G1: system attributes are never user-confirmed; nothing is confirmed without a current Facts row", () => {
    for (const [name, f] of Object.entries(PROFILES)) {
      const p = f();
      for (const k of ATTRIBUTE_KEYS) {
        const x = p.attributes[k];
        if (x.origin === "system") expect(isUserConfirmed(x)).toBe(false);
        if (isUserConfirmed(x)) expect(name, k).toBe("withFacts");
      }
    }
    const confirmed = ATTRIBUTE_KEYS.filter((k) => isUserConfirmed(PROFILES.withFacts().attributes[k]));
    expect(confirmed).toEqual(["workspaceContext", "industry", "organizationSize"]); // country was withdrawn
  });
  it("G2: no COP module or consumer decides confirmation by comparing confidence", () => {
    const dir = path.join(process.cwd(), "src/lib/intelligence/cop");
    const offenders = readdirSync(dir).filter((f) => f.endsWith(".ts") && f !== "build.ts").filter((f) => {
      const src = readFileSync(path.join(dir, f), "utf8");
      return /confidence\s*(>=|<=|>|<|===|==|!==|!=)/.test(src) || /[=!]==?\s*1(\.0)?\b(?!\d)/.test(src);
    });
    expect(offenders).toEqual([]);
  });
  it("G3: no system attribute is confirmable (the Facts allow-list holds no system attribute)", () => {
    const systemAttrs = ATTRIBUTE_KEYS.filter((k) => PROFILES.organization().attributes[k].origin === "system");
    expect(systemAttrs.filter((k) => (FACT_KEYS as readonly string[]).includes(k))).toEqual([]);
  });
});

describe("builder contract (P_inputs, P_build)", () => {
  it("every fixture's output strict-parses (PM2 / P_build)", () => {
    for (const f of Object.values(PROFILES)) expect(CopProfileSchema.safeParse(f()).success).toBe(true);
  });
  it("answers outside the schema fail the build (the refresh FAILS; NR13 EQUAL)", () => {
    expect(() => buildCop(inputs({ answers: { ...quickAnswers(), industry: "space_mining" } }))).toThrow(CopInputError);
  });
  it("P_inputs is strict: unknown Facts key, out-of-domain Facts value, unknown answers enum, wrong input type", () => {
    expect(inputsWithinContract(inputs())).toBe(true);
    expect(inputsWithinContract(inputs({ facts: [{ key: "seventh", state: "confirmed", value: "x", revision: 1, changedAt: T0 }] }))).toBe(false);
    expect(inputsWithinContract(inputs({ facts: factRows([fact("country", "ZZ")]) }))).toBe(false);
    expect(inputsWithinContract(inputs({ answers: { ...quickAnswers(), language: "fr" } }))).toBe(false);
    expect(inputsWithinContract({ ...inputs(), memberCount: "4" })).toBe(false);
    expect(() => buildCop(inputs({ facts: factRows([fact("country", "ZZ")]) }), { strict: true })).toThrow(CopInputError);
  });
});

describe("hashCop / diffCop", () => {
  it("the hash ignores computedAt and changes with content", () => {
    const a = PROFILES.organization();
    const b = buildCop(inputs({ observedAt: "2026-12-03T00:00:00.000Z" }));
    const withSystemChange = buildCop(inputs({ memberCount: 9 }));
    expect(hashCop({ ...a, computedAt: "2020-01-01T00:00:00.000Z" })).toBe(hashCop(a));
    expect(hashCop(withSystemChange)).not.toBe(hashCop(a));
    expect(hashCop(b)).not.toBe(hashCop(a)); // system attributes carry observedAt as updatedAt
  });
  it("the diff lists exactly the changed attributes", () => {
    const d = diffCop(PROFILES.organization(), PROFILES.withFacts());
    expect(Object.keys(d.after).sort()).toEqual(["completeness", "industry", "organizationLinked", "organizationSize", "workspaceContext"]);
    expect(d.before.workspaceContext!.value).toBe("unspecified");
  });
  it("FACTS fixture sanity", () => expect(FACTS).toHaveLength(4));
});
