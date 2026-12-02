/**
 * Nexus Skills Intelligence Platform: Skill Execution Engine (docs/NSIP_ARCHITECTURE.md §6).
 *
 * Single runs live in store.ts (`runSkill`: authorise → dependencies → validate → model call → validate → one controlled
 * retry one tier higher → telemetry). This module adds:
 *
 *   - Dependency resolution: a skill's required prerequisites (transitively, cycle-safe, max depth 3) must exist, be
 *     active, meet their minimum version and be usable by the calling agent; otherwise the run is blocked with the reason.
 *   - Multi-skill plans: up to 6 steps with explicit `after` dependencies and output→input mapping. Independent steps run
 *     in parallel (at most 3 at once); a step whose prerequisite did not succeed is skipped; the task's cancel flag and
 *     the plan deadline are checked before every wave. Every step is authorised against the calling agent — a plan can
 *     never reach a skill the agent could not run directly, and skills never invoke skills (only agents start runs).
 */
import { randomUUID } from "node:crypto";
import { query, queryOne } from "../db";
import { AppError } from "../errors";
import { skillAccess, type DiscoveringAgent } from "./discovery";
import { runSkill, type RunResult, type RunStatus } from "./store";
import type { SkillContent } from "./library-schema";

export const PLAN_LIMITS = {
  maxSteps: 6,
  /** Longest chain of dependent steps. */
  maxDepth: 3,
  /** Steps running at the same time. */
  maxParallel: 3,
  /** Wall-clock budget for a whole plan (fits inside the use_skill tool timeout). */
  deadlineMs: 200_000,
  /** Dependency resolution depth. */
  maxDependencyDepth: 3,
};

// ───────────────────────── dependencies ─────────────────────────

type Dep = { key: string; required: boolean; minVersion?: number };

async function dependenciesOf(workspaceId: string, key: string): Promise<{ deps: Dep[]; activeVersion: number | null } | null> {
  const r = await queryOne<{ depends_on: string[]; active_version: number | null; content: SkillContent | null }>(
    `SELECT s.depends_on, s.active_version, v.content FROM skills s
       LEFT JOIN skill_versions v ON v.workspace_id IS NOT DISTINCT FROM s.workspace_id AND v.skill_key=s.key AND v.version=s.active_version
      WHERE s.key=$1 AND (s.workspace_id IS NULL OR s.workspace_id=$2) ORDER BY (s.workspace_id IS NULL) LIMIT 1`, [key, workspaceId]);
  if (!r) return null;
  const deps: Dep[] = r.content?.dependencies?.length ? r.content.dependencies : r.depends_on.map((k) => ({ key: k, required: true }));
  return { deps, activeVersion: r.active_version };
}

export interface DependencyResolution {
  /** Required prerequisites that are available to the agent (transitively). */
  resolved: Array<{ key: string; version: number | null }>;
  /** Required prerequisites that are not, with the reason. */
  missing: Array<{ key: string; reason: string }>;
  /** Optional prerequisites that are not available (informational). */
  optionalUnavailable: string[];
}

/** Resolves a skill's prerequisites for an agent (required ones transitively, cycle-safe). */
export async function resolveDependencies(workspaceId: string, agent: DiscoveringAgent, key: string): Promise<DependencyResolution> {
  const out: DependencyResolution = { resolved: [], missing: [], optionalUnavailable: [] };
  const seen = new Set<string>([key]);
  const walk = async (k: string, depth: number) => {
    const info = await dependenciesOf(workspaceId, k);
    if (!info) return;
    for (const d of info.deps) {
      if (seen.has(d.key)) continue; // cycles and diamonds are resolved once
      seen.add(d.key);
      const target = await dependenciesOf(workspaceId, d.key);
      const access = target ? await skillAccess(workspaceId, agent, d.key) : { ok: false as const, reason: "it does not exist" };
      let reason: string | null = access.ok ? null : access.reason;
      if (!reason && d.minVersion && (target?.activeVersion ?? 0) < d.minVersion) reason = `version ${d.minVersion} or later is required (active: ${target?.activeVersion ?? "none"})`;
      if (reason) { (d.required ? out.missing.push({ key: d.key, reason }) : out.optionalUnavailable.push(d.key)); continue; }
      out.resolved.push({ key: d.key, version: target?.activeVersion ?? null });
      if (d.required && depth < PLAN_LIMITS.maxDependencyDepth) await walk(d.key, depth + 1);
    }
  };
  await walk(key, 1);
  return out;
}

// ───────────────────────── plans ─────────────────────────

export interface PlanStep {
  id: string;
  skill: string;
  input?: Record<string, unknown>;
  /** Step ids that must succeed first. */
  after?: string[];
  /** Input fields taken from earlier steps: { field: "stepId" (whole output) | "stepId.outputKey" }. */
  inputFrom?: Record<string, string>;
}

