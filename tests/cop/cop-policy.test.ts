/** COP V7.5 §8.17, pure-policy part (PR-1.1): AZ1–AZ6c, AZ9, AZ22 (classes), AZ24, AZ38; §5.7.5 permission sets. */
import { describe, expect, it } from "vitest";
import {
  CLASS_POLICY, KIND_RANK, ORG_ADMIN_OPTIONS, P1_D24, WRITE_POLICY, allowed, classPolicyFor, classesFor, kindOf, permissionSet,
} from "@/lib/intelligence/cop/access";
import { FIELD_REGISTRY } from "@/lib/intelligence/cop/fields";
import { projectCop } from "@/lib/intelligence/cop/project";
import { CLASSES, KINDS, type Kind } from "@/lib/intelligence/cop/types";
import { adminResponse } from "./fixtures";
import { leaves } from "./helpers";

const ALL = ["A", "B", "BT", "C", "D", "E", "F", "OPS"];
const classesInBody = (body: unknown) => new Set([...leaves(body)].map((p) => FIELD_REGISTRY[p]).filter(Boolean));

describe("class grants per kind (AZ1–AZ4)", () => {
  it("AZ1 viewer: class A only; no versions, no write", () => {
    expect(classesFor("viewer")).toEqual(["A"]);
    expect(permissionSet("viewer")).toMatchObject({ versions: false, write: false, status: false });
  });
  it("AZ2 member: A and B; no versions, no write", () => {
    expect(classesFor("member")).toEqual(["A", "B"]);
    expect(permissionSet("member")).toMatchObject({ versions: false, write: false });
  });
  it.each(["ws_admin", "ws_owner"] as const)("AZ3/AZ4 %s: every class, versions, status and write", (k) => {
    expect(classesFor(k)).toEqual(ALL);
    expect(permissionSet(k)).toMatchObject({ versions: true, status: true, write: true, withdraw: true });
  });
  it("the serialized projection contains exactly the granted classes (expected sets computed from CLASS_POLICY)", () => {
    for (const kind of KINDS) expect([...classesInBody(projectCop(adminResponse(), { kind }))].sort()).toEqual(classesFor(kind).sort());
  });
});

describe("org_admin (AZ5, AZ22, P1-D24)", () => {
  it("the approved option is C: A, B, BT, C, F, OPS; no D (sensitive data) and no E (provenance, actors)", () => {
    expect(P1_D24).toBe("c");
    expect(classesFor("org_admin")).toEqual(["A", "B", "BT", "C", "F", "OPS"]);
  });
  it.each(["a", "b", "c", "d"] as const)("AZ22 option (%s): the body contains exactly the impact-matrix classes", (opt) => {
    const policy = classPolicyFor(opt);
    const body = projectCop(adminResponse(), { kind: "org_admin", policy });
    expect([...classesInBody(body)].sort()).toEqual([...ORG_ADMIN_OPTIONS[opt]].sort());
  });
  it("AZ5 rerun with a policy denying D and E: D and E absent, the rest present", () => {
    const body = projectCop(adminResponse(), { kind: "org_admin", policy: classPolicyFor("c") });
    const got = classesInBody(body);
    expect(got.has("D") || got.has("E")).toBe(false);
    for (const c of ["A", "B", "BT", "C", "F", "OPS"]) expect(got.has(c as never)).toBe(true);
  });
});

describe("AZ9 / AZ38 policy invariants", () => {
  for (const opt of ["a", "b", "c", "d"] as const) {
    const p = classPolicyFor(opt);
    const sub = (x: Kind, y: Kind) => CLASSES.every((c) => !allowed(c, x, p) || allowed(c, y, p));
    it(`option (${opt}): total; viewer ⊆ member ⊆ ws_admin ⊆ ws_owner; member ⊆ org_admin ⊆ ws_admin`, () => {
      for (const c of CLASSES) for (const k of KINDS) expect(typeof p[c][k]).toBe("boolean");
      expect(sub("viewer", "member") && sub("member", "ws_admin") && sub("ws_admin", "ws_owner")).toBe(true);
      expect(sub("member", "org_admin")).toBe(true);
      expect(sub("org_admin", "ws_admin")).toBe(true); // AZ38
    });
  }
  it("WRITE_POLICY ⊆ {ws_admin, ws_owner, org_admin}; P1-D6 Deny (approved): org_admin cannot write", () => {
    expect([...WRITE_POLICY].sort()).toEqual(["ws_admin", "ws_owner"]);
    expect(permissionSet("org_admin")).toMatchObject({ write: false, withdraw: false, versions: true, status: true });
  });
  it("there is no per-field role: the registry holds classes only", () => {
    for (const cls of Object.values(FIELD_REGISTRY)) expect(ALL).toContain(cls);
  });
  it("CLASS_POLICY is frozen", () => {
    expect(Object.isFrozen(CLASS_POLICY)).toBe(true);
    expect(Object.isFrozen(CLASS_POLICY.A)).toBe(true);
  });
});

describe("kind mapping from getMembership() (§5.7.2; AZ6, AZ6b, AZ6c, AZ14, AZ15, AZ24)", () => {
  it.each([
    [{ role: "viewer", via: "workspace" }, "viewer"],
    [{ role: "member", via: "workspace" }, "member"],
    [{ role: "admin", via: "workspace" }, "ws_admin"], // AZ6b: tie goes to the workspace (merge())
    [{ role: "owner", via: "workspace" }, "ws_owner"], // AZ6c
    [{ role: "admin", via: "organization" }, "org_admin"], // AZ5, AZ6 (org admin + direct member → merge() gives organization)
  ] as const)("%o → %s", (m, kind) => {
    expect(kindOf(m)).toBe(kind);
  });
  it("no membership → no kind (403)", () => {
    expect(kindOf(null)).toBeNull();
  });
  it("org_admin holds rank admin (W4); kind changes at the same rank never raise access", () => {
    expect(KIND_RANK.org_admin).toBe(KIND_RANK.ws_admin);
  });
});
