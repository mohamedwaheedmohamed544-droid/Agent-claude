/**
 * Strict zod schemas (§5.6.1). This module owns ONE question: which fields exist (types, nesting, optionality and
 * nullability). Classes live in fields.ts (FIELD_REGISTRY); sources live in fields.ts (PUBLIC_PATH_MAP).
 *
 * - CopProfileSchema: the internal stored payload (`workspace_operating_profiles.profile` from PR-1.2). Strict: unknown
 *   fields and unknown enum values fail (P_read, §4.1b).
 * - CopResponseSchema / CopVersionsResponseSchema: the canonical public shapes. Nothing outside them can be serialized.
 *   No z.record (dynamic keys cannot be registered, §5.6.2).
 */
import { z } from "zod";
import {
  COUNTRIES, FUNCTIONS, FUNCTION_STATUSES, HELP_AREAS, INDUSTRIES, LANGUAGES, OBJECTIVES, PRIORITIES, SENSITIVE_DATA, SIZES,
  SYSTEM_CATEGORY_KEYS, TASKS,
} from "@/lib/onboarding/schema";
import { FACT_KEYS } from "./facts-schema";
import { ORIGINS, SOURCES, WORKSPACE_CONTEXTS } from "./types";
import { COP_ENGINE_LABEL, COP_SCHEMA_VERSION } from "./versions";

const keys = (list: readonly { key: string }[]) => list.map((x) => x.key) as [string, ...string[]];
const slug = z.string().regex(/^[a-z0-9_]{1,40}$/);
const iso = z.iso.datetime({ offset: true });

/** The profile attributes, in a fixed order (§5.2). */
export const ATTRIBUTE_KEYS = [
  "workspaceContext", "industry", "language", "country", "timezone", "focusAreas", "completeness",
  "functions", "tasks", "objectives", "priorities", "organizationSize",
  "offerings", "targetCustomers",
  "connectedIntegrations", "departments", "memberCount", "organizationLinked", "systems",
  "sensitiveData",
] as const;
export type AttributeKey = (typeof ATTRIBUTE_KEYS)[number];

export const IndustryValueSchema = z.strictObject({ key: z.enum(keys(INDUSTRIES)), detail: z.string().max(120).optional() });

/** The value schema of each attribute. */
export const ATTRIBUTE_VALUE_SCHEMAS = {
  workspaceContext: z.enum([...WORKSPACE_CONTEXTS, "unspecified"]),
  industry: IndustryValueSchema.nullable(),
  language: z.enum(keys(LANGUAGES)).nullable(),
  country: z.enum(keys(COUNTRIES)).nullable(),
  timezone: z.string().min(1).max(64).nullable(),
  focusAreas: z.array(z.enum(keys(HELP_AREAS))).max(HELP_AREAS.length),
  completeness: z.number().min(0).max(1),
  functions: z.array(z.strictObject({ key: z.enum(keys(FUNCTIONS)), status: z.enum(keys(FUNCTION_STATUSES)) })).max(FUNCTIONS.length),
  tasks: z.array(z.enum(keys(TASKS))).max(TASKS.length),
  objectives: z.array(z.enum(keys(OBJECTIVES))).max(OBJECTIVES.length),
  priorities: z.array(z.enum(keys(PRIORITIES))).max(3),
  organizationSize: z.enum(keys(SIZES)).nullable(),
  offerings: z.array(z.string().min(1).max(120)).max(10),
  targetCustomers: z.string().max(500).nullable(),
  connectedIntegrations: z.array(slug).max(50),
  departments: z.array(slug).max(100),
  memberCount: z.number().int().min(0),
  organizationLinked: z.boolean(),
  systems: z.array(z.strictObject({
    category: z.enum(SYSTEM_CATEGORY_KEYS as [string, ...string[]]),
    tool: slug,
    origin: z.enum(["provided", "inferred"]),
  })).max(40),
  sensitiveData: z.array(z.enum(keys(SENSITIVE_DATA))).max(SENSITIVE_DATA.length),
} as const satisfies Record<AttributeKey, z.ZodType>;

function envelope<V extends z.ZodType>(value: V) {
  return z.strictObject({
    value,
    origin: z.enum(ORIGINS),
    confidence: z.number().min(0).max(1),
    source: z.enum(SOURCES),
    updatedAt: iso.nullable(),
  });
}

