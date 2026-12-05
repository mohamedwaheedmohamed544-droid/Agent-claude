/**
 * The COP builder (§1, §2; P1-D2, P1-D2a, P1-D26). Pure: the collector (PR-1.3) reads the database and passes the raw
 * inputs here. Facts are empty until PR-1.5.
 *
 * Rules:
 * - workspaceContext comes ONLY from a current confirmed Fact; otherwise `unspecified` / `default` (§1). It is never
 *   inferred from size, member count, organization, sign-up method or any onboarding answer (including ONB-2's
 *   workspace type).
 * - Default-equal rule: a stored value equal to its pre-filled default is `unverified`, never `provided` (§2).
 * - Fields the quick sign-up leaves empty are `default`. Tasks (derived from help areas) and functions derived from
 *   help areas are `inferred` at 0.6. Platform observations are `system` at 1.0.
 * - The builder never produces `confirmed` without a current, valid Facts row.
 * - Confidence is fixed by origin (ORIGIN_CONFIDENCE). This is the only module that sets it.
 */
import { z } from "zod";
import { type QuickAnswers, QuickAnswersSchema, expandQuick } from "@/lib/onboarding/schema";
import { FACT_KEYS, type FactKey, isFactKey, parseFactValue } from "./facts-schema";
import { ATTRIBUTE_KEYS, type AttributeKey, type CopAttribute, type CopProfile, CopProfileSchema } from "./schema";
import { ORIGIN_CONFIDENCE, type Origin, type Source } from "./types";
import { COP_ENGINE_LABEL, COP_SCHEMA_VERSION } from "./versions";

export const COUNTRY_DEFAULT = "SA";
export const TIMEZONE_DEFAULT = "Asia/Riyadh";

const iso = z.iso.datetime({ offset: true });
export const FactRowSchema = z.strictObject({
  key: z.string().max(64),
  state: z.enum(["confirmed", "withdrawn"]),
  value: z.unknown(),
  revision: z.number().int().min(1),
  changedAt: iso,
});
export type FactRow = z.infer<typeof FactRowSchema>;

/** Everything the builder reads. The collector (PR-1.3) fills it from existing tables. */
export const CopInputsSchema = z.strictObject({
  /** company_profiles.answers as stored (the quick sign-up answers), or null when there are none. */
  answers: z.unknown().nullable(),
  answersUpdatedAt: iso.nullable(),
  /** The workspace's stored time zone setting, or null when none is stored. */
  timezone: z.string().max(64).nullable(),
  settingsUpdatedAt: iso.nullable(),
  memberCount: z.number().int().min(0),
  organizationLinked: z.boolean(),
  connectedIntegrations: z.array(z.string().regex(/^[a-z0-9_]{1,40}$/)).max(50),
  departments: z.array(z.string().regex(/^[a-z0-9_]{1,40}$/)).max(100),
  facts: z.array(FactRowSchema).max(FACT_KEYS.length * 2),
  /** When the inputs were collected; the profile's computedAt and the system attributes' updatedAt. */
  observedAt: iso,
});
export type CopInputs = z.infer<typeof CopInputsSchema>;

export class CopInputError extends Error {
  constructor(public readonly reason: "inputs_schema" | "answers_schema" | "build_invalid") {
    super(`COP inputs are outside the builder contract (${reason})`);
  }
}

function attr<V>(value: V, origin: Origin, source: Source, updatedAt: string | null): CopAttribute<V> {
  return { value, origin, confidence: ORIGIN_CONFIDENCE[origin], source, updatedAt };
}
const none = <V>(value: V): CopAttribute<V> => attr(value, "default", "none", null);

/** P_inputs (§4.1b): are the inputs within this release's builder contract? Strict: used for fallback builds. */
export function inputsWithinContract(raw: unknown): boolean {
  const p = CopInputsSchema.safeParse(raw);
  if (!p.success) return false;
  for (const f of p.data.facts) {
    if (!isFactKey(f.key)) return false; // (1) unknown key
    if (f.state === "confirmed" && parseFactValue(f.key, f.value) === null) return false; // (2) out-of-domain value
  }
  if (p.data.answers !== null && !QuickAnswersSchema.safeParse(p.data.answers).success) return false; // (3)
  return true; // (4) every other input is typed by CopInputsSchema
}

/** P_build (§4.1b): did the builder produce a valid profile for this release? */
export function buildIsValid(profile: unknown): profile is CopProfile {
  return CopProfileSchema.safeParse(profile).success;
}

/** Current confirmed, valid Facts by key. Invalid stored values are reported, not thrown (§3.5, LIM-5). */
export function currentFacts(facts: readonly FactRow[], onInvalid?: (key: string) => void): Map<FactKey, { value: string | { key: string; detail?: string }; changedAt: string }> {
  const out = new Map<FactKey, { value: string | { key: string; detail?: string }; changedAt: string }>();
  for (const f of facts) {
    if (f.state !== "confirmed") continue;
    if (!isFactKey(f.key)) { onInvalid?.(f.key); continue; }
    const v = parseFactValue(f.key, f.value);
    if (v === null) { onInvalid?.(f.key); continue; }
    out.set(f.key, { value: v, changedAt: f.changedAt });
  }
  return out;
}

export interface BuildOptions {
  /** Fallback builds (NEWER_UNREADABLE, INCOMPATIBLE) require P_inputs; normal builds apply the LIM-5 rule. */
  strict?: boolean;
  onInvalidFact?: (key: string) => void;
}

const uniqSorted = <T extends string>(xs: readonly T[]) => [...new Set(xs)].sort() as T[];

