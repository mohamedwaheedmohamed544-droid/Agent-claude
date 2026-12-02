/**
 * Subscriptions (Commercial Billing Engine V1.0 §7, §8).
 *
 *   trialing ─(trial ends)→ active ─(period ends)→ active (renewed: new cycle, new credits)
 *       │                    │  ↕ past_due (set manually until a payment provider is connected; no renewal while overdue)
 *       └────────────────────┴─→ cancelled (immediately, or at the end of the current period)
 *
 * - Each billing cycle grants the plan's credits into the subscription wallet, expiring at the end of that cycle.
 * - Upgrade (same interval, higher price): applies now; the extra credits of the bigger plan are granted for the rest of
 *   the current cycle; the prorated price difference is recorded for invoicing.
 * - Downgrade or interval change: scheduled, applied at the next renewal.
 * - Immediate cancellation writes off the unused subscription credits of the current cycle.
 * - Periods missed while renewals did not run are skipped without granting credits (they would already be expired).
 * Every change is audited in the platform audit log; credit movements are in the credit ledger.
 */
import { query, queryOne, transaction, type Queryable } from "../db";
import { badRequest, conflict, notFound } from "../errors";
import { platformAudit } from "../platform/audit";
import type { BillingInterval } from "./catalog";
import { ensureBillingAccount, expireAccountLotsInTx, findBillingAccount, grantInTx, lockAccount, type CustomerRef } from "./wallets";

export type SubscriptionStatus = "trialing" | "active" | "past_due" | "cancelled";

export interface Subscription {
  id: string; accountId: string; planId: string; planKey: string; planName: string; status: SubscriptionStatus; interval: BillingInterval;
  priceSar: number; creditsPerCycle: number; currentPeriodStart: Date; currentPeriodEnd: Date; trialEndsAt: Date | null;
  cancelAtPeriodEnd: boolean; pendingPlan: { id: string; key: string; name: string } | null; cancelledAt: Date | null; createdAt: Date;
}

interface SubRow {
  id: string; account_id: string; plan_id: string; plan_key: string; plan_name: string; status: SubscriptionStatus; billing_interval: BillingInterval;
  price_sar: string; credits_per_cycle: string; current_period_start: Date; current_period_end: Date; trial_ends_at: Date | null;
  cancel_at_period_end: boolean; billing_anchor: Date; pending_plan_id: string | null; pending_key: string | null; pending_name: string | null; cancelled_at: Date | null; created_at: Date;
}

const SELECT_SUB = `SELECT s.*, p.key AS plan_key, p.name AS plan_name, pp.key AS pending_key, pp.name AS pending_name
  FROM subscriptions s JOIN billing_plans p ON p.id = s.plan_id LEFT JOIN billing_plans pp ON pp.id = s.pending_plan_id`;

const toSub = (r: SubRow): Subscription => ({
  id: r.id, accountId: r.account_id, planId: r.plan_id, planKey: r.plan_key, planName: r.plan_name, status: r.status, interval: r.billing_interval,
  priceSar: Number(r.price_sar), creditsPerCycle: Number(r.credits_per_cycle), currentPeriodStart: r.current_period_start, currentPeriodEnd: r.current_period_end,
  trialEndsAt: r.trial_ends_at, cancelAtPeriodEnd: r.cancel_at_period_end,
  pendingPlan: r.pending_plan_id ? { id: r.pending_plan_id, key: r.pending_key!, name: r.pending_name! } : null, cancelledAt: r.cancelled_at, createdAt: r.created_at,
});

interface PlanTerms { id: string; key: string; name: string; status: string; billing_interval: BillingInterval; price_sar: string; credits_per_cycle: string; trial_days: number; trial_credits: string }

async function planTerms(c: Queryable, id: string): Promise<PlanTerms> {
  const p = await queryOne<PlanTerms>("SELECT id, key, name, status, billing_interval, price_sar, credits_per_cycle, trial_days, trial_credits FROM billing_plans WHERE id=$1", [id], c);
  if (!p) throw notFound("Plan not found");
  return p;
}

