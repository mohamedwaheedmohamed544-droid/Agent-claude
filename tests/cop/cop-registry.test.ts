/** COP V7.5 §8.1: PM1, PM2, PM6, PM9, PM10, PM14, PM16 (PR-1.1). */
import { describe, expect, it } from "vitest";
import { z } from "zod";
import {
  FIELD_REGISTRY, INTERNAL_ONLY, INTERNAL_PROFILE_LEAVES, PUBLIC_LEAVES, PUBLIC_PATH_MAP, RegistryError, defineRegistry, definePathMap,
  schemaLeafPaths,
} from "@/lib/intelligence/cop/fields";
import { projectCop } from "@/lib/intelligence/cop/project";
import { CopResponseSchema, CopVersionsResponseSchema } from "@/lib/intelligence/cop/schema";
import { adminResponse } from "./fixtures";
import type { Json } from "./helpers";

/** PM1 as a function, so the meta-tests can run it against extended schemas. */
function bijection(schemas: z.ZodType[], registry: Record<string, string>): string[] {
  const leaves = new Set(schemas.flatMap((s) => schemaLeafPaths(s)));
  const errors: string[] = [];
  for (const l of leaves) if (!(l in registry)) errors.push(`public leaf has no class: ${l}`);
  for (const r of Object.keys(registry)) if (!leaves.has(r)) errors.push(`registry entry has no schema leaf: ${r}`);
  return errors;
}

describe("PM1 public schema ⇔ registry bijection", () => {
  it("the public leaf paths equal the FIELD_REGISTRY keys exactly", () => {
    expect(bijection([CopResponseSchema, CopVersionsResponseSchema], FIELD_REGISTRY)).toEqual([]);
    expect(PUBLIC_LEAVES.size).toBe(Object.keys(FIELD_REGISTRY).length);
  });
});

describe("PM2 builder ⇔ internal schema", () => {
  it("every internal leaf of the stored payload is a PUBLIC_PATH_MAP source or INTERNAL_ONLY", () => {
    const sources = new Set(Object.values(PUBLIC_PATH_MAP).filter((s) => s.startsWith("profile:")).map((s) => s.slice(8)));
    const missing = INTERNAL_PROFILE_LEAVES.filter((l) => !sources.has(l) && !INTERNAL_ONLY.has(`profile:${l}`));
    expect(missing).toEqual([]);
  });
});

describe("PM6 / PM16 meta-tests: an unregistered public field fails deterministically", () => {
  const nested = CopResponseSchema.extend({
    profile: CopResponseSchema.shape.profile.extend({
      industry: z.strictObject({ value: z.strictObject({ key: z.string(), detail: z.string().optional(), extra: z.string() }).nullable(), origin: z.string(), confidence: z.number(), source: z.string(), updatedAt: z.string().nullable() }),
    }),
  });
  const arrayEl = CopResponseSchema.extend({
    facts: z.array(z.strictObject({ ...CopResponseSchema.shape.facts.element.shape, extraEl: z.string() })),
  });
  const newField = CopResponseSchema.extend({
    profile: CopResponseSchema.shape.profile.extend({ newField: z.strictObject({ value: z.string() }) }),
  });

  it("PM6: PM1 names the unregistered nested field and the unregistered array-element field", () => {
    expect(bijection([nested], FIELD_REGISTRY)).toContain("public leaf has no class: profile.industry.value.extra");
    expect(bijection([arrayEl], FIELD_REGISTRY)).toContain("public leaf has no class: facts[].extraEl");
  });

  it("PM6: projectCop returns 500 for input containing either field", () => {
    const base = adminResponse();
    const withNested = structuredClone(base) as Json;
    withNested.profile.industry.value.extra = "x";
    const withEl = structuredClone(base) as Json;
    withEl.facts[0].extraEl = "x";
    for (const bad of [withNested, withEl]) {
      expect(() => projectCop(bad, { kind: "ws_owner" }, { log: () => {} })).toThrow(expect.objectContaining({ status: 500, code: "cop_projection_error" }));
    }
  });

  it("PM16: a new public field without a registry entry or map source fails PM1 and PM10, naming the exact path", () => {
    expect(bijection([newField], FIELD_REGISTRY)).toContain("public leaf has no class: profile.newField.value");
    const leaves = new Set([...PUBLIC_LEAVES, "profile.newField.value"]);
    expect(() => definePathMap(Object.entries(PUBLIC_PATH_MAP), FIELD_REGISTRY, leaves)).toThrow("public leaf has no source: profile.newField.value");
  });
});

