/**
 * Operational metrics for one workspace over the last 24 hours, computed from records the platform already keeps
 * (approvals, tool_executions, task_steps, audit_logs, usage_records). Counts and durations only: no content,
 * parameters, prompts or credentials.
 */
import { queryOne, query } from "./db";

export interface ReliabilityMetrics {
  windowHours: number;
  approvals: { pending: number; oldestPendingMinutes: number | null; medianWaitMinutes: number | null; decided: number; expired: number };
  executions: { succeeded: number; failed: number; unknownOutcome: number; running: number };
  steps: { retried: number; failed: number };
  workerRecoveries: number;
  providers: Array<{ provider: string; calls: number; failures: number; fallbacks: number; p50LatencyMs: number | null; p95LatencyMs: number | null; promptTokens: number; completionTokens: number; costUsd: number }>;
}

export async function reliabilityMetrics(workspaceId: string, windowHours = 24): Promise<ReliabilityMetrics> {
  const w = [workspaceId, windowHours];
  const [approvals, executions, steps, recoveries, providers] = await Promise.all([
    queryOne<ReliabilityMetrics["approvals"]>(
      `SELECT count(*) FILTER (WHERE status='pending')::int AS pending,
              round(extract(epoch FROM now() - min(created_at) FILTER (WHERE status='pending')) / 60)::int AS "oldestPendingMinutes",
              round((percentile_cont(0.5) WITHIN GROUP (ORDER BY extract(epoch FROM decided_at - created_at))
                     FILTER (WHERE decided_at IS NOT NULL AND status IN ('approved','executing','executed','failed','rejected')))::numeric / 60, 1)::float AS "medianWaitMinutes",
              count(*) FILTER (WHERE decided_at > now() - make_interval(hours => $2) AND status IN ('approved','executing','executed','failed','rejected'))::int AS decided,
              count(*) FILTER (WHERE status='expired' AND COALESCE(decided_at, expires_at) > now() - make_interval(hours => $2))::int AS expired
         FROM approvals WHERE workspace_id=$1 AND (status='pending' OR created_at > now() - make_interval(hours => $2))`, w),
    queryOne<ReliabilityMetrics["executions"]>(
      `SELECT count(*) FILTER (WHERE status='succeeded')::int AS succeeded, count(*) FILTER (WHERE status='failed')::int AS failed,
              count(*) FILTER (WHERE status='unknown')::int AS "unknownOutcome", count(*) FILTER (WHERE status='running')::int AS running
         FROM tool_executions WHERE workspace_id=$1 AND created_at > now() - make_interval(hours => $2)`, w),
    queryOne<ReliabilityMetrics["steps"]>(
      `SELECT count(*) FILTER (WHERE attempts > 1)::int AS retried, count(*) FILTER (WHERE status='failed')::int AS failed
         FROM task_steps WHERE workspace_id=$1 AND updated_at > now() - make_interval(hours => $2)`, w),
    queryOne<{ n: number }>(
      `SELECT count(*)::int AS n FROM audit_logs WHERE workspace_id=$1 AND action='task.recovered' AND created_at > now() - make_interval(hours => $2)`, w),
    query<ReliabilityMetrics["providers"][number]>(
      `SELECT provider, count(*)::int AS calls, count(*) FILTER (WHERE NOT success)::int AS failures,
              count(*) FILTER (WHERE fallback_from IS NOT NULL)::int AS fallbacks,
              (percentile_cont(0.5) WITHIN GROUP (ORDER BY latency_ms) FILTER (WHERE success))::int AS "p50LatencyMs",
              (percentile_cont(0.95) WITHIN GROUP (ORDER BY latency_ms) FILTER (WHERE success))::int AS "p95LatencyMs",
              COALESCE(sum(prompt_tokens),0)::int AS "promptTokens", COALESCE(sum(completion_tokens),0)::int AS "completionTokens",
              round(COALESCE(sum(cost_usd),0)::numeric, 4)::float AS "costUsd"
         FROM usage_records WHERE workspace_id=$1 AND created_at > now() - make_interval(hours => $2) GROUP BY provider ORDER BY calls DESC`, w),
  ]);
  return {
    windowHours,
    approvals: approvals!, executions: executions!, steps: steps!, workerRecoveries: recoveries?.n ?? 0, providers,
  };
}