function attributesObject(optional: boolean) {
  const shape = Object.fromEntries(ATTRIBUTE_KEYS.map((k) => {
    const env = envelope(ATTRIBUTE_VALUE_SCHEMAS[k]);
    return [k, optional ? env.optional() : env];
  }));
  return z.strictObject(shape as unknown as { [K in AttributeKey]: z.ZodType });
}

/** Internal stored payload. */
export const CopProfileSchema = z.strictObject({
  schemaVersion: z.literal(COP_SCHEMA_VERSION),
  engine: z.literal(COP_ENGINE_LABEL),
  computedAt: iso,
  attributes: attributesObject(false),
});
export type CopAttribute<V = unknown> = { value: V; origin: (typeof ORIGINS)[number]; confidence: number; source: (typeof SOURCES)[number]; updatedAt: string | null };
export type CopProfile = {
  schemaVersion: typeof COP_SCHEMA_VERSION;
  engine: typeof COP_ENGINE_LABEL;
  computedAt: string;
  attributes: { [K in AttributeKey]: CopAttribute<z.infer<(typeof ATTRIBUTE_VALUE_SCHEMAS)[K]>> };
};

/**
 * One Facts element. The value is carried in a field named after the fact's key (exactly one is present), so that
 * each value leaf has one class: organizationSize is class B, industry.detail is BT, the others A (§5.2). A single
 * `value` leaf could not be classed per key (§5.6.3: one class per leaf).
 */
export const FactElementSchema = z.strictObject({
  key: z.enum(FACT_KEYS),
  state: z.enum(["confirmed", "withdrawn"]),
  revision: z.number().int().min(1),
  changedAt: iso,
  changedBy: z.strictObject({ id: z.uuid(), name: z.string().max(200).nullable() }).optional(),
  changedByRole: z.enum(["owner", "admin"]),
  changedVia: z.enum(["workspace", "organization"]),
  actorStatus: z.enum(["current_member", "current_org_admin", "former_member", "former_org_admin", "deleted_user"]),
  currentRole: z.enum(["owner", "admin", "member", "viewer"]).optional(),
  workspaceContext: z.enum(WORKSPACE_CONTEXTS).optional(),
  country: z.enum(keys(COUNTRIES)).optional(),
  timezone: z.string().min(1).max(64).optional(),
  language: z.enum(keys(LANGUAGES)).optional(),
  industry: IndustryValueSchema.optional(),
  organizationSize: z.enum(keys(SIZES)).optional(),
});

export const REFRESH_STATUSES = ["ok", "pending", "degraded", "failing"] as const;
export const CONDITIONS = ["degraded", "failing", "pending"] as const;
export const COMPATIBILITY = ["newer_unreadable", "incompatible"] as const;

/** The admin-shape profile response (§5.4). Projection removes what a kind may not see. */
export const CopResponseSchema = z.strictObject({
  profile: attributesObject(false),
  needsConfirmation: z.array(z.enum(ATTRIBUTE_KEYS)),
  facts: z.array(FactElementSchema),
  meta: z.strictObject({
    version: z.number().int().min(1).nullable(),
    engine: z.literal(COP_ENGINE_LABEL),
    schemaVersion: z.literal(COP_SCHEMA_VERSION),
    computedAt: iso,
    persisted: z.boolean(),
    stale: z.boolean().nullable(),
    compatibility: z.enum(COMPATIBILITY).optional(),
    refreshStatus: z.enum(REFRESH_STATUSES),
    conditions: z.array(z.enum(CONDITIONS)),
  }),
});
export type CopResponse = z.infer<typeof CopResponseSchema>;

/** Version history and diffs (GET …/versions, ?diff=1). Diff halves have the profile's shape, so every diff leaf has a class. */
export const CopVersionsResponseSchema = z.strictObject({
  versions: z.array(z.strictObject({
    version: z.number().int().min(1),
    reason: z.enum(["initial", "refresh", "facts", "upgrade"]),
    createdAt: iso,
    diff: z.strictObject({ before: attributesObject(true), after: attributesObject(true) }).optional(),
  })),
});
export type CopVersionsResponse = z.infer<typeof CopVersionsResponseSchema>;
