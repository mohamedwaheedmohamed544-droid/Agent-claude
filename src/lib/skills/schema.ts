/**
 * Executable skill definition (client-safe). A skill declares typed input and output fields, a procedure the
 * model follows, the permissions it needs, and test cases. Fields are a deliberately small, UI-friendly subset
 * of JSON Schema so customers can design skills without writing schemas.
 */
import { z } from "zod";

export const FIELD_TYPES = ["string", "number", "boolean", "string_list", "object_list"] as const;
export type FieldType = (typeof FIELD_TYPES)[number];

const key = z.string().trim().regex(/^[a-z][a-z0-9_]{0,39}$/, "Use lowercase letters, digits and _");

export const SubFieldSchema = z.object({
  key, label: z.string().trim().min(1).max(80),
  type: z.enum(["string", "number", "boolean"]).default("string"),
  required: z.boolean().default(true),
});

export const FieldSchema = z.object({
  key,
  label: z.string().trim().min(1).max(80),
  description: z.string().trim().max(300).default(""),
  type: z.enum(FIELD_TYPES).default("string"),
  required: z.boolean().default(true),
  /** Lists: minimum number of items (validation rule). */
  minItems: z.number().int().min(0).max(100).optional(),
  /** Strings: allowed values (validation rule). */
  options: z.array(z.string().trim().min(1).max(80)).max(20).optional(),
  /** object_list: the fields of each item. */
  itemFields: z.array(SubFieldSchema).max(10).optional(),
});
export type Field = z.infer<typeof FieldSchema>;

export const SkillDefinitionSchema = z.object({
  inputs: z.array(FieldSchema).min(1, "Add at least one input").max(12),
  outputs: z.array(FieldSchema).min(1, "Add at least one output").max(12),
  /** Execution logic: the exact procedure the model follows to turn inputs into outputs. */
  procedure: z.string().trim().min(20, "Describe the procedure in at least a sentence").max(8000),
  /** Permission requirements for the agent using the skill. */
  requiredTools: z.array(z.string().max(80)).max(20).default([]),
  requiredClearance: z.enum(["internal", "confidential", "restricted"]).default("internal"),
  tests: z.array(z.object({ name: z.string().trim().min(1).max(80), input: z.record(z.string(), z.unknown()) })).max(10).default([]),
}).superRefine((d, ctx) => {
  for (const [side, list] of [["inputs", d.inputs], ["outputs", d.outputs]] as const) {
    const seen = new Set<string>();
    list.forEach((f, i) => {
      if (seen.has(f.key)) ctx.addIssue({ code: "custom", path: [side, i, "key"], message: `Duplicate field "${f.key}"` });
      seen.add(f.key);
      if (f.type === "object_list" && !f.itemFields?.length) ctx.addIssue({ code: "custom", path: [side, i, "itemFields"], message: "A list of objects needs item fields" });
    });
  }
});
export type SkillDefinition = z.infer<typeof SkillDefinitionSchema>;

// ───────────────────────── JSON Schema (structured output) ─────────────────────────

function sub(f: z.infer<typeof SubFieldSchema>) {
  return { type: f.type };
}
function one(f: Field): Record<string, unknown> {
  switch (f.type) {
    case "number": return { type: "number" };
    case "boolean": return { type: "boolean" };
    case "string_list": return { type: "array", items: { type: "string" } };
    case "object_list": {
      const items = f.itemFields ?? [];
      return { type: "array", items: { type: "object", additionalProperties: false, required: items.map((x) => x.key), properties: Object.fromEntries(items.map((x) => [x.key, sub(x)])) } };
    }
    default: return f.options?.length ? { type: "string", enum: f.options } : { type: "string" };
  }
}
/** Structured-output schema: every field is present (optional ones may be empty), so the model cannot omit keys. */
export function toJsonSchema(fields: Field[]): Record<string, unknown> {
  return { type: "object", additionalProperties: false, required: fields.map((f) => f.key), properties: Object.fromEntries(fields.map((f) => [f.key, one(f)])) };
}

