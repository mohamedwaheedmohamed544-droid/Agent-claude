/**
 * Customers & Tenants (Super Admin blueprint, Phase 1 step 5): a read-only view of who the customers are.
 *
 * A customer is an organization (with its workspaces), or a workspace that belongs to no organization (shown as its own
 * customer; no data is migrated). Only metadata and counts are returned: never task text, conversations, files,
 * memory, integration account labels or tokens. Usage and cost figures are included only when the caller may see them.
 */
import { query, queryOne } from "../db";

export type CustomerKind = "organization" | "workspace";

export interface CustomerUsage { costUsd: number; tokens: number; requests: number }
export interface CustomerRow {
  kind: CustomerKind; id: string; name: string; createdAt: Date;
  owner: { name: string; email: string } | null;
  workspaces: number; members: number; tasks: number; activeAgents: number;
  lastActivityAt: Date | null; deletionScheduled: number;
  account: { status: string; reason: string | null; trialEndsAt: Date | null; updatedAt: Date | null };
  usage30d?: CustomerUsage;
}

/** Workspaces of a customer: the organization's workspaces, or the single unattached workspace. */
const WS_OF = `(CASE WHEN c.kind = 'organization' THEN w.organization_id = c.id ELSE w.id = c.id AND w.organization_id IS NULL END)`;

const CUSTOMERS = `
  SELECT 'organization'::text AS kind, o.id, o.name, o.created_at, o.created_by AS owner_id FROM organizations o
  UNION ALL
  SELECT 'workspace', w.id, w.name, w.created_at, w.owner_id FROM workspaces w WHERE w.organization_id IS NULL`;

function aggregates(includeUsage: boolean) {
  return `
    (SELECT count(*)::int FROM workspaces w WHERE ${WS_OF}) AS workspaces,
    (SELECT count(DISTINCT m.user_id)::int FROM (
        SELECT wm.user_id FROM workspace_members wm JOIN workspaces w ON w.id = wm.workspace_id WHERE ${WS_OF}
        UNION ALL SELECT om.user_id FROM organization_members om WHERE c.kind = 'organization' AND om.organization_id = c.id) m) AS members,
    (SELECT count(*)::int FROM tasks t JOIN workspaces w ON w.id = t.workspace_id WHERE ${WS_OF}) AS tasks,
    (SELECT count(*)::int FROM agents a JOIN workspaces w ON w.id = a.workspace_id WHERE ${WS_OF} AND a.active AND a.deleted_at IS NULL) AS active_agents,
    (SELECT max(t.updated_at) FROM tasks t JOIN workspaces w ON w.id = t.workspace_id WHERE ${WS_OF}) AS last_activity_at,
    (SELECT count(*)::int FROM workspaces w WHERE ${WS_OF} AND w.deletion_scheduled_for IS NOT NULL) AS deletion_scheduled
    ${includeUsage ? `,
    (SELECT json_build_object('costUsd', coalesce(sum(u.cost_usd), 0)::float8, 'tokens', coalesce(sum(u.prompt_tokens + u.completion_tokens), 0)::bigint, 'requests', count(*)::int)
       FROM usage_records u JOIN workspaces w ON w.id = u.workspace_id WHERE ${WS_OF} AND u.created_at > now() - interval '30 days') AS usage_30d` : ""}`;
}

type Row = {
  kind: CustomerKind; id: string; name: string; created_at: Date; owner_name: string | null; owner_email: string | null;
  workspaces: number; members: number; tasks: number; active_agents: number; last_activity_at: Date | null; deletion_scheduled: number;
  account_status: string | null; account_reason: string | null; trial_ends_at: Date | null; account_updated_at: Date | null;
  usage_30d?: { costUsd: number; tokens: string | number; requests: number };
};

