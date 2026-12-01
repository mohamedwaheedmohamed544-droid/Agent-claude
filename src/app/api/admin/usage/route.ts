import { z } from "zod";
import { adminRoute } from "@/lib/admin-panel/route";
import { query, queryOne } from "@/lib/db";
import { hasPricing } from "@/lib/ai/models";

export const dynamic = "force-dynamic";

const Query = z.object({
  days: z.coerce.number().int().min(1).max(365).optional(),
  workspace: z.string().uuid().optional(),
});

/**
 * Model usage, tool results and API requests for the whole platform, or for one workspace (`?workspace=`).
 * These technical views moved here from the customers' Analytics page.
 */
export const GET = adminRoute(async ({ req }) => {
  const q = Query.parse(Object.fromEntries(new URL(req.url).searchParams));
  const days = q.days ?? 30;
  const p = [q.workspace ?? null, days];
  const scope = `($1::uuid IS NULL OR workspace_id = $1) AND created_at > now() - make_interval(days => $2)`;
  const [models, tools, api, perTask] = await Promise.all([
    query<{ model: string }>(
      `SELECT provider, model, count(*)::int AS calls, COALESCE(sum(prompt_tokens + completion_tokens),0)::int AS tokens, COALESCE(sum(cost_usd),0)::float AS "costUsd",
              count(*) FILTER (WHERE NOT success)::int AS failures, count(*) FILTER (WHERE fallback_from IS NOT NULL AND success)::int AS fallbacks,
              COALESCE(avg(latency_ms) FILTER (WHERE success),0)::int AS "avgLatencyMs"
         FROM usage_records WHERE ${scope} GROUP BY provider, model ORDER BY calls DESC LIMIT 100`, p),
    query(
      `SELECT tool_name AS tool, count(*)::int AS calls, count(*) FILTER (WHERE status='succeeded')::int AS succeeded,
              count(*) FILTER (WHERE status='failed')::int AS failed, count(*) FILTER (WHERE status IN ('blocked','awaiting_approval'))::int AS gated,
              COALESCE(avg(duration_ms),0)::int AS "avgMs"
         FROM tool_executions WHERE ${scope} GROUP BY tool_name ORDER BY calls DESC LIMIT 100`, p),
    queryOne(
      `SELECT count(*)::int AS requests, count(*) FILTER (WHERE status >= 500)::int AS "serverErrors",
              count(*) FILTER (WHERE status >= 400 AND status < 500)::int AS "clientErrors", COALESCE(avg(duration_ms),0)::int AS "avgMs"
         FROM api_request_logs WHERE ${scope}`, p),
    queryOne<{ completed: number; costUsd: number }>(
      `SELECT count(*)::int AS completed, COALESCE(sum((SELECT sum(u.cost_usd) FROM usage_records u WHERE u.task_id=t.id)),0)::float AS "costUsd"
         FROM tasks t WHERE ($1::uuid IS NULL OR t.workspace_id = $1) AND t.created_at > now() - make_interval(days => $2) AND t.status='completed'`, p),
  ]);
  return {
    days,
    models: models.map((m) => ({ ...m, priced: m.model === "mock" || hasPricing(m.model) })),
    costPerCompletedTask: perTask && perTask.completed ? perTask.costUsd / perTask.completed : null,
    tools,
    api,
  };
}, { rate: { limit: 120, windowSec: 300, bucket: "admin-usage" } });
