/**
 * Billing & subscription base: settings, catalogue economics, wallets, the credit ledger (immutability, hash chain,
 * idempotency, concurrency), expiry, and the subscription lifecycle. Real PostgreSQL.
 */
import { beforeEach, describe, expect, it } from "vitest";
import { randomUUID } from "node:crypto";
import { query, queryOne } from "@/lib/db";
import { costBudgetPerCredit, getBillingSettings, updateBillingSettings } from "@/lib/billing/settings";
import { createPackage, createPlan, economics, updatePlan } from "@/lib/billing/catalog";
import {
  balancesOf, chargeForUsage, consumeCredits, deductCredits, ensureBillingAccount, expireDueLots, grantCredits, listLedger, verifyLedger, type CustomerRef,
} from "@/lib/billing/wallets";
import { cancelSubscription, changePlan, liveSubscription, processRenewals, resumeSubscription, setPaymentState, subscribe } from "@/lib/billing/subscriptions";
import { billingOverview } from "@/lib/billing/overview";
import { verifyPlatformAudit } from "@/lib/platform/audit";
import { makeUser } from "./helpers";

const ACTOR = { actorLabel: "admin-panel", reason: "test change" };

async function customer(): Promise<CustomerRef> {
  const u = await makeUser("Billing");
  return { kind: "workspace", id: u.workspaceId };
}

const key = (p: string) => `${p}-${randomUUID().slice(0, 8)}`;

async function plan(over: Partial<Parameters<typeof createPlan>[0]> = {}) {
  return createPlan({ key: key("plan"), name: "Plan", interval: "month", priceSar: 350, creditsPerCycle: 10_000, status: "active", ...ACTOR, ...over });
}

/** Moves a subscription's current period into the past (simulates time passing). */
async function endPeriod(subscriptionId: string, endedAgo = "1 minute") {
  await query(`UPDATE subscriptions SET current_period_start = now() - interval '1 month' - $2::interval, current_period_end = now() - $2::interval,
                 billing_anchor = now() - interval '1 month' - $2::interval WHERE id=$1`, [subscriptionId, endedAgo]);
  await query("UPDATE credit_lots SET expires_at = now() - $2::interval WHERE source_ref=$1", [subscriptionId, endedAgo]);
}

describe("Settings", () => {
  it("starts at the approved V1.0 values and versions every change with an audit entry", async () => {
    const s = await getBillingSettings();
    expect(s.creditValueSar).toBe(0.01);
    expect(s.targetMargin).toBe(0.65);
    expect(costBudgetPerCredit(s)).toBeCloseTo(0.0035, 10);
    const next = await updateBillingSettings({ ...s, minExecutionCredits: 2, ...ACTOR });
    expect(next.version).toBe(s.version + 1);
    expect(next.minExecutionCredits).toBe(2);
    await updateBillingSettings({ ...next, minExecutionCredits: s.minExecutionCredits, ...ACTOR });
    await expect(query("UPDATE billing_settings SET target_margin = 0.1")).rejects.toThrow(/append-only/);
    await expect(updateBillingSettings({ ...s, targetMargin: 1, ...ACTOR })).rejects.toThrow(/margin/);
    await expect(updateBillingSettings({ ...s, consumptionOrder: ["purchased", "purchased", "promotional", "enterprise"], ...ACTOR })).rejects.toThrow(/once/);
    expect((await verifyPlatformAudit()).ok).toBe(true);
  });
});