async function addInterval(c: Queryable, at: Date, interval: BillingInterval): Promise<Date> {
  const r = await queryOne<{ t: Date }>("SELECT ($1::timestamptz + make_interval(months => $2)) AS t", [at, interval === "year" ? 12 : 1], c);
  return r!.t;
}

/** First cycle boundary (anchor + n × interval, n ≥ 1) strictly after `after`. */
async function nextBoundary(c: Queryable, anchor: Date, interval: BillingInterval, after: Date): Promise<Date> {
  const r = await queryOne<{ t: Date | null }>(
    `SELECT min(t) AS t FROM (SELECT $1::timestamptz + make_interval(months => g * $2) AS t FROM generate_series(1, 2400) g) x WHERE t > $3`,
    [anchor, interval === "year" ? 12 : 1, after], c);
  if (!r?.t) throw new Error("No billing boundary found");
  return r.t;
}

/** The account's live subscription (not cancelled), if any. */
export async function liveSubscription(accountId: string, client?: Queryable): Promise<Subscription | null> {
  const r = await queryOne<SubRow>(`${SELECT_SUB} WHERE s.account_id=$1 AND s.status <> 'cancelled'`, [accountId], client);
  return r ? toSub(r) : null;
}

export async function subscriptionHistory(accountId: string): Promise<Subscription[]> {
  return (await query<SubRow>(`${SELECT_SUB} WHERE s.account_id=$1 ORDER BY s.created_at DESC LIMIT 20`, [accountId])).map(toSub);
}

export interface Cycle { id: string; seq: number; kind: "trial" | "paid" | "upgrade"; planKey: string; periodStart: Date; periodEnd: Date; priceSar: number; creditsGranted: number; createdAt: Date }

export async function listCycles(subscriptionId: string): Promise<Cycle[]> {
  const rows = await query<{ id: string; seq: number; kind: Cycle["kind"]; plan_key: string; period_start: Date; period_end: Date; price_sar: string; credits_granted: string; created_at: Date }>(
    `SELECT c.*, p.key AS plan_key FROM subscription_cycles c JOIN billing_plans p ON p.id = c.plan_id WHERE c.subscription_id=$1 ORDER BY c.seq DESC LIMIT 50`, [subscriptionId]);
  return rows.map((r) => ({ id: r.id, seq: r.seq, kind: r.kind, planKey: r.plan_key, periodStart: r.period_start, periodEnd: r.period_end,
    priceSar: Number(r.price_sar), creditsGranted: Number(r.credits_granted), createdAt: r.created_at }));
}

/** Records a cycle and grants its credits into the subscription wallet (expiring at the cycle end). Caller holds the account lock. */
async function startCycle(c: Queryable, p: {
  subscriptionId: string; accountId: string; kind: Cycle["kind"]; planId: string; start: Date; end: Date; priceSar: number; credits: number; actorLabel: string;
}): Promise<void> {
  const seq = (await queryOne<{ n: number }>("SELECT COALESCE(max(seq), 0)::int + 1 AS n FROM subscription_cycles WHERE subscription_id=$1", [p.subscriptionId], c))!.n;
  let lotId: string | null = null;
  if (p.credits > 0 && p.end.getTime() > Date.now()) {
    lotId = (await grantInTx(c, {
      accountId: p.accountId, walletType: "subscription", amount: p.credits, expiresAt: p.end, source: p.kind === "trial" ? "trial" : "subscription",
      sourceRef: p.subscriptionId, reason: `${p.kind === "trial" ? "Trial" : p.kind === "upgrade" ? "Upgrade" : "Subscription"} credits for cycle ${seq}`,
      actorLabel: p.actorLabel, refType: "subscription_cycle", refId: `${p.subscriptionId}:${seq}`, idempotencyKey: `cycle:${p.subscriptionId}:${seq}`,
      metadata: { subscriptionId: p.subscriptionId, seq, kind: p.kind, periodStart: p.start, periodEnd: p.end },
    })).lotId;
  }
  await query(
    `INSERT INTO subscription_cycles(subscription_id, seq, kind, plan_id, period_start, period_end, price_sar, credits_granted, lot_id)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9)`,
    [p.subscriptionId, seq, p.kind, p.planId, p.start, p.end, p.priceSar, lotId ? p.credits : 0, lotId], c);
}

