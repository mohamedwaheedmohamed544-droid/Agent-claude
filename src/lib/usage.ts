/**
 * Customer-facing AI usage, measured in tokens (input + output tokens processed by AI models).
 *
 * Customers never see provider prices: usage is shown in tokens, and what they pay is shown in Nexus credits on the
 * Billing page. Every query here reads usage_records, the same records budgets and billing use.
 */
import { query, queryOne } from "./db";

/** What the tokens were used for, as customers understand it. */
export const USAGE_CATEGORIES = ["agent_work", "coordination", "skills", "knowledge", "research", "meetings", "other"] as const;
export type UsageCategory = (typeof USAGE_CATEGORIES)[number];

/** SQL CASE mapping usage_records.purpose to a category (kept in SQL so grouping happens in the database). */
export const CATEGORY_SQL = `CASE
  WHEN purpose IN ('agent_step', 'agent_step_final') THEN 'agent_work'
  WHEN purpose IN ('planning', 'consolidation', 'condition', 'agent_draft') THEN 'coordination'
  WHEN purpose LIKE 'skill:%' OR purpose IN ('skill_discovery', 'skill_index') THEN 'skills'
  WHEN purpose IN ('embedding', 'memory_embedding', 'memory_retrieval', 'retrieval') THEN 'knowledge'
  WHEN purpose = 'web_search' THEN 'research'
  WHEN purpose LIKE 'meeting%' THEN 'meetings'
  ELSE 'other' END`;

export interface TokenTotals { inputTokens: number; outputTokens: number; totalTokens: number; calls: number }

const totalsOf = (r: { input: string | null; output: string | null; calls: number } | null): TokenTotals => {
  const inputTokens = Number(r?.input ?? 0);
  const outputTokens = Number(r?.output ?? 0);
  return { inputTokens, outputTokens, totalTokens: inputTokens + outputTokens, calls: r?.calls ?? 0 };
};

/** Token totals for a set of workspaces since a moment (inclusive). */
export async function tokenTotals(workspaceIds: string[], since: Date, until?: Date | null): Promise<TokenTotals> {
  if (!workspaceIds.length) return totalsOf(null);
  return totalsOf(await queryOne<{ input: string; output: string; calls: number }>(
    `SELECT COALESCE(sum(prompt_tokens),0)::bigint AS input, COALESCE(sum(completion_tokens),0)::bigint AS output, count(*)::int AS calls
       FROM usage_records WHERE workspace_id = ANY($1::uuid[]) AND created_at >= $2 AND ($3::timestamptz IS NULL OR created_at < $3)`,
    [workspaceIds, since, until ?? null]));
}

/** Tokens per category (largest first) for a set of workspaces since a moment. */
export async function tokensByCategory(workspaceIds: string[], since: Date): Promise<Array<{ category: UsageCategory; tokens: number; calls: number }>> {
  if (!workspaceIds.length) return [];
  const rows = await query<{ category: UsageCategory; tokens: string; calls: number }>(
    `SELECT ${CATEGORY_SQL} AS category, COALESCE(sum(prompt_tokens + completion_tokens),0)::bigint AS tokens, count(*)::int AS calls
       FROM usage_records WHERE workspace_id = ANY($1::uuid[]) AND created_at >= $2 GROUP BY 1 ORDER BY 2 DESC`, [workspaceIds, since]);
  return rows.map((r) => ({ category: r.category, tokens: Number(r.tokens), calls: r.calls }));
}

/** Tokens per day (UTC) for a set of workspaces since a moment. */
export async function tokensByDay(workspaceIds: string[], since: Date): Promise<Array<{ day: string; inputTokens: number; outputTokens: number; tokens: number; calls: number }>> {
  if (!workspaceIds.length) return [];
  const rows = await query<{ day: string; input: string; output: string; calls: number }>(
    `SELECT to_char(date_trunc('day', created_at AT TIME ZONE 'UTC'), 'YYYY-MM-DD') AS day,
            COALESCE(sum(prompt_tokens),0)::bigint AS input, COALESCE(sum(completion_tokens),0)::bigint AS output, count(*)::int AS calls
       FROM usage_records WHERE workspace_id = ANY($1::uuid[]) AND created_at >= $2 GROUP BY 1 ORDER BY 1`, [workspaceIds, since]);
  return rows.map((r) => ({ day: r.day, inputTokens: Number(r.input), outputTokens: Number(r.output), tokens: Number(r.input) + Number(r.output), calls: r.calls }));
}
