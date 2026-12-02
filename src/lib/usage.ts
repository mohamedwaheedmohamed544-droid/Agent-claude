/**
 * Customer-facing usage, in Nexus credits.
 *
 * Customers see credits only: no tokens, no AI call counts, no provider prices (those stay in the admin panel). Credits
 * used are the `consume` entries of the credit ledger; each carries the workspace, agent and task it was used for in its
 * metadata (see consumeCredits). Until execution is metered in credits, these totals are zero.
 */
import { query, queryOne } from "./db";

const CONSUMED = `entry_type = 'consume'`;

/** Credits used by the given workspaces in [since, until). */
export async function creditsUsed(workspaceIds: string[], since: Date, until?: Date | null): Promise<number> {
  if (!workspaceIds.length) return 0;
  const r = await queryOne<{ n: string | null }>(
    `SELECT -COALESCE(sum(amount),0)::bigint AS n FROM credit_ledger_entries
      WHERE ${CONSUMED} AND metadata->>'workspaceId' = ANY($1::text[]) AND created_at >= $2 AND ($3::timestamptz IS NULL OR created_at < $3)`,
    [workspaceIds, since, until ?? null]);
  return Number(r?.n ?? 0);
}

/** Credits used per UTC day. */
export async function creditsByDay(workspaceIds: string[], since: Date): Promise<Array<{ day: string; credits: number }>> {
  if (!workspaceIds.length) return [];
  const rows = await query<{ day: string; n: string }>(
    `SELECT to_char(date_trunc('day', created_at AT TIME ZONE 'UTC'), 'YYYY-MM-DD') AS day, -sum(amount)::bigint AS n
       FROM credit_ledger_entries WHERE ${CONSUMED} AND metadata->>'workspaceId' = ANY($1::text[]) AND created_at >= $2 GROUP BY 1 ORDER BY 1`,
    [workspaceIds, since]);
  return rows.map((r) => ({ day: r.day, credits: Number(r.n) }));
}

/** Credits used per agent of a workspace. */
export async function creditsByAgent(workspaceId: string, since: Date): Promise<Map<string, number>> {
  const rows = await query<{ agent: string; n: string }>(
    `SELECT metadata->>'agentSlug' AS agent, -sum(amount)::bigint AS n FROM credit_ledger_entries
      WHERE ${CONSUMED} AND metadata->>'workspaceId' = $1 AND metadata->>'agentSlug' IS NOT NULL AND created_at >= $2 GROUP BY 1`,
    [workspaceId, since]);
  return new Map(rows.map((r) => [r.agent, Number(r.n)]));
}

/** Credits used per workspace (for an organization's shared account). */
export async function creditsByWorkspace(workspaceIds: string[], since: Date): Promise<Map<string, number>> {
  if (!workspaceIds.length) return new Map();
  const rows = await query<{ ws: string; n: string }>(
    `SELECT metadata->>'workspaceId' AS ws, -sum(amount)::bigint AS n FROM credit_ledger_entries
      WHERE ${CONSUMED} AND metadata->>'workspaceId' = ANY($1::text[]) AND created_at >= $2 GROUP BY 1`,
    [workspaceIds, since]);
  return new Map(rows.map((r) => [r.ws, Number(r.n)]));
}

/** Credits used by one task. */
export async function creditsForTask(taskId: string): Promise<number> {
  const r = await queryOne<{ n: string | null }>(
    `SELECT -COALESCE(sum(amount),0)::bigint AS n FROM credit_ledger_entries WHERE ${CONSUMED} AND metadata->>'taskId' = $1`, [taskId]);
  return Number(r?.n ?? 0);
}

/** Credits used by completed tasks in the period, per completed task (null when none completed). */
export async function creditsPerCompletedTask(workspaceId: string, since: Date): Promise<number | null> {
  const r = await queryOne<{ completed: number; n: string | null }>(
    `WITH done AS (SELECT id::text AS id FROM tasks WHERE workspace_id=$1 AND created_at >= $2 AND status='completed')
     SELECT (SELECT count(*) FROM done)::int AS completed,
            (SELECT -COALESCE(sum(amount),0) FROM credit_ledger_entries WHERE entry_type='consume' AND metadata->>'taskId' IN (SELECT id FROM done))::bigint AS n`,
    [workspaceId, since]);
  return r && r.completed ? Math.round(Number(r.n ?? 0) / r.completed) : null;
}