interface Actor { reason: string; actorLabel: string; ip?: string | null }

function requireReason(a: Actor) {
  if (a.reason.trim().length < 3) throw badRequest("A reason is required.");
}

async function lockedLive(c: Queryable, customer: CustomerRef): Promise<{ accountId: string; sub: Subscription }> {
  const accountId = await findBillingAccount(customer, c);
  if (!accountId) throw notFound("This customer has no subscription.");
  await lockAccount(c, accountId);
  const r = await queryOne<SubRow>(`${SELECT_SUB} WHERE s.account_id=$1 AND s.status <> 'cancelled' FOR UPDATE OF s`, [accountId], c);
  if (!r) throw notFound("This customer has no subscription.");
  return { accountId, sub: toSub(r) };
}

/** Subscribes a customer to an active plan, with the plan's trial when requested and the plan offers one. */
export async function subscribe(p: Actor & { customer: CustomerRef; planId: string; withTrial?: boolean }): Promise<Subscription> {
  requireReason(p);
  return transaction(async (c) => {
    const accountId = await ensureBillingAccount(p.customer, c);
    await lockAccount(c, accountId);
    if (await liveSubscription(accountId, c)) throw conflict("This customer already has a subscription. Change its plan instead.");
    const plan = await planTerms(c, p.planId);
    if (plan.status !== "active") throw badRequest("Only active plans can be subscribed to.");
    const now = (await queryOne<{ now: Date }>("SELECT now() AS now", [], c))!.now;
    const trial = Boolean(p.withTrial) && plan.trial_days > 0;
    const end = trial ? new Date(now.getTime() + plan.trial_days * 86_400_000) : await addInterval(c, now, plan.billing_interval);
    const row = await queryOne<{ id: string }>(
      `INSERT INTO subscriptions(account_id, plan_id, status, billing_interval, price_sar, credits_per_cycle, current_period_start, current_period_end, trial_ends_at, billing_anchor)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10) RETURNING id`,
      // A trial's paid cycles are anchored at the end of the trial.
      [accountId, plan.id, trial ? "trialing" : "active", plan.billing_interval, plan.price_sar, plan.credits_per_cycle, now, end, trial ? end : null, trial ? end : now], c);
    await startCycle(c, { subscriptionId: row!.id, accountId, kind: trial ? "trial" : "paid", planId: plan.id, start: now, end,
      priceSar: trial ? 0 : Number(plan.price_sar), credits: Number(trial ? plan.trial_credits : plan.credits_per_cycle), actorLabel: p.actorLabel });
    await platformAudit({ actorLabel: p.actorLabel, action: "billing.subscription.created", targetType: p.customer.kind, targetId: p.customer.id, customerRef: p.customer.id,
      reason: p.reason, ip: p.ip ?? null, metadata: { subscriptionId: row!.id, plan: plan.key, trial, periodEnd: end } }, c);
    return (await liveSubscription(accountId, c))!;
  });
}

/**
 * Changes the plan. Same interval and a higher price → upgrade now (extra credits for the rest of the cycle; prorated
 * price difference recorded). Otherwise → scheduled for the next renewal. During a trial the plan switches now.
 */
