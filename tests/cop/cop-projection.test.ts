/** COP V7.5 §8.1 PM3–PM5, PM7, PM11–PM13, PM15 (PR-1.1): projectCop against CLASS_POLICY. */
import { describe, expect, it } from "vitest";
import { CLASS_POLICY, type OrgAdminOption, allowed, classPolicyFor } from "@/lib/intelligence/cop/access";
import { FIELD_REGISTRY } from "@/lib/intelligence/cop/fields";
import { assertSerialized, pathVerdict, projectCop } from "@/lib/intelligence/cop/project";
import { CopVersionsResponseSchema } from "@/lib/intelligence/cop/schema";
import { diffCop } from "@/lib/intelligence/cop/hash";
import { KINDS, type Kind } from "@/lib/intelligence/cop/types";
import { PROFILES, T0, adminResponse, extras, fullProfile } from "./fixtures";
import { buildAdminResponse } from "@/lib/intelligence/cop/response";
import { type Json, leaves } from "./helpers";

const silent = { log: () => {} };
const fixtures = Object.entries(PROFILES).map(([name, f]) => [name, buildAdminResponse(f(), extras())] as const)
  .concat([["full", adminResponse()] as const, ["failingDegraded", adminResponse(fullProfile(), { queue: "failing", servability: "unservable", compatibility: "incompatible", persisted: false, version: null, stale: null })] as const]);

describe("PM3 / PM4 projection ⇔ policy, for every kind and fixture", () => {
  for (const [name, resp] of fixtures) {
    for (const kind of KINDS) {
      it(`${name} × ${kind}: exactly the allowed, populated leaves`, () => {
        const out = projectCop(resp, { kind });
        const got = leaves(out);
        const ok = (p: string) => pathVerdict(p, { kind }, FIELD_REGISTRY, !(p in FIELD_REGISTRY)) === true;
        for (const p of got) expect(ok(p), p).toBe(true); // PM3
        const expected = [...leaves(resp)].filter(ok); // PM4
        expect([...got].sort()).toEqual(expected.sort());
      });
    }
  }
});

describe("PM5 omission is absence; containers are pruned", () => {
  it("viewer: no meta, no needsConfirmation, no confidence, no class B attribute", () => {
    const v = projectCop<Json>(adminResponse(), { kind: "viewer" });
    expect("meta" in v).toBe(false);
    expect("needsConfirmation" in v).toBe(false);
    expect("confidence" in v.profile.workspaceContext).toBe(false);
    expect("functions" in v.profile).toBe(false);
    expect("detail" in v.profile.industry.value).toBe(false);
    expect(JSON.stringify(v)).not.toContain("null,\"origin\":\"default\",\"confidence");
  });
  it("member: class A confidence present, no B-text, C, D, E, F or OPS", () => {
    const m = projectCop<Json>(adminResponse(), { kind: "member" });
    expect(m.profile.workspaceContext.confidence).toBe(1);
    for (const k of ["offerings", "targetCustomers", "connectedIntegrations", "departments", "memberCount", "organizationLinked", "systems", "sensitiveData"]) expect(k in m.profile).toBe(false);
    expect("source" in m.profile.functions).toBe(false);
    expect("meta" in m).toBe(false);
  });
});

describe("PM7 exact projections (§5.4)", () => {
  const resp = adminResponse();
  it.each(["viewer", "member", "ws_admin"] as const)("%s", (kind) => {
    expect(projectCop(resp, { kind })).toMatchSnapshot();
  });
  it("ws_owner is identical to ws_admin", () => {
    expect(projectCop(resp, { kind: "ws_owner" })).toEqual(projectCop(resp, { kind: "ws_admin" }));
  });
  it.each(["a", "b", "c", "d"] as const)("org_admin under P1-D24 option (%s)", (option: OrgAdminOption) => {
    expect(projectCop(resp, { kind: "org_admin", policy: classPolicyFor(option) })).toMatchSnapshot();
  });
  it("the production policy is option C (approved): org_admin sees no class D or E", () => {
    const o = projectCop<Json>(resp, { kind: "org_admin" });
    expect(o).toEqual(projectCop(resp, { kind: "org_admin", policy: classPolicyFor("c") }));
    expect("sensitiveData" in o.profile).toBe(false);
    expect("needsConfirmation" in o).toBe(false);
    expect(o.facts.every((f: Record<string, unknown>) => !("revision" in f) && !("changedBy" in f))).toBe(true);
    expect(o.meta.refreshStatus).toBe("ok");
  });
});

describe("PM11 unknown input field → whole-response 500, no partial body", () => {
  const cases: Array<[string, (r: Json) => void]> = [
    ["top level", (r) => { r.debug = "x"; }],
    ["nested", (r) => { r.profile.country.note = "x"; }],
    ["inside an array element", (r) => { r.facts[0].internal = "x"; }],
    ["inside a value array element", (r) => { r.profile.systems.value[0].secret = "x"; }],
  ];
  for (const [name, mutate] of cases) {
    it(name, () => {
      const r = structuredClone(adminResponse()) as Json;
      mutate(r);
      for (const kind of KINDS) {
        let result: unknown = "unset";
        try { result = projectCop(r, { kind }, silent); } catch (e) { expect(e).toMatchObject({ status: 500, code: "cop_projection_error" }); }
        expect(result).toBe("unset");
      }
    });
  }
});