describe("Catalogue economics", () => {
  it("computes revenue per credit and the implied margin against the target", () => {
    const s = { creditValueSar: 0.01, targetMargin: 0.65 };
    const atPar = economics(100, 10_000, s);
    expect(atPar.revenuePerCreditSar).toBeCloseTo(0.01);
    expect(atPar.impliedMargin).toBeCloseTo(0.65);
    expect(atPar.belowTarget).toBe(false);
    const discounted = economics(80, 10_000, s); // SAR 0.008 per credit → 1 - 0.0035/0.008 = 56.25%
    expect(discounted.impliedMargin).toBeCloseTo(0.5625);
    expect(discounted.belowTarget).toBe(true);
    expect(economics(0, 0, s).revenuePerCreditSar).toBeNull();
  });

  it("refuses to activate a plan or package below the target margin unless accepted", async () => {
    await expect(plan({ priceSar: 50, creditsPerCycle: 10_000 })).rejects.toThrow(/below the 65% target/);
    const accepted = await plan({ priceSar: 50, creditsPerCycle: 10_000, acceptBelowTarget: true });
    expect(accepted.economics.belowTarget).toBe(true);
    const draft = await plan({ priceSar: 50, creditsPerCycle: 10_000, status: "draft" });
    expect(draft.status).toBe("draft");
    await expect(createPackage({ key: key("pkg"), name: "Cheap", credits: 1000, priceSar: 5, status: "active", ...ACTOR })).rejects.toThrow(/target/);
    const ok = await createPackage({ key: key("pkg"), name: "Fair", credits: 1000, priceSar: 10, status: "active", ...ACTOR });
    expect(ok.economics.impliedMargin).toBeCloseTo(0.65);
  });

  it("keeps key and interval fixed once a plan has subscribers", async () => {
    const p = await plan();
    await subscribe({ customer: await customer(), planId: p.id, ...ACTOR });
    await expect(updatePlan(p.id, { interval: "year", ...ACTOR })).rejects.toThrow(/cannot change/);
    const renamed = await updatePlan(p.id, { name: "Renamed", priceSar: 400, ...ACTOR });
    expect(renamed.name).toBe("Renamed");
  });
});

