/**
 * Pricing preview (Commercial Billing Engine step 3): what customers WOULD have been charged in credits for their AI
 * work, from the pricing recorded on every call — while nobody is charged yet.
 *
 * Credits are computed the way charging will compute them: per execution (a task, or a single call outside a task), the
 * exact prices of its calls are summed, rounded up once, and the minimum charge applies to executions with a price.
 * Cost and revenue are platform-internal and appear only in the admin panel.
 */
import { query } from "../db";
import { getBillingSettings } from "./settings";

export interface PreviewCustomer {
  kind: "organization" | "workspace"; id: string; name: string | null; internal: boolean;
  executions: number; calls: number; unpricedCalls: number;
  costSar: number; credits: number; revenueSar: number; margin: number | null;
  balance: number; plan: { name: string; creditsPerCycle: number; interval: string } | null;
  creditsPerDay: number; daysOfBalance: number | null;
}

export interface PricingPreview {
  days: number; since: Date;
  settings: { version: number; creditValueSar: number; targetMargin: number; minExecutionCredits: number };
  totals: { executions: number; calls: number; pricedCalls: number; unpricedCalls: number; freeCalls: number; costSar: number; credits: number; revenueSar: number; margin: number | null };
  daily: Array<{ day: string; credits: number; costSar: number }>;
  customers: PreviewCustomer[];
  models: Array<{ provider: string; model: string; status: "priced" | "unpriced" | "free"; calls: number; costSar: number; priceSar: number }>;
}

const num = (v: unknown) => Number(v ?? 0);

