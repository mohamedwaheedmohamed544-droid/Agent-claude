/**
 * Facts value validation (§3.5): one strict zod schema per confirmable key, used for API input (PR-1.5), read-time
 * re-validation and documentation. Value domains come from src/lib/onboarding/schema.ts, the single source.
 * The allow-list itself is P1-D8 (open); these six keys are the proposal the schemas are written against.
 */
import { z } from "zod";
import { COUNTRIES, INDUSTRIES, LANGUAGES, SIZES } from "@/lib/onboarding/schema";
import { WORKSPACE_CONTEXTS } from "./types";

export const FACT_KEYS = ["workspaceContext", "country", "timezone", "language", "industry", "organizationSize"] as const;
export type FactKey = (typeof FACT_KEYS)[number];

const keys = (list: readonly { key: string }[]) => list.map((x) => x.key) as [string, ...string[]];

/** Same rule as settings.ts's private validTimeZone, re-implemented so settings.ts stays untouched (§3.5). */
export function canonicalTimeZone(tz: string): string | null {
  try {
    return Intl.DateTimeFormat(undefined, { timeZone: tz }).resolvedOptions().timeZone;
  } catch {
    return null;
  }
}

const CONTROL = /[\u0000-\u001f\u007f]/;
const str = (max: number, norm: (s: string) => string) => z.string().max(max).transform((s) => norm(s.trim()));

export const FACT_VALUE_SCHEMAS = {
  workspaceContext: str(16, (s) => s.toLowerCase()).pipe(z.enum(WORKSPACE_CONTEXTS)),
  country: str(8, (s) => s.toUpperCase()).pipe(z.enum(keys(COUNTRIES))),
  timezone: z.string().max(64).transform((s, ctx) => {
    const tz = canonicalTimeZone(s.trim());
    if (!s.trim() || !tz) { ctx.addIssue({ code: "custom", message: "unknown time zone" }); return z.NEVER; }
    return tz;
  }),
  language: str(8, (s) => s.toLowerCase()).pipe(z.enum(keys(LANGUAGES))),
  industry: z.strictObject({
    key: z.string().transform((s) => s.trim().toLowerCase()).pipe(z.enum(keys(INDUSTRIES))),
    detail: z.string().optional(),
  }).transform((v, ctx) => {
    const detail = v.detail === undefined ? "" : v.detail.trim().replace(/\s+/g, " ");
    if (CONTROL.test(v.detail ?? "")) { ctx.addIssue({ code: "custom", message: "control characters" }); return z.NEVER; }
    if (detail.length > 120) { ctx.addIssue({ code: "custom", message: "detail too long" }); return z.NEVER; }
    const out: { key: string; detail?: string } = detail ? { key: v.key, detail } : { key: v.key };
    if (Buffer.byteLength(JSON.stringify(out)) > 512) { ctx.addIssue({ code: "custom", message: "value too large" }); return z.NEVER; }
    return out;
  }),
  organizationSize: str(8, (s) => s).pipe(z.enum(keys(SIZES))),
} as const satisfies Record<FactKey, z.ZodType>;

export type FactValue = string | { key: string; detail?: string };

export function isFactKey(k: string): k is FactKey {
  return (FACT_KEYS as readonly string[]).includes(k);
}

/** Validates and normalizes a value for a key. Never throws; returns null for an invalid value or unknown key. */
export function parseFactValue(key: string, value: unknown): FactValue | null {
  if (!isFactKey(key)) return null;
  const r = FACT_VALUE_SCHEMAS[key].safeParse(value);
  return r.success ? (r.data as FactValue) : null;
}
