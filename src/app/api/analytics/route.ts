import { hiddenToolNames } from "@/lib/tools/registry";
import { workspaceRoute } from "@/lib/api";
import { query, queryOne } from "@/lib/db";
import { tokensByCategory, tokensByDay } from "@/lib/usage";

/**
 * Workspace analytics: token usage (input / output, by day, by activity, by agent, per completed task), task, agent, tool
 * and approval outcomes, and API health. Usage is in tokens only; provider prices are never sent to customers.
 */
export const GET = workspaceRoute(async ({ req, workspaceId }) => {
  const days = Math.min(Math.max(Number(new URL(req.url).searchParams.get("days") ?? 30) || 30, 1), 365);
  const p = [workspaceId, days];
  const since = `created_at > now() - make_interval(days => $2)`;
  const sinceDate = new Date(Date.now() - days * 86_400_000);
  const [totals, daily, categories, agentTokens, tasks, agents, tools, approvals, api, durations, perTask] = await Promise.all([
    queryOne<{ promptTokens: string; completionTokens: string; calls: number; failedCalls: number; avgLatencyMs: number }>(
      `SELECT COALESCE(sum(prompt_tokens),0)::bigint AS "promptTokens", COALESCE(sum(completion_tokens),0)::bigint AS "completionTokens",
              count(*)::int AS calls, count(*) FILTER (WHERE NOT success)::int AS "failedCalls", COALESCE(avg(latency_ms),0)::int AS "avgLatencyMs"
         FROM usage_records WHERE workspace_id=$1 AND ${since}`, p),
    tokensByDay([workspaceId], sinceDate),
    tokensByCategory([workspaceId], sinceDate),
    query<{ agent: string; tokens: string }>(
      `SELECT agent_slug AS agent, COALESCE(sum(prompt_tokens + completion_tokens),0)::bigint AS tokens
         FROM usage_records WHERE workspace_id=$1 AND ${since} AND agent_slug IS NOT NULL GROUP BY agent_slug`, p),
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
      `SELECT count(*)::int AS requests, count(*) FILTER (WHERE status >= 500)::int AS "serverErrors",
              count(*) FILTER (WHERE status >= 400 AND status < 500)::int AS "clientErrors", COALESCE(avg(duration_ms),0)::int AS "avgMs"
         FROM api_request_logs WHERE workspace_id=$1 AND ${since}`, p),
    queryOne(
      `SELECT avg(EXTRACT(EPOCH FROM (completed_at - created_at)))::float AS "avgTaskSeconds",
              (percentile_cont(0.9) WITHIN GROUP (ORDER BY EXTRACT(EPOCH FROM (completed_at - created_at))))::float AS "p90TaskSeconds"
         FROM tasks WHERE workspace_id=$1 AND ${since} AND status='completed'`, p),
    // Tokens per completed task: all tokens recorded for tasks that completed in the period, per completed task.
    queryOne<{ completed: number; tokens: string }>(
      `SELECT count(*)::int AS completed,
              COALESCE(sum((SELECT sum(u.prompt_tokens + u.completion_tokens) FROM usage_records u WHERE u.task_id=t.id)),0)::bigint AS tokens
         FROM tasks t WHERE t.workspace_id=$1 AND t.${since} AND t.status='completed'`, p),
  ]);
  const promptTokens = Number(totals?.promptTokens ?? 0);
  const completionTokens = Number(totals?.completionTokens ?? 0);
  const byAgent = new Map(agentTokens.map((a) => [a.agent, Number(a.tokens)]));
  return {
    days,
    totals: { promptTokens, completionTokens, totalTokens: promptTokens + completionTokens, calls: totals?.calls ?? 0, failedCalls: totals?.failedCalls ?? 0,
      avgLatencyMs: totals?.avgLatencyMs ?? 0 },
    daily, categories,
    tokensPerCompletedTask: perTask && perTask.completed ? Math.round(Number(perTask.tokens) / perTask.completed) : null,
    tasks,
    agents: agents.map((a) => ({ ...a, tokens: byAgent.get(a.agent) ?? 0 })),
    tools, approvals, api, durations,
  };
});
