/**
 * Skills library content model (client-safe). A library version holds the complete skill: L1 metadata (name, summary,
 * keywords, domain), the L2 definition (instructions, methodology, examples, evaluation criteria, dependencies,
 * required tools and capabilities) and, optionally, an executable contract (src/lib/skills/schema.ts). L3 resources
 * (templates, references) are stored separately per version.
 */
import { z } from "zod";
import { SkillDefinitionSchema } from "./schema";

export const SKILL_LIFECYCLE = ["draft", "validation", "testing", "review", "approved", "active", "deprecated"] as const;
export type SkillLifecycle = (typeof SKILL_LIFECYCLE)[number];

export const VERSION_STAGES = ["draft", "validation", "testing", "review", "approved", "active", "deprecated", "superseded", "rejected"] as const;
export type VersionStage = (typeof VERSION_STAGES)[number];

/** Model capabilities a skill may need; matched against the router's model registry at discovery/execution time. */
export const MODEL_CAPABILITIES = ["tools", "structured_output", "long_context", "vision", "web_search"] as const;

export const RESOURCE_KINDS = ["template", "reference", "example", "schema", "asset"] as const;
export type ResourceKind = (typeof RESOURCE_KINDS)[number];

export const SKILL_KEY_RE = /^[a-z][a-z0-9_]{1,59}$/;
export const DOMAIN_KEY_RE = /^[a-z][a-z0-9_]{1,59}$/;
/** Relative resource path: no leading slash, no `..`, conservative characters. */
export const RESOURCE_PATH_RE = /^(?!.*\.\.)[A-Za-z0-9][A-Za-z0-9._/-]{0,199}$/;
export const MAX_RESOURCE_BYTES = 4 * 1024 * 1024;

const text = (max: number) => z.string().trim().max(max);
const LANG_RE = /^[a-z]{2}(-[A-Z]{2})?$/;

export const LocalizedSchema = z.object({
  name: text(80).min(1),
  summary: text(300).default(""),
  description: text(2000).default(""),
  instructions: text(20000).optional(),
});

export const SkillContentSchema = z.object({
  name: text(80).min(2),
  nameAr: text(80).min(1),
  /** L1: one line an agent sees before deciding to load the skill. */
  summary: text(300).min(10, "Write a one-line summary (at least 10 characters)"),
  description: text(2000).default(""),
  keywords: z.array(text(40).min(2)).max(30).default([]),
  domainKey: z.string().regex(DOMAIN_KEY_RE).nullable().default(null),
  /** L2: what the agent follows when it applies the skill. */
  instructions: text(20000).min(10),
  methodology: text(20000).default(""),
  examples: z.array(z.object({ title: text(120).min(1), input: text(4000).min(1), output: text(8000).min(1) })).max(10).default([]),
  evaluationCriteria: z.array(text(300).min(3)).max(20).default([]),
  requiredTools: z.array(z.string().max(80)).max(20).default([]),
  dependencies: z.array(z.object({
    key: z.string().regex(SKILL_KEY_RE),
    required: z.boolean().default(true),
    minVersion: z.number().int().min(1).optional(),
  })).max(20).default([]),
  requiredCapabilities: z.array(z.enum(MODEL_CAPABILITIES)).max(MODEL_CAPABILITIES.length).default([]),
  requiredClearance: z.enum(["internal", "confidential", "restricted"]).default("internal"),
  outputFormat: text(2000).default(""),
  references: z.array(z.object({ title: text(200).min(1), url: z.string().url().max(500).optional(), resource: z.string().regex(RESOURCE_PATH_RE).optional() })).max(30).default([]),
  /** Additional languages beyond English/Arabic, keyed by BCP-47 tag (e.g. "fr", "ur"). */
  i18n: z.record(z.string().regex(LANG_RE), LocalizedSchema).default({}),
  classification: z.enum(["public", "internal", "confidential", "restricted"]).default("internal"),
}).superRefine((c, ctx) => {
  const seen = new Set<string>();
  c.dependencies.forEach((d, i) => {
    if (seen.has(d.key)) ctx.addIssue({ code: "custom", path: ["dependencies", i, "key"], message: `Duplicate dependency "${d.key}"` });
    seen.add(d.key);
  });
});
export type SkillContent = z.infer<typeof SkillContentSchema>;
export type SkillContentInput = z.input<typeof SkillContentSchema>;

/** Input for creating a skill or a new version of it. `contract` makes the skill executable (typed run via use_skill). */
export const SkillVersionInputSchema = z.object({
  content: SkillContentSchema,
  contract: SkillDefinitionSchema.nullable().optional(),
  changeNote: text(500).optional(),
});

export interface SkillSource { kind: "builtin" | "authored" | "imported" | "generated" | "external"; author?: string; origin?: string; license?: string; ref?: string }

/** L1 — metadata only (what discovery and listings return). */
export interface SkillMeta {
  id: string; key: string; workspaceId: string | null; name: string; nameAr: string; summary: string; keywords: string[];
  domainKey: string | null; domainPath: string[]; lifecycle: SkillLifecycle; enabled: boolean; executable: boolean;
  /** S-1: 'all' = available to every workspace's equipped agents; 'restricted' = only via assignment or rules. */
  availability: "all" | "restricted";
  activeVersion: number | null; latestVersion: number; classification: string; requiredClearance: string; requiredTools: string[]; dependsOn: string[];
  source: SkillSource; builtin: boolean; createdAt: string; updatedAt: string;
}

/** L2 — the complete definition of one version. */
export interface SkillVersionDetail {
  id: string; key: string; version: number; stage: VersionStage; content: SkillContent; contract: z.infer<typeof SkillDefinitionSchema> | null;
  contentHash: string; changeNote: string | null; createdAt: string; publishedAt: string | null;
  resources: Array<{ path: string; kind: ResourceKind; mediaType: string; sizeBytes: number; sha256: string }>;
}

export interface DomainNode {
  id: string; key: string; parentKey: string | null; name: string; nameAr: string; description: string; sort: number;
  enabled: boolean; builtin: boolean; skillCount: number; children: DomainNode[];
}
