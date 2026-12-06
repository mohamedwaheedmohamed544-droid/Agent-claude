/** Shared COP fixtures (PR-1.1). Pure: no database. */
import { buildCop, type CopInputs } from "@/lib/intelligence/cop/build";
import { buildAdminResponse, type AdminExtras, type FactWithAttribution } from "@/lib/intelligence/cop/response";
import type { CopProfile } from "@/lib/intelligence/cop/schema";
import { quickAnswers } from "../onboarding-fixtures";

export const T0 = "2026-12-01T10:00:00.000Z";
export const T1 = "2026-12-02T10:00:00.000Z";
export const USER = "11111111-1111-4111-8111-111111111111";

export function inputs(over: Partial<CopInputs> = {}): CopInputs {
  return {
    answers: quickAnswers(), answersUpdatedAt: T0, timezone: "Asia/Dubai", settingsUpdatedAt: T0,
    memberCount: 4, organizationLinked: false, connectedIntegrations: ["google_drive"], departments: ["executive", "research"],
    facts: [], observedAt: T1, ...over,
  };
}

export function fact(key: string, value: unknown, over: Partial<FactWithAttribution> = {}): FactWithAttribution {
  return {
    key, state: "confirmed", value, revision: 2, changedAt: T0, changedBy: USER, changedByRole: "admin", changedVia: "workspace",
    actorStatus: "current_member", actorName: "Sara", currentRole: "admin", ...over,
  };
}

export const FACTS: FactWithAttribution[] = [
  fact("workspaceContext", "team"),
  fact("industry", { key: "consulting", detail: "Public sector advisory" }),
  fact("organizationSize", "25-49"),
  fact("country", null, { state: "withdrawn", changedBy: null, actorStatus: "deleted_user", actorName: null, currentRole: undefined }),
];

/** The stored Facts columns the builder reads (no attribution). */
export const factRows = (fs: FactWithAttribution[]) => fs.map(({ key, state, value, revision, changedAt }) => ({ key, state, value, revision, changedAt }));

export function extras(over: Partial<AdminExtras> = {}): AdminExtras {
  return { version: 3, persisted: true, stale: false, queue: "none", servability: "servable", facts: [], ...over };
}

/** Named builder fixtures: every attribute class populated in at least one of them. */
export const PROFILES: Record<string, () => CopProfile> = {
  noAnswers: () => buildCop(inputs({ answers: null, answersUpdatedAt: null, timezone: null, settingsUpdatedAt: null, connectedIntegrations: [], departments: [] })),
  organization: () => buildCop(inputs()),
  individual: () => buildCop(inputs({ answers: quickAnswers({ workspaceType: "individual", companyName: "", size: undefined, help: ["research"], email: "none" }), memberCount: 1 })),
  otherIndustry: () => buildCop(inputs({ answers: quickAnswers({ industry: "other", industryOther: "Marine surveying", country: "AE", functions: ["sales"], objectives: ["grow_revenue"] }) })),
  withFacts: () => buildCop(inputs({ facts: factRows(FACTS), organizationLinked: true })),
};

/** A fully populated profile: every leaf has data (used for over-omission checks). */
export function fullProfile(): CopProfile {
  const p = PROFILES.withFacts();
  const a = p.attributes as Record<string, { value: unknown }>;
  a.offerings.value = ["Feasibility studies"];
  a.targetCustomers.value = "Ministries";
  a.priorities.value = ["revenue"];
  a.sensitiveData.value = ["contracts"];
  return p;
}

export function adminResponse(profile = fullProfile(), ex: Partial<AdminExtras> = {}) {
  return buildAdminResponse(profile, extras({ facts: FACTS, compatibility: undefined, ...ex }));
}
