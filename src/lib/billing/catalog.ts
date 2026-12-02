/**
 * Billing catalogue: subscription plans and top-up packages (Commercial Billing Engine V1.0 §8, §10).
 *
 * Prices are set independently of the credit denomination. Every plan and package carries its economics: the
 * effective revenue per credit (price ÷ credits) and the margin that results if every credit is consumed at the
 * maximum direct cost the target margin allows. A plan or package whose implied margin is below the target is flagged
 * (and cannot be activated unless the change explicitly accepts it).
 * Every change is recorded in the platform audit log with its reason.
 */
import { query, queryOne, transaction } from "../db";
import { badRequest, conflict, notFound } from "../errors";
import { platformAudit } from "../platform/audit";
import { costBudgetPerCredit, getBillingSettings, type BillingSettings } from "./settings";

export type CatalogStatus = "draft" | "active" | "archived";
export type BillingInterval = "month" | "year";

export interface Economics {
  /** SAR received per credit if all credits are sold at this price (null when the item grants no credits). */
  revenuePerCreditSar: number | null;
  /** Gross margin if every credit is consumed at the maximum direct cost per credit (null when not computable). */
  impliedMargin: number | null;
  targetMargin: number;
  belowTarget: boolean;
}

/** Economics of selling `credits` for `priceSar`, against the settings in force. */
export function economics(priceSar: number, credits: number, s: Pick<BillingSettings, "creditValueSar" | "targetMargin">): Economics {
  if (credits <= 0) return { revenuePerCreditSar: null, impliedMargin: null, targetMargin: s.targetMargin, belowTarget: false };
  const revenuePerCreditSar = priceSar / credits;
  const impliedMargin = revenuePerCreditSar > 0 ? 1 - costBudgetPerCredit(s) / revenuePerCreditSar : null;
  // Rounded to avoid flagging pure floating-point noise.
  const belowTarget = impliedMargin === null || Math.round(impliedMargin * 1e6) < Math.round(s.targetMargin * 1e6);
  return { revenuePerCreditSar, impliedMargin, targetMargin: s.targetMargin, belowTarget };
}

// ───────────────────────── Plans ─────────────────────────

export interface Plan {
  id: string; key: string; name: string; nameAr: string; description: string; interval: BillingInterval; priceSar: number;
  creditsPerCycle: number; trialDays: number; trialCredits: number; status: CatalogStatus; sort: number;
  subscribers: number; economics: Economics; createdAt: Date; updatedAt: Date;
}

interface PlanRow {
  id: string; key: string; name: string; name_ar: string; description: string; billing_interval: BillingInterval; price_sar: string;
  credits_per_cycle: string; trial_days: number; trial_credits: string; status: CatalogStatus; sort: number; subscribers?: number; created_at: Date; updated_at: Date;
}

const toPlan = (r: PlanRow, s: BillingSettings): Plan => ({
  id: r.id, key: r.key, name: r.name, nameAr: r.name_ar, description: r.description, interval: r.billing_interval, priceSar: Number(r.price_sar),
  creditsPerCycle: Number(r.credits_per_cycle), trialDays: r.trial_days, trialCredits: Number(r.trial_credits), status: r.status, sort: r.sort,
  subscribers: r.subscribers ?? 0, economics: economics(Number(r.price_sar), Number(r.credits_per_cycle), s), createdAt: r.created_at, updatedAt: r.updated_at,
});

export interface PlanInput {
  key: string; name: string; nameAr?: string; description?: string; interval: BillingInterval; priceSar: number; creditsPerCycle: number;
  trialDays?: number; trialCredits?: number; status?: CatalogStatus; sort?: number;
}

export async function listPlans(opts: { status?: CatalogStatus } = {}): Promise<Plan[]> {
  const s = await getBillingSettings();
  const rows = await query<PlanRow>(
    `SELECT p.*, (SELECT count(*)::int FROM subscriptions x WHERE x.plan_id = p.id AND x.status <> 'cancelled') AS subscribers
       FROM billing_plans p WHERE ($1::text IS NULL OR p.status = $1) ORDER BY p.status = 'archived', p.sort, p.price_sar, p.name`, [opts.status ?? null]);
  return rows.map((r) => toPlan(r, s));
}