function toCustomer(r: Row): CustomerRow {
  return {
    kind: r.kind, id: r.id, name: r.name, createdAt: r.created_at,
    owner: r.owner_email ? { name: r.owner_name ?? "", email: r.owner_email } : null,
    workspaces: r.workspaces, members: r.members, tasks: r.tasks, activeAgents: r.active_agents,
    lastActivityAt: r.last_activity_at, deletionScheduled: r.deletion_scheduled,
    account: { status: r.account_status ?? "active", reason: r.account_reason, trialEndsAt: r.trial_ends_at, updatedAt: r.account_updated_at },
    ...(r.usage_30d ? { usage30d: { costUsd: Number(r.usage_30d.costUsd), tokens: Number(r.usage_30d.tokens), requests: r.usage_30d.requests } } : {}),
  };
}

/** Customers matching `q` (name or owner email), newest first, one page at a time. Aggregates are computed for that page only. */
export async function listCustomers(opts: { q?: string | null; page?: number; pageSize?: number; includeUsage: boolean }) {
  const pageSize = Math.min(Math.max(opts.pageSize ?? 25, 1), 100);
  const page = Math.max(opts.page ?? 1, 1);
  const q = opts.q?.trim() ? `%${opts.q.trim().replace(/[\\%_]/g, (m) => `\\${m}`)}%` : null;
  const filtered = `
    SELECT c.*, u.name AS owner_name, u.email AS owner_email,
           a.status AS account_status, a.reason AS account_reason, a.trial_ends_at, a.updated_at AS account_updated_at
      FROM (${CUSTOMERS}) c LEFT JOIN users u ON u.id = c.owner_id
      LEFT JOIN customer_accounts a ON a.kind = c.kind AND a.customer_id = c.id
     WHERE ($1::text IS NULL OR c.name ILIKE $1 OR u.email ILIKE $1)`;
  const total = (await queryOne<{ n: number }>(`SELECT count(*)::int AS n FROM (${filtered}) f`, [q]))!.n;
  const rows = await query<Row>(
    `SELECT c.kind, c.id, c.name, c.created_at, c.owner_name, c.owner_email, c.account_status, c.account_reason, c.trial_ends_at, c.account_updated_at, ${aggregates(opts.includeUsage)}
       FROM (${filtered} ORDER BY c.created_at DESC, c.id LIMIT $2 OFFSET $3) c
      ORDER BY c.created_at DESC, c.id`,
    [q, pageSize, (page - 1) * pageSize]);
  return { customers: rows.map(toCustomer), total, page, pageSize };
}

export interface CustomerDetail extends CustomerRow {
  workspaceList: Array<{
    id: string; name: string; createdAt: Date; onboardingStatus: string | null; deletionScheduledFor: Date | null;
    members: number; activeAgents: number; tasksByStatus: Record<string, number>; lastActivityAt: Date | null;
    integrations: Array<{ provider: string; status: string }>;
    usage30d?: CustomerUsage;
  }>;
  memberList: Array<{ name: string; email: string; role: string; via: "organization" | "workspace"; workspace: string | null }>;
  usageByProvider30d?: Array<{ provider: string; costUsd: number; tokens: number; requests: number }>;
}