export interface PlanStepResult { id: string; skill: string; status: RunStatus; output: Record<string, unknown> | null; issues: RunResult["issues"]; version: number | null; runId: string | null }
export interface PlanResult {
  planId: string;
  status: "completed" | "partial" | "failed" | "cancelled";
  steps: PlanStepResult[];
  usage: { inputTokens: number; outputTokens: number; costUsd: number };
}

const STEP_ID = /^[a-z0-9_]{1,20}$/;

/** Structural validation: unique ids, known references, no cycles, bounded size and depth, mapped inputs come from prerequisites. */
export function validatePlan(steps: PlanStep[]): string[] {
  const errors: string[] = [];
  if (!steps.length) return ["A plan needs at least one step"];
  if (steps.length > PLAN_LIMITS.maxSteps) errors.push(`A plan may have at most ${PLAN_LIMITS.maxSteps} steps`);
  const ids = new Set<string>();
  for (const s of steps) {
    if (!STEP_ID.test(s.id)) errors.push(`Step id "${s.id}" must be 1–20 lowercase letters, digits or _`);
    if (ids.has(s.id)) errors.push(`Duplicate step id "${s.id}"`);
    ids.add(s.id);
  }
  for (const s of steps) {
    for (const a of s.after ?? []) if (!ids.has(a) || a === s.id) errors.push(`Step "${s.id}" depends on unknown step "${a}"`);
    for (const [field, ref] of Object.entries(s.inputFrom ?? {})) {
      const from = ref.split(".")[0];
      if (!(s.after ?? []).includes(from)) errors.push(`Step "${s.id}" maps "${field}" from "${from}", which must be listed in its "after"`);
    }
  }
  if (errors.length) return errors;
  // Cycle and depth check (longest dependency chain).
  const byId = new Map(steps.map((s) => [s.id, s]));
  const depth = new Map<string, number>();
  const visiting = new Set<string>();
  const dfs = (id: string): number => {
    if (depth.has(id)) return depth.get(id)!;
    if (visiting.has(id)) throw new Error(`cycle at "${id}"`);
    visiting.add(id);
    const d = 1 + Math.max(0, ...(byId.get(id)!.after ?? []).map(dfs));
    visiting.delete(id);
    depth.set(id, d);
    return d;
  };
  try {
    const longest = Math.max(...steps.map((s) => dfs(s.id)));
    if (longest > PLAN_LIMITS.maxDepth) errors.push(`The longest chain of dependent steps is ${longest}; at most ${PLAN_LIMITS.maxDepth} is allowed`);
  } catch (e) {
    errors.push(`The plan has a dependency cycle (${(e as Error).message})`);
  }
  return errors;
}

/** Records a plan step that never ran (skipped or cancelled) so the plan's history is complete. */
async function recordUnrun(p: { workspaceId: string; key: string; agentSlug: string; userId: string | null; taskId: string | null; stepId: string | null; planId: string; planStep: string },
  status: "skipped" | "cancelled", message: string, errorKind: string): Promise<PlanStepResult> {
  const v = await queryOne<{ v: number | null }>(
    "SELECT published_version AS v FROM skills WHERE key=$1 AND (workspace_id IS NULL OR workspace_id=$2) ORDER BY (workspace_id IS NULL) LIMIT 1", [p.key, p.workspaceId]);
  const r = await queryOne<{ id: string }>(
    `INSERT INTO skill_runs(workspace_id, skill_key, skill_version, agent_slug, task_id, step_id, is_test, input, status, issues, duration_ms, created_by, error_kind, plan_id, plan_step)
     VALUES ($1,$2,$3,$4,$5,$6,false,'{}'::jsonb,$7,$8,0,$9,$10,$11,$12) RETURNING id`,
    [p.workspaceId, p.key, v?.v ?? 0, p.agentSlug, p.taskId, p.stepId, status, JSON.stringify([{ field: "", message }]), p.userId, errorKind, p.planId, p.planStep]);
  return { id: p.planStep, skill: p.key, status, output: null, issues: [{ field: "", message }], version: v?.v ?? null, runId: r!.id };
}

function pick(output: Record<string, unknown> | null, ref: string): unknown {
  const [, field] = ref.split(".");
  return field ? output?.[field] : output;
}

/**
 * Runs a multi-skill plan for an agent. Steps whose prerequisites all succeeded run (in parallel waves); a step whose
 * prerequisite did not succeed is skipped; cancellation and the deadline stop new waves.
 */