export async function pricingPreview(days = 7): Promise<PricingPreview> {
  const d = Math.min(Math.max(Math.round(days), 1), 90);
  const since = new Date(Date.now() - d * 86_400_000);
  const s = await getBillingSettings();
  const platformWs = process.env.NEXUS_PLATFORM_WORKSPACE_ID ?? null;

  // One row per customer, with credits rounded per execution exactly as charging will do it.
  const rows = await query<{ kind: "organization" | "workspace"; id: string; name: string | null; executions: number; calls: number; unpriced: number;
    cost: string; credits: string; ws_ids: string[] }>(
    `WITH calls AS (
       SELECT u.id, u.task_id, u.pricing_status, u.cost_sar, u.price_sar, u.workspace_id,
              CASE WHEN w.organization_id IS NULL THEN 'workspace' ELSE 'organization' END AS kind, COALESCE(w.organization_id, w.id) AS customer_id
         FROM usage_records u JOIN workspaces w ON w.id = u.workspace_id
        WHERE u.created_at >= $1 AND u.pricing_status IS NOT NULL),
     execs AS (
       SELECT kind, customer_id, COALESCE('task:' || task_id::text, 'call:' || id::text) AS exec, count(*) AS calls,
              count(*) FILTER (WHERE pricing_status = 'unpriced') AS unpriced, COALESCE(sum(cost_sar), 0) AS cost, COALESCE(sum(price_sar), 0) AS price
         FROM calls GROUP BY 1, 2, 3)
     SELECT e.kind, e.customer_id AS id, COALESCE(o.name, w.name) AS name, count(*)::int AS executions, sum(e.calls)::int AS calls, sum(e.unpriced)::int AS unpriced,
            sum(e.cost) AS cost,
            sum(CASE WHEN e.price > 0 THEN GREATEST($3::int, CEIL(e.price / $2 - 1e-9)) ELSE 0 END) AS credits,
            (SELECT array_agg(DISTINCT c.workspace_id::text) FROM calls c WHERE c.customer_id = e.customer_id) AS ws_ids
       FROM execs e
       LEFT JOIN organizations o ON e.kind = 'organization' AND o.id = e.customer_id
       LEFT JOIN workspaces w ON e.kind = 'workspace' AND w.id = e.customer_id
      GROUP BY e.kind, e.customer_id, o.name, w.name ORDER BY credits DESC NULLS LAST`,
    [since, s.creditValueSar, s.minExecutionCredits]);

  const balances = new Map((await query<{ kind: string; customer_id: string; balance: string | null; plan: string | null; credits_per_cycle: string | null; billing_interval: string | null }>(
    `SELECT a.kind, a.customer_id,
            (SELECT sum(l.remaining) FROM credit_lots l WHERE l.account_id = a.id AND l.remaining > 0 AND (l.expires_at IS NULL OR l.expires_at > now())) AS balance,
            p.name AS plan, s.credits_per_cycle, s.billing_interval
       FROM billing_accounts a LEFT JOIN subscriptions s ON s.account_id = a.id AND s.status <> 'cancelled' LEFT JOIN billing_plans p ON p.id = s.plan_id`)).map((b) => [`${b.kind}:${b.customer_id}`, b]));

  const customers: PreviewCustomer[] = rows.map((r) => {
    const credits = num(r.credits);
    const cost = num(r.cost);
    const revenue = credits * s.creditValueSar;
    const b = balances.get(`${r.kind}:${r.id}`);
    const perDay = credits / d;
    const balance = num(b?.balance);
    return {
      kind: r.kind, id: r.id, name: r.name, internal: Boolean(platformWs && r.ws_ids?.includes(platformWs)),
      executions: r.executions, calls: r.calls, unpricedCalls: r.unpriced, costSar: cost, credits, revenueSar: revenue,
      margin: revenue > 0 ? 1 - cost / revenue : null,
      balance, plan: b?.plan ? { name: b.plan, creditsPerCycle: num(b.credits_per_cycle), interval: b.billing_interval ?? "month" } : null,
      creditsPerDay: perDay, daysOfBalance: perDay > 0 ? Math.floor(balance / perDay) : null,
    };
  });

  const daily = (await query<{ day: string; price: string; cost: string }>(
    `SELECT to_char(date_trunc('day', created_at AT TIME ZONE 'UTC'), 'YYYY-MM-DD') AS day, COALESCE(sum(price_sar),0) AS price, COALESCE(sum(cost_sar),0) AS cost
       FROM usage_records WHERE created_at >= $1 AND pricing_status = 'priced' GROUP BY 1 ORDER BY 1`, [since]))
    .map((r) => ({ day: r.day, credits: Math.round(num(r.price) / s.creditValueSar), costSar: num(r.cost) }));

  const models = (await query<{ provider: string; model: string; status: "priced" | "unpriced" | "free"; calls: number; cost: string; price: string }>(
    `SELECT provider, model, pricing_status AS status, count(*)::int AS calls, COALESCE(sum(cost_sar),0) AS cost, COALESCE(sum(price_sar),0) AS price
       FROM usage_records WHERE created_at >= $1 AND pricing_status IS NOT NULL GROUP BY 1, 2, 3 ORDER BY sum(price_sar) DESC NULLS LAST, count(*) DESC`, [since]))
    .map((m) => ({ provider: m.provider, model: m.model, status: m.status, calls: m.calls, costSar: num(m.cost), priceSar: num(m.price) }));

  const status = await query<{ status: string; n: number }>(
    "SELECT pricing_status AS status, count(*)::int AS n FROM usage_records WHERE created_at >= $1 AND pricing_status IS NOT NULL GROUP BY 1", [since]);
  const count = (k: string) => status.find((x) => x.status === k)?.n ?? 0;
  const billable = customers.filter((c) => !c.internal);
  const costSar = billable.reduce((a, c) => a + c.costSar, 0);
  const credits = billable.reduce((a, c) => a + c.credits, 0);
  const revenueSar = credits * s.creditValueSar;
  return {
    days: d, since,
    settings: { version: s.version, creditValueSar: s.creditValueSar, targetMargin: s.targetMargin, minExecutionCredits: s.minExecutionCredits },
    totals: { executions: billable.reduce((a, c) => a + c.executions, 0), calls: count("priced") + count("unpriced") + count("free"), pricedCalls: count("priced"),
      unpricedCalls: count("unpriced"), freeCalls: count("free"), costSar, credits, revenueSar, margin: revenueSar > 0 ? 1 - costSar / revenueSar : null },
    daily, customers, models,
  };
}
