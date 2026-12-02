/**
 * Read models for the owner's Skills Intelligence Center (admin panel). Cross-workspace figures are aggregates only:
 * counts, durations, tokens and cost — never skill inputs, outputs or request text from customer workspaces.
 */
import { query, queryOne } from "../db";
import { getSkillSettings } from "./settings";

export async function skillsOverview() {
  const counts = await query<{ lifecycle: string; n: number }>("SELECT lifecycle, count(*)::int AS n FROM skills WHERE workspace_id IS NULL GROUP BY lifecycle");
  const totals = await queryOne<{ global: number; workspace: number; enabled: number; executable: number; domains: number }>(
    `SELECT count(*) FILTER (WHERE workspace_id IS NULL)::int AS global, count(*) FILTER (WHERE workspace_id IS NOT NULL)::int AS workspace,
            count(*) FILTER (WHERE workspace_id IS NULL AND enabled)::int AS enabled, count(*) FILTER (WHERE workspace_id IS NULL AND executable)::int AS executable,
            (SELECT count(*)::int FROM skill_domains) AS domains FROM skills`);
  const pending = await query<{ key: string; name: string; version: number; stage: string; createdAt: string }>(
    `SELECT v.skill_key AS key, s.name, v.version, v.stage, v.created_at AS "createdAt" FROM skill_versions v JOIN skills s ON s.workspace_id IS NULL AND s.key=v.skill_key
      WHERE v.workspace_id IS NULL AND v.stage IN ('review','approved') ORDER BY v.created_at LIMIT 50`);
  const drafts = (await queryOne<{ n: number }>("SELECT count(*)::int AS n FROM skill_versions WHERE workspace_id IS NULL AND stage='draft'"))!.n;
  const runs = await queryOne<{ runs: number; succeeded: number; cost: number; workspaces: number }>(
    `SELECT count(*)::int AS runs, count(*) FILTER (WHERE status='succeeded')::int AS succeeded, COALESCE(sum(cost_usd),0)::float AS cost,
            count(DISTINCT workspace_id)::int AS workspaces FROM skill_runs WHERE NOT is_test AND created_at > now() - interval '7 days'`);
  const recommendations = (await queryOne<{ n: number }>("SELECT count(*)::int AS n FROM skill_recommendations WHERE status='proposed'"))!.n;
  const recent = await query(
    `SELECT skill_key AS key, version, from_stage AS "fromStage", to_stage AS "toStage", decision, actor, created_at AS "createdAt"
       FROM skill_reviews WHERE workspace_id IS NULL ORDER BY id DESC LIMIT 12`);
  return {
    totals: { ...totals!, byLifecycle: Object.fromEntries(counts.map((c) => [c.lifecycle, c.n])) },
    pending, drafts, recommendations, runs7d: runs, recentReviews: recent, settings: await getSkillSettings(),
  };
}

/**
 * Performance per GLOBAL skill over a window (aggregated across workspaces; tests excluded). Workspace skills may share
 * a key across workspaces, so they are summarised as one total instead of being pooled under a key.
 */