describe("PM9 path grammar and registry validation", () => {
  it.each([
    ["malformed", [["profile..x", "A"]]],
    ["leading digit", [["1profile.x", "A"]]],
    ["wildcard", [["profile.*", "A"]]],
    ["index", [["facts[0].key", "A"]]],
    ["regex", [["profile.(a|b)", "A"]]],
    ["duplicate", [["a.b", "A"], ["a.b", "B"]]],
    ["leaf/prefix conflict", [["a.b", "A"], ["a.b.c", "A"]]],
    ["leaf/array prefix conflict", [["a", "A"], ["a[].b", "A"]]],
    ["unknown class", [["a.b", "Z"]]],
  ] as const)("rejects %s", (_n, entries) => {
    expect(() => defineRegistry(entries as never)).toThrow(RegistryError);
  });
  it("accepts nested arrays", () => {
    expect(defineRegistry([["a[].b[].c", "A"], ["facts[].changedBy.id", "E"], ["x.y[]", "A"]])).toBeTruthy();
  });
});

describe("PM10 PUBLIC_PATH_MAP validation", () => {
  const reg = defineRegistry([["a.b", "A"], ["a.c", "A"]]);
  const leaves = new Set(["a.b", "a.c"]);
  it("accepts one source per leaf", () => {
    expect(definePathMap([["a.b", "profile:x"], ["a.c", "profile:y"]], reg, leaves)).toBeTruthy();
  });
  it.each([
    ["a leaf with two sources", [["a.b", "profile:x"], ["a.b", "profile:z"], ["a.c", "profile:y"]], "more than one source"],
    ["a leaf with no source", [["a.b", "profile:x"]], "has no source: a.c"],
    ["a duplicated source", [["a.b", "profile:x"], ["a.c", "profile:x"]], "duplicate source"],
    ["an internal source", [["a.b", "row:inputs_hash"], ["a.c", "profile:y"]], "internal-only"],
    ["a path missing from the registry", [["a.b", "profile:x"], ["a.c", "profile:y"], ["a.d", "profile:w"]], "no registry entry"],
    ["an unknown computed value", [["a.b", "computed:secret"], ["a.c", "profile:y"]], "unknown computed"],
  ] as const)("rejects %s", (_n, entries, msg) => {
    expect(() => definePathMap(entries as never, reg, leaves)).toThrow(msg);
  });
  it("the production map: every public leaf has exactly one source and none is internal", () => {
    const sources = Object.values(PUBLIC_PATH_MAP);
    expect(new Set(sources).size).toBe(sources.length);
    expect(sources.filter((s) => INTERNAL_ONLY.has(s))).toEqual([]);
    expect(Object.keys(PUBLIC_PATH_MAP).sort()).toEqual([...PUBLIC_LEAVES].sort());
  });
});

describe("PM14 no dynamic keys", () => {
  it("the public schemas contain no z.record", () => {
    expect(() => schemaLeafPaths(CopResponseSchema)).not.toThrow();
    expect(() => schemaLeafPaths(CopVersionsResponseSchema)).not.toThrow();
  });
  it("a z.record anywhere is refused", () => {
    expect(() => schemaLeafPaths(z.object({ a: z.object({ b: z.record(z.string(), z.string()) }) }))).toThrow("dynamic keys");
  });
});