// ───────────────────────── Validation ─────────────────────────

export interface Issue { field: string; message: string }

const empty = (v: unknown) => v === undefined || v === null || (typeof v === "string" && !v.trim()) || (Array.isArray(v) && v.length === 0);

/** Validates a value against fields + rules. Used for inputs (before running) and outputs (after running). */
export function validateFields(fields: Field[], value: unknown): Issue[] {
  const issues: Issue[] = [];
  if (!value || typeof value !== "object" || Array.isArray(value)) return [{ field: "", message: "Expected an object" }];
  const v = value as Record<string, unknown>;
  for (const f of fields) {
    const x = v[f.key];
    if (empty(x)) { if (f.required) issues.push({ field: f.key, message: "is required" }); continue; }
    if (f.type === "string" && typeof x !== "string") issues.push({ field: f.key, message: "must be text" });
    else if (f.type === "string" && f.options?.length && !f.options.includes(x as string)) issues.push({ field: f.key, message: `must be one of: ${f.options.join(", ")}` });
    else if (f.type === "number" && (typeof x !== "number" || !Number.isFinite(x))) issues.push({ field: f.key, message: "must be a number" });
    else if (f.type === "boolean" && typeof x !== "boolean") issues.push({ field: f.key, message: "must be true or false" });
    else if (f.type === "string_list" && (!Array.isArray(x) || x.some((i) => typeof i !== "string"))) issues.push({ field: f.key, message: "must be a list of text" });
    else if (f.type === "object_list") {
      if (!Array.isArray(x)) { issues.push({ field: f.key, message: "must be a list" }); continue; }
      x.forEach((item, i) => {
        if (!item || typeof item !== "object") { issues.push({ field: `${f.key}[${i}]`, message: "must be an object" }); return; }
        for (const s of f.itemFields ?? []) {
          const y = (item as Record<string, unknown>)[s.key];
          if (empty(y)) { if (s.required) issues.push({ field: `${f.key}[${i}].${s.key}`, message: "is required" }); continue; }
          if (typeof y !== s.type) issues.push({ field: `${f.key}[${i}].${s.key}`, message: `must be ${s.type}` });
        }
      });
    }
    if (Array.isArray(x) && f.minItems !== undefined && x.length < f.minItems) issues.push({ field: f.key, message: `needs at least ${f.minItems} item(s)` });
  }
  return issues;
}

/** Example value matching the fields (used for the test editor and the deterministic test model). */
export function sampleFor(fields: Field[], seed = "sample"): Record<string, unknown> {
  const val = (type: string, label: string, opts?: string[]): unknown =>
    type === "number" ? 1 : type === "boolean" ? true : opts?.length ? opts[0] : `${seed}: ${label}`;
  return Object.fromEntries(fields.map((f) => {
    const n = Math.max(1, f.minItems ?? 1);
    if (f.type === "string_list") return [f.key, Array.from({ length: n }, (_, i) => `${seed}: ${f.label} ${i + 1}`)];
    if (f.type === "object_list") return [f.key, Array.from({ length: n }, () => Object.fromEntries((f.itemFields ?? []).map((s) => [s.key, val(s.type, s.label)])))];
    return [f.key, val(f.type, f.label, f.options)];
  }));
}

export interface SkillVersionRecord {
  version: number; status: "draft" | "published" | "superseded"; definition: SkillDefinition;
  createdAt: string; publishedAt: string | null;
}
export interface SkillMetrics {
  runs: number; succeeded: number; invalid: number; failed: number; blocked: number;
  successRate: number | null; avgDurationMs: number | null; lastUsedAt: string | null;
  /** Actual usage of agent runs (tests excluded): totals and per-run averages. */
  inputTokens: number; outputTokens: number; costUsd: number; avgCostUsd: number | null; retries: number;
  byAgent: Array<{ agent: string; runs: number }>;
}
