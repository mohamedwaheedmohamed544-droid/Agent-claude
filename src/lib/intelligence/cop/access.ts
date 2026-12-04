/**
 * Authorization policy (§5.7), pure. P1-D10 (class matrix), P1-D24 option C (approved), P1-D6 Deny (approved).
 *
 * CLASS_POLICY is the single permission table; the §5.3 matrix is a rendering of it. No per-field roles exist. Role
 * comparisons for COP live only here (test AZ12 in PR-1.5).
 */
import type { CopClass, Kind } from "./types";
import { CLASSES, KINDS } from "./types";

export type ClassPolicy = Readonly<Record<CopClass, Readonly<Record<Kind, boolean>>>>;
export type OrgAdminOption = "a" | "b" | "c" | "d";

/** Classes granted to org_admin in linked workspaces, per P1-D24 option (§5.7.3 impact matrix). */
export const ORG_ADMIN_OPTIONS: Readonly<Record<OrgAdminOption, readonly CopClass[]>> = {
  a: ["A", "B", "BT", "C", "D", "E", "F", "OPS"],
  b: ["A", "B", "BT", "C", "E", "F", "OPS"],
  c: ["A", "B", "BT", "C", "F", "OPS"],
  d: ["A", "B"],
};

/** P1-D24, approved by the owner: option C (handover V2 §7.1). */
export const P1_D24: OrgAdminOption = "c";

const DIRECT: Readonly<Record<Exclude<Kind, "org_admin">, readonly CopClass[]>> = {
  viewer: ["A"],
  member: ["A", "B"],
  ws_admin: ["A", "B", "BT", "C", "D", "E", "F", "OPS"],
  ws_owner: ["A", "B", "BT", "C", "D", "E", "F", "OPS"],
};

export function classPolicyFor(option: OrgAdminOption): ClassPolicy {
  const grants: Record<Kind, readonly CopClass[]> = { ...DIRECT, org_admin: ORG_ADMIN_OPTIONS[option] };
  return Object.freeze(Object.fromEntries(CLASSES.map((c) => [c, Object.freeze(Object.fromEntries(KINDS.map((k) => [k, grants[k].includes(c)])))]))) as ClassPolicy;
}

export const CLASS_POLICY: ClassPolicy = classPolicyFor(P1_D24);

/** WRITE_POLICY (§5.7.3): {ws_admin, ws_owner}; org_admin only if P1-D6 = Allow. P1-D6 = Deny (approved). */
export const WRITE_POLICY: ReadonlySet<Kind> = new Set<Kind>(["ws_admin", "ws_owner"]);

export function allowed(cls: CopClass, kind: Kind, policy: ClassPolicy = CLASS_POLICY): boolean {
  return policy[cls]?.[kind] === true;
}

export function classesFor(kind: Kind, policy: ClassPolicy = CLASS_POLICY): CopClass[] {
  return CLASSES.filter((c) => allowed(c, kind, policy));
}

/** Permission set of a kind (§5.7.5 point 1). */
export function permissionSet(kind: Kind, policy: ClassPolicy = CLASS_POLICY, writePolicy: ReadonlySet<Kind> = WRITE_POLICY) {
  const R = classesFor(kind, policy);
  const write = writePolicy.has(kind);
  return { R, write, withdraw: write, versions: R.includes("F"), status: R.includes("OPS") };
}

export type MembershipLike = { role: "owner" | "admin" | "member" | "viewer"; via: "workspace" | "organization" };

/** Kind mapping from the existing getMembership() result (§5.7.2). Null membership = no access (403). */
export function kindOf(m: MembershipLike | null): Kind | null {
  if (!m) return null;
  if (m.via === "organization") return "org_admin";
  return ({ viewer: "viewer", member: "member", admin: "ws_admin", owner: "ws_owner" } as const)[m.role];
}

/** Rank of a kind, for the §5.7.5 rules (org_admin holds rank admin, W4). */
export const KIND_RANK: Readonly<Record<Kind, number>> = { viewer: 0, member: 1, ws_admin: 2, org_admin: 2, ws_owner: 3 };

export interface AccessContext { kind: Kind; policy?: ClassPolicy }
