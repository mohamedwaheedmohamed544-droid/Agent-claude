import { workspaceRoute } from "@/lib/api";
import { activeAlerts, budgetStatus } from "@/lib/budgets";
import { getWorkspaceSettings } from "@/lib/settings";
import { query } from "@/lib/db";

export const dynamic = "force-dynamic";

/** Current spend against every configured budget (workspace, departments, agents) and this month's alerts. */
export const GET = workspaceRoute(async ({ workspaceId }) => {
  const settings = await getWorkspaceSettings(workspaceId);
  const [lines, alerts, departments, agents] = await Promise.all([
    budgetStatus(workspaceId, settings), activeAlerts(workspaceId, settings),
    query<{ key: string; name: string; nameAr: string }>(`SELECT key, name, name_ar AS "nameAr" FROM departments WHERE workspace_id=$1 ORDER BY sort, name`, [workspaceId]),
    query<{ slug: string; name: string; nameAr: string | null; departmentKey: string | null }>(
      `SELECT a.slug, a.name, a.name_ar AS "nameAr", d.key AS "departmentKey" FROM agents a LEFT JOIN departments d ON d.id=a.department_id
        WHERE a.workspace_id=$1 AND a.deleted_at IS NULL ORDER BY a.name`, [workspaceId]),
  ]);
  return {
    departments, agents,
    timezone: settings.budgets.timezone, alertAtPct: settings.budgets.alertAtPct, budgets: lines,
    alerts: alerts.map((a) => ({ scope: a.scope, key: a.scope_key, period: a.period, threshold: a.threshold, spentUsd: Number(a.spent_usd), limitUsd: Number(a.limit_usd), at: a.created_at })),
    note: "Spend is estimated from published per-token prices.",
  };
});
