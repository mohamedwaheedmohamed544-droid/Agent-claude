/**
 * Commercial billing settings (Commercial Billing Engine V1.0 §1, §7, §10).
 *
 * Settings are versioned and append-only: a change writes a new version (with the reason, audited), and the latest
 * version is the one in force. Nothing is hard-coded in the application; the initial values come from migration 039.
 */
import { query, queryOne, transaction, type Queryable } from "../db";
import { badRequest } from "../errors";
import { platformAudit } from "../platform/audit";

export const WALLET_TYPES = ["subscription", "purchased", "promotional", "enterprise"] as const;
export type WalletType = (typeof WALLET_TYPES)[number];

export interface BillingSettings {
  version: number;
  creditValueSar: number;
  targetMargin: number;
  minExecutionCredits: number;
  validityDays: { purchased: number | null; promotional: number | null; enterprise: number | null };
  consumptionOrder: WalletType[];
  reason: string | null;
  createdBy: string;
  createdAt: Date;
}

interface Row {
  version: number; credit_value_sar: string; target_margin: string; min_execution_credits: number;
  purchased_validity_days: number | null; promotional_validity_days: number | null; enterprise_validity_days: number | null;
  consumption_order: WalletType[]; reason: string | null; created_by: string; created_at: Date;
}

const toSettings = (r: Row): BillingSettings => ({
  version: r.version, creditValueSar: Number(r.credit_value_sar), targetMargin: Number(r.target_margin), minExecutionCredits: r.min_execution_credits,
  validityDays: { purchased: r.purchased_validity_days, promotional: r.promotional_validity_days, enterprise: r.enterprise_validity_days },
  consumptionOrder: r.consumption_order, reason: r.reason, createdBy: r.created_by, createdAt: r.created_at,
});

/** Called after the settings change (the pricing engine registers to drop its cached copy). */
export const settingsChangeListeners: Array<() => void> = [];

export async function getBillingSettings(client?: Queryable): Promise<BillingSettings> {
  const r = await queryOne<Row>("SELECT * FROM billing_settings ORDER BY version DESC LIMIT 1", [], client);
  if (!r) throw new Error("billing_settings has no version (migration 039 not applied)");
  return toSettings(r);
}

export async function listBillingSettingsHistory(limit = 20): Promise<BillingSettings[]> {
  return (await query<Row>("SELECT * FROM billing_settings ORDER BY version DESC LIMIT $1", [Math.min(Math.max(limit, 1), 100)])).map(toSettings);
}

/** Maximum direct cost one credit may carry at the target margin (SAR 0.01 × 0.35 = SAR 0.0035). */
export function costBudgetPerCredit(s: Pick<BillingSettings, "creditValueSar" | "targetMargin">): number {
  return s.creditValueSar * (1 - s.targetMargin);
}

export interface BillingSettingsInput {
  creditValueSar: number;
  targetMargin: number;
  minExecutionCredits: number;
  validityDays: { purchased: number | null; promotional: number | null; enterprise: number | null };
  consumptionOrder: WalletType[];
}

function validate(i: BillingSettingsInput) {
  if (!(i.creditValueSar > 0) || i.creditValueSar > 1000) throw badRequest("The credit value must be greater than 0.");
  if (!(i.targetMargin >= 0 && i.targetMargin < 1)) throw badRequest("The target margin must be at least 0% and below 100%.");
  if (!Number.isInteger(i.minExecutionCredits) || i.minExecutionCredits < 0) throw badRequest("The minimum execution charge must be a whole number of credits.");
  for (const [k, v] of Object.entries(i.validityDays)) {
    if (v !== null && (!Number.isInteger(v) || v < 1 || v > 3650)) throw badRequest(`Validity for ${k} credits must be 1–3650 days or none.`);
  }
  if (i.consumptionOrder.length !== WALLET_TYPES.length || new Set(i.consumptionOrder).size !== WALLET_TYPES.length ||
    !i.consumptionOrder.every((t) => (WALLET_TYPES as readonly string[]).includes(t))) {
    throw badRequest("The consumption order must list each wallet type exactly once.");
  }
}

/** Writes a new settings version (applies to grants and charges from now on; nothing already granted changes). */
export async function updateBillingSettings(i: BillingSettingsInput & { reason: string; actorLabel: string; ip?: string | null }): Promise<BillingSettings> {
  validate(i);
  return transaction(async (c) => {
    await query("SELECT pg_advisory_xact_lock(hashtext('nexus:billing-settings'))", [], c);
    const before = await getBillingSettings(c);
    const row = await queryOne<Row>(
      `INSERT INTO billing_settings(version, credit_value_sar, target_margin, min_execution_credits, purchased_validity_days,
         promotional_validity_days, enterprise_validity_days, consumption_order, reason, created_by)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10) RETURNING *`,
      [before.version + 1, i.creditValueSar, i.targetMargin, i.minExecutionCredits, i.validityDays.purchased, i.validityDays.promotional,
        i.validityDays.enterprise, i.consumptionOrder, i.reason, i.actorLabel], c);
    const after = toSettings(row!);
    for (const fn of settingsChangeListeners) fn();
    await platformAudit({ actorLabel: i.actorLabel, action: "billing.settings.updated", targetType: "billing_settings", targetId: String(after.version),
      reason: i.reason, ip: i.ip ?? null, metadata: { from: snapshot(before), to: snapshot(after) } }, c);
    return after;
  });
}

const snapshot = (s: BillingSettings) => ({
  version: s.version, creditValueSar: s.creditValueSar, targetMargin: s.targetMargin, minExecutionCredits: s.minExecutionCredits,
  validityDays: s.validityDays, consumptionOrder: s.consumptionOrder,
});