export function buildCop(raw: unknown, opts: BuildOptions = {}): CopProfile {
  if (opts.strict && !inputsWithinContract(raw)) throw new CopInputError("inputs_schema");
  const parsed = CopInputsSchema.safeParse(raw);
  if (!parsed.success) throw new CopInputError("inputs_schema");
  const inp = parsed.data;

  let q: QuickAnswers | null = null;
  if (inp.answers !== null) {
    const a = QuickAnswersSchema.safeParse(inp.answers);
    if (!a.success) throw new CopInputError("answers_schema"); // the refresh FAILS (NR13, EQUAL)
    q = a.data;
  }
  const at = inp.answersUpdatedAt;
  const facts = currentFacts(inp.facts, opts.onInvalidFact);
  const fact = (k: FactKey) => facts.get(k);
  const confirmed = <V>(k: FactKey, map: (v: string | { key: string; detail?: string }) => V): CopAttribute<V> | null => {
    const f = fact(k);
    return f ? attr(map(f.value), "confirmed", "facts", f.changedAt) : null;
  };
  const provided = <V>(v: V, empty: boolean, fallback: V): CopAttribute<V> => (empty ? none(fallback) : attr(v, "provided", "answers", at));

  const expanded = q ? expandQuick(q) : null;
  const a: Partial<CopProfile["attributes"]> = {};

  // ---- class A
  a.workspaceContext = confirmed("workspaceContext", (v) => v as "individual" | "team" | "company") ?? none("unspecified" as const);
  a.industry = confirmed("industry", (v) => v as { key: string; detail?: string })
    ?? (q ? attr(q.industry === "other" && q.industryOther ? { key: q.industry, detail: q.industryOther } : { key: q.industry }, "provided", "answers", at) : none(null));
  a.language = confirmed("language", (v) => v as string) ?? (q ? attr(q.language as string, "provided", "answers", at) : none(null));
  a.country = confirmed("country", (v) => v as string)
    ?? (q ? attr(q.country as string, q.country === COUNTRY_DEFAULT ? "unverified" : "provided", "answers", at) : none(null));
  a.timezone = confirmed("timezone", (v) => v as string)
    ?? (inp.timezone ? attr(inp.timezone, inp.timezone === TIMEZONE_DEFAULT ? "unverified" : "provided", "settings", inp.settingsUpdatedAt) : none(null));
  a.focusAreas = provided(uniqSorted(q?.help ?? []), !q?.help.length, []);

  // ---- class B
  const fnEntries = Object.entries(expanded?.structure.functions ?? {}).map(([key, f]) => ({ key, status: f.status })).sort((x, y) => x.key.localeCompare(y.key));
  const chosen = new Set(q?.functions ?? []);
  const derivedFn = fnEntries.some((f) => !chosen.has(f.key as never) || f.status === "help");
  a.functions = !fnEntries.length ? none([]) : attr(fnEntries, derivedFn ? "inferred" : "provided", derivedFn ? "derived" : "answers", at);
  const tasks = uniqSorted(expanded?.work.repetitiveTasks ?? []);
  a.tasks = tasks.length ? attr(tasks, "inferred", "derived", at) : none([]);
  a.objectives = provided(uniqSorted(q?.objectives ?? []), !q?.objectives.length, []);
  a.priorities = none([]);
  a.organizationSize = confirmed("organizationSize", (v) => v as string) ?? (q?.size ? attr(q.size as string, "provided", "answers", at) : none(null));

  // ---- class BT (the quick sign-up does not ask)
  a.offerings = none([]);
  a.targetCustomers = none(null);

  // ---- class C (platform observations)
  const obs = inp.observedAt;
  a.connectedIntegrations = attr(uniqSorted(inp.connectedIntegrations), "system", "platform", obs);
  a.departments = attr(uniqSorted(inp.departments), "system", "platform", obs);
  a.memberCount = attr(inp.memberCount, "system", "platform", obs);
  a.organizationLinked = attr(inp.organizationLinked, "system", "platform", obs);
  if (q?.email === undefined) a.systems = none([]);
  else {
    const tool = q.email;
    const systems: Array<{ category: string; tool: string; origin: "provided" | "inferred" }> = [];
    if (tool === "google_workspace" || tool === "microsoft_365") {
      systems.push({ category: "email", tool, origin: "provided" }, { category: "calendar", tool, origin: "inferred" });
    } else if (tool === "other") systems.push({ category: "email", tool: "other", origin: "provided" });
    a.systems = attr(systems, "provided", "answers", at);
  }

  // ---- class D (the quick sign-up does not ask)
  a.sensitiveData = none([]);

  // ---- completeness: share of customer-describable attributes that hold data (system attributes excluded)
  const described = ATTRIBUTE_KEYS.filter((k) => k !== "completeness" && a[k]!.origin !== "system");
  const filled = described.filter((k) => a[k]!.origin !== "default").length;
  a.completeness = attr(Math.round((filled / described.length) * 100) / 100, "system", "derived", obs);

  const profile = { schemaVersion: COP_SCHEMA_VERSION, engine: COP_ENGINE_LABEL, computedAt: obs, attributes: a } as CopProfile;
  if (!buildIsValid(profile)) throw new CopInputError("build_invalid"); // P_build (PM2)
  return profile;
}

/**
 * needsConfirmation (computed at read, §2, §3.5): every unverified or inferred attribute, plus the attribute of every
 * stored confirmed Fact whose value is no longer valid. system attributes never appear.
 */
export function computeNeedsConfirmation(profile: CopProfile, facts: readonly FactRow[] = []): AttributeKey[] {
  const out = new Set<AttributeKey>();
  for (const k of ATTRIBUTE_KEYS) {
    const o = profile.attributes[k].origin;
    if (o === "unverified" || o === "inferred") out.add(k);
  }
  currentFacts(facts, (key) => { if (isFactKey(key)) out.add(key); });
  return ATTRIBUTE_KEYS.filter((k) => out.has(k));
}
