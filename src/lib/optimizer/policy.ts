/**
 * Self-optimizing runtime: learned tier policy (Product Master V1.1 §8.3 stages 2–3, §9 smart model routing).
 *
 * Every agent step is an experiment whose outcome the runtime records (tier used, success, cost, tokens). From these
 * observations the policy decides, per workspace and agent, which reasoning tier to run:
 *
 *  - exploit: the cheapest tier at or below the agent's configured tier whose measured success rate is, with 80%
 *    confidence (Wilson lower bound), no worse than the configured tier's (within a 5-point margin);
 *  - explore: while a cheaper tier has too few observations, a small, deterministic share of steps tries it;
 *  - escalate: a step whose previous attempt failed on quality is retried one tier higher (even above the
 *    configured tier), because a failed step wastes everything spent on it;
 *  - revert: a cheaper tier that stops meeting the bar is no longer chosen (and the reversal is logged).
 *
 * People's "needs work" ratings count as failures for the step they rated, so the policy learns from feedback too.
 * The configured tier is never exceeded except to rescue a failing step. Agents pinned to a specific model, and
 * workspaces with the optimizer off, keep their configured tier. "observe" mode records outcomes without acting.
 */
import { createHash } from "node:crypto";
import { query, queryOne } from "../db";
import type { ModelTier } from "../ai/models";
import type { WorkspaceSettings } from "../settings";

export const TIERS: ModelTier[] = ["fast", "standard", "advanced"];
export const MIN_SAMPLES = 8;
export const MARGIN = 0.05;
export const EXPLORE_RATE = 0.15;
const Z = 1.2816; // 80% one-sided

export interface TierDecision { tier: ModelTier; reason: "configured" | "exploit" | "explore" | "escalate" | "pinned" | "off" | "observe"; explored: boolean }

/** Wilson score lower bound for a success proportion. */
export function wilsonLower(successes: number, n: number, z = Z): number {
  if (n === 0) return 0;
  const p = successes / n;
  const z2 = z * z;
  return (p + z2 / (2 * n) - z * Math.sqrt((p * (1 - p)) / n + z2 / (4 * n * n))) / (1 + z2 / n);
}

/** Deterministic pseudo-random value in [0,1) from a key, so a step's exploration decision is stable across resumes. */
export function unitHash(key: string): number {
  return parseInt(createHash("sha256").update(key).digest("hex").slice(0, 8), 16) / 0x1_0000_0000;
}

export interface TierStats { n: number; successes: number; meanCost: number }

/** Outcome statistics per tier for one agent: the latest 200 observations in the last 60 days. */
export async function tierStats(workspaceId: string, agentSlug: string): Promise<Record<ModelTier, TierStats>> {
  const rows = await query<{ tier: ModelTier; n: number; successes: number; mean_cost: number }>(
    `SELECT tier, count(*)::int AS n, count(*) FILTER (WHERE success)::int AS successes, COALESCE(avg(cost_usd),0)::float AS mean_cost
       FROM (SELECT tier, success, cost_usd FROM optimizer_observations
              WHERE workspace_id=$1 AND agent_slug=$2 AND created_at > now() - interval '60 days' ORDER BY created_at DESC LIMIT 200) recent
      GROUP BY tier`, [workspaceId, agentSlug]);
  const out = Object.fromEntries(TIERS.map((t) => [t, { n: 0, successes: 0, meanCost: 0 }])) as Record<ModelTier, TierStats>;
  for (const r of rows) out[r.tier] = { n: r.n, successes: r.successes, meanCost: r.mean_cost };
  return out;
}

/** Pure decision function (unit-tested): which tier to run given the statistics. */
export function decideTier(p: {
  configured: ModelTier; stats: Record<ModelTier, TierStats>; mode: "auto" | "observe" | "off"; pinnedModel: boolean;
  retryAfterFailure: boolean; previousTier?: ModelTier | null; exploreKey: string;
}): TierDecision {
  const ci = TIERS.indexOf(p.configured);
  if (p.mode === "off") return { tier: p.configured, reason: "off", explored: false };
  if (p.pinnedModel) return { tier: p.configured, reason: "pinned", explored: false };
  if (p.retryAfterFailure && p.mode === "auto") {
    const prev = TIERS.indexOf(p.previousTier ?? p.configured);
    const next = Math.min(TIERS.length - 1, Math.max(ci, prev + 1));
    return { tier: TIERS[next], reason: "escalate", explored: false };
  }
  if (p.mode === "observe") return { tier: p.configured, reason: "observe", explored: false };
  const base = p.stats[p.configured];
  const baseMean = (base.successes + 1) / (base.n + 2); // Laplace-smoothed: unknown baseline is treated as uncertain, not perfect
  for (let i = 0; i < ci; i++) { // cheapest first
    const s = p.stats[TIERS[i]];
    if (s.n >= MIN_SAMPLES && wilsonLower(s.successes, s.n) >= baseMean - MARGIN) return { tier: TIERS[i], reason: "exploit", explored: false };
  }
  // Explore the closest cheaper tier that still lacks evidence.
  for (let i = ci - 1; i >= 0; i--) {
    const s = p.stats[TIERS[i]];
    if (s.n < MIN_SAMPLES) {
      if (unitHash(p.exploreKey) < EXPLORE_RATE) return { tier: TIERS[i], reason: "explore", explored: true };
      break;
    }
  }
  return { tier: p.configured, reason: "configured", explored: false };
}