describe("PM12 nested arrays", () => {
  it("nested objects in facts[], arrays of primitives, empty arrays, elements with no authorized leaves", () => {
    const resp = buildAdminResponse(PROFILES.noAnswers(), extras({ facts: [] }));
    const admin = projectCop<Json>(resp, { kind: "ws_admin" });
    expect(admin.profile.departments.value).toEqual([]); // authorized empty array stays []
    expect(admin.facts).toEqual([]);
    const member = projectCop<Json>(resp, { kind: "member" });
    expect("departments" in member.profile).toBe(false); // unauthorized array is absent
    expect(member.profile.focusAreas.value).toEqual([]);
    const full = projectCop<Json>(adminResponse(), { kind: "ws_admin" });
    expect(full.facts[0].changedBy).toEqual({ id: expect.any(String), name: "Sara" });
  });
  it("arrays inside array elements and elements dropped when nothing in them is authorized (versions response)", () => {
    const before = PROFILES.organization();
    const after = PROFILES.withFacts();
    const versions = { versions: [
      { version: 2, reason: "facts", createdAt: T0, diff: diffCop(before, after) },
      { version: 1, reason: "initial", createdAt: T0 },
    ] };
    const opts = { schema: CopVersionsResponseSchema };
    const admin = projectCop<Json>(versions, { kind: "ws_admin" }, opts);
    expect(admin.versions).toHaveLength(2);
    expect(admin.versions[0].diff.after.workspaceContext.value).toBe("team");
    // A member has no class F: the second element has only F leaves and is dropped; the first keeps only A/B diff leaves.
    const member = projectCop<Json>(versions, { kind: "member" }, opts);
    expect(member.versions).toHaveLength(1);
    expect("version" in member.versions[0]).toBe(false);
    expect("source" in member.versions[0].diff.after.workspaceContext).toBe(false);
    // Diff leaves are filtered by class: org_admin (option C) never sees class D or E inside diffs.
    const org = projectCop<Json>({ versions: [{ version: 3, reason: "refresh", createdAt: T0, diff: { before: { sensitiveData: before.attributes.sensitiveData }, after: { sensitiveData: { ...before.attributes.sensitiveData, value: ["financial"] } } } }] }, { kind: "org_admin" }, opts);
    expect(JSON.stringify(org)).not.toContain("financial");
  });
});

describe("PM13 optional, nullable and absent", () => {
  it("absent stays absent; null only when authorized; unauthorized never null", () => {
    const resp = buildAdminResponse(PROFILES.noAnswers(), extras({ stale: null }));
    const admin = projectCop<Json>(resp, { kind: "ws_admin" });
    expect("compatibility" in admin.meta).toBe(false); // optional, no data
    expect(admin.meta.stale).toBeNull(); // authorized nullable null
    expect(admin.profile.industry.value).toBeNull();
    const viewer = projectCop<Json>(resp, { kind: "viewer" });
    expect(viewer.profile.industry.value).toBeNull(); // class A null, authorized
    const member = projectCop<Json>(resp, { kind: "member" });
    expect("targetCustomers" in member.profile).toBe(false); // unauthorized nullable → absent
    expect("meta" in member).toBe(false);
  });
});

describe("PM15 serialized re-check", () => {
  it("a Date in the admin response fails with 500", () => {
    const r = structuredClone(adminResponse()) as Json;
    r.meta.computedAt = new Date(T0);
    expect(() => projectCop(r, { kind: "ws_admin" }, silent)).toThrow(expect.objectContaining({ code: "cop_projection_error" }));
  });
  it("an object with toJSON that would introduce a key fails with 500", () => {
    const r = structuredClone(adminResponse()) as Json;
    class Actor { constructor(public id: string, public name: string) {} toJSON() { return { id: this.id, name: this.name, lease_token: "SENTINEL" }; } }
    r.facts[0].changedBy = new Actor(r.facts[0].changedBy.id, "Sara");
    expect(() => projectCop(r, { kind: "ws_admin" }, silent)).toThrow(expect.objectContaining({ code: "cop_projection_error" }));
  });
  it("assertSerialized rejects an internal key and an unallowed leaf", () => {
    expect(() => assertSerialized({ profile: { country: { value: "SA" } }, inputs_hash: "x" }, { kind: "ws_admin" }, silent)).toThrow();
    expect(() => assertSerialized({ meta: { version: 3 } }, { kind: "member" }, silent)).toThrow();
    expect(() => assertSerialized({ profile: { country: { value: "SA" } } }, { kind: "viewer" }, silent)).not.toThrow();
  });
  it("the error carries paths only, never values", () => {
    const r = structuredClone(adminResponse()) as Json;
    r.profile.country.note = "SECRET-VALUE";
    const logged: unknown[] = [];
    try { projectCop(r, { kind: "ws_admin" }, { log: (_e, d) => logged.push(d) }); } catch (e) { expect(JSON.stringify(e)).not.toContain("SECRET-VALUE"); expect((e as Error).message).not.toContain("SECRET"); }
    expect(JSON.stringify(logged)).not.toContain("SECRET-VALUE");
    expect(JSON.stringify(logged)).toContain("profile");
  });
});

describe("AZ32 status visibility (pure part)", () => {
  const resp = adminResponse(fullProfile(), { queue: "failing", servability: "unservable" });
  it.each([["viewer", false], ["member", false], ["ws_admin", true], ["ws_owner", true], ["org_admin", true]] as Array<[Kind, boolean]>)("%s sees status: %s", (kind, sees) => {
    const out = projectCop<Json>(resp, { kind });
    if (sees) expect(out.meta).toMatchObject({ refreshStatus: "failing", conditions: ["degraded", "failing"] });
    else expect(out.meta?.refreshStatus).toBeUndefined();
  });
  it("org_admin under option (d) does not see status", () => {
    expect(projectCop<Json>(resp, { kind: "org_admin", policy: classPolicyFor("d") }).meta).toBeUndefined();
  });
});

it("CLASS_POLICY is the production policy used by default", () => {
  expect(allowed("D", "org_admin")).toBe(CLASS_POLICY.D.org_admin);
});
