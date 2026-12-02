/**
 * What the self-optimizing runtime learned and saved: savings by mechanism, the current policy per agent (which tier
 * it runs and the evidence behind it), and recent decisions.
 */
import { query } from "../db";
import { getWorkspaceSettings } from "../settings";
import { decideTier, tierStats, TIERS, wilsonLower } from "./policy";
import type { ModelTier } from "../ai/models";

export async function optimizerReport(workspaceId: string, days = 30) {
  const settings = await getWorkspaceSettings(workspaceId);
  // Customers see what the optimizer did (events per mechanism), not token or cost figures.
  const savings = await query<{ kind: string; events: number }>(
    `SELECT kind, count(*)::int AS events
       FROM optimizer_events WHERE workspace_id=$1 AND created_at > now() - make_interval(days => $2) GROUP BY kind ORDER BY kind`, [workspaceId, days]);
  const agents = await query<{ slug: string; name: string; tier: ModelTier; pinned: boolean }>(
    `SELECT a.slug, a.name, COALESCE(v.config->'ai'->>'tier', v.model_tier, 'standard') AS tier,
            COALESCE(v.config->'ai'->>'model', v.model_override) IS NOT NULL AS pinned
       FROM agents a LEFT JOIN agent_versions v ON v.id=a.current_version_id WHERE a.workspace_id=$1 AND a.deleted_at IS NULL ORDER BY a.name`, [workspaceId]);
  const policy = [];
  for (const a of agents) {
    const stats = await tierStats(workspaceId, a.slug);
    if (!TIERS.some((t) => stats[t].n > 0)) continue;
    const d = decideTier({ configured: a.tier, stats, mode: settings.optimizer.mode, pinnedModel: a.pinned, retryAfterFailure: false, exploreKey: "report" });
    policy.push({
      agent: a.slug, name: a.name, configuredTier: a.tier, currentTier: d.reason === "explore" ? a.tier : d.tier, reason: d.reason === "explore" ? "configured" : d.reason,
      evidence: Object.fromEntries(TIERS.map((t) => [t, { runs: stats[t].n, successRate: stats[t].n ? stats[t].successes / stats[t].n : null,
        confidentFloor: stats[t].n ? wilsonLower(stats[t].successes, stats[t].n) : null }])),
    });
  }
  const recent = await query(
    `SELECT kind, agent_slug AS agent, purpose, detail, created_at AS at
       FROM optimizer_events WHERE workspace_id=$1 ORDER BY created_at DESC LIMIT 25`, [workspaceId]);
  return {
    mode: settings.optimizer.mode, days,
    totals: { events: savings.reduce((s, r) => s + r.events, 0) },
    savings, policy, recent,
    note: "Reused decisions, compacted histories and lighter reasoning tiers reduce the work AI models do, and so the credits used.",
  };
}
