import { hiddenToolNames } from "@/lib/tools/registry";
import { workspaceRoute } from "@/lib/api";
import { query, queryOne } from "@/lib/db";
import { creditsByAgent, creditsByDay, creditsPerCompletedTask, creditsUsed } from "@/lib/usage";

/**
 * Workspace analytics: credits used (total, per day, per agent, per completed task) and task, agent, tool and approval
 * outcomes. Usage is in Nexus credits only: tokens, AI call counts and provider prices are never sent to customers.
 */
export const GET = workspaceRoute(async ({ req, workspaceId }) => {
  const days = Math.min(Math.max(Number(new URL(req.url).searchParams.get("days") ?? 30) || 30, 1), 365);
  const p = [workspaceId, days];
  const since = `created_at > now() - make_interval(days => $2)`;
  const sinceDate = new Date(Date.now() - days * 86_400_000);
  const [credits, daily, byAgent, perTask, tasks, agents, tools, approvals, durations] = await Promise.all([
    creditsUsed([workspaceId], sinceDate),
    creditsByDay([workspaceId], sinceDate),
    creditsByAgent(workspaceId, sinceDate),
    creditsPerCompletedTask(workspaceId, sinceDate),
    query(`SELECT status, count(*)::int AS n FROM tasks WHERE workspace_id=$1 AND ${since} GROUP BY status`, p),
    query<{ agent: string; steps: number; completed: number; failed: number }>(
      `SELECT agent_slug AS agent, count(*)::int AS steps, count(*) FILTER (WHERE status='completed')::int AS completed,
              count(*) FILTER (WHERE status='failed')::int AS failed
         FROM task_steps WHERE workspace_id=$1 AND ${since} GROUP BY agent_slug ORDER BY steps DESC`, p),
    query(
      `SELECT tool_name AS tool, count(*)::int AS calls, count(*) FILTER (WHERE status='succeeded')::int AS succeeded,
              count(*) FILTER (WHERE status='failed')::int AS failed, count(*) FILTER (WHERE status IN ('blocked','awaiting_approval'))::int AS gated,
              COALESCE(avg(duration_ms),0)::int AS "avgMs"
         FROM tool_executions WHERE workspace_id=$1 AND ${since} AND tool_name <> ALL(ARRAY[${hiddenToolNames().filter((n) => /^[a-z_]+$/.test(n)).map((n) => `'${n}'`).join(",") || "''"}]::text[]) GROUP BY tool_name ORDER BY calls DESC`, p),
    query(`SELECT status, count(*)::int AS n FROM approvals WHERE workspace_id=$1 AND ${since} GROUP BY status`, p),
    queryOne(
      `SELECT avg(EXTRACT(EPOCH FROM (completed_at - created_at)))::float AS "avgTaskSeconds",
              (percentile_cont(0.9) WITHIN GROUP (ORDER BY EXTRACT(EPOCH FROM (completed_at - created_at))))::float AS "p90TaskSeconds"
         FROM tasks WHERE workspace_id=$1 AND ${since} AND status='completed'`, p),
  ]);
  return {
    days,
    credits: { used: credits, perCompletedTask: perTask },
    daily, tasks,
    agents: agents.map((a) => ({ ...a, credits: byAgent.get(a.agent) ?? 0 })),
    tools, approvals, durations,
  };
});