describe("Wallets and ledger", () => {
  let cust: CustomerRef;
  beforeEach(async () => { cust = await customer(); });

  it("grants into separate wallets with their own expiry and spends in the configured order", async () => {
    await grantCredits({ customer: cust, walletType: "purchased", amount: 500, ...ACTOR });
    await grantCredits({ customer: cust, walletType: "promotional", amount: 200, ...ACTOR });
    const accountId = (await ensureBillingAccount(cust));
    let b = await balancesOf(accountId);
    expect(b.byWallet).toMatchObject({ purchased: 500, promotional: 200, subscription: 0 });
    expect(b.total).toBe(700);
    // Default consumption order: subscription → promotional → purchased → enterprise.
    const r = await consumeCredits({ accountId, amount: 300, refType: "test", refId: "1", idempotencyKey: randomUUID() });
    expect(r.parts).toEqual([expect.objectContaining({ walletType: "promotional", credits: 200 }), expect.objectContaining({ walletType: "purchased", credits: 100 })]);
    b = await balancesOf(accountId);
    expect(b.byWallet).toMatchObject({ purchased: 400, promotional: 0 });
    expect(r.balanceAfter).toBe(400);
  });

  it("blocks spending beyond the balance and changes nothing", async () => {
    await grantCredits({ customer: cust, walletType: "promotional", amount: 50, ...ACTOR });
    const accountId = await ensureBillingAccount(cust);
    await expect(consumeCredits({ accountId, amount: 51, refType: "test", refId: "x", idempotencyKey: randomUUID() }))
      .rejects.toMatchObject({ status: 402, code: "insufficient_credits" });
    expect((await balancesOf(accountId)).total).toBe(50);
  });

  it("never double-spends under concurrency", async () => {
    await grantCredits({ customer: cust, walletType: "purchased", amount: 100, ...ACTOR });
    const accountId = await ensureBillingAccount(cust);
    const attempts = Array.from({ length: 12 }, (_, i) =>
      consumeCredits({ accountId, amount: 10, refType: "test", refId: String(i), idempotencyKey: randomUUID() }).then(() => true, (e) => {
        if ((e as { code?: string }).code !== "insufficient_credits") throw e;
        return false;
      }));
    const results = await Promise.all(attempts);
    expect(results.filter(Boolean)).toHaveLength(10);
    expect((await balancesOf(accountId)).total).toBe(0);
    expect((await verifyLedger(accountId)).ok).toBe(true);
  });

  it("is idempotent: the same key spends once, even concurrently", async () => {
    await grantCredits({ customer: cust, walletType: "purchased", amount: 100, ...ACTOR });
    const accountId = await ensureBillingAccount(cust);
    const k = randomUUID();
    const [a, b] = await Promise.all([
      consumeCredits({ accountId, amount: 30, refType: "test", refId: "same", idempotencyKey: k }),
      consumeCredits({ accountId, amount: 30, refType: "test", refId: "same", idempotencyKey: k }),
    ]);
    expect(a.operationId).toBe(b.operationId);
    expect([a.duplicate, b.duplicate].sort()).toEqual([false, true]);
    expect((await balancesOf(accountId)).total).toBe(70);
  });

  it("keeps the ledger append-only and detects tampering", async () => {
    await grantCredits({ customer: cust, walletType: "enterprise", amount: 10, ...ACTOR });
    const accountId = await ensureBillingAccount(cust);
    await expect(query("UPDATE credit_ledger_entries SET amount = 1000 WHERE account_id=$1", [accountId])).rejects.toThrow(/append-only/);
    await expect(query("DELETE FROM credit_ledger_entries WHERE account_id=$1", [accountId])).rejects.toThrow(/append-only/);
    expect((await verifyLedger(accountId)).ok).toBe(true);
    // A lot changed outside the ledger is reported.
    await query("UPDATE credit_lots SET remaining = remaining - 1 WHERE account_id=$1", [accountId]);
    expect((await verifyLedger(accountId)).problem).toMatch(/does not match its ledger/);
  });

  it("records manual grants, package top-ups and deductions with a reason in the audit log", async () => {
    const pkg = await createPackage({ key: key("pkg"), name: "1k", credits: 1000, priceSar: 10, status: "active", validityDays: 30, ...ACTOR });
    const t = await grantCredits({ customer: cust, packageId: pkg.id, reference: "bank transfer 123", ...ACTOR });
    expect(t).toMatchObject({ credits: 1000, walletType: "purchased" });
    expect(t.expiresAt!.getTime()).toBeGreaterThan(Date.now() + 29 * 86_400_000);
    await deductCredits({ customer: cust, amount: 100, reason: "correction", actorLabel: "admin-panel" });
    await expect(deductCredits({ customer: cust, amount: 10_000, reason: "too much", actorLabel: "admin-panel" })).rejects.toMatchObject({ code: "insufficient_credits" });
    await expect(grantCredits({ customer: cust, walletType: "subscription", amount: 5, ...ACTOR })).rejects.toThrow(/wallet/);
    await expect(grantCredits({ customer: cust, walletType: "purchased", amount: 1.5, ...ACTOR })).rejects.toThrow(/whole/);
    const actions = (await query<{ action: string; reason: string }>("SELECT action, reason FROM platform_audit_log WHERE customer_ref=$1 ORDER BY id", [cust.id])).map((r) => r.action);
    expect(actions).toEqual(["billing.topup.recorded", "billing.credits.deducted"]);
    const ledger = await listLedger(await ensureBillingAccount(cust));
    expect(ledger.map((e) => e.entryType)).toEqual(["adjust_debit", "grant"]);
  });

  it("never spends expired credits, and the expiry job writes them off with history", async () => {
    await grantCredits({ customer: cust, walletType: "promotional", amount: 40, ...ACTOR });
    await grantCredits({ customer: cust, walletType: "purchased", amount: 60, expiresAt: null, ...ACTOR });
    const accountId = await ensureBillingAccount(cust);
    await query("UPDATE credit_lots SET expires_at = now() - interval '1 second' WHERE account_id=$1 AND wallet_type='promotional'", [accountId]);
    expect((await balancesOf(accountId)).total).toBe(60); // already excluded before the job runs
    await expect(consumeCredits({ accountId, amount: 61, refType: "t", refId: "t", idempotencyKey: randomUUID() })).rejects.toMatchObject({ code: "insufficient_credits" });
    await expireDueLots();
    const ledger = await listLedger(accountId);
    expect(ledger[0]).toMatchObject({ entryType: "expire", amount: -40, walletType: "promotional" });
    expect((await verifyLedger(accountId)).ok).toBe(true);
    await expireDueLots(); // idempotent
    expect((await listLedger(accountId)).filter((e) => e.entryType === "expire")).toHaveLength(1);
  });
});