export async function changePlan(p: Actor & { customer: CustomerRef; planId: string }): Promise<{ applied: "now" | "at_renewal"; subscription: Subscription; extraCredits: number; proratedSar: number }> {
  requireReason(p);
  return transaction(async (c) => {
    const { accountId, sub } = await lockedLive(c, p.customer);
    if (sub.planId === p.planId) {
      if (!sub.pendingPlan) throw badRequest("The customer is already on this plan.");
      await query("UPDATE subscriptions SET pending_plan_id=NULL, updated_at=now() WHERE id=$1", [sub.id], c);
      await platformAudit({ actorLabel: p.actorLabel, action: "billing.subscription.change_cancelled", targetType: p.customer.kind, targetId: p.customer.id,
        customerRef: p.customer.id, reason: p.reason, ip: p.ip ?? null, metadata: { subscriptionId: sub.id, pendingPlan: sub.pendingPlan.key } }, c);
      return { applied: "now" as const, subscription: (await liveSubscription(accountId, c))!, extraCredits: 0, proratedSar: 0 };
    }
    const plan = await planTerms(c, p.planId);
    if (plan.status !== "active") throw badRequest("Only active plans can be chosen.");
    const price = Number(plan.price_sar); const credits = Number(plan.credits_per_cycle);
    let applied: "now" | "at_renewal"; let extraCredits = 0; let proratedSar = 0;

    if (sub.status === "trialing" && plan.billing_interval === sub.interval) {
      applied = "now";
      await query(`UPDATE subscriptions SET plan_id=$2, price_sar=$3, credits_per_cycle=$4, pending_plan_id=NULL, updated_at=now() WHERE id=$1`, [sub.id, plan.id, price, credits], c);
    } else if (plan.billing_interval === sub.interval && price > sub.priceSar && sub.status !== "past_due") {
      applied = "now";
      const now = Date.now();
      const span = sub.currentPeriodEnd.getTime() - sub.currentPeriodStart.getTime();
      const left = Math.max(0, sub.currentPeriodEnd.getTime() - now) / span;
      proratedSar = Math.round((price - sub.priceSar) * left * 100) / 100;
      extraCredits = Math.max(0, credits - sub.creditsPerCycle);
      await query(`UPDATE subscriptions SET plan_id=$2, price_sar=$3, credits_per_cycle=$4, pending_plan_id=NULL, updated_at=now() WHERE id=$1`, [sub.id, plan.id, price, credits], c);
      await startCycle(c, { subscriptionId: sub.id, accountId, kind: "upgrade", planId: plan.id, start: new Date(now), end: sub.currentPeriodEnd,
        priceSar: proratedSar, credits: extraCredits, actorLabel: p.actorLabel });
    } else {
      applied = "at_renewal";
      await query("UPDATE subscriptions SET pending_plan_id=$2, updated_at=now() WHERE id=$1", [sub.id, plan.id], c);
    }
    await platformAudit({ actorLabel: p.actorLabel, action: applied === "now" ? "billing.subscription.plan_changed" : "billing.subscription.change_scheduled",
      targetType: p.customer.kind, targetId: p.customer.id, customerRef: p.customer.id, reason: p.reason, ip: p.ip ?? null,
      metadata: { subscriptionId: sub.id, from: sub.planKey, to: plan.key, applied, extraCredits, proratedSar } }, c);
    return { applied, subscription: (await liveSubscription(accountId, c))!, extraCredits, proratedSar };
  });
}

/** Cancels now (unused subscription credits are written off) or at the end of the current period. */
export async function cancelSubscription(p: Actor & { customer: CustomerRef; atPeriodEnd: boolean }): Promise<{ subscription: Subscription | null; creditsWrittenOff: number }> {
  requireReason(p);
  return transaction(async (c) => {
    const { accountId, sub } = await lockedLive(c, p.customer);
    let creditsWrittenOff = 0;
    if (p.atPeriodEnd) {
      await query("UPDATE subscriptions SET cancel_at_period_end=true, updated_at=now() WHERE id=$1", [sub.id], c);
    } else {
      await query("UPDATE subscriptions SET status='cancelled', cancelled_at=now(), cancel_at_period_end=false, pending_plan_id=NULL, updated_at=now() WHERE id=$1", [sub.id], c);
      const lots = (await query<{ id: string }>("SELECT id FROM credit_lots WHERE source_ref=$1 AND wallet_type='subscription' AND remaining > 0", [sub.id], c)).map((r) => r.id);
      if (lots.length) creditsWrittenOff = await expireAccountLotsInTx(c, accountId, { onlyLots: lots, reason: "Subscription cancelled", actorLabel: p.actorLabel });
    }
    await platformAudit({ actorLabel: p.actorLabel, action: p.atPeriodEnd ? "billing.subscription.cancel_scheduled" : "billing.subscription.cancelled",
      targetType: p.customer.kind, targetId: p.customer.id, customerRef: p.customer.id, reason: p.reason, ip: p.ip ?? null,
      metadata: { subscriptionId: sub.id, plan: sub.planKey, creditsWrittenOff, periodEnd: sub.currentPeriodEnd } }, c);
    return { subscription: await liveSubscription(accountId, c), creditsWrittenOff };
  });
}