/** One customer's structure and counts (no content). null if it does not exist. */
export async function getCustomer(kind: CustomerKind, id: string, includeUsage: boolean): Promise<CustomerDetail | null> {
  const head = await queryOne<Row>(
    `SELECT c.kind, c.id, c.name, c.created_at, u.name AS owner_name, u.email AS owner_email,
            a.status AS account_status, a.reason AS account_reason, a.trial_ends_at, a.updated_at AS account_updated_at, ${aggregates(includeUsage)}
       FROM (${CUSTOMERS}) c LEFT JOIN users u ON u.id = c.owner_id
       LEFT JOIN customer_accounts a ON a.kind = c.kind AND a.customer_id = c.id
      WHERE c.kind = $1 AND c.id = $2`, [kind, id]);
  if (!head) return null;
  const wsFilter = kind === "organization" ? "w.organization_id = $1" : "w.id = $1 AND w.organization_id IS NULL";
  const workspaces = await query<{
    id: string; name: string; created_at: Date; onboarding_status: string | null; deletion_scheduled_for: Date | null;
    members: number; active_agents: number; tasks_by_status: Record<string, number> | null; last_activity_at: Date | null;
    integrations: Array<{ provider: string; status: string }> | null; usage_30d?: { costUsd: number; tokens: string | number; requests: number };
  }>(
    `SELECT w.id, w.name, w.created_at, w.onboarding_status, w.deletion_scheduled_for,
            (SELECT count(*)::int FROM workspace_members wm WHERE wm.workspace_id = w.id) AS members,
            (SELECT count(*)::int FROM agents a WHERE a.workspace_id = w.id AND a.active AND a.deleted_at IS NULL) AS active_agents,
            (SELECT json_object_agg(s.status, s.n) FROM (SELECT status, count(*)::int AS n FROM tasks t WHERE t.workspace_id = w.id GROUP BY status) s) AS tasks_by_status,
            (SELECT max(t.updated_at) FROM tasks t WHERE t.workspace_id = w.id) AS last_activity_at,
            (SELECT json_agg(json_build_object('provider', i.provider, 'status', i.status) ORDER BY i.provider) FROM integrations i WHERE i.workspace_id = w.id) AS integrations
            ${includeUsage ? `, (SELECT json_build_object('costUsd', coalesce(sum(u.cost_usd), 0)::float8, 'tokens', coalesce(sum(u.prompt_tokens + u.completion_tokens), 0)::bigint, 'requests', count(*)::int)
                                FROM usage_records u WHERE u.workspace_id = w.id AND u.created_at > now() - interval '30 days') AS usage_30d` : ""}
       FROM workspaces w WHERE ${wsFilter} ORDER BY w.created_at`, [id]);
  const members = await query<{ name: string; email: string; role: string; via: "organization" | "workspace"; workspace: string | null }>(
    `SELECT u.name, u.email, wm.role, 'workspace' AS via, w.name AS workspace
       FROM workspace_members wm JOIN workspaces w ON w.id = wm.workspace_id JOIN users u ON u.id = wm.user_id WHERE ${wsFilter}
     UNION ALL
     SELECT u.name, u.email, om.role, 'organization', NULL
       FROM organization_members om JOIN users u ON u.id = om.user_id WHERE $2::text = 'organization' AND om.organization_id = $1
     ORDER BY via, workspace NULLS FIRST, email`, [id, kind]);
  const byProvider = includeUsage ? await query<{ provider: string | null; cost_usd: number; tokens: string; requests: number }>(
    `SELECT u.provider, coalesce(sum(u.cost_usd), 0)::float8 AS cost_usd, coalesce(sum(u.prompt_tokens + u.completion_tokens), 0)::bigint AS tokens, count(*)::int AS requests
       FROM usage_records u JOIN workspaces w ON w.id = u.workspace_id WHERE ${wsFilter} AND u.created_at > now() - interval '30 days'
      GROUP BY u.provider ORDER BY cost_usd DESC`, [id]) : null;
  return {
    ...toCustomer(head),
    workspaceList: workspaces.map((w) => ({
      id: w.id, name: w.name, createdAt: w.created_at, onboardingStatus: w.onboarding_status, deletionScheduledFor: w.deletion_scheduled_for,
      members: w.members, activeAgents: w.active_agents, tasksByStatus: w.tasks_by_status ?? {}, lastActivityAt: w.last_activity_at,
      integrations: w.integrations ?? [],
      ...(w.usage_30d ? { usage30d: { costUsd: Number(w.usage_30d.costUsd), tokens: Number(w.usage_30d.tokens), requests: w.usage_30d.requests } } : {}),
    })),
    memberList: members,
    ...(byProvider ? { usageByProvider30d: byProvider.map((p) => ({ provider: p.provider ?? "unknown", costUsd: Number(p.cost_usd), tokens: Number(p.tokens), requests: p.requests })) } : {}),
  };
}