describe("chargeForUsage (shared post-call charge used by embed/webSearch/consolidate/meeting turns)", () => {
  let cust: CustomerRef;
  beforeEach(async () => { cust = await customer(); });

  it("rounds the exact SAR price to credits once and debits the wallet", async () => {
    await grantCredits({ customer: cust, walletType: "purchased", amount: 1000, ...ACTOR });
    const accountId = await ensureBillingAccount(cust);
    const settings = await getBillingSettings();
    const priceSar = settings.creditValueSar * 7.4; // not a whole number of credits
    await chargeForUsage({
      customer: cust, priceSar, refType: "embedding", refId: "doc-1", idempotencyKey: `embedding:${randomUUID()}`,
      usage: { workspaceId: cust.id },
    });
    const b = await balancesOf(accountId);
    expect(1000 - b.total).toBe(Math.ceil(priceSar / settings.creditValueSar - 1e-9)); // creditsFor's own rounding
  });

  it("is idempotent per idempotencyKey: a repeat with the same key charges nothing more", async () => {
    await grantCredits({ customer: cust, walletType: "purchased", amount: 1000, ...ACTOR });
    const accountId = await ensureBillingAccount(cust);
    const key = `web_search:${randomUUID()}`;
    await chargeForUsage({ customer: cust, priceSar: 5, refType: "web_search", refId: "req-1", idempotencyKey: key, usage: { workspaceId: cust.id } });
    const after1 = (await balancesOf(accountId)).total;
    await chargeForUsage({ customer: cust, priceSar: 5, refType: "web_search", refId: "req-1", idempotencyKey: key, usage: { workspaceId: cust.id } });
    expect((await balancesOf(accountId)).total).toBe(after1); // same key: unchanged on the retry
  });

  it("does nothing for a free or unpriced call (priceSar 0) — never charges, never throws", async () => {
    await grantCredits({ customer: cust, walletType: "purchased", amount: 1000, ...ACTOR });
    const accountId = await ensureBillingAccount(cust);
    await chargeForUsage({ customer: cust, priceSar: 0, refType: "web_search", refId: "req-free", idempotencyKey: randomUUID(), usage: { workspaceId: cust.id } });
    expect((await balancesOf(accountId)).total).toBe(1000);
  });

  it("clamps to the available balance and audits the shortfall, rather than throwing, on a zero-balance workspace", async () => {
    const accountId = await ensureBillingAccount(cust); // never funded
    await chargeForUsage({ customer: cust, priceSar: 50, refType: "task_consolidation", refId: "task-1", idempotencyKey: randomUUID(), usage: { workspaceId: cust.id } });
    expect((await balancesOf(accountId)).total).toBe(0); // never negative; no throw reached the caller
    const audited = await query("SELECT 1 FROM platform_audit_log WHERE action='billing.charge.shortfall' AND customer_ref=$1", [cust.id]);
    expect(audited.length).toBeGreaterThan(0);
  });
});

