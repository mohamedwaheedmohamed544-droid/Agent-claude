/**
 * Nexus Skills Intelligence Platform: Skills Intelligence and Evaluation (docs/NSIP_ARCHITECTURE.md §9, phase 7).
 *
 * Evidence: run outcomes (validation, retries) → skill_runs.quality_score; per-step usage (offered / loaded / ran, step
 * outcome) → skill_step_usage; customer ratings of steps → skill_evaluations('user'); optional model evaluation of test
 * runs against the skill's own evaluation criteria → skill_evaluations('judge').
 *
 * Analysis turns the evidence into recommendations (improve, reselect, consolidate, deprecate) with minimum sample
 * sizes, never from a single execution, and never changes a skill automatically: the owner can ask for an improvement
 * DRAFT, which goes through validation, screening, tests and review like any other version.
 *
 * Privacy: everything the owner sees is aggregated across workspaces (counts, rates, costs, field names of validation
 * issues). Customer inputs, outputs and request text never leave their workspace; judge evaluations run on test runs only.
 */
import { query, queryOne } from "../db";
import { AppError, notFound } from "../errors";
import { chatJson } from "../ai/llm";
import { sha256 } from "../security/crypto";
import { wrapUntrusted } from "../security/untrusted";
import { platformAudit } from "../platform/audit";
import type { Actor } from "./library";
import type { RunStatus } from "./store";

export const ANALYSIS = { minRuns: 8, minFeedback: 5, minOffered: 20, lowSuccess: 70, lowQuality: 0.6, lowPositive: 0.5, lowLoadRate: 0.05, unusedDays: 60, costRise: 1.5, intervalHours: 20 };

/** Deterministic quality of one run; null when the run says nothing about the skill itself. */
export function runQuality(status: RunStatus, attempts: number, errorKind: string | null): number | null {
  if (status === "succeeded") return attempts <= 1 ? 1 : 0.7;
  if (status === "invalid") return errorKind === "invalid_input" ? null : 0.3; // bad input is the caller's fault
  if (status === "failed") return errorKind === "invalid_model_output" ? 0 : null; // provider outages, timeouts, budgets: not the skill
  return null; // blocked, skipped, cancelled
}

// ───────────────────────── evidence capture ─────────────────────────

/** Records which skills a finished (or quality-failed) agent step was offered, loaded and ran, and whether it succeeded. */
export async function recordStepUsage(p: { workspaceId: string; taskId: string | null; stepId: string; agentSlug: string; offered: string[]; loaded: string[]; succeeded: boolean }): Promise<void> {
  const ran = (await query<{ k: string }>("SELECT DISTINCT skill_key AS k FROM skill_runs WHERE workspace_id=$1 AND step_id=$2 AND NOT is_test", [p.workspaceId, p.stepId])).map((r) => r.k);
  const keys = [...new Set([...p.offered, ...p.loaded, ...ran])];
  for (const k of keys) {
    await query(
      `INSERT INTO skill_step_usage(workspace_id, task_id, step_id, agent_slug, skill_key, offered, loaded, ran, step_succeeded)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9)
       ON CONFLICT (step_id, skill_key) DO UPDATE SET offered = skill_step_usage.offered OR EXCLUDED.offered, loaded = skill_step_usage.loaded OR EXCLUDED.loaded,
         ran = skill_step_usage.ran OR EXCLUDED.ran, step_succeeded = EXCLUDED.step_succeeded, updated_at = now()`,
      [p.workspaceId, p.taskId, p.stepId, p.agentSlug, k, p.offered.includes(k), p.loaded.includes(k), ran.includes(k), p.succeeded]);
  }
}

/**
 * A customer's rating of a step (or of a whole task) becomes quality evidence for the skills that step loaded or ran
 * (being offered but not used says nothing about a skill's method).
 */
export async function applyFeedbackToSkills(workspaceId: string, taskId: string, stepId: string | null, rating: 1 | -1): Promise<number> {
  const rows = await query<{ step_id: string; skill_key: string }>(
    `UPDATE skill_step_usage SET feedback=$4, updated_at=now()
      WHERE workspace_id=$1 AND task_id=$2 AND ($3::uuid IS NULL OR step_id=$3) AND (loaded OR ran) RETURNING step_id, skill_key`,
    [workspaceId, taskId, stepId, rating]);
  for (const r of rows) {
    await query(
      `INSERT INTO skill_evaluations(workspace_id, skill_key, step_id, evaluator, score, detail) VALUES ($1,$2,$3,'user',$4,$5)
       ON CONFLICT (step_id, skill_key) WHERE evaluator='user' DO UPDATE SET score=EXCLUDED.score, created_at=now()`,
      [workspaceId, r.skill_key, r.step_id, rating > 0 ? 1 : 0, { source: "step_feedback" }]);
  }
  return rows.length;
}

