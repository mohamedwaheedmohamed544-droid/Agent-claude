/**
 * Nexus Skills Intelligence Platform: Token Intelligence integration (docs/NSIP_ARCHITECTURE.md §8, phase 8).
 *
 * Reuses the existing runtime optimizer instead of a second engine:
 *   - per-skill tier learning: `decideTier` (Wilson lower bound, minimum samples, deterministic exploration) fed with
 *     the skill's own outcomes by START tier, aggregated across workspaces (counts only) — respecting each workspace's
 *     optimizer mode (auto / observe / off);
 *   - savings are written to the optimizer's ledger (`optimizer_events`) under `skill:<key>` / `skill_index` purposes;
 *   - a per-step budget bounds how much skill content (L2/L3) an agent may load.
 */
import { query, queryOne } from "../db";
import { estimateTokens, type ModelTier } from "../ai/models";
import { decideTier, logEvent, TIERS, type TierStats } from "../optimizer/policy";
import { getWorkspaceSettings } from "../settings";
import { getSkillSettings } from "./settings";

/**
 * Outcome statistics of a skill by the tier its runs STARTED at (first-attempt success).
 *
 * Tenant isolation: a GLOBAL skill learns from all workspaces (aggregate counts only). A workspace's own skill learns
 * only from that workspace's runs, because two workspaces may each own a different skill with the same key.
 */
export async function skillTierStats(key: string, workspaceId?: string | null): Promise<Record<ModelTier, TierStats>> {
  const rows = await query<{ tier: ModelTier; n: number; successes: number; mean_cost: number | null }>(
    `SELECT start_tier AS tier, count(*)::int AS n, count(*) FILTER (WHERE status='succeeded' AND attempts=1)::int AS successes, avg(cost_usd)::float AS mean_cost
       FROM skill_runs r WHERE skill_key=$1 AND NOT is_test AND quality_score IS NOT NULL AND start_tier IS NOT NULL AND created_at > now() - interval '90 days'
        AND (CASE WHEN $2::uuid IS NOT NULL AND EXISTS (SELECT 1 FROM skills s WHERE s.key=$1 AND s.workspace_id=$2::uuid) THEN r.workspace_id=$2::uuid
                  ELSE EXISTS (SELECT 1 FROM skills s WHERE s.key=$1 AND s.workspace_id IS NULL) END)
      GROUP BY start_tier`, [key, workspaceId ?? null]);
  const out = Object.fromEntries(TIERS.map((t) => [t, { n: 0, successes: 0, meanCost: 0 }])) as Record<ModelTier, TierStats>;
  for (const r of rows) if (TIERS.includes(r.tier)) out[r.tier] = { n: r.n, successes: r.successes, meanCost: r.mean_cost ?? 0 };
  return out;
}

/**
 * The tier a skill run starts at. Skills are configured at `standard`; with the workspace optimizer in `auto` mode a
 * cheaper tier is used once it has proven itself for this skill (or explored deterministically while evidence is
 * missing). A contract failure still escalates one tier inside `runSkill`.
 */
export async function chooseSkillTier(p: { workspaceId: string; key: string; exploreKey: string; agentSlug?: string | null }): Promise<{ tier: ModelTier; reason: string }> {
  const configured: ModelTier = "standard";
  const settings = await getWorkspaceSettings(p.workspaceId);
  const mode = settings.optimizer?.mode ?? "auto";
  const stats = await skillTierStats(p.key, p.workspaceId);
  const d = decideTier({ configured, stats, mode, pinnedModel: false, retryAfterFailure: false, exploreKey: p.exploreKey });
  if (d.tier !== configured) {
    const saving = stats[configured].n && stats[d.tier].n ? Math.max(0, stats[configured].meanCost - stats[d.tier].meanCost) : 0;
    await logEvent(p.workspaceId, d.explored ? "exploration" : "downgrade", { agentSlug: p.agentSlug ?? null, purpose: `skill:${p.key}`, usdSaved: d.explored ? 0 : saving,
      detail: { from: configured, to: d.tier, reason: d.reason } });
  }
  return { tier: d.tier, reason: d.reason };
}

// ───────────────────────── per-step context budget ─────────────────────────

/** Skill content tokens a step has already loaded, and the platform budget. */
export async function stepContextBudget(workspaceId: string, stepId: string | null): Promise<{ used: number; budget: number; remaining: number }> {
  const budget = (await getSkillSettings()).contextBudgetTokens;
  if (!stepId) return { used: 0, budget, remaining: budget };
  const used = (await queryOne<{ n: number }>("SELECT COALESCE(sum(loaded_tokens),0)::int AS n FROM skill_step_usage WHERE workspace_id=$1 AND step_id=$2", [workspaceId, stepId]))!.n;
  return { used, budget, remaining: Math.max(0, budget - used) };
}

/** Records skill content loaded into a step (counts toward the budget and the skill's token accounting). */
export async function recordLoad(p: { workspaceId: string; taskId: string | null; stepId: string | null; agentSlug: string; key: string; tokens: number }): Promise<void> {
  if (!p.stepId) return;
  await query(
    `INSERT INTO skill_step_usage(workspace_id, task_id, step_id, agent_slug, skill_key, loaded, loaded_tokens) VALUES ($1,$2,$3,$4,$5,true,$6)
     ON CONFLICT (step_id, skill_key) DO UPDATE SET loaded=true, loaded_tokens = skill_step_usage.loaded_tokens + EXCLUDED.loaded_tokens, updated_at=now()`,
    [p.workspaceId, p.taskId, p.stepId, p.agentSlug, p.key, Math.max(0, Math.round(p.tokens))]);
}

// ───────────────────────── progressive-loading savings ─────────────────────────

/**
 * Tokens the compact skill index saved compared with putting the offered skills' full methods into the prompt, written
 * to the optimizer's savings ledger (purpose `skill_index`).
 */
export async function recordIndexSavings(p: { workspaceId: string; agentSlug: string; stepId: string; offered: string[]; indexTokens: number }): Promise<number> {
  if (!p.offered.length) return 0;
  const rows = await query<{ instructions: string; methodology: string | null }>(
    `SELECT DISTINCT ON (s.key) s.instructions, v.content->>'methodology' AS methodology FROM skills s
       LEFT JOIN skill_versions v ON v.workspace_id IS NOT DISTINCT FROM s.workspace_id AND v.skill_key=s.key AND v.version=s.active_version
      WHERE s.key = ANY($1) AND (s.workspace_id IS NULL OR s.workspace_id=$2) ORDER BY s.key, (s.workspace_id IS NULL)`, [p.offered, p.workspaceId]);
  const full = rows.reduce((n, r) => n + estimateTokens(`${r.instructions}\n${r.methodology ?? ""}`), 0);
  const saved = Math.max(0, full - p.indexTokens);
  if (saved > 0) await logEvent(p.workspaceId, "compaction", { agentSlug: p.agentSlug, purpose: "skill_index", tokensSaved: saved, detail: { stepId: p.stepId, offered: p.offered.length, indexTokens: p.indexTokens } });
  return saved;
}