export async function chooseTier(p: {
  workspaceId: string; settings: WorkspaceSettings; agentSlug: string; configured: ModelTier; pinnedModel: boolean;
  stepId: string; retryAfterFailure: boolean; previousTier?: ModelTier | null;
}): Promise<TierDecision> {
  const mode = p.settings.optimizer.mode;
  const stats = mode === "off" || p.pinnedModel ? null : await tierStats(p.workspaceId, p.agentSlug);
  const d = decideTier({ configured: p.configured, stats: stats ?? (Object.fromEntries(TIERS.map((t) => [t, { n: 0, successes: 0, meanCost: 0 }])) as Record<ModelTier, TierStats>),
    mode, pinnedModel: p.pinnedModel, retryAfterFailure: p.retryAfterFailure, previousTier: p.previousTier, exploreKey: `${p.stepId}:${p.agentSlug}` });
  if (stats && d.reason === "configured") await logRevertIfAny(p.workspaceId, p.agentSlug, p.configured, stats);
  if (d.reason === "escalate" || d.reason === "explore" || d.reason === "exploit") {
    await logEvent(p.workspaceId, d.reason === "exploit" ? "downgrade" : d.reason === "explore" ? "exploration" : "escalation", {
      agentSlug: p.agentSlug, purpose: "agent_step", detail: { from: p.previousTier ?? p.configured, to: d.tier, configured: p.configured, stepId: p.stepId } });
  }
  return d;
}

/** A tier that was exploited in the last 7 days but no longer meets the bar: log the reversal once. */
async function logRevertIfAny(workspaceId: string, agentSlug: string, configured: ModelTier, stats: Record<ModelTier, TierStats>) {
  const last = await queryOne<{ to_tier: ModelTier }>(
    `SELECT detail->>'to' AS to_tier FROM optimizer_events WHERE workspace_id=$1 AND agent_slug=$2 AND kind IN ('downgrade','revert')
      AND created_at > now() - interval '7 days' ORDER BY created_at DESC LIMIT 1`, [workspaceId, agentSlug]);
  if (last && last.to_tier !== configured && stats[last.to_tier]?.n >= MIN_SAMPLES) {
    await logEvent(workspaceId, "revert", { agentSlug, purpose: "agent_step", detail: { from: last.to_tier, to: configured, reason: "measured success fell below the configured tier" } });
  }
}

export async function logEvent(workspaceId: string, kind: "downgrade" | "exploration" | "escalation" | "revert" | "cache_hit" | "compaction",
  e: { agentSlug?: string | null; purpose?: string | null; tokensSaved?: number; usdSaved?: number; detail?: Record<string, unknown> }) {
  await query(
    "INSERT INTO optimizer_events(workspace_id, kind, agent_slug, purpose, tokens_saved, usd_saved, detail) VALUES ($1,$2,$3,$4,$5,$6,$7)",
    [workspaceId, kind, e.agentSlug ?? null, e.purpose ?? null, Math.max(0, Math.round(e.tokensSaved ?? 0)), Math.max(0, e.usdSaved ?? 0), e.detail ?? {}],
  ).catch((err) => console.error("[optimizer] event failed", err.message));
}

/**
 * Records one attempt's outcome. A successful cheaper-tier step also records the estimated saving against the
 * configured tier's measured mean cost (only when that mean is known).
 */
export async function recordOutcome(p: {
  workspaceId: string; stepId: string; agentSlug: string; tier: ModelTier; configured: ModelTier; success: boolean;
  costUsd: number; tokens: number; explored: boolean;
}) {
  await query(
    `INSERT INTO optimizer_observations(workspace_id, step_id, agent_slug, tier, configured_tier, success, cost_usd, tokens, explored)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9)
     ON CONFLICT (step_id, tier) WHERE step_id IS NOT NULL DO UPDATE SET success=EXCLUDED.success, cost_usd=optimizer_observations.cost_usd + EXCLUDED.cost_usd,
       tokens=optimizer_observations.tokens + EXCLUDED.tokens`,
    [p.workspaceId, p.stepId, p.agentSlug, p.tier, p.configured, p.success, p.costUsd, p.tokens, p.explored],
  ).catch((err) => console.error("[optimizer] observation failed", err.message));
  if (p.success && TIERS.indexOf(p.tier) < TIERS.indexOf(p.configured)) {
    const base = await queryOne<{ mean: number; n: number }>(
      `SELECT COALESCE(avg(cost_usd),0)::float AS mean, count(*)::int AS n FROM optimizer_observations
        WHERE workspace_id=$1 AND agent_slug=$2 AND tier=$3 AND success AND created_at > now() - interval '60 days'`, [p.workspaceId, p.agentSlug, p.configured]);
    if (base && base.n >= 3 && base.mean > p.costUsd) {
      await query("UPDATE optimizer_events SET usd_saved = usd_saved + $3 WHERE id = (SELECT id FROM optimizer_events WHERE workspace_id=$1 AND detail->>'stepId'=$2 AND kind IN ('downgrade','exploration') ORDER BY id DESC LIMIT 1)",
        [p.workspaceId, p.stepId, base.mean - p.costUsd]);
    }
  }
}

/** A person rated a step "needs work": the attempt that produced the output counts as a failure. */
export async function applyFeedbackToObservations(workspaceId: string, stepId: string, rating: 1 | -1) {
  await query(
    `UPDATE optimizer_observations SET success = $3 WHERE workspace_id=$1 AND step_id=$2
       AND id = (SELECT id FROM optimizer_observations WHERE workspace_id=$1 AND step_id=$2 AND success ORDER BY created_at DESC LIMIT 1)`,
    [workspaceId, stepId, rating === 1]);
  if (rating === 1) {
    // A positive rating after an earlier negative one restores the latest observation.
    await query(`UPDATE optimizer_observations SET success = true WHERE workspace_id=$1 AND step_id=$2
       AND id = (SELECT id FROM optimizer_observations WHERE workspace_id=$1 AND step_id=$2 ORDER BY created_at DESC LIMIT 1)`, [workspaceId, stepId]);
  }
}