/** Undoes a scheduled cancellation. */
export async function resumeSubscription(p: Actor & { customer: CustomerRef }): Promise<Subscription> {
  requireReason(p);
  return transaction(async (c) => {
    const { accountId, sub } = await lockedLive(c, p.customer);
    if (!sub.cancelAtPeriodEnd) throw badRequest("No cancellation is scheduled.");
    await query("UPDATE subscriptions SET cancel_at_period_end=false, updated_at=now() WHERE id=$1", [sub.id], c);
    await platformAudit({ actorLabel: p.actorLabel, action: "billing.subscription.resumed", targetType: p.customer.kind, targetId: p.customer.id,
      customerRef: p.customer.id, reason: p.reason, ip: p.ip ?? null, metadata: { subscriptionId: sub.id } }, c);
    return (await liveSubscription(accountId, c))!;
  });
}

/**
 * Payment state, set manually until a payment provider is connected. past_due: the current cycle's credits stay usable,
 * but the subscription does not renew. Back to active: if the period has already ended, a new cycle starts now.
 */
export async function setPaymentState(p: Actor & { customer: CustomerRef; status: "active" | "past_due" }): Promise<Subscription> {
  requireReason(p);
  return transaction(async (c) => {
    const { accountId, sub } = await lockedLive(c, p.customer);
    if (sub.status === "trialing") throw badRequest("A trial has no payment state.");
    if (sub.status === p.status) throw badRequest(`The subscription is already ${p.status === "active" ? "active" : "past due"}.`);
    let newCycle = false;
    if (p.status === "active" && sub.currentPeriodEnd.getTime() <= Date.now()) {
      const plan = await planTerms(c, sub.pendingPlan?.id ?? sub.planId);
      const now = (await queryOne<{ now: Date }>("SELECT now() AS now", [], c))!.now;
      const end = await addInterval(c, now, plan.billing_interval);
      await query(`UPDATE subscriptions SET status='active', plan_id=$2, pending_plan_id=NULL, billing_interval=$3, price_sar=$4, credits_per_cycle=$5,
                     current_period_start=$6, current_period_end=$7, billing_anchor=$6, updated_at=now() WHERE id=$1`,
        [sub.id, plan.id, plan.billing_interval, plan.price_sar, plan.credits_per_cycle, now, end], c);
      await startCycle(c, { subscriptionId: sub.id, accountId, kind: "paid", planId: plan.id, start: now, end, priceSar: Number(plan.price_sar),
        credits: Number(plan.credits_per_cycle), actorLabel: p.actorLabel });
      newCycle = true;
    } else {
      await query("UPDATE subscriptions SET status=$2, updated_at=now() WHERE id=$1", [sub.id, p.status], c);
    }
    await platformAudit({ actorLabel: p.actorLabel, action: "billing.subscription.payment_state", targetType: p.customer.kind, targetId: p.customer.id,
      customerRef: p.customer.id, reason: p.reason, ip: p.ip ?? null, metadata: { subscriptionId: sub.id, from: sub.status, to: p.status, newCycle } }, c);
    return (await liveSubscription(accountId, c))!;
  });
}

/**
 * Cron job: subscriptions whose period has ended. Scheduled cancellations take effect; trials and active subscriptions
 * renew (applying a scheduled plan change) and receive the new cycle's credits; overdue ones wait.
 * Each subscription in its own transaction; rows another runner holds are skipped.
 */
