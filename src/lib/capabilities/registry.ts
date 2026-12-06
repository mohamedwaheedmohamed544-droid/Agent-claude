/**
 * Capability Intelligence Registry (universal personalization, step 1).
 *
 * One registry for "what Nexus can do for a customer", built on the catalogues that already exist instead of
 * competing with them:
 *
 *   - identity, label and demand signals : HELP_AREAS          (src/lib/onboarding/schema.ts) — stable keys
 *   - relevance metadata                 : CAPABILITY_META     (this file) — data, not code branches
 *   - roles                              : ROLES               (src/lib/onboarding/catalog.ts) — DERIVED by trigger
 *   - workflows                          : WORKFLOWS           (catalog.ts) — DERIVED by trigger and role
 *   - skills, tools, risk                : the derived roles   — DERIVED (NSIP stays the skill source of truth)
 *
 * Adding a capability = one HELP_AREAS entry + one CAPABILITY_META entry. Nothing in the onboarding UI, the
 * resolver or the blueprint engine changes. Unit tests fail if the two lists drift apart or if a capability
 * resolves to no role.
 *
 * Relevance metadata never grants anything: permissions, tools and approvals come only from the approved
 * workforce, the agent configuration and the existing approval policy.
 */
import { HELP_AREAS, type Bi, type FunctionKey, type HelpArea, type IndustryKey, type ObjectiveKey } from "../onboarding/schema";
import { ROLES, WORKFLOWS, type RoleDef } from "../onboarding/catalog";

/** Who the workspace is for. "individual" = one person, no company structure. */
export const WORKSPACE_TYPES = ["individual", "team", "organization"] as const;
export type WorkspaceType = (typeof WORKSPACE_TYPES)[number];

export const CAPABILITY_DOMAINS = ["coordination", "knowledge", "growth", "delivery", "finance", "people", "customer", "quality"] as const;
export type CapabilityDomain = (typeof CAPABILITY_DOMAINS)[number];

export interface CapabilityMeta {
  domain: CapabilityDomain;
  /** How useful it is with no context at all (0..1): general work almost everyone does scores high. */
  baseline: number;
  /** Affinity to industries (0..1). An affinity is a hint, never a restriction; absent = no boost. */
  industries: Partial<Record<IndustryKey, number>>;
  /** Objectives it serves. */
  objectives: ObjectiveKey[];
  /** Workspace types it applies to. Others rank it lower; it is never hidden. */
  workspaceTypes: readonly WorkspaceType[];
}

const ALL: readonly WorkspaceType[] = WORKSPACE_TYPES;
const ORG: readonly WorkspaceType[] = ["team", "organization"];

export const CAPABILITY_META: Record<string, CapabilityMeta> = {
  sales:      { domain: "growth",       baseline: 0.2, industries: { consulting: 0.6, agency: 0.8, technology: 0.5 }, objectives: ["grow_revenue"], workspaceTypes: ALL },
  proposals:  { domain: "growth",       baseline: 0.1, industries: { consulting: 1.0 }, objectives: ["grow_revenue"], workspaceTypes: ALL },
  reports:    { domain: "knowledge",    baseline: 0.7, industries: { consulting: 0.8, agency: 0.6, technology: 0.7, recruitment: 0.3, business_services: 0.5 }, objectives: ["better_reporting"], workspaceTypes: ALL },
  research:   { domain: "knowledge",    baseline: 0.6, industries: { consulting: 0.9 }, objectives: ["better_reporting"], workspaceTypes: ALL },
  marketing:  { domain: "growth",       baseline: 0.2, industries: { agency: 1.0, technology: 0.5 }, objectives: ["brand_awareness"], workspaceTypes: ALL },
  admin:      { domain: "coordination", baseline: 0.9, industries: { consulting: 0.5, agency: 0.4, recruitment: 0.4, business_services: 0.8 }, objectives: ["reduce_admin"], workspaceTypes: ALL },
  projects:   { domain: "delivery",     baseline: 0.3, industries: { consulting: 0.7, agency: 0.9, technology: 0.8 }, objectives: ["faster_delivery"], workspaceTypes: ALL },
  operations: { domain: "coordination", baseline: 0.8, industries: { business_services: 1.0 }, objectives: ["reduce_admin"], workspaceTypes: ALL },
  finance:    { domain: "finance",      baseline: 0.3, industries: { business_services: 0.6 }, objectives: ["better_reporting"], workspaceTypes: ALL },
  hiring:     { domain: "people",       baseline: 0.2, industries: { recruitment: 1.0 }, objectives: ["hire_faster"], workspaceTypes: ORG },
  people_ops: { domain: "people",       baseline: 0.2, industries: { recruitment: 0.95 }, objectives: ["hire_faster", "reduce_admin"], workspaceTypes: ORG },
  support:    { domain: "customer",     baseline: 0.3, industries: { technology: 1.0, business_services: 0.4 }, objectives: ["customer_experience"], workspaceTypes: ALL },
  document_review:    { domain: "quality",   baseline: 0.4, industries: { consulting: 0.4, business_services: 0.4 }, objectives: ["faster_delivery", "reduce_admin"], workspaceTypes: ALL },
  market_positioning: { domain: "growth",    baseline: 0.2, industries: { agency: 0.7, technology: 0.3 }, objectives: ["brand_awareness", "grow_revenue"], workspaceTypes: ALL },
  data_upkeep:        { domain: "coordination", baseline: 0.3, industries: { business_services: 0.6 }, objectives: ["reduce_admin", "better_reporting"], workspaceTypes: ALL },
  industry_watch:     { domain: "knowledge", baseline: 0.4, industries: { consulting: 0.5 }, objectives: ["better_reporting"], workspaceTypes: ALL },
};