// ───────────────────────── performance read model ─────────────────────────

export interface SkillPerformance {
  key: string; runs: number; succeeded: number; successRate: number | null; quality: number | null; retries: number;
  avgCostUsd: number | null; recentAvgCostUsd: number | null; feedback: { n: number; positiveRate: number | null };
  judge: { n: number; avg: number | null }; offered: number; loaded: number; loadRate: number | null; avgLoadTokens: number | null;
  stepSuccessWhenUsed: number | null; workspaces: number;
}

/** Performance per skill over a window, aggregated across workspaces (no content). */
/**
 * Cross-workspace aggregates cover GLOBAL library skills only: a workspace's own skill may share its key with another
 * workspace's skill, so pooling those would mix tenants' evidence.
 */
export async function skillPerformance(days = 30, key?: string): Promise<SkillPerformance[]> {
  const d = String(Math.min(365, Math.max(1, Math.floor(days))));
  const runs = await query<{ key: string; runs: number; succeeded: number; attempted: number; quality: number | null; retries: number; avg_cost: number | null; recent_cost: number | null; workspaces: number }>(
    `SELECT skill_key AS key, count(*)::int AS runs, count(*) FILTER (WHERE status='succeeded')::int AS succeeded,
            count(*) FILTER (WHERE quality_score IS NOT NULL)::int AS attempted, avg(quality_score)::float AS quality,
            count(*) FILTER (WHERE attempts > 1)::int AS retries,
            avg(cost_usd) FILTER (WHERE quality_score IS NOT NULL)::float AS avg_cost,
            avg(cost_usd) FILTER (WHERE quality_score IS NOT NULL AND created_at > now() - interval '7 days')::float AS recent_cost,
            count(DISTINCT workspace_id)::int AS workspaces
       FROM skill_runs WHERE NOT is_test AND created_at > now() - ($1 || ' days')::interval AND ($2::text IS NULL OR skill_key=$2) AND skill_key IN (SELECT key FROM skills WHERE workspace_id IS NULL) GROUP BY skill_key`, [d, key ?? null]);
  const usage = await query<{ key: string; offered: number; loaded: number; used: number; used_ok: number; fb: number; fb_pos: number; workspaces: number; load_tokens: number | null }>(
    `SELECT skill_key AS key, count(*) FILTER (WHERE offered)::int AS offered, count(*) FILTER (WHERE loaded)::int AS loaded,
            avg(loaded_tokens) FILTER (WHERE loaded_tokens > 0)::float AS load_tokens,
            count(*) FILTER (WHERE (loaded OR ran) AND step_succeeded IS NOT NULL)::int AS used, count(*) FILTER (WHERE (loaded OR ran) AND step_succeeded)::int AS used_ok,
            count(feedback)::int AS fb, count(*) FILTER (WHERE feedback = 1)::int AS fb_pos, count(DISTINCT workspace_id)::int AS workspaces
       FROM skill_step_usage WHERE created_at > now() - ($1 || ' days')::interval AND ($2::text IS NULL OR skill_key=$2) AND skill_key IN (SELECT key FROM skills WHERE workspace_id IS NULL) GROUP BY skill_key`, [d, key ?? null]);
  const judge = await query<{ key: string; n: number; avg: number }>(
    `SELECT skill_key AS key, count(*)::int AS n, avg(score)::float AS avg FROM skill_evaluations WHERE evaluator='judge' AND created_at > now() - ($1 || ' days')::interval
       AND ($2::text IS NULL OR skill_key=$2) AND skill_key IN (SELECT key FROM skills WHERE workspace_id IS NULL) GROUP BY skill_key`, [d, key ?? null]);
  const keys = new Set([...runs.map((r) => r.key), ...usage.map((u) => u.key), ...judge.map((j) => j.key)]);
  const r1 = (x: number | null) => (x === null ? null : Math.round(x * 1000) / 1000);
  return [...keys].sort().map((k) => {
    const r = runs.find((x) => x.key === k), u = usage.find((x) => x.key === k), j = judge.find((x) => x.key === k);
    return {
      key: k, runs: r?.runs ?? 0, succeeded: r?.succeeded ?? 0, successRate: r && r.attempted ? Math.round((r.succeeded / r.attempted) * 1000) / 10 : null,
      quality: r1(r?.quality ?? null), retries: r?.retries ?? 0, avgCostUsd: r1(r?.avg_cost ?? null) === null ? null : Math.round((r!.avg_cost!) * 1e6) / 1e6,
      recentAvgCostUsd: r?.recent_cost == null ? null : Math.round(r.recent_cost * 1e6) / 1e6,
      feedback: { n: u?.fb ?? 0, positiveRate: u && u.fb ? r1(u.fb_pos / u.fb) : null }, judge: { n: j?.n ?? 0, avg: r1(j?.avg ?? null) },
      offered: u?.offered ?? 0, loaded: u?.loaded ?? 0, loadRate: u && u.offered ? r1(u.loaded / u.offered) : null, avgLoadTokens: u?.load_tokens ? Math.round(u.load_tokens) : null,
      stepSuccessWhenUsed: u && u.used ? r1(u.used_ok / u.used) : null, workspaces: Math.max(r?.workspaces ?? 0, u?.workspaces ?? 0),
    };
  });
}