export async function processRenewals(limit = 100): Promise<{ renewed: number; cancelled: number }> {
  const due = await query<{ id: string }>(
    "SELECT id FROM subscriptions WHERE status IN ('trialing','active') AND current_period_end <= now() ORDER BY current_period_end LIMIT $1", [limit]);
  let renewed = 0; let cancelled = 0;
  for (const { id } of due) {
    const outcome = await transaction(async (c) => {
      const acct = await queryOne<{ account_id: string }>("SELECT account_id FROM subscriptions WHERE id=$1", [id], c);
      await lockAccount(c, acct!.account_id);
      const r = await queryOne<SubRow>(`${SELECT_SUB} WHERE s.id=$1 AND s.status IN ('trialing','active') AND s.current_period_end <= now() FOR UPDATE OF s SKIP LOCKED`, [id], c);
      if (!r) return null;
      const sub = toSub(r);
      const customer = await queryOne<{ kind: string; customer_id: string }>("SELECT kind, customer_id FROM billing_accounts WHERE id=$1", [sub.accountId], c);
      if (sub.cancelAtPeriodEnd) {
        await query("UPDATE subscriptions SET status='cancelled', cancelled_at=current_period_end, cancel_at_period_end=false, pending_plan_id=NULL, updated_at=now() WHERE id=$1", [id], c);
        await platformAudit({ actorLabel: "system", action: "billing.subscription.cancelled", targetType: customer!.kind, targetId: customer!.customer_id,
          customerRef: customer!.customer_id, reason: "Cancellation at the end of the period", metadata: { subscriptionId: id, plan: sub.planKey } }, c);
        return "cancelled" as const;
      }
      const plan = await planTerms(c, sub.pendingPlan?.id ?? sub.planId);
      // An interval change re-anchors at the renewal; otherwise boundaries stay on the original anchor.
      const anchor = plan.billing_interval === sub.interval ? r.billing_anchor : sub.currentPeriodEnd;
      const now = (await queryOne<{ now: Date }>("SELECT now() AS now", [], c))!.now;
      // Periods that already ended while renewals did not run are skipped (no credits for them): land on the period
      // that contains now.
      const end = await nextBoundary(c, anchor, plan.billing_interval, now);
      let start = sub.currentPeriodEnd;
      if (end.getTime() > sub.currentPeriodEnd.getTime()) {
        const prev = await queryOne<{ t: Date | null }>(
          `SELECT max(t) AS t FROM (SELECT $1::timestamptz + make_interval(months => g * $2) AS t FROM generate_series(0, 2400) g) x WHERE t < $3`,
          [anchor, plan.billing_interval === "year" ? 12 : 1, end], c);
        if (prev?.t && prev.t.getTime() > start.getTime()) start = prev.t;
      }
      await query(`UPDATE subscriptions SET status='active', plan_id=$2, pending_plan_id=NULL, billing_interval=$3, price_sar=$4, credits_per_cycle=$5,
                     current_period_start=$6, current_period_end=$7, billing_anchor=$8, updated_at=now() WHERE id=$1`,
        [id, plan.id, plan.billing_interval, plan.price_sar, plan.credits_per_cycle, start, end, anchor], c);
      await startCycle(c, { subscriptionId: id, accountId: sub.accountId, kind: "paid", planId: plan.id, start, end, priceSar: Number(plan.price_sar),
        credits: Number(plan.credits_per_cycle), actorLabel: "system" });
      await platformAudit({ actorLabel: "system", action: sub.status === "trialing" ? "billing.subscription.trial_converted" : "billing.subscription.renewed",
        targetType: customer!.kind, targetId: customer!.customer_id, customerRef: customer!.customer_id,
        metadata: { subscriptionId: id, plan: plan.key, from: sub.planKey, periodStart: start, periodEnd: end } }, c);
      return "renewed" as const;
    });
    if (outcome === "renewed") renewed++;
    else if (outcome === "cancelled") cancelled++;
  }
  return { renewed, cancelled };
}
