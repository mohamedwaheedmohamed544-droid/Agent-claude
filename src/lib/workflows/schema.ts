/** Workflow definition contract (client-safe): what the Workflow Studio edits and the server validates. */
import { z } from "zod";

export const STEP_KINDS = ["agent", "meeting", "review"] as const;
export type WorkflowStepKind = (typeof STEP_KINDS)[number];

const key = z.string().trim().regex(/^[a-z][a-z0-9_]{0,39}$/, "Use lowercase letters, digits and _ (start with a letter)");

export const WorkflowInputSchema = z.object({
  key,
  label: z.string().trim().min(1).max(80),
  required: z.boolean().default(true),
});

export const WorkflowStepSchema = z.object({
  key,
  kind: z.enum(STEP_KINDS).default("agent"),
  agent: z.string().max(80).nullish(),
  participants: z.array(z.string().max(80)).max(4).default([]),
  title: z.string().trim().min(2).max(160),
  instruction: z.string().trim().max(4000).default(""),
  expected_output: z.string().trim().max(1000).default(""),
  depends_on: z.array(key).max(15).default([]),
  /** Natural-language condition checked against upstream outputs; the step is skipped when false. */
  condition: z.string().trim().max(500).nullish(),
  max_attempts: z.number().int().min(1).max(5).default(3),
});

export const WorkflowDefinitionSchema = z.object({
  inputs: z.array(WorkflowInputSchema).max(8).default([]),
  steps: z.array(WorkflowStepSchema).min(1, "Add at least one step").max(15, "A workflow can have up to 15 steps"),
});

export type WorkflowInput = z.infer<typeof WorkflowInputSchema>;
export type WorkflowStep = z.infer<typeof WorkflowStepSchema>;
export type WorkflowDefinition = z.infer<typeof WorkflowDefinitionSchema>;

/** `{{input.client}}` placeholders used in titles and instructions. */
export const INPUT_REF = /\{\{\s*input\.([a-z][a-z0-9_]*)\s*\}\}/g;

export function fillInputs(text: string, values: Record<string, string>): string {
  return text.replace(INPUT_REF, (_, k: string) => values[k] ?? "");
}

/** Topological layers for the flow preview (step keys per column). Assumes a validated DAG. */
export function layers(steps: Pick<WorkflowStep, "key" | "depends_on">[]): string[][] {
  const depth = new Map<string, number>();
  const visit = (k: string, seen = new Set<string>()): number => {
    if (depth.has(k)) return depth.get(k)!;
    if (seen.has(k)) return 0;
    seen.add(k);
    const s = steps.find((x) => x.key === k);
    const d = s && s.depends_on.length ? 1 + Math.max(...s.depends_on.map((x) => visit(x, seen))) : 0;
    depth.set(k, d);
    return d;
  };
  steps.forEach((s) => visit(s.key));
  const out: string[][] = [];
  for (const s of steps) (out[depth.get(s.key)!] ??= []).push(s.key);
  return out.filter(Boolean);
}

export interface WorkflowRecord {
  id: string; name: string; description: string; status: "draft" | "published" | "archived"; templateKey: string | null;
  version: number; definition: WorkflowDefinition; createdAt: string; updatedAt: string;
  runs?: number; lastRunAt?: string | null;
}