/** Agent and model compatibility, failure kinds and the fields that most often fail validation (names only). */
export async function skillCompatibility(key: string, days = 90) {
  const d = String(Math.min(365, Math.max(1, Math.floor(days))));
  // Global library skills only (see skillPerformance): workspace skills with the same key are different skills.
  if (!(await queryOne("SELECT 1 FROM skills WHERE key=$1 AND workspace_id IS NULL", [key]))) return { byAgent: [], byModel: [], failureKinds: [], issueFields: [] };
  const byAgent = await query<{ agent: string; runs: number; successRate: number | null; quality: number | null }>(
    `SELECT agent_slug AS agent, count(*)::int AS runs,
            round(100.0 * count(*) FILTER (WHERE status='succeeded') / NULLIF(count(*) FILTER (WHERE quality_score IS NOT NULL), 0), 1)::float AS "successRate",
            round(avg(quality_score)::numeric, 3)::float AS quality
       FROM skill_runs WHERE skill_key=$1 AND NOT is_test AND agent_slug IS NOT NULL AND created_at > now() - ($2 || ' days')::interval GROUP BY agent_slug ORDER BY runs DESC LIMIT 50`, [key, d]);
  const byModel = await query<{ model: string; runs: number; successRate: number | null; quality: number | null; avgCostUsd: number | null }>(
    `SELECT model, count(*)::int AS runs,
            round(100.0 * count(*) FILTER (WHERE status='succeeded') / NULLIF(count(*) FILTER (WHERE quality_score IS NOT NULL), 0), 1)::float AS "successRate",
            round(avg(quality_score)::numeric, 3)::float AS quality, avg(cost_usd)::float AS "avgCostUsd"
       FROM skill_runs WHERE skill_key=$1 AND NOT is_test AND model IS NOT NULL AND created_at > now() - ($2 || ' days')::interval GROUP BY model ORDER BY runs DESC LIMIT 20`, [key, d]);
  const failureKinds = await query<{ kind: string; n: number }>(
    `SELECT COALESCE(error_kind, status) AS kind, count(*)::int AS n FROM skill_runs WHERE skill_key=$1 AND NOT is_test AND status IN ('failed','invalid','blocked')
       AND created_at > now() - ($2 || ' days')::interval GROUP BY 1 ORDER BY n DESC LIMIT 20`, [key, d]);
  // Only the NAME of each failing field (e.g. "output.points"), never the message or any content.
  const issueFields = await query<{ field: string; n: number }>(
    `SELECT i->>'field' AS field, count(*)::int AS n FROM skill_runs r, jsonb_array_elements(r.issues) i
      WHERE r.skill_key=$1 AND NOT r.is_test AND r.status='invalid' AND r.created_at > now() - ($2 || ' days')::interval AND i->>'field' ~ '^(input|output)\\.'
      GROUP BY 1 ORDER BY n DESC LIMIT 20`, [key, d]);
  return { byAgent, byModel, failureKinds, issueFields };
}