export async function runSkillPlan(p: {
  workspaceId: string; agentSlug: string; userId: string | null; taskId?: string | null; stepId?: string | null; steps: PlanStep[];
}): Promise<PlanResult> {
  const errors = validatePlan(p.steps);
  if (errors.length) throw new AppError(400, "invalid_plan", errors.join("; "));
  const planId = randomUUID();
  const started = Date.now();
  const results = new Map<string, PlanStepResult>();
  const usage = { inputTokens: 0, outputTokens: 0, costUsd: 0 };
  const base = { workspaceId: p.workspaceId, agentSlug: p.agentSlug, userId: p.userId, taskId: p.taskId ?? null, stepId: p.stepId ?? null, planId };

  while (results.size < p.steps.length) {
    const pending = p.steps.filter((s) => !results.has(s.id));
    // Steps whose prerequisite did not succeed are skipped (and so, transitively, are their dependents).
    for (const s of pending) {
      const failedDep = (s.after ?? []).find((a) => results.has(a) && results.get(a)!.status !== "succeeded");
      if (failedDep) results.set(s.id, await recordUnrun({ ...base, key: s.skill, planStep: s.id }, "skipped", `Skipped: prerequisite step "${failedDep}" did not succeed`, "dependency_failed"));
    }
    const ready = p.steps.filter((s) => !results.has(s.id) && (s.after ?? []).every((a) => results.get(a)?.status === "succeeded"));
    if (!ready.length) break;
    const cancelled = p.taskId ? (await queryOne<{ c: boolean }>("SELECT cancel_requested AS c FROM tasks WHERE id=$1 AND workspace_id=$2", [p.taskId, p.workspaceId]))?.c : false;
    const remaining = PLAN_LIMITS.deadlineMs - (Date.now() - started);
    if (cancelled || remaining <= 1000) {
      const why = cancelled ? "the task was cancelled" : "the plan's time limit was reached";
      for (const s of p.steps.filter((x) => !results.has(x.id))) results.set(s.id, await recordUnrun({ ...base, key: s.skill, planStep: s.id }, "cancelled", `Not started: ${why}`, cancelled ? "cancelled" : "deadline"));
      break;
    }
    for (let i = 0; i < ready.length; i += PLAN_LIMITS.maxParallel) {
      const wave = ready.slice(i, i + PLAN_LIMITS.maxParallel);
      // The deadline is re-checked for every wave (S-8); steps that can no longer start are cancelled.
      const left = PLAN_LIMITS.deadlineMs - (Date.now() - started);
      if (left <= 1000) {
        for (const s of wave) results.set(s.id, await recordUnrun({ ...base, key: s.skill, planStep: s.id }, "cancelled", "Not started: the plan's time limit was reached", "deadline"));
        continue;
      }
      const runs = await Promise.all(wave.map((s) => {
        const input: Record<string, unknown> = { ...(s.input ?? {}) };
        for (const [field, ref] of Object.entries(s.inputFrom ?? {})) input[field] = pick(results.get(ref.split(".")[0])!.output, ref);
        return runSkill({ workspaceId: p.workspaceId, key: s.skill, input, userId: p.userId, agentSlug: p.agentSlug, taskId: p.taskId, stepId: p.stepId,
          plan: { id: planId, step: s.id }, timeoutMs: Math.min(left, 90_000) })
          .catch((e): RunResult => ({ runId: "", status: "failed", output: null, issues: [{ field: "", message: e instanceof Error ? e.message : String(e) }], version: 0,
            usage: { inputTokens: 0, outputTokens: 0, costUsd: 0 }, model: null, tier: null, attempts: 0, errorKind: e instanceof AppError ? e.code : "error" }));
      }));
      wave.forEach((s, j) => {
        const r = runs[j];
        usage.inputTokens += r.usage.inputTokens; usage.outputTokens += r.usage.outputTokens; usage.costUsd = Math.round((usage.costUsd + r.usage.costUsd) * 1e6) / 1e6;
        results.set(s.id, { id: s.id, skill: s.skill, status: r.status, output: r.output, issues: r.issues, version: r.version || null, runId: r.runId || null });
      });
    }
  }

  const steps = p.steps.map((s) => results.get(s.id)!);
  const ok = steps.filter((s) => s.status === "succeeded").length;
  const status: PlanResult["status"] = steps.some((s) => s.status === "cancelled") ? "cancelled" : ok === steps.length ? "completed" : ok > 0 ? "partial" : "failed";
  return { planId, status, steps, usage };
}

/** Everything one plan did (for traces and the admin panel). */
export async function planRuns(workspaceId: string, planId: string) {
  return query<{ planStep: string; skill: string; status: string; attempts: number; tier: string | null; inputTokens: number; outputTokens: number; costUsd: string; errorKind: string | null }>(
    `SELECT plan_step AS "planStep", skill_key AS skill, status, attempts, tier, input_tokens AS "inputTokens", output_tokens AS "outputTokens", cost_usd AS "costUsd", error_kind AS "errorKind"
       FROM skill_runs WHERE workspace_id=$1 AND plan_id=$2 ORDER BY created_at`, [workspaceId, planId]);
}
