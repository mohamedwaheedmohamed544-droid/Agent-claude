/**
 * Resource hierarchy and budgets (Product Master V1.1 §9).
 *
 *   Workspace (daily, monthly) → Department (daily, monthly) → Agent (daily, monthly)
 *
 * Spend is the estimated cost in usage_records. Days and months are calendar periods in the workspace's budget time
 * zone. Before every model call the budgets that apply to the calling agent are checked: any exhausted budget stops
 * the call (402 budget_exceeded, naming the budget); crossing the alert threshold records one alert per budget and
 * period (audit log + budget_alerts) so admins are warned before work stops.
 */
import { query } from "./db";
import { AppError } from "./errors";
import { audit } from "./audit";
import type { WorkspaceSettings } from "./settings";

export type BudgetScope = "workspace" | "department" | "agent";
export type BudgetPeriod = "day" | "month";

export interface BudgetLine {
  scope: BudgetScope;
  key: string;
  label: string;
  period: BudgetPeriod;
  limitUsd: number;
  spentUsd: number;
  pct: number;
  state: "ok" | "warning" | "exceeded";
}

interface Target { scope: BudgetScope; key: string; label: string; period: BudgetPeriod; limitUsd: number; agents: string[] | null }

/** Budgets configured for the workspace (all of them, or only those that apply to one agent). */
async function targets(workspaceId: string, settings: WorkspaceSettings, agentSlug?: string | null): Promise<Target[]> {
  const b = settings.budgets;
  const out: Target[] = [];
  const push = (scope: BudgetScope, key: string, label: string, limits: { dailyUsd?: number; monthlyUsd?: number }, agents: string[] | null) => {
    if (limits.dailyUsd) out.push({ scope, key, label, period: "day", limitUsd: limits.dailyUsd, agents });
    if (limits.monthlyUsd) out.push({ scope, key, label, period: "month", limitUsd: limits.monthlyUsd, agents });
  };
  push("workspace", "workspace", "Workspace", { dailyUsd: settings.dailyCostLimitUsd, monthlyUsd: b.monthlyLimitUsd }, null);

  const scoped = agentSlug !== undefined; // undefined = list every budget; null/slug = only those that apply
  const deptKeys = Object.keys(b.departments).filter((k) => b.departments[k].dailyUsd || b.departments[k].monthlyUsd);
  const agentKeys = Object.keys(b.agents).filter((k) => b.agents[k].dailyUsd || b.agents[k].monthlyUsd);
  if (scoped && !agentSlug) return out;
  if (!deptKeys.length && !agentKeys.length) return out;

  const rows = await query<{ slug: string; name: string; dept_key: string | null; dept_name: string | null }>(
    `SELECT a.slug, a.name, d.key AS dept_key, d.name AS dept_name
       FROM agents a LEFT JOIN departments d ON d.id = a.department_id
      WHERE a.workspace_id=$1 AND a.deleted_at IS NULL`, [workspaceId]);
  const me = scoped ? rows.find((r) => r.slug === agentSlug) : null;

  for (const k of deptKeys) {
    if (scoped && me?.dept_key !== k) continue;
    const members = rows.filter((r) => r.dept_key === k);
    push("department", k, members[0]?.dept_name ?? k, b.departments[k], members.map((r) => r.slug));
  }
  for (const k of agentKeys) {
    if (scoped && k !== agentSlug) continue;
    push("agent", k, rows.find((r) => r.slug === k)?.name ?? k, b.agents[k], [k]);
  }
  return out;
}

/** Spend per target for the current calendar day / month in the budget time zone. */
async function measure(workspaceId: string, tz: string, list: Target[]): Promise<BudgetLine[]> {
  if (!list.length) return [];
  const periods = await query<{ day: Date; month: Date }>(
    `SELECT (date_trunc('day', now() AT TIME ZONE $1) AT TIME ZONE $1) AS day,
            (date_trunc('month', now() AT TIME ZONE $1) AT TIME ZONE $1) AS month`, [tz]);
  const { day, month } = periods[0];
  // One query for the month; daily spend is a FILTER on the same rows.
  const rows = await query<{ agent_slug: string | null; day_usd: number; month_usd: number }>(
    `SELECT agent_slug, COALESCE(sum(cost_usd) FILTER (WHERE created_at >= $2),0)::float AS day_usd, COALESCE(sum(cost_usd),0)::float AS month_usd
       FROM usage_records WHERE workspace_id=$1 AND created_at >= $3 GROUP BY agent_slug`,
    [workspaceId, day, month]);
  const spend = (agents: string[] | null, period: BudgetPeriod) =>
    rows.filter((r) => !agents || (r.agent_slug !== null && agents.includes(r.agent_slug)))
      .reduce((s, r) => s + (period === "day" ? r.day_usd : r.month_usd), 0);
  return list.map((t) => {
    const spentUsd = spend(t.agents, t.period);
    const pct = t.limitUsd ? spentUsd / t.limitUsd : 0;
    return { scope: t.scope, key: t.key, label: t.label, period: t.period, limitUsd: t.limitUsd, spentUsd, pct, state: "ok" as const };
  });
}