export async function skillsAnalytics(days = 30) {
  const d = Math.min(365, Math.max(1, Math.floor(days)));
  const perSkill = await query<{ key: string; runs: number; succeeded: number; failed: number; invalid: number; blocked: number; retries: number;
    avgMs: number | null; inputTokens: number; outputTokens: number; costUsd: number; workspaces: number; agents: number }>(
    `SELECT skill_key AS key, count(*)::int AS runs, count(*) FILTER (WHERE status='succeeded')::int AS succeeded, count(*) FILTER (WHERE status='failed')::int AS failed,
            count(*) FILTER (WHERE status='invalid')::int AS invalid, count(*) FILTER (WHERE status='blocked')::int AS blocked, count(*) FILTER (WHERE attempts > 1)::int AS retries,
            round(avg(duration_ms) FILTER (WHERE status IN ('succeeded','invalid','failed')))::int AS "avgMs",
            COALESCE(sum(input_tokens),0)::int AS "inputTokens", COALESCE(sum(output_tokens),0)::int AS "outputTokens", COALESCE(sum(cost_usd),0)::float AS "costUsd",
            count(DISTINCT workspace_id)::int AS workspaces, count(DISTINCT agent_slug)::int AS agents
       FROM skill_runs WHERE NOT is_test AND status NOT IN ('skipped','cancelled') AND created_at > now() - ($1 || ' days')::interval AND skill_key IN (SELECT key FROM skills WHERE workspace_id IS NULL)
      GROUP BY skill_key ORDER BY runs DESC LIMIT 500`, [String(d)]);
  const failures = await query<{ key: string; errorKind: string; n: number }>(
    `SELECT skill_key AS key, COALESCE(error_kind, status) AS "errorKind", count(*)::int AS n FROM skill_runs
      WHERE NOT is_test AND status IN ('failed','invalid','blocked') AND created_at > now() - ($1 || ' days')::interval AND skill_key IN (SELECT key FROM skills WHERE workspace_id IS NULL)
      GROUP BY 1, 2 ORDER BY n DESC LIMIT 100`, [String(d)]);
  const workspaceSkills = await queryOne<{ runs: number; workspaces: number; costUsd: number }>(
    `SELECT count(*)::int AS runs, count(DISTINCT workspace_id)::int AS workspaces, COALESCE(sum(cost_usd),0)::float AS "costUsd" FROM skill_runs
      WHERE NOT is_test AND status NOT IN ('skipped','cancelled') AND created_at > now() - ($1 || ' days')::interval AND skill_key NOT IN (SELECT key FROM skills WHERE workspace_id IS NULL)`, [String(d)]);
  const daily = await query<{ day: string; runs: number; costUsd: number }>(
    `SELECT to_char(date_trunc('day', created_at), 'YYYY-MM-DD') AS day, count(*)::int AS runs, COALESCE(sum(cost_usd),0)::float AS "costUsd"
       FROM skill_runs WHERE NOT is_test AND created_at > now() - ($1 || ' days')::interval GROUP BY 1 ORDER BY 1`, [String(d)]);
  const gaps = await queryOne<{ signals: number; workspaces: number }>(
    `SELECT count(*)::int AS signals, count(DISTINCT workspace_id)::int AS workspaces FROM skill_gap_signals WHERE created_at > now() - ($1 || ' days')::interval`, [String(d)]);
  const factory = await queryOne<{ imports: number; rejected: number; generations: number; generationCost: number }>(
    `SELECT (SELECT count(*)::int FROM skill_imports WHERE created_at > now() - ($1 || ' days')::interval) AS imports,
            (SELECT count(*)::int FROM skill_imports WHERE status='rejected' AND created_at > now() - ($1 || ' days')::interval) AS rejected,
            (SELECT count(*)::int FROM skill_generations WHERE created_at > now() - ($1 || ' days')::interval) AS generations,
            (SELECT COALESCE(sum(cost_usd),0)::float FROM skill_generations WHERE created_at > now() - ($1 || ' days')::interval) AS "generationCost"`, [String(d)]);
  const savings = await queryOne<{ indexTokens: number; tierUsd: number; downgrades: number }>(
    `SELECT COALESCE(sum(tokens_saved) FILTER (WHERE purpose='skill_index'),0)::int AS "indexTokens",
            COALESCE(sum(usd_saved) FILTER (WHERE purpose LIKE 'skill:%'),0)::float AS "tierUsd",
            count(*) FILTER (WHERE purpose LIKE 'skill:%' AND kind='downgrade')::int AS downgrades
       FROM optimizer_events WHERE created_at > now() - ($1 || ' days')::interval`, [String(d)]);
  return { days: d, savings, perSkill: perSkill.map((s) => ({ ...s, successRate: s.succeeded + s.failed + s.invalid ? Math.round((s.succeeded / (s.succeeded + s.failed + s.invalid)) * 1000) / 10 : null })), failures, workspaceSkills, daily, gaps, factory };
}

/** Dependency graph of the global library with the state of each prerequisite. */
export async function dependencyGraph() {
  const skills = await query<{ key: string; name: string; lifecycle: string; enabled: boolean; dependsOn: string[] }>(
    `SELECT key, name, lifecycle, enabled, depends_on AS "dependsOn" FROM skills WHERE workspace_id IS NULL ORDER BY key`);
  const byKey = new Map(skills.map((s) => [s.key, s]));
  const edges = skills.flatMap((s) => s.dependsOn.map((d) => {
    const t = byKey.get(d);
    return { from: s.key, to: d, state: !t ? "missing" : t.lifecycle !== "active" ? `not_active (${t.lifecycle})` : !t.enabled ? "disabled" : "ok" };
  }));
  const usedBy = new Map<string, string[]>();
  for (const e of edges) usedBy.set(e.to, [...(usedBy.get(e.to) ?? []), e.from]);
  return {
    nodes: skills.map((s) => ({ key: s.key, name: s.name, lifecycle: s.lifecycle, enabled: s.enabled, dependsOn: s.dependsOn, usedBy: usedBy.get(s.key) ?? [] })),
    edges, problems: edges.filter((e) => e.state !== "ok"),
  };
}

/** Recent runs of one skill across workspaces — metadata only (no inputs or outputs). */
export async function skillRunsMeta(key: string, limit = 50) {
  return query(
    `SELECT r.id, r.skill_version AS version, r.status, r.error_kind AS "errorKind", r.is_test AS "isTest", r.test_name AS "testName", r.agent_slug AS agent,
            left(r.workspace_id::text, 8) AS workspace, r.attempts, r.tier, r.model, r.input_tokens AS "inputTokens", r.output_tokens AS "outputTokens",
            r.cost_usd AS "costUsd", r.duration_ms AS "durationMs", r.plan_id IS NOT NULL AS "inPlan", r.created_at AS "createdAt"
       FROM skill_runs r WHERE r.skill_key=$1 ORDER BY r.created_at DESC LIMIT $2`, [key, Math.min(200, limit)]);
}