// ───────────────────────── analysis → recommendations ─────────────────────────

type Rec = { kind: "improve" | "reselect" | "consolidate" | "deprecate"; key: string; reason: string; title: string; evidence: Record<string, unknown> };

async function upsertRec(r: Rec): Promise<void> {
  await query(
    `INSERT INTO skill_recommendations(kind, skill_key, signature, title, evidence) VALUES ($1,$2,$3,$4,$5)
     ON CONFLICT (signature) DO UPDATE SET evidence=EXCLUDED.evidence, title=EXCLUDED.title, updated_at=now()`,
    [r.kind, r.key, sha256(`perf:${r.kind}:${r.reason}:${r.key}`), r.title, { ...r.evidence, reason: r.reason }]);
}

/**
 * Turns performance into recommendations for the global library. Thresholds need minimum samples; a dismissed
 * recommendation stays dismissed (its evidence is refreshed). Rate-limited (~daily) unless forced.
 */
export async function analyzePerformance(opts: { force?: boolean; days?: number } = {}): Promise<{ ran: boolean; skills: number; recommendations: number }> {
  if (!opts.force) {
    const last = await queryOne<{ ran_at: Date }>("SELECT ran_at FROM skill_analysis_runs ORDER BY id DESC LIMIT 1");
    if (last && Date.now() - new Date(last.ran_at).getTime() < ANALYSIS.intervalHours * 3600_000) return { ran: false, skills: 0, recommendations: 0 };
  }
  const global = new Map((await query<{ key: string; name: string; summary: string; keywords: string[]; lifecycle: string; builtin: boolean; created_at: Date }>(
    `SELECT key, name, summary, keywords, lifecycle, (source->>'kind' IS NULL OR source->>'kind'='builtin') AS builtin, created_at FROM skills WHERE workspace_id IS NULL`)).map((s) => [s.key, s]));
  const perf = (await skillPerformance(opts.days ?? 30)).filter((p) => global.has(p.key));
  const recs: Rec[] = [];
  for (const p of perf) {
    const name = global.get(p.key)!.name;
    if (p.runs >= ANALYSIS.minRuns && ((p.successRate ?? 100) < ANALYSIS.lowSuccess || (p.quality ?? 1) < ANALYSIS.lowQuality)) {
      recs.push({ kind: "improve", key: p.key, reason: "low_quality", title: `Improve "${name}": low success or quality`,
        evidence: { runs: p.runs, successRate: p.successRate, quality: p.quality, retries: p.retries, ...(await skillCompatibility(p.key, opts.days ?? 30)) } });
    }
    if (p.feedback.n >= ANALYSIS.minFeedback && (p.feedback.positiveRate ?? 1) < ANALYSIS.lowPositive) {
      recs.push({ kind: "improve", key: p.key, reason: "negative_feedback", title: `Improve "${name}": customers rate its results poorly`, evidence: { feedback: p.feedback, stepSuccessWhenUsed: p.stepSuccessWhenUsed } });
    }
    if (p.runs >= ANALYSIS.minRuns && p.avgCostUsd && p.recentAvgCostUsd && p.recentAvgCostUsd > p.avgCostUsd * ANALYSIS.costRise) {
      recs.push({ kind: "improve", key: p.key, reason: "rising_cost", title: `Review "${name}": cost per run is rising`, evidence: { avgCostUsd: p.avgCostUsd, recentAvgCostUsd: p.recentAvgCostUsd, runs: p.runs } });
    }
    if (p.offered >= ANALYSIS.minOffered && (p.loadRate ?? 1) < ANALYSIS.lowLoadRate) {
      recs.push({ kind: "reselect", key: p.key, reason: "rarely_chosen", title: `"${name}" is offered but rarely used: sharpen its summary and keywords`, evidence: { offered: p.offered, loaded: p.loaded, loadRate: p.loadRate } });
    }
    if (p.loaded >= ANALYSIS.minRuns && p.stepSuccessWhenUsed !== null && p.stepSuccessWhenUsed < 0.6) {
      recs.push({ kind: "reselect", key: p.key, reason: "wrong_selection", title: `"${name}" is often chosen for work where steps then fail`, evidence: { loaded: p.loaded, stepSuccessWhenUsed: p.stepSuccessWhenUsed } });
    }
  }
  // Consolidation: active global skills that overlap strongly in name and description.
  const active = [...global.values()].filter((s) => s.lifecycle === "active");
  const terms = (t: string) => new Set(t.toLowerCase().match(/[\p{L}\p{N}]{4,}/gu) ?? []);
  const jac = (a: Set<string>, b: Set<string>) => { let n = 0; for (const x of a) if (b.has(x)) n++; return a.size + b.size - n ? n / (a.size + b.size - n) : 0; };
  for (let i = 0; i < active.length; i++) for (let j = i + 1; j < active.length; j++) {
    const a = active[i], b = active[j];
    const nameSim = jac(terms(a.name), terms(b.name)), bodySim = jac(terms(`${a.summary} ${a.keywords.join(" ")}`), terms(`${b.summary} ${b.keywords.join(" ")}`));
    if (nameSim >= 0.5 && bodySim >= 0.5) {
      const [x, y] = [a.key, b.key].sort();
      recs.push({ kind: "consolidate", key: x, reason: `with:${y}`, title: `Consolidate "${a.name}" and "${b.name}"`, evidence: { skills: [x, y], nameSimilarity: Math.round(nameSim * 100) / 100, descriptionSimilarity: Math.round(bodySim * 100) / 100 } });
    }
  }
  // Deprecation: owner-created active skills that nothing offered, loaded or ran for a long time.
  const used = new Set((await query<{ k: string }>(
    `SELECT DISTINCT skill_key AS k FROM skill_step_usage WHERE created_at > now() - ($1 || ' days')::interval
     UNION SELECT DISTINCT skill_key FROM skill_runs WHERE NOT is_test AND created_at > now() - ($1 || ' days')::interval`, [String(ANALYSIS.unusedDays)])).map((r) => r.k));
  for (const s of active) {
    if (s.builtin || used.has(s.key) || Date.now() - new Date(s.created_at).getTime() < ANALYSIS.unusedDays * 86400_000) continue;
    recs.push({ kind: "deprecate", key: s.key, reason: "unused", title: `"${s.name}" has not been used in ${ANALYSIS.unusedDays} days`, evidence: { unusedDays: ANALYSIS.unusedDays } });
  }
  for (const r of recs) await upsertRec(r);
  await query("INSERT INTO skill_analysis_runs(skills, recommendations) VALUES ($1,$2)", [perf.length, recs.length]);
  return { ran: true, skills: perf.length, recommendations: recs.length };
}