export async function getPlan(id: string): Promise<Plan> {
  const s = await getBillingSettings();
  const r = await queryOne<PlanRow>("SELECT * FROM billing_plans WHERE id=$1", [id]);
  if (!r) throw notFound("Plan not found");
  return toPlan(r, s);
}

function checkPlan(p: PlanInput) {
  if (!/^[a-z0-9][a-z0-9_-]{1,40}$/.test(p.key)) throw badRequest("The key must be 2–41 lowercase letters, digits, - or _.");
  if (!p.name.trim()) throw badRequest("A name is required.");
  if (!(p.priceSar >= 0) || Math.round(p.priceSar * 100) !== p.priceSar * 100) throw badRequest("The price must be a SAR amount with at most 2 decimals.");
  if (!Number.isSafeInteger(p.creditsPerCycle) || p.creditsPerCycle < 0) throw badRequest("Credits per cycle must be a whole number.");
  if (p.trialDays !== undefined && (!Number.isInteger(p.trialDays) || p.trialDays < 0 || p.trialDays > 365)) throw badRequest("Trial days must be 0–365.");
  if (p.trialCredits !== undefined && (!Number.isSafeInteger(p.trialCredits) || p.trialCredits < 0)) throw badRequest("Trial credits must be a whole number.");
}

function assertEconomicsAccepted(e: Economics, status: CatalogStatus | undefined, accept: boolean | undefined) {
  if (status === "active" && e.belowTarget && e.revenuePerCreditSar !== null && !accept) {
    throw badRequest(`At this price the implied margin is ${e.impliedMargin === null ? "negative" : `${(e.impliedMargin * 100).toFixed(1)}%`}, below the ${(e.targetMargin * 100).toFixed(0)}% target. Confirm to activate it anyway.`,
      { code: "below_target_margin", economics: e });
  }
}

export async function createPlan(p: PlanInput & { reason: string; actorLabel: string; ip?: string | null; acceptBelowTarget?: boolean }): Promise<Plan> {
  checkPlan(p);
  const s = await getBillingSettings();
  assertEconomicsAccepted(economics(p.priceSar, p.creditsPerCycle, s), p.status, p.acceptBelowTarget);
  return transaction(async (c) => {
    if (await queryOne("SELECT 1 FROM billing_plans WHERE key=$1", [p.key], c)) throw conflict("A plan with this key already exists.");
    const r = await queryOne<PlanRow>(
      `INSERT INTO billing_plans(key, name, name_ar, description, billing_interval, price_sar, credits_per_cycle, trial_days, trial_credits, status, sort)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11) RETURNING *`,
      [p.key, p.name.trim(), p.nameAr?.trim() ?? "", p.description?.trim() ?? "", p.interval, p.priceSar, p.creditsPerCycle, p.trialDays ?? 0,
        p.trialCredits ?? 0, p.status ?? "draft", p.sort ?? 0], c);
    const plan = toPlan(r!, s);
    await platformAudit({ actorLabel: p.actorLabel, action: "billing.plan.created", targetType: "billing_plan", targetId: plan.id, reason: p.reason, ip: p.ip ?? null,
      metadata: { key: plan.key, interval: plan.interval, priceSar: plan.priceSar, creditsPerCycle: plan.creditsPerCycle, status: plan.status, economics: plan.economics } }, c);
    return plan;
  });
}

/**
 * Updates a plan. Running subscriptions keep the terms they started the cycle with; a changed price or allocation applies
 * from their next renewal. The key and billing interval of a plan with subscribers cannot change.
 */
