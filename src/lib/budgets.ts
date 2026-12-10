/**
 * Resource hierarchy and budgets (Product Master V1.1 §9).
 *
 *   Workspace (daily, monthly) → Department (daily, monthly) → Agent (daily, monthly)
 *
 * Budgets are credit limits: usage is the credits consumed by the workspace, read from the credit ledger (each consume
 * entry carries the workspace and agent it was used for). Customers never see tokens or provider prices. Days and months are calendar periods in the workspace's budget time zone. Before every model call the budgets that apply to the calling agent are checked: any exhausted budget stops
 * the call (402 budget_exceeded, naming the budget); crossing the alert threshold records one alert per budget and
 * period (audit log + budget_alerts) so admins are warned before work stops.
 */
import { query, queryOne } from "./db";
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
  /** Credit limit for the period. */
  limit: number;
  /** Credits used so far in the period. */
  used: number;
  pct: number;
  state: "ok" | "warning" | "exceeded";
}

interface Target { scope: BudgetScope; key: string; label: string; period: BudgetPeriod; limit: number; agents: string[] | null }

/** Budgets configured for the workspace (all of them, or only those that apply to one agent). */
async function targets(workspaceId: string, settings: WorkspaceSettings, agentSlug?: string | null): Promise<Target[]> {
  const b = settings.budgets;
  const out: Target[] = [];
  const push = (scope: BudgetScope, key: string, label: string, limits: { dailyCredits?: number; monthlyCredits?: number }, agents: string[] | null) => {
    if (limits.dailyCredits) out.push({ scope, key, label, period: "day", limit: limits.dailyCredits, agents });
    if (limits.monthlyCredits) out.push({ scope, key, label, period: "month", limit: limits.monthlyCredits, agents });
  };
  push("workspace", "workspace", "Workspace", { dailyCredits: settings.dailyCreditLimit, monthlyCredits: b.monthlyCreditLimit }, null);

  const scoped = agentSlug !== undefined; // undefined = list every budget; null/slug = only those that apply
  const deptKeys = Object.keys(b.departments).filter((k) => b.departments[k].dailyCredits || b.departments[k].monthlyCredits);
  const agentKeys = Object.keys(b.agents).filter((k) => b.agents[k].dailyCredits || b.agents[k].monthlyCredits);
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

/** Credits used per target in the current calendar day / month in the budget time zone. */
async function measure(workspaceId: string, tz: string, list: Target[]): Promise<BudgetLine[]> {
  if (!list.length) return [];
  const periods = await query<{ day: Date; month: Date }>(
    `SELECT (date_trunc('day', now() AT TIME ZONE $1) AT TIME ZONE $1) AS day,
            (date_trunc('month', now() AT TIME ZONE $1) AT TIME ZONE $1) AS month`, [tz]);
  const { day, month } = periods[0];
  // One query for the month; daily spend is a FILTER on the same rows.
  const rows = await query<{ agent_slug: string | null; day_credits: string; month_credits: string }>(
    `SELECT metadata->>'agentSlug' AS agent_slug, -COALESCE(sum(amount) FILTER (WHERE created_at >= $2),0)::bigint AS day_credits,
            -COALESCE(sum(amount),0)::bigint AS month_credits
       FROM credit_ledger_entries WHERE entry_type='consume' AND metadata->>'workspaceId' = $1 AND created_at >= $3 GROUP BY 1`,
    [workspaceId, day, month]);
  const used = (agents: string[] | null, period: BudgetPeriod) =>
    rows.filter((r) => !agents || (r.agent_slug !== null && agents.includes(r.agent_slug)))
      .reduce((s, r) => s + Number(period === "day" ? r.day_credits : r.month_credits), 0);
  return list.map((t) => {
    const u = used(t.agents, t.period);
    const pct = t.limit ? u / t.limit : 0;
    return { scope: t.scope, key: t.key, label: t.label, period: t.period, limit: t.limit, used: u, pct, state: "ok" as const };
  });
}

function withState(lines: BudgetLine[], alertAtPct: number): BudgetLine[] {
  return lines.map((l) => ({ ...l, state: l.used >= l.limit ? "exceeded" : l.pct * 100 >= alertAtPct ? "warning" : "ok" }));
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
    `INSERT INTO budget_alerts(workspace_id, scope, scope_key, period, period_start, threshold, used_amount, limit_amount, unit)
     VALUES ($1,$2,$3,$4,(date_trunc($4, now() AT TIME ZONE $5))::date,$6,$7,$8,'credits') ON CONFLICT DO NOTHING RETURNING 1`,
    [workspaceId, l.scope, l.key, l.period, tz, threshold, l.used, l.limit]);
  if (rows.length) {
    await audit({ workspaceId, actorType: "system", action: threshold >= 100 ? "budget.exhausted" : "budget.alert", targetType: "budget", targetId: `${l.scope}:${l.key}:${l.period}`,
      metadata: { scope: l.scope, key: l.key, period: l.period, usedCredits: l.used, limitCredits: l.limit, threshold } });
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
      `The ${hit.period === "day" ? "daily" : "monthly"} credit budget of ${hit.limit.toLocaleString("en")} credits for ${name} has been reached. An admin can raise it in Settings → Budgets.`,
      { scope: hit.scope, key: hit.key, period: hit.period, limit: hit.limit, used: hit.used });
  }
}