describe("Subscriptions", () => {
  it("subscribes, grants the cycle's credits expiring at the period end, and allows one live subscription", async () => {
    const cust = await customer();
    const p = await plan({ creditsPerCycle: 5000 });
    const sub = await subscribe({ customer: cust, planId: p.id, ...ACTOR });
    expect(sub).toMatchObject({ status: "active", creditsPerCycle: 5000, priceSar: 350 });
    const b = await balancesOf(sub.accountId);
    expect(b.byWallet.subscription).toBe(5000);
    expect(b.nextExpiry!.at.getTime()).toBe(sub.currentPeriodEnd.getTime());
    await expect(subscribe({ customer: cust, planId: p.id, ...ACTOR })).rejects.toThrow(/already has a subscription/);
    await expect(subscribe({ customer: await customer(), planId: (await plan({ status: "draft" })).id, ...ACTOR })).rejects.toThrow(/active plans/);
  });

  it("runs a trial with its own credits, then converts to a paid cycle", async () => {
    const cust = await customer();
    const p = await plan({ trialDays: 14, trialCredits: 300, creditsPerCycle: 8000 });
    const sub = await subscribe({ customer: cust, planId: p.id, withTrial: true, ...ACTOR });
    expect(sub.status).toBe("trialing");
    expect((await balancesOf(sub.accountId)).byWallet.subscription).toBe(300);
    await query("UPDATE subscriptions SET current_period_start = now() - interval '14 days', current_period_end = now() - interval '1 second', trial_ends_at = now() - interval '1 second', billing_anchor = now() - interval '1 second' WHERE id=$1", [sub.id]);
    await query("UPDATE credit_lots SET expires_at = now() - interval '1 second' WHERE source_ref=$1", [sub.id]);
    expect(await processRenewals()).toMatchObject({ renewed: 1 });
    const after = (await liveSubscription(sub.accountId))!;
    expect(after.status).toBe("active");
    expect((await balancesOf(sub.accountId)).byWallet.subscription).toBe(8000);
  });

  it("expires unused credits at the cycle boundary and grants the next cycle on renewal", async () => {
    const cust = await customer();
    const p = await plan({ creditsPerCycle: 1000 });
    const sub = await subscribe({ customer: cust, planId: p.id, ...ACTOR });
    await consumeCredits({ accountId: sub.accountId, amount: 400, refType: "t", refId: "t", idempotencyKey: randomUUID() });
    await endPeriod(sub.id);
    expect((await balancesOf(sub.accountId)).total).toBe(0); // the 600 unused are no longer spendable
    await processRenewals();
    await expireDueLots();
    const b = await balancesOf(sub.accountId);
    expect(b.byWallet.subscription).toBe(1000); // no rollover
    const ledger = await listLedger(sub.accountId);
    expect(ledger.find((e) => e.entryType === "expire")).toMatchObject({ amount: -600 });
    const renewed = (await liveSubscription(sub.accountId))!;
    expect(renewed.currentPeriodEnd.getTime()).toBeGreaterThan(Date.now());
    expect((await verifyLedger(sub.accountId)).ok).toBe(true);
    expect(await processRenewals()).toMatchObject({ renewed: 0 }); // nothing due twice
  });

  it("skips missed periods without granting credits for them", async () => {
    const cust = await customer();
    const p = await plan({ creditsPerCycle: 100 });
    const sub = await subscribe({ customer: cust, planId: p.id, ...ACTOR });
    await endPeriod(sub.id, "75 days");
    await processRenewals();
    const cycles = await query<{ kind: string }>("SELECT kind FROM subscription_cycles WHERE subscription_id=$1", [sub.id]);
    expect(cycles).toHaveLength(2);
    const s = (await liveSubscription(sub.accountId))!;
    expect(s.currentPeriodStart.getTime()).toBeLessThanOrEqual(Date.now());
    expect(s.currentPeriodEnd.getTime()).toBeGreaterThan(Date.now());
  });

  it("upgrades now with extra credits and a prorated price; downgrades at renewal", async () => {
    const cust = await customer();
    const small = await plan({ priceSar: 100, creditsPerCycle: 1000 });
    const big = await plan({ priceSar: 300, creditsPerCycle: 4000 });
    const sub = await subscribe({ customer: cust, planId: small.id, ...ACTOR });
    const up = await changePlan({ customer: cust, planId: big.id, ...ACTOR });
    expect(up.applied).toBe("now");
    expect(up.extraCredits).toBe(3000);
    expect(up.proratedSar).toBeGreaterThan(190);
    expect(up.proratedSar).toBeLessThanOrEqual(200);
    expect((await balancesOf(sub.accountId)).byWallet.subscription).toBe(4000);
    const down = await changePlan({ customer: cust, planId: small.id, ...ACTOR });
    expect(down.applied).toBe("at_renewal");
    expect(down.subscription.pendingPlan?.id).toBe(small.id);
    await endPeriod(sub.id);
    await processRenewals();
    const renewed = (await liveSubscription(sub.accountId))!;
    expect(renewed).toMatchObject({ planId: small.id, creditsPerCycle: 1000, pendingPlan: null });
  });

  it("cancels at period end (resumable) or immediately (writing off subscription credits only)", async () => {
    const cust = await customer();
    const p = await plan({ creditsPerCycle: 900 });
    const sub = await subscribe({ customer: cust, planId: p.id, ...ACTOR });
    await grantCredits({ customer: cust, walletType: "purchased", amount: 50, ...ACTOR });
    await cancelSubscription({ customer: cust, atPeriodEnd: true, ...ACTOR });
    expect((await liveSubscription(sub.accountId))!.cancelAtPeriodEnd).toBe(true);
    await resumeSubscription({ customer: cust, ...ACTOR });
    const r = await cancelSubscription({ customer: cust, atPeriodEnd: false, ...ACTOR });
    expect(r.creditsWrittenOff).toBe(900);
    expect(r.subscription).toBeNull();
    const b = await balancesOf(sub.accountId);
    expect(b).toMatchObject({ total: 50, byWallet: expect.objectContaining({ purchased: 50, subscription: 0 }) });
    // A cancelled-at-period-end subscription ends at renewal time instead of renewing.
    const cust2 = await customer();
    const s2 = await subscribe({ customer: cust2, planId: p.id, ...ACTOR });
    await cancelSubscription({ customer: cust2, atPeriodEnd: true, ...ACTOR });
    await endPeriod(s2.id);
    expect(await processRenewals()).toMatchObject({ cancelled: 1 });
    expect(await liveSubscription(s2.accountId)).toBeNull();
  });

  it("does not renew while past due, and starts a fresh cycle when payment is restored", async () => {
    const cust = await customer();
    const p = await plan({ creditsPerCycle: 700 });
    const sub = await subscribe({ customer: cust, planId: p.id, ...ACTOR });
    await setPaymentState({ customer: cust, status: "past_due", ...ACTOR });
    await endPeriod(sub.id);
    expect(await processRenewals()).toMatchObject({ renewed: 0 });
    expect((await balancesOf(sub.accountId)).total).toBe(0);
    const back = await setPaymentState({ customer: cust, status: "active", ...ACTOR });
    expect(back.status).toBe("active");
    expect(back.currentPeriodEnd.getTime()).toBeGreaterThan(Date.now());
    expect((await balancesOf(sub.accountId)).byWallet.subscription).toBe(700);
  });

  it("keeps month-end billing dates from drifting", async () => {
    const cust = await customer();
    const p = await plan({ creditsPerCycle: 10 });
    const sub = await subscribe({ customer: cust, planId: p.id, ...ACTOR });
    // Anchored on Jan 31: the boundary after Feb 28 is Mar 31, not Mar 28.
    await query(`UPDATE subscriptions SET billing_anchor='2025-01-31T10:00:00Z', current_period_start='2025-01-31T10:00:00Z', current_period_end='2025-02-28T10:00:00Z' WHERE id=$1`, [sub.id]);
    await processRenewals();
    const s = (await liveSubscription(sub.accountId))!;
    const end = s.currentPeriodEnd;
    expect(end.getTime()).toBeGreaterThan(Date.now());
    // The new boundary is anchor + n months (a chained "+1 month from the previous end" would have drifted to the 28th).
    const check = await queryOne<{ ok: boolean }>(
      `SELECT EXISTS (SELECT 1 FROM generate_series(1, 2400) g WHERE '2025-01-31T10:00:00Z'::timestamptz + make_interval(months => g) = $1) AS ok`, [end]);
    expect(check!.ok).toBe(true);
  });
});

describe("Overview", () => {
  it("reports subscriptions, MRR and outstanding credits from real records", async () => {
    const before = await billingOverview();
    const cust = await customer();
    const yearly = await plan({ interval: "year", priceSar: 1200, creditsPerCycle: 120_000 });
    await subscribe({ customer: cust, planId: yearly.id, ...ACTOR });
    const after = await billingOverview();
    expect(after.subscriptions.active).toBe(before.subscriptions.active + 1);
    expect(after.mrrSar - before.mrrSar).toBeCloseTo(100);
    expect(after.outstandingCredits.subscription - before.outstandingCredits.subscription).toBe(120_000);
    expect(after.last30d.granted - before.last30d.granted).toBe(120_000);
  });
});