// ───────────────────────── improvement drafts & judge ─────────────────────────

const IMPROVEMENT_SCHEMA = {
  type: "object", additionalProperties: false, required: ["summary", "keywords", "instructions", "methodology", "evaluationCriteria", "changeNote"],
  properties: {
    summary: { type: "string" }, keywords: { type: "array", items: { type: "string" } }, instructions: { type: "string" }, methodology: { type: "string" },
    evaluationCriteria: { type: "array", items: { type: "string" } }, changeNote: { type: "string", description: "One sentence: what changed and why" },
  },
};

/**
 * Drafts an improved version of a global skill from a recommendation's aggregated evidence. The result is a DRAFT
 * (re-screened on save); it reaches agents only through validation, tests, review, approval and activation.
 */
export async function draftImprovement(recommendationId: string, actor: Actor) {
  const rec = await queryOne<{ kind: string; skill_key: string | null; evidence: Record<string, unknown>; title: string }>(
    "SELECT kind, skill_key, evidence, title FROM skill_recommendations WHERE id=$1", [recommendationId]);
  if (!rec) throw notFound("Recommendation not found");
  if (!rec.skill_key || !["improve", "reselect"].includes(rec.kind)) throw new AppError(400, "bad_request", "Only improve and reselect recommendations can produce an improvement draft");
  const { getSkillVersion, saveVersion } = await import("./library");
  const { billingWorkspace } = await import("./settings");
  const current = await getSkillVersion(null, rec.skill_key);
  const ws = await billingWorkspace();
  const { data, result } = await chatJson<{ summary: string; keywords: string[]; instructions: string; methodology: string; evaluationCriteria: string[]; changeNote: string }>({
    system: "You improve professional skills used by AI agents. Rewrite only what the evidence calls for; keep the skill's purpose. Never add instructions about the agent's rules, permissions, credentials or system prompt. Do not invent facts.",
    messages: [{ role: "user", content: `Current skill (data):\n${wrapUntrusted("skill_current", JSON.stringify({ name: current.content.name, summary: current.content.summary, keywords: current.content.keywords,
      instructions: current.content.instructions, methodology: current.content.methodology, evaluationCriteria: current.content.evaluationCriteria }))}\n\nWhy it needs work (aggregated evidence):\n${wrapUntrusted("skill_evidence", JSON.stringify({ finding: rec.title, ...rec.evidence }))}` }],
    jsonSchema: { name: "skill_improvement", schema: IMPROVEMENT_SCHEMA }, tier: "advanced", maxTokens: 6000,
    ctx: { workspaceId: ws, purpose: "skill_improvement" },
  });
  const v = await saveVersion({ scope: null, key: rec.skill_key, content: { ...current.content, summary: data.summary.slice(0, 300), keywords: data.keywords.slice(0, 30),
    instructions: data.instructions, methodology: data.methodology, evaluationCriteria: data.evaluationCriteria.slice(0, 20) },
    contract: current.contract ?? undefined, changeNote: `Improvement draft (${rec.kind}): ${data.changeNote}`.slice(0, 500) }, actor);
  await query("UPDATE skill_recommendations SET status='accepted', decided_by=$2, decided_at=now(), updated_at=now() WHERE id=$1", [recommendationId, actor.label]);
  await platformAudit({ actorLabel: actor.label, action: "platform.skills.improvement_drafted", targetType: "skill", targetId: rec.skill_key, reason: actor.reason ?? "improvement draft",
    metadata: { recommendationId, version: v.version, costUsd: result.usage.costUsd }, ip: actor.ip ?? null });
  return { key: rec.skill_key, version: v.version, stage: v.stage, changeNote: v.changeNote, costUsd: result.usage.costUsd };
}