/**
 * Per-task safety threshold (Product Master V1.1 §9 extension) — a pre-call check, not a guaranteed hard ceiling.
 * The workspace/department/agent budgets above default to 0 = unlimited, so an admin who has never opened
 * Settings → Budgets has no protection at all; this does not default to unlimited, so every task is covered from
 * the start without configuration.
 *
 * How it actually works, and what it does not guarantee:
 *  - Each call to enforceTaskBudget sums the task's already-*charged* consume entries (what landed in the credit
 *    ledger before this call started) and compares that sum to the limit. It is a point-in-time read followed by
 *    a decision, not a reservation: nothing is locked, held or pre-debited, so there is no new billing-reservation
 *    architecture here.
 *  - Sequential overshoot: because the check runs before a call, not after, the task can exceed the stated limit
 *    by up to the cost of the one call that was in flight when the threshold was crossed. It stops the *next*
 *    call, not the one that pushed the total over.
 *  - Concurrent overshoot: if several calls for the same task are in flight at once (parallel steps, a meeting's
 *    simultaneous participant turns), each one reads the ledger sum independently. Two or more concurrent calls can
 *    all read a sum that is still under the limit and all proceed, so the task's total can overshoot by more than
 *    one call's worth under parallelism. Making this atomic would need a reservation/lock around charging, which is
 *    a larger change deliberately left out of this PR.
 *  - A retried step attempt re-enters this function like any other call, so once the ledger sum is at or over the
 *    limit, every subsequent attempt (retry included) is blocked the same way.
 *  - Only *charged* spend counts. A mock-mode call (never priced or charged) leaves no ledger entry and so does
 *    not move the task closer to the threshold. A call that fails is different: the orchestrator charges a step's
 *    already-incurred cost (see runner.ts's chargeStepAttempt, flushed by engine.ts's
 *    flushAbandonedAttemptCharge) whenever that step's current attempt concludes for any reason — success, a
 *    quality failure, or a terminal failure that will never be retried — so real, already-provider-paid cost from
 *    a failed attempt still lands in the ledger (usually within the same request) and still counts here. The one
 *    remaining gap is the live window of a call still in flight: its cost has not yet reached the ledger, so it is
 *    not yet counted, which is exactly what the sequential- and concurrent-overshoot notes above describe.
 *  - Applies to every credit-charging AI call attributed to the task, embeddings included (embed() calls this the
 *    same way chat()/callModel() do), not only agent-step chat calls.
 *  - No taskId (null/undefined, e.g. calls made outside of a task) is always a no-op: there is nothing to sum.
 *
 * An admin can still raise, lower or (by setting it to 0) disable this in Settings → Budgets.
 */
export async function enforceTaskBudget(workspaceId: string, settings: WorkspaceSettings, taskId: string | null | undefined): Promise<void> {
  const limit = settings.budgets.maxCreditsPerTask;
  if (!limit || !taskId) return;
  const row = await queryOne<{ used: string }>(
    `SELECT -COALESCE(sum(amount),0)::bigint AS used FROM credit_ledger_entries
      WHERE entry_type='consume' AND metadata->>'workspaceId'=$1 AND metadata->>'taskId'=$2`,
    [workspaceId, taskId]);
  const used = Number(row?.used ?? 0);
  if (used >= limit) {
    await audit({ workspaceId, actorType: "system", action: "budget.task_exhausted", targetType: "task", targetId: taskId,
      metadata: { limitCredits: limit, usedCredits: used } });
    throw new AppError(402, "task_budget_exceeded",
      `This task has used ${used.toLocaleString("en")} credits, reaching its ${limit.toLocaleString("en")}-credit safety threshold. ` +
      `An admin can raise it in Settings → Budgets, or review the task before resuming it.`,
      { limit, used, taskId });
  }
}

/** Alerts recorded in the current periods (for the admin banner). */
export async function activeAlerts(workspaceId: string, settings: WorkspaceSettings) {
  return query<{ scope: BudgetScope; scope_key: string; period: BudgetPeriod; threshold: number; used_amount: string; limit_amount: string; created_at: Date }>(
    `SELECT scope, scope_key, period, threshold, used_amount, limit_amount, created_at FROM budget_alerts
      WHERE workspace_id=$1 AND unit='credits' AND period_start >= (date_trunc('month', now() AT TIME ZONE $2))::date ORDER BY created_at DESC LIMIT 20`,
    [workspaceId, settings.budgets.timezone]);
}