function withState(lines: BudgetLine[], alertAtPct: number): BudgetLine[] {
  return lines.map((l) => ({ ...l, state: l.spentUsd >= l.limitUsd ? "exceeded" : l.pct * 100 >= alertAtPct ? "warning" : "ok" }));
}

/** Every configured budget with current spend (for Settings and the admin banner). */
export async function budgetStatus(workspaceId: string, settings: WorkspaceSettings): Promise<BudgetLine[]> {
  const tz = settings.budgets.timezone;
  return withState(await measure(workspaceId, tz, await targets(workspaceId, settings)), settings.budgets.alertAtPct);
}

const LABEL: Record<BudgetScope, string> = { workspace: "workspace", department: "department", agent: "agent" };

/** Records an alert once per budget, period and threshold. Returns true when this call created it. */
async function recordAlert(workspaceId: string, tz: string, l: BudgetLine, threshold: number): Promise<boolean> {
  const rows = await query(
    `INSERT INTO budget_alerts(workspace_id, scope, scope_key, period, period_start, threshold, spent_usd, limit_usd)
     VALUES ($1,$2,$3,$4,(date_trunc($4, now() AT TIME ZONE $5))::date,$6,$7,$8) ON CONFLICT DO NOTHING RETURNING 1`,
    [workspaceId, l.scope, l.key, l.period, tz, threshold, l.spentUsd, l.limitUsd]);
  if (rows.length) {
    await audit({ workspaceId, actorType: "system", action: threshold >= 100 ? "budget.exhausted" : "budget.alert", targetType: "budget", targetId: `${l.scope}:${l.key}:${l.period}`,
      metadata: { scope: l.scope, key: l.key, period: l.period, spentUsd: Number(l.spentUsd.toFixed(4)), limitUsd: l.limitUsd, threshold } });
  }
  return rows.length > 0;
}

/**
 * Checks the budgets that apply to a call (workspace, and the agent's department and own budget when an agent is
 * calling). Throws 402 budget_exceeded naming the first exhausted budget; records threshold alerts.
 */
export async function enforceBudgets(workspaceId: string, settings: WorkspaceSettings, agentSlug: string | null): Promise<void> {
  const tz = settings.budgets.timezone;
  const list = await targets(workspaceId, settings, agentSlug ?? null);
  if (!list.length) return;
  const lines = withState(await measure(workspaceId, tz, list), settings.budgets.alertAtPct);
  for (const l of lines) {
    if (l.state === "warning") await recordAlert(workspaceId, tz, l, settings.budgets.alertAtPct);
  }
  const hit = lines.find((l) => l.state === "exceeded");
  if (hit) {
    await recordAlert(workspaceId, tz, hit, 100);
    const name = hit.scope === "workspace" ? "this workspace" : `${LABEL[hit.scope]} "${hit.label}"`;
    throw new AppError(402, "budget_exceeded",
      `The ${hit.period === "day" ? "daily" : "monthly"} AI budget of $${hit.limitUsd} for ${name} has been reached. An admin can raise it in Settings → Budgets.`);
  }
}

/** Alerts recorded in the current periods (for the admin banner). */
export async function activeAlerts(workspaceId: string, settings: WorkspaceSettings) {
  return query<{ scope: BudgetScope; scope_key: string; period: BudgetPeriod; threshold: number; spent_usd: string; limit_usd: string; created_at: Date }>(
    `SELECT scope, scope_key, period, threshold, spent_usd, limit_usd, created_at FROM budget_alerts
      WHERE workspace_id=$1 AND period_start >= (date_trunc('month', now() AT TIME ZONE $2))::date ORDER BY created_at DESC LIMIT 20`,
    [workspaceId, settings.budgets.timezone]);
}