export async function updatePlan(id: string, p: Partial<PlanInput> & { reason: string; actorLabel: string; ip?: string | null; acceptBelowTarget?: boolean }): Promise<Plan> {
  const s = await getBillingSettings();
  return transaction(async (c) => {
    const before = await queryOne<PlanRow>("SELECT * FROM billing_plans WHERE id=$1 FOR UPDATE", [id], c);
    if (!before) throw notFound("Plan not found");
    const cur = toPlan(before, s);
    const next: PlanInput = {
      key: p.key ?? cur.key, name: p.name ?? cur.name, nameAr: p.nameAr ?? cur.nameAr, description: p.description ?? cur.description,
      interval: p.interval ?? cur.interval, priceSar: p.priceSar ?? cur.priceSar, creditsPerCycle: p.creditsPerCycle ?? cur.creditsPerCycle,
      trialDays: p.trialDays ?? cur.trialDays, trialCredits: p.trialCredits ?? cur.trialCredits, status: p.status ?? cur.status, sort: p.sort ?? cur.sort,
    };
    checkPlan(next);
    const used = await queryOne("SELECT 1 FROM subscriptions WHERE plan_id=$1 OR pending_plan_id=$1 LIMIT 1", [id], c);
    if (used && (next.key !== cur.key || next.interval !== cur.interval)) throw conflict("The key and billing interval of a plan that has subscriptions cannot change. Create a new plan instead.");
    if (next.key !== cur.key && await queryOne("SELECT 1 FROM billing_plans WHERE key=$1 AND id<>$2", [next.key, id], c)) throw conflict("A plan with this key already exists.");
    assertEconomicsAccepted(economics(next.priceSar, next.creditsPerCycle, s), next.status, p.acceptBelowTarget);
    const r = await queryOne<PlanRow>(
      `UPDATE billing_plans SET key=$2, name=$3, name_ar=$4, description=$5, billing_interval=$6, price_sar=$7, credits_per_cycle=$8, trial_days=$9,
         trial_credits=$10, status=$11, sort=$12, updated_at=now() WHERE id=$1 RETURNING *`,
      [id, next.key, next.name.trim(), next.nameAr ?? "", next.description ?? "", next.interval, next.priceSar, next.creditsPerCycle, next.trialDays,
        next.trialCredits, next.status, next.sort], c);
    const after = toPlan(r!, s);
    await platformAudit({ actorLabel: p.actorLabel, action: "billing.plan.updated", targetType: "billing_plan", targetId: id, reason: p.reason, ip: p.ip ?? null,
      metadata: { from: planSnapshot(cur), to: planSnapshot(after) } }, c);
    return after;
  });
}

const planSnapshot = (p: Plan) => ({ key: p.key, name: p.name, interval: p.interval, priceSar: p.priceSar, creditsPerCycle: p.creditsPerCycle,
  trialDays: p.trialDays, trialCredits: p.trialCredits, status: p.status });

// ───────────────────────── Top-up packages ─────────────────────────

export interface TopupPackage {
  id: string; key: string; name: string; nameAr: string; credits: number; priceSar: number; validityDays: number | null;
  status: CatalogStatus; sort: number; economics: Economics; createdAt: Date; updatedAt: Date;
}

interface PackageRow { id: string; key: string; name: string; name_ar: string; credits: string; price_sar: string; validity_days: number | null; status: CatalogStatus; sort: number; created_at: Date; updated_at: Date }

const toPackage = (r: PackageRow, s: BillingSettings): TopupPackage => ({
  id: r.id, key: r.key, name: r.name, nameAr: r.name_ar, credits: Number(r.credits), priceSar: Number(r.price_sar), validityDays: r.validity_days,
  status: r.status, sort: r.sort, economics: economics(Number(r.price_sar), Number(r.credits), s), createdAt: r.created_at, updatedAt: r.updated_at,
});

export interface PackageInput { key: string; name: string; nameAr?: string; credits: number; priceSar: number; validityDays?: number | null; status?: CatalogStatus; sort?: number }

function checkPackage(p: PackageInput) {
  if (!/^[a-z0-9][a-z0-9_-]{1,40}$/.test(p.key)) throw badRequest("The key must be 2–41 lowercase letters, digits, - or _.");
  if (!p.name.trim()) throw badRequest("A name is required.");
  if (!Number.isSafeInteger(p.credits) || p.credits <= 0) throw badRequest("Credits must be a positive whole number.");
  if (!(p.priceSar >= 0) || Math.round(p.priceSar * 100) !== p.priceSar * 100) throw badRequest("The price must be a SAR amount with at most 2 decimals.");
  if (p.validityDays !== undefined && p.validityDays !== null && (!Number.isInteger(p.validityDays) || p.validityDays < 1 || p.validityDays > 3650)) {
    throw badRequest("Validity must be 1–3650 days, or empty to use the default.");
  }
}