export interface Capability {
  key: string;
  label: Bi;
  domain: CapabilityDomain;
  /** The business function it is staffed in by default. */
  defaultFunction: FunctionKey;
  /**
   * Industry-specific PLACEMENT (e.g. CV screening is client work, Recruitment Services, for a recruitment business).
   * Placement is not general relevance: use placementFor(capability, industry), never the union of placements.
   */
  placements: Partial<Record<IndustryKey, FunctionKey>>;
  meta: CapabilityMeta;
  /** Engine triggers its demand signals produce (e.g. "task:candidate_screening"). */
  triggers: string[];
  /** Derived: roles the blueprint engine can propose for it. */
  roles: string[];
  /** Derived: blueprint workflows that serve it. */
  workflows: string[];
  /** Derived: union of its roles' skills and tools, and the highest risk level they need. */
  skills: string[];
  tools: string[];
  maxRisk: 0 | 1 | 2 | 3 | 4;
  area: HelpArea;
}

export function capabilityTriggers(a: HelpArea): string[] {
  return [
    ...(a.tasks ?? []).map((k) => `task:${k}`), ...(a.research ?? []).map((k) => `research:${k}`),
    ...(a.reporting ?? []).map((k) => `reporting:${k}`), ...(a.followUps ?? []).map((k) => `followup:${k}`),
  ];
}

/** The function a capability staffs for a given industry (data on the help area, not a code branch). */
export function functionFor(a: HelpArea, industry?: IndustryKey): FunctionKey {
  return (industry && a.functionByIndustry?.[industry]) || a.function;
}
/** Same as functionFor, for a registry entry. The single rule shared by relevance and the workforce proposal. */
export function placementFor(c: Pick<Capability, "area">, industry?: IndustryKey): FunctionKey {
  return functionFor(c.area, industry);
}
/** Every function a capability can be staffed in, across industries (for coverage reports, never for relevance). */
export function allPlacements(c: Pick<Capability, "defaultFunction" | "placements">): FunctionKey[] {
  return [...new Set([c.defaultFunction, ...Object.values(c.placements)])] as FunctionKey[];
}

/** Roles the engine would place for this capability: triggered by its signals and working in one of its functions. */
export function rolesFor(a: HelpArea, functions: readonly FunctionKey[]): RoleDef[] {
  const t = new Set(capabilityTriggers(a));
  return ROLES.filter((r) => r.triggers.some((x) => t.has(x)) && r.functions.some((f) => functions.includes(f)));
}

function build(a: HelpArea): Capability {
  const meta = CAPABILITY_META[a.key];
  if (!meta) throw new Error(`Capability ${a.key} has no CAPABILITY_META entry`);
  const placements = { ...(a.functionByIndustry ?? {}) };
  // Roles over every possible placement: the capability's full potential workforce. A proposal for a given industry
  // uses only rolesFor(area, [functionFor(area, industry)]) (verified by tests).
  const roles = rolesFor(a, [...new Set([a.function, ...Object.values(placements)])] as FunctionKey[]);
  const roleKeys = new Set(roles.map((r) => r.key));
  const t = new Set(capabilityTriggers(a));
  return {
    key: a.key, label: a.label, domain: meta.domain, defaultFunction: a.function, placements, meta, triggers: [...t],
    roles: [...roleKeys],
    workflows: WORKFLOWS.filter((w) => w.triggers.some((x) => t.has(x)) && w.roles.some((r) => roleKeys.has(r))).map((w) => w.key),
    skills: [...new Set(roles.flatMap((r) => r.skills))].sort(),
    tools: [...new Set(roles.flatMap((r) => r.tools))].sort(),
    maxRisk: roles.reduce<Capability["maxRisk"]>((m, r) => (r.risk > m ? r.risk : m), 0),
    area: a,
  };
}

export const CAPABILITIES: Capability[] = HELP_AREAS.map(build);
export const CAPABILITY_BY_KEY = new Map(CAPABILITIES.map((c) => [c.key, c]));
