/**
 * Read models for the admin panel's billing pages: the platform overview and one customer's billing.
 * Everything is computed from the billing tables (no estimates).
 */
import { query, queryOne } from "../db";
import { getBillingSettings, WALLET_TYPES, type BillingSettings, type WalletType } from "./settings";
import { balancesOf, findBillingAccount, listLedger, listLots, verifyLedger, type Balances, type CustomerRef, type LedgerEntry, type Lot } from "./wallets";
import { listCycles, liveSubscription, subscriptionHistory, type Cycle, type Subscription } from "./subscriptions";

export interface BillingOverview {
  settings: BillingSettings;
  subscriptions: { trialing: number; active: number; pastDue: number; cancelScheduled: number; cancelledLast30d: number };
  /** Monthly recurring revenue at list price (annual plans ÷ 12), active + past-due subscriptions, SAR. */
  mrrSar: number;
  byPlan: Array<{ planId: string; key: string; name: string; interval: string; live: number; mrrSar: number }>;
  outstandingCredits: Record<WalletType, number> & { total: number };
  last30d: { granted: number; consumed: number; expired: number; adjusted: number };
  accounts: number;
}

export async function billingOverview(): Promise<BillingOverview> {
  const settings = await getBillingSettings();
  const subs = (await queryOne<{ trialing: number; active: number; past_due: number; cancel_scheduled: number; cancelled_30: number }>(
    `SELECT count(*) FILTER (WHERE status='trialing')::int AS trialing, count(*) FILTER (WHERE status='active')::int AS active,
            count(*) FILTER (WHERE status='past_due')::int AS past_due,
            count(*) FILTER (WHERE status <> 'cancelled' AND cancel_at_period_end)::int AS cancel_scheduled,
            count(*) FILTER (WHERE status='cancelled' AND cancelled_at > now() - interval '30 days')::int AS cancelled_30
       FROM subscriptions`))!;
  const byPlan = await query<{ plan_id: string; key: string; name: string; billing_interval: string; live: number; mrr: string }>(
    `SELECT p.id AS plan_id, p.key, p.name, p.billing_interval, count(s.id)::int AS live,
            COALESCE(sum(CASE WHEN s.status IN ('active','past_due') THEN (CASE WHEN s.billing_interval='year' THEN s.price_sar / 12 ELSE s.price_sar END) ELSE 0 END), 0) AS mrr
       FROM billing_plans p LEFT JOIN subscriptions s ON s.plan_id = p.id AND s.status <> 'cancelled'
      GROUP BY p.id ORDER BY p.sort, p.price_sar`);
  const credits = await query<{ wallet_type: WalletType; n: string }>(
    `SELECT wallet_type, sum(remaining)::bigint AS n FROM credit_lots WHERE remaining > 0 AND (expires_at IS NULL OR expires_at > now()) GROUP BY wallet_type`);
  const outstanding = Object.fromEntries(WALLET_TYPES.map((t) => [t, 0])) as Record<WalletType, number>;
  for (const r of credits) outstanding[r.wallet_type] = Number(r.n);
  const moves = (await queryOne<{ granted: string; consumed: string; expired: string; adjusted: string }>(
    `SELECT COALESCE(sum(amount) FILTER (WHERE entry_type='grant'), 0) AS granted,
            COALESCE(-sum(amount) FILTER (WHERE entry_type='consume'), 0) AS consumed,
            COALESCE(-sum(amount) FILTER (WHERE entry_type='expire'), 0) AS expired,
            COALESCE(sum(amount) FILTER (WHERE entry_type IN ('adjust_credit','adjust_debit')), 0) AS adjusted
       FROM credit_ledger_entries WHERE created_at > now() - interval '30 days'`))!;
  const accounts = (await queryOne<{ n: number }>("SELECT count(*)::int AS n FROM billing_accounts"))!.n;
  return {
    settings,
    subscriptions: { trialing: subs.trialing, active: subs.active, pastDue: subs.past_due, cancelScheduled: subs.cancel_scheduled, cancelledLast30d: subs.cancelled_30 },
    mrrSar: Math.round(byPlan.reduce((s, p) => s + Number(p.mrr), 0) * 100) / 100,
    byPlan: byPlan.map((p) => ({ planId: p.plan_id, key: p.key, name: p.name, interval: p.billing_interval, live: p.live, mrrSar: Math.round(Number(p.mrr) * 100) / 100 })),
    outstandingCredits: { ...outstanding, total: Object.values(outstanding).reduce((s, n) => s + n, 0) },
    last30d: { granted: Number(moves.granted), consumed: Number(moves.consumed), expired: Number(moves.expired), adjusted: Number(moves.adjusted) },
    accounts,
  };
}

export interface CustomerBilling {
  accountId: string | null;
  subscription: Subscription | null;
  cycles: Cycle[];
  history: Subscription[];
  balances: Balances | null;
  lots: Lot[];
  ledger: LedgerEntry[];
  integrity: { ok: boolean; entries: number; problem?: string } | null;
}

export async function customerBilling(customer: CustomerRef): Promise<CustomerBilling> {
  const accountId = await findBillingAccount(customer);
  if (!accountId) return { accountId: null, subscription: null, cycles: [], history: [], balances: null, lots: [], ledger: [], integrity: null };
  const subscription = await liveSubscription(accountId);
  const history = await subscriptionHistory(accountId);
  const latest = subscription ?? history[0] ?? null;
  return {
    accountId, subscription, history,
    cycles: latest ? await listCycles(latest.id) : [],
    balances: await balancesOf(accountId),
    lots: await listLots(accountId),
    ledger: await listLedger(accountId, { limit: 50 }),
    integrity: await verifyLedger(accountId),
  };
}