export async function listPackages(opts: { status?: CatalogStatus } = {}): Promise<TopupPackage[]> {
  const s = await getBillingSettings();
  const rows = await query<PackageRow>("SELECT * FROM topup_packages WHERE ($1::text IS NULL OR status=$1) ORDER BY status = 'archived', sort, credits", [opts.status ?? null]);
  return rows.map((r) => toPackage(r, s));
}

export async function createPackage(p: PackageInput & { reason: string; actorLabel: string; ip?: string | null; acceptBelowTarget?: boolean }): Promise<TopupPackage> {
  checkPackage(p);
  const s = await getBillingSettings();
  assertEconomicsAccepted(economics(p.priceSar, p.credits, s), p.status, p.acceptBelowTarget);
  return transaction(async (c) => {
    if (await queryOne("SELECT 1 FROM topup_packages WHERE key=$1", [p.key], c)) throw conflict("A package with this key already exists.");
    const r = await queryOne<PackageRow>(
      `INSERT INTO topup_packages(key, name, name_ar, credits, price_sar, validity_days, status, sort) VALUES ($1,$2,$3,$4,$5,$6,$7,$8) RETURNING *`,
      [p.key, p.name.trim(), p.nameAr?.trim() ?? "", p.credits, p.priceSar, p.validityDays ?? null, p.status ?? "draft", p.sort ?? 0], c);
    const pkg = toPackage(r!, s);
    await platformAudit({ actorLabel: p.actorLabel, action: "billing.package.created", targetType: "topup_package", targetId: pkg.id, reason: p.reason, ip: p.ip ?? null,
      metadata: { key: pkg.key, credits: pkg.credits, priceSar: pkg.priceSar, validityDays: pkg.validityDays, status: pkg.status, economics: pkg.economics } }, c);
    return pkg;
  });
}

export async function updatePackage(id: string, p: Partial<PackageInput> & { reason: string; actorLabel: string; ip?: string | null; acceptBelowTarget?: boolean }): Promise<TopupPackage> {
  const s = await getBillingSettings();
  return transaction(async (c) => {
    const before = await queryOne<PackageRow>("SELECT * FROM topup_packages WHERE id=$1 FOR UPDATE", [id], c);
    if (!before) throw notFound("Top-up package not found");
    const cur = toPackage(before, s);
    const next: PackageInput = {
      key: p.key ?? cur.key, name: p.name ?? cur.name, nameAr: p.nameAr ?? cur.nameAr, credits: p.credits ?? cur.credits, priceSar: p.priceSar ?? cur.priceSar,
      validityDays: p.validityDays !== undefined ? p.validityDays : cur.validityDays, status: p.status ?? cur.status, sort: p.sort ?? cur.sort,
    };
    checkPackage(next);
    if (next.key !== cur.key && await queryOne("SELECT 1 FROM topup_packages WHERE key=$1 AND id<>$2", [next.key, id], c)) throw conflict("A package with this key already exists.");
    assertEconomicsAccepted(economics(next.priceSar, next.credits, s), next.status, p.acceptBelowTarget);
    const r = await queryOne<PackageRow>(
      `UPDATE topup_packages SET key=$2, name=$3, name_ar=$4, credits=$5, price_sar=$6, validity_days=$7, status=$8, sort=$9, updated_at=now() WHERE id=$1 RETURNING *`,
      [id, next.key, next.name.trim(), next.nameAr ?? "", next.credits, next.priceSar, next.validityDays ?? null, next.status, next.sort], c);
    const after = toPackage(r!, s);
    await platformAudit({ actorLabel: p.actorLabel, action: "billing.package.updated", targetType: "topup_package", targetId: id, reason: p.reason, ip: p.ip ?? null,
      metadata: { from: { key: cur.key, credits: cur.credits, priceSar: cur.priceSar, validityDays: cur.validityDays, status: cur.status },
        to: { key: after.key, credits: after.credits, priceSar: after.priceSar, validityDays: after.validityDays, status: after.status } } }, c);
    return after;
  });
}