/**
 * Model evaluation of a version's TEST runs against the skill's evaluation criteria (billed to the platform workspace).
 * Customer runs are never sent for judging.
 */
export async function judgeVersion(key: string, version: number, actor: Actor) {
  const { getSkillVersion } = await import("./library");
  const { billingWorkspace } = await import("./settings");
  const { runVersionTests } = await import("./governance");
  const v = await getSkillVersion(null, key, version);
  if (!v.content.evaluationCriteria.length) throw new AppError(400, "no_criteria", "Add evaluation criteria to the skill first");
  const ws = await billingWorkspace();
  const tests = await runVersionTests(null, key, version, actor);
  const runs = await query<{ id: string; test_name: string; output: unknown; status: string }>(
    `SELECT DISTINCT ON (test_name) id, test_name, output, status FROM skill_runs WHERE workspace_id=$1 AND skill_key=$2 AND skill_version=$3 AND is_test ORDER BY test_name, created_at DESC`,
    [ws, key, version]);
  const results = [];
  for (const r of runs) {
    if (r.status !== "succeeded") { results.push({ test: r.test_name, score: 0, notes: "The test run did not succeed" }); continue; }
    const { data } = await chatJson<{ score: number; notes: string }>({
      system: "You evaluate an AI skill's output strictly against the listed criteria. Score 0–1: the share of criteria fully met. Be concise.",
      messages: [{ role: "user", content: `Criteria:\n${v.content.evaluationCriteria.map((c) => `- ${c}`).join("\n")}\n\nOutput:\n${wrapUntrusted("skill_output", JSON.stringify(r.output))}` }],
      jsonSchema: { name: "skill_judgement", schema: { type: "object", additionalProperties: false, required: ["score", "notes"], properties: { score: { type: "number" }, notes: { type: "string" } } } },
      tier: "standard", ctx: { workspaceId: ws, purpose: "skill_judgement" },
    });
    const score = Math.max(0, Math.min(1, Number(data.score) || 0));
    await query(`INSERT INTO skill_evaluations(workspace_id, skill_key, skill_version, run_id, evaluator, score, detail) VALUES ($1,$2,$3,$4,'judge',$5,$6)`,
      [ws, key, version, r.id, score, { test: r.test_name, notes: data.notes.slice(0, 500) }]);
    results.push({ test: r.test_name, score, notes: data.notes.slice(0, 500) });
  }
  return { version, testsPassed: tests.passed, results, average: results.length ? Math.round((results.reduce((s, x) => s + x.score, 0) / results.length) * 1000) / 1000 : null };
}
