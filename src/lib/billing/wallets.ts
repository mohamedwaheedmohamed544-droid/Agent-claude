/**
 * Billing accounts, credit wallets, lots and the credit ledger (Commercial Billing Engine V1.0 §4, §7, §11).
 *
 * Model
 *   - A billing account belongs to a customer: an organization, or a workspace that belongs to no organization (the
 *     same rule as customer_accounts).
 *   - Each account has up to four wallets (subscription, purchased, promotional, enterprise). Every grant is a lot with
 *     its own remaining balance and expiry, so each wallet type follows its own expiry policy.
 *   - Every balance change appends ledger entries (one per lot touched). The ledger is append-only in the database and
 *     hash-chained per account, so edits that bypass the triggers are detectable (verifyLedger).
 *
 * Safety
 *   - Every balance change runs in one transaction that first locks the account row (FOR UPDATE): changes to one
 *     account are serialized, so concurrent spends can never take the same credit twice or overdraw.
 *   - Expired lots are never spendable, even before the expiry job has written them off (expiry is checked at the
 *     moment of spending, not left to a daily cron).
 *   - Optional idempotency keys: repeating an operation with the same key returns the first result and changes nothing.
 */
import { randomUUID } from "node:crypto";
import { query, queryOne, transaction, type Queryable } from "../db";
import { AppError, badRequest, notFound } from "../errors";
import { canonicalJson, sha256 } from "../security/crypto";
import { platformAudit } from "../platform/audit";
import { getBillingSettings, WALLET_TYPES, type WalletType } from "./settings";
import { creditsFor } from "./pricing";

export const GENESIS_HASH = "0".repeat(64);
export type CustomerKind = "organization" | "workspace";
export interface CustomerRef { kind: CustomerKind; id: string }
export type EntryType = "grant" | "consume" | "adjust_credit" | "adjust_debit" | "expire";
export type LotSource = "subscription" | "trial" | "topup" | "grant";

// ───────────────────────── Accounts ─────────────────────────

/** True when the customer exists: an organization, or a workspace that belongs to no organization. */
export async function customerExists(ref: CustomerRef, client?: Queryable): Promise<boolean> {
  const sql = ref.kind === "organization"
    ? "SELECT 1 FROM organizations WHERE id=$1"
    : "SELECT 1 FROM workspaces WHERE id=$1 AND organization_id IS NULL";
  return Boolean(await queryOne(sql, [ref.id], client));
}

export async function findBillingAccount(ref: CustomerRef, client?: Queryable): Promise<string | null> {
  return (await queryOne<{ id: string }>("SELECT id FROM billing_accounts WHERE kind=$1 AND customer_id=$2", [ref.kind, ref.id], client))?.id ?? null;
}

/** The customer's billing account, created on first use. 404 when the customer does not exist. */
export async function ensureBillingAccount(ref: CustomerRef, client?: Queryable): Promise<string> {
  const existing = await findBillingAccount(ref, client);
  if (existing) return existing;
  if (!(await customerExists(ref, client))) throw notFound("Customer not found");
  await query("INSERT INTO billing_accounts(kind, customer_id) VALUES ($1,$2) ON CONFLICT (kind, customer_id) DO NOTHING", [ref.kind, ref.id], client);
  return (await findBillingAccount(ref, client))!;
}

/** Locks the account for a balance change. Must be the first statement of the change's transaction. */
export async function lockAccount(c: Queryable, accountId: string): Promise<void> {
  const r = await queryOne("SELECT id FROM billing_accounts WHERE id=$1 FOR UPDATE", [accountId], c);
  if (!r) throw notFound("Billing account not found");
}

async function walletId(c: Queryable, accountId: string, type: WalletType): Promise<string> {
  const r = await queryOne<{ id: string }>(
    `INSERT INTO credit_wallets(account_id, type) VALUES ($1,$2)
     ON CONFLICT (account_id, type) DO UPDATE SET type = EXCLUDED.type RETURNING id`, [accountId, type], c);
  return r!.id;
}

// ───────────────────────── Balances ─────────────────────────

const SPENDABLE = "remaining > 0 AND (expires_at IS NULL OR expires_at > now())";

export interface Balances {
  total: number;
  byWallet: Record<WalletType, number>;
  nextExpiry: { at: Date; credits: number } | null;
}

export async function balancesOf(accountId: string, client?: Queryable): Promise<Balances> {
  const rows = await query<{ wallet_type: WalletType; credits: string }>(
    `SELECT wallet_type, sum(remaining)::bigint AS credits FROM credit_lots WHERE account_id=$1 AND ${SPENDABLE} GROUP BY wallet_type`, [accountId], client);
  const byWallet = Object.fromEntries(WALLET_TYPES.map((t) => [t, 0])) as Record<WalletType, number>;
  for (const r of rows) byWallet[r.wallet_type] = Number(r.credits);
  const next = await queryOne<{ at: Date; credits: string }>(
    `SELECT expires_at AS at, sum(remaining)::bigint AS credits FROM credit_lots
      WHERE account_id=$1 AND ${SPENDABLE} AND expires_at IS NOT NULL GROUP BY expires_at ORDER BY expires_at LIMIT 1`, [accountId], client);
  return { total: Object.values(byWallet).reduce((s, n) => s + n, 0), byWallet, nextExpiry: next ? { at: next.at, credits: Number(next.credits) } : null };
}

async function spendableTotal(c: Queryable, accountId: string): Promise<number> {
  const r = await queryOne<{ n: string | null }>(`SELECT sum(remaining)::bigint AS n FROM credit_lots WHERE account_id=$1 AND ${SPENDABLE}`, [accountId], c);
  return Number(r?.n ?? 0);
}

// ───────────────────────── Ledger ─────────────────────────

interface EntryContent {
  accountId: string; walletType: WalletType; lotId: string; entryType: EntryType; amount: number; balanceAfter: number;
  reason: string | null; actorLabel: string; refType: string | null; refId: string | null; operationId: string;
  idempotencyKey: string | null; metadata: Record<string, unknown>; createdAt: Date;
}

function entryHash(prev: string, e: EntryContent): string {
  return sha256(prev + canonicalJson({ ...e, createdAt: e.createdAt.toISOString() }));
}

async function appendEntry(c: Queryable, entry: EntryContent): Promise<void> {
  // Plain JSON (dates as ISO strings) so the hash computed now equals the one recomputed from the stored row.
  const e = { ...entry, metadata: JSON.parse(JSON.stringify(entry.metadata ?? {})) as Record<string, unknown> };
  const prev = (await queryOne<{ hash: string }>("SELECT hash FROM credit_ledger_entries WHERE account_id=$1 ORDER BY id DESC LIMIT 1", [e.accountId], c))?.hash ?? GENESIS_HASH;
  await query(
    `INSERT INTO credit_ledger_entries(account_id, wallet_type, lot_id, entry_type, amount, balance_after, reason, actor_label, ref_type, ref_id,
       operation_id, idempotency_key, metadata, created_at, prev_hash, hash)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16)`,
    [e.accountId, e.walletType, e.lotId, e.entryType, e.amount, e.balanceAfter, e.reason, e.actorLabel, e.refType, e.refId, e.operationId,
      e.idempotencyKey, e.metadata, e.createdAt, prev, entryHash(prev, e)], c);
}

async function priorOperation(c: Queryable, key: string | null | undefined): Promise<string | null> {
  if (!key) return null;
  return (await queryOne<{ operation_id: string }>("SELECT operation_id FROM credit_ledger_entries WHERE idempotency_key=$1 LIMIT 1", [key], c))?.operation_id ?? null;
}

interface OpMeta {
  reason?: string | null; actorLabel: string; refType?: string | null; refId?: string | null;
  idempotencyKey?: string | null; metadata?: Record<string, unknown>;
}

const assertWholeCredits = (n: number) => {
  if (!Number.isSafeInteger(n) || n <= 0) throw badRequest("Credit amounts must be positive whole numbers.");
};

// ───────────────────────── Grant ─────────────────────────

export interface GrantInput extends OpMeta {
  accountId: string; walletType: WalletType; amount: number; expiresAt: Date | null; source: LotSource; sourceRef?: string | null;
  entryType?: "grant" | "adjust_credit";
}

/** Adds a lot and its ledger entry. Caller holds the account lock (lockAccount) in transaction `c`. */
export async function grantInTx(c: Queryable, g: GrantInput): Promise<{ lotId: string; operationId: string; duplicate: boolean }> {
  assertWholeCredits(g.amount);
  if (g.expiresAt && g.expiresAt.getTime() <= Date.now()) throw badRequest("The expiry date must be in the future.");
  const prior = await priorOperation(c, g.idempotencyKey);
  if (prior) {
    const lot = await queryOne<{ lot_id: string }>("SELECT lot_id FROM credit_ledger_entries WHERE operation_id=$1 LIMIT 1", [prior], c);
    return { lotId: lot!.lot_id, operationId: prior, duplicate: true };
  }
  const wallet = await walletId(c, g.accountId, g.walletType);
  const lot = await queryOne<{ id: string }>(
    `INSERT INTO credit_lots(account_id, wallet_id, wallet_type, granted, remaining, expires_at, source, source_ref)
     VALUES ($1,$2,$3,$4,$4,$5,$6,$7) RETURNING id`,
    [g.accountId, wallet, g.walletType, g.amount, g.expiresAt, g.source, g.sourceRef ?? null], c);
  const operationId = randomUUID();
  await appendEntry(c, {
    accountId: g.accountId, walletType: g.walletType, lotId: lot!.id, entryType: g.entryType ?? "grant", amount: g.amount,
    balanceAfter: await spendableTotal(c, g.accountId), reason: g.reason ?? null, actorLabel: g.actorLabel, refType: g.refType ?? null,
    refId: g.refId ?? null, operationId, idempotencyKey: g.idempotencyKey ?? null, metadata: g.metadata ?? {}, createdAt: new Date(),
  });
  return { lotId: lot!.id, operationId, duplicate: false };
}

// ───────────────────────── Debit ─────────────────────────

export interface DebitInput extends OpMeta {
  accountId: string; amount: number; entryType: "consume" | "adjust_debit";
  /** Restrict to these wallet types (default: all, in the configured consumption order). */
  walletTypes?: WalletType[];
}

export interface DebitResult { operationId: string; duplicate: boolean; parts: Array<{ lotId: string; walletType: WalletType; credits: number }>; balanceAfter: number }

/**
 * Takes credits from spendable lots: wallets in the configured consumption order, soonest expiry first within a wallet.
 * Throws 402 insufficient_credits (and changes nothing) when the spendable balance does not cover the amount.
 * Caller holds the account lock in transaction `c`.
 */
export async function debitInTx(c: Queryable, d: DebitInput): Promise<DebitResult> {
  assertWholeCredits(d.amount);
  const prior = await priorOperation(c, d.idempotencyKey);
  if (prior) {
    const parts = await query<{ lot_id: string; wallet_type: WalletType; amount: string; balance_after: string }>(
      "SELECT lot_id, wallet_type, amount, balance_after FROM credit_ledger_entries WHERE operation_id=$1 ORDER BY id", [prior], c);
    return { operationId: prior, duplicate: true, parts: parts.map((p) => ({ lotId: p.lot_id, walletType: p.wallet_type, credits: -Number(p.amount) })),
      balanceAfter: Number(parts.at(-1)?.balance_after ?? 0) };
  }
  const settings = await getBillingSettings(c);
  const types = d.walletTypes?.length ? settings.consumptionOrder.filter((t) => d.walletTypes!.includes(t)) : settings.consumptionOrder;
  const lots = await query<{ id: string; wallet_type: WalletType; remaining: string }>(
    `SELECT id, wallet_type, remaining FROM credit_lots
      WHERE account_id=$1 AND wallet_type = ANY($2::text[]) AND ${SPENDABLE}
      ORDER BY array_position($2::text[], wallet_type), expires_at ASC NULLS LAST, created_at, id
      FOR UPDATE`, [d.accountId, types], c);
  const available = lots.reduce((s, l) => s + Number(l.remaining), 0);
  if (available < d.amount) {
    throw new AppError(402, "insufficient_credits", `Not enough credits: ${d.amount} needed, ${available} available.`, { needed: d.amount, available });
  }
  const operationId = randomUUID();
  let balance = await spendableTotal(c, d.accountId);
  let left = d.amount;
  const parts: DebitResult["parts"] = [];
  const createdAt = new Date();
  for (const l of lots) {
    if (left === 0) break;
    const take = Math.min(left, Number(l.remaining));
    await query("UPDATE credit_lots SET remaining = remaining - $2 WHERE id=$1", [l.id, take], c);
    balance -= take;
    left -= take;
    parts.push({ lotId: l.id, walletType: l.wallet_type, credits: take });
    await appendEntry(c, {
      accountId: d.accountId, walletType: l.wallet_type, lotId: l.id, entryType: d.entryType, amount: -take, balanceAfter: balance,
      reason: d.reason ?? null, actorLabel: d.actorLabel, refType: d.refType ?? null, refId: d.refId ?? null, operationId,
      idempotencyKey: d.idempotencyKey ?? null, metadata: d.metadata ?? {}, createdAt,
    });
  }
  return { operationId, duplicate: false, parts, balanceAfter: balance };
}

/** Where consumed credits were used. Stored on each ledger entry; customer usage views and credit budgets read it. */
export interface UsageAttribution { workspaceId: string; agentSlug?: string | null; taskId?: string | null }

/**
 * Spends credits for usage (the entry point the execution engine will use). Concurrency-safe and idempotent with a key.
 * `usage` attributes the spend to a workspace (and agent / task) so customers see credits used per workspace, agent and
 * task, and credit budgets can be enforced at those levels.
 */
export async function consumeCredits(p: {
  accountId: string; amount: number; refType: string; refId: string; idempotencyKey: string; actorLabel?: string;
  usage?: UsageAttribution; metadata?: Record<string, unknown>;
}): Promise<DebitResult> {
  const attribution = p.usage ? { workspaceId: p.usage.workspaceId, agentSlug: p.usage.agentSlug ?? null, taskId: p.usage.taskId ?? null } : {};
  return transaction(async (c) => {
    await lockAccount(c, p.accountId);
    return debitInTx(c, { accountId: p.accountId, amount: p.amount, entryType: "consume", refType: p.refType, refId: p.refId,
      idempotencyKey: p.idempotencyKey, actorLabel: p.actorLabel ?? "system", metadata: { ...(p.metadata ?? {}), ...attribution } });
  });
}

// ───────────────────────── Signup trial ─────────────────────────

export const TRIAL_CREDITS = 300;
export const TRIAL_DAYS = 7;

/**
 * One-time free-trial grant for a brand-new workspace (never for a user joining an existing one via invite — that
 * workspace already has its own billing state). Idempotent per workspace: safe to call more than once (e.g. a
 * retried signup request) — a repeat is a no-op, not a second grant. Credits land in the promotional wallet (the
 * wallet type already built for time-limited, non-purchased credits) and expire after TRIAL_DAYS even if unused.
 */
export async function grantSignupTrial(workspaceId: string): Promise<void> {
  const accountId = await ensureBillingAccount({ kind: "workspace", id: workspaceId });
  await transaction(async (c) => {
    await lockAccount(c, accountId);
    const r = await grantInTx(c, {
      accountId, walletType: "promotional", amount: TRIAL_CREDITS, expiresAt: new Date(Date.now() + TRIAL_DAYS * 86_400_000),
      source: "trial", reason: `${TRIAL_DAYS}-day free trial`, actorLabel: "system", refType: "signup", refId: workspaceId,
      idempotencyKey: `signup_trial:${workspaceId}`,
    });
    if (!r.duplicate) {
      await platformAudit({ actorLabel: "system", action: "billing.trial.granted", targetType: "workspace", targetId: workspaceId,
        customerRef: workspaceId, reason: `${TRIAL_DAYS}-day free trial on signup`, metadata: { credits: TRIAL_CREDITS, days: TRIAL_DAYS, lotId: r.lotId } }, c);
    }
  });
}

// ───────────────────────── Execution charging ─────────────────────────

/**
 * Hard pre-flight check before a new provider call: throws 402 insufficient_credits when the customer's spendable
 * balance is at or below zero. Deliberately coarse (a balance check, not a cost estimate) — the exact price of the
 * call that is about to happen isn't known yet, and billing_accounts not existing yet (a customer never billed
 * before) is treated as zero balance, not as "unmetered".
 */
export async function enforceCredits(customer: CustomerRef): Promise<void> {
  const accountId = await findBillingAccount(customer);
  const available = accountId ? (await balancesOf(accountId)).total : 0;
  if (available <= 0) {
    throw new AppError(402, "insufficient_credits", "This workspace has run out of credits. Add credits in Settings → Billing to keep running tasks.", { available });
  }
}

/**
 * Charges an already-finished unit of work (e.g. one agent-step attempt) for `amount` credits, rounded and summed by
 * the caller beforehand (never per individual AI call — see creditsFor). The work already happened and the provider
 * has already been paid for it, so this never discards it: if the spendable balance can't cover the full amount, it
 * charges whatever is available (down to zero, never negative — credit_lots.remaining can never go below zero) and
 * records the gap as a platform-audited shortfall instead of throwing. Idempotent per idempotencyKey.
 */
export async function chargeAttempt(p: {
  accountId: string; amount: number; refType: string; refId: string; idempotencyKey: string; usage: UsageAttribution;
}): Promise<{ charged: number; shortfall: number }> {
  return transaction(async (c) => {
    await lockAccount(c, p.accountId);
    const prior = await priorOperation(c, p.idempotencyKey);
    if (prior) {
      const rows = await query<{ amount: string }>("SELECT amount FROM credit_ledger_entries WHERE operation_id=$1", [prior], c);
      const charged = rows.reduce((s, r) => s - Number(r.amount), 0);
      return { charged, shortfall: Math.max(0, p.amount - charged) };
    }
    const available = await spendableTotal(c, p.accountId);
    const charged = Math.min(p.amount, available);
    const attribution = { workspaceId: p.usage.workspaceId, agentSlug: p.usage.agentSlug ?? null, taskId: p.usage.taskId ?? null };
    if (charged > 0) {
      await debitInTx(c, { accountId: p.accountId, amount: charged, entryType: "consume", refType: p.refType, refId: p.refId,
        idempotencyKey: p.idempotencyKey, actorLabel: "system", metadata: { ...attribution, requestedCredits: p.amount } });
    }
    const shortfall = p.amount - charged;
    if (shortfall > 0) {
      await platformAudit({ actorLabel: "system", action: "billing.charge.shortfall", targetType: "workspace", targetId: p.usage.workspaceId,
        customerRef: p.usage.workspaceId, reason: "An attempt's cost exceeded the available balance; charged what was available.",
        metadata: { requestedCredits: p.amount, chargedCredits: charged, shortfallCredits: shortfall, refType: p.refType, refId: p.refId } }, c);
    }
    return { charged, shortfall };
  });
}

/**
 * Rounds an already-finished call's exact SAR price to credits (creditsFor — once, never per individual AI call) and
 * charges it, for callers outside the per-step-attempt path (runner.ts has its own, equivalent chargeStepAttempt).
 * Idempotent per idempotencyKey. Never throws: the provider has already done and been paid for the work, so a
 * billing hiccup here is logged, not surfaced — mirrors chargeStepAttempt's contract. A no-cost call (unpriced or
 * free) charges nothing.
 */
export async function chargeForUsage(p: {
  customer: CustomerRef; priceSar: number; refType: string; refId: string; idempotencyKey: string; usage: UsageAttribution;
}): Promise<void> {
  if (p.priceSar <= 0) return;
  try {
    const [accountId, billingSettings] = await Promise.all([ensureBillingAccount(p.customer), getBillingSettings()]);
    const credits = creditsFor(p.priceSar, billingSettings);
    await chargeAttempt({ accountId, amount: credits, refType: p.refType, refId: p.refId, idempotencyKey: p.idempotencyKey, usage: p.usage });
  } catch (e) {
    console.error(JSON.stringify({ level: "error", msg: "billing.charge_attempt_failed", refType: p.refType, refId: p.refId, error: e instanceof Error ? e.message : String(e) }));
  }
}

// ───────────────────────── Admin operations (audited) ─────────────────────────

function expiryFromDays(days: number | null): Date | null {
  return days ? new Date(Date.now() + days * 86_400_000) : null;
}

const MANUAL_WALLETS: WalletType[] = ["purchased", "promotional", "enterprise"];

/**
 * Manual credit grant from the admin panel: a top-up recorded against a package (purchased wallet), or a grant of
 * promotional / enterprise / purchased credits. Subscription credits are only granted by subscription cycles.
 */
export async function grantCredits(p: {
  customer: CustomerRef; reason: string; actorLabel: string; ip?: string | null; idempotencyKey?: string | null;
  packageId?: string | null; reference?: string | null;
  walletType?: WalletType; amount?: number;
  /** undefined = wallet default from billing settings; null = never expires. */
  expiresAt?: Date | null;
}): Promise<{ lotId: string; credits: number; walletType: WalletType; expiresAt: Date | null; duplicate: boolean }> {
  if (p.reason.trim().length < 3) throw badRequest("A reason is required.");
  return transaction(async (c) => {
    const accountId = await ensureBillingAccount(p.customer, c);
    await lockAccount(c, accountId);
    const settings = await getBillingSettings(c);
    let walletType: WalletType; let amount: number; let expiresAt: Date | null; let source: LotSource;
    let metadata: Record<string, unknown> = { reference: p.reference ?? null };
    if (p.packageId) {
      const pkg = await queryOne<{ id: string; key: string; credits: string; price_sar: string; validity_days: number | null; status: string }>(
        "SELECT id, key, credits, price_sar, validity_days, status FROM topup_packages WHERE id=$1", [p.packageId], c);
      if (!pkg) throw notFound("Top-up package not found");
      if (pkg.status !== "active") throw badRequest("Only active top-up packages can be recorded.");
      walletType = "purchased"; amount = Number(pkg.credits); source = "topup";
      expiresAt = p.expiresAt !== undefined ? p.expiresAt : expiryFromDays(pkg.validity_days ?? settings.validityDays.purchased);
      metadata = { ...metadata, packageId: pkg.id, packageKey: pkg.key, priceSar: Number(pkg.price_sar) };
    } else {
      if (!p.walletType || !MANUAL_WALLETS.includes(p.walletType)) throw badRequest("Choose a purchased, promotional or enterprise wallet.");
      walletType = p.walletType; amount = p.amount ?? 0; source = "grant";
      expiresAt = p.expiresAt !== undefined ? p.expiresAt : expiryFromDays(settings.validityDays[walletType as Exclude<WalletType, "subscription">]);
    }
    const r = await grantInTx(c, { accountId, walletType, amount, expiresAt, source, sourceRef: p.packageId ?? null, reason: p.reason,
      actorLabel: p.actorLabel, refType: p.packageId ? "topup_package" : "manual", refId: p.packageId ?? null, idempotencyKey: p.idempotencyKey, metadata });
    if (!r.duplicate) {
      await platformAudit({ actorLabel: p.actorLabel, action: p.packageId ? "billing.topup.recorded" : "billing.credits.granted", targetType: p.customer.kind,
        targetId: p.customer.id, customerRef: p.customer.id, reason: p.reason, ip: p.ip ?? null,
        metadata: { walletType, credits: amount, expiresAt, lotId: r.lotId, ...metadata } }, c);
    }
    return { lotId: r.lotId, credits: amount, walletType, expiresAt, duplicate: r.duplicate };
  });
}

/** Manual removal of credits (correction), audited. 402 when the balance does not cover it. */
export async function deductCredits(p: {
  customer: CustomerRef; amount: number; walletType?: WalletType | null; reason: string; actorLabel: string; ip?: string | null; idempotencyKey?: string | null;
}): Promise<DebitResult> {
  if (p.reason.trim().length < 3) throw badRequest("A reason is required.");
  return transaction(async (c) => {
    const accountId = await findBillingAccount(p.customer, c);
    if (!accountId) throw new AppError(402, "insufficient_credits", "This customer has no credits.", { needed: p.amount, available: 0 });
    await lockAccount(c, accountId);
    const r = await debitInTx(c, { accountId, amount: p.amount, entryType: "adjust_debit", walletTypes: p.walletType ? [p.walletType] : undefined,
      reason: p.reason, actorLabel: p.actorLabel, refType: "manual", idempotencyKey: p.idempotencyKey });
    if (!r.duplicate) {
      await platformAudit({ actorLabel: p.actorLabel, action: "billing.credits.deducted", targetType: p.customer.kind, targetId: p.customer.id,
        customerRef: p.customer.id, reason: p.reason, ip: p.ip ?? null, metadata: { credits: p.amount, walletType: p.walletType ?? null, parts: r.parts } }, c);
    }
    return r;
  });
}

// ───────────────────────── Expiry ─────────────────────────

/** Expires every lot of the account whose expiry has passed (caller holds the lock). Returns credits written off. */
export async function expireAccountLotsInTx(c: Queryable, accountId: string, opts: { onlyLots?: string[]; reason?: string; actorLabel?: string } = {}): Promise<number> {
  const lots = await query<{ id: string; wallet_type: WalletType; remaining: string; expires_at: Date | null }>(
    `SELECT id, wallet_type, remaining, expires_at FROM credit_lots
      WHERE account_id=$1 AND remaining > 0 AND (${opts.onlyLots ? "id = ANY($2::uuid[])" : "expires_at <= now()"})
      ORDER BY expires_at, id FOR UPDATE`, opts.onlyLots ? [accountId, opts.onlyLots] : [accountId], c);
  if (!lots.length) return 0;
  const operationId = randomUUID();
  const createdAt = new Date();
  let total = 0;
  for (const l of lots) {
    const n = Number(l.remaining);
    await query("UPDATE credit_lots SET remaining = 0, expired_at = now() WHERE id=$1", [l.id], c);
    total += n;
    await appendEntry(c, {
      accountId, walletType: l.wallet_type, lotId: l.id, entryType: "expire", amount: -n, balanceAfter: await spendableTotal(c, accountId),
      reason: opts.reason ?? "Credits expired", actorLabel: opts.actorLabel ?? "system", refType: "lot", refId: l.id, operationId,
      idempotencyKey: `expire:${l.id}`, metadata: { expiresAt: l.expires_at }, createdAt,
    });
  }
  return total;
}

/** Cron job: writes off expired balances (history kept in the ledger). Each account in its own short transaction. */
export async function expireDueLots(limitAccounts = 200): Promise<{ accounts: number; credits: number }> {
  const due = await query<{ account_id: string }>(
    "SELECT DISTINCT account_id FROM credit_lots WHERE remaining > 0 AND expires_at <= now() LIMIT $1", [limitAccounts]);
  let credits = 0;
  for (const { account_id } of due) {
    credits += await transaction(async (c) => { await lockAccount(c, account_id); return expireAccountLotsInTx(c, account_id); });
  }
  return { accounts: due.length, credits };
}

// ───────────────────────── Reading and verification ─────────────────────────

export interface LedgerEntry {
  id: string; walletType: WalletType; lotId: string; entryType: EntryType; amount: number; balanceAfter: number; reason: string | null;
  actorLabel: string; refType: string | null; refId: string | null; operationId: string; metadata: Record<string, unknown>; createdAt: Date;
}

export async function listLedger(accountId: string, opts: { limit?: number; before?: string | null } = {}): Promise<LedgerEntry[]> {
  const rows = await query<{ id: string; wallet_type: WalletType; lot_id: string; entry_type: EntryType; amount: string; balance_after: string; reason: string | null;
    actor_label: string; ref_type: string | null; ref_id: string | null; operation_id: string; metadata: Record<string, unknown>; created_at: Date }>(
    `SELECT * FROM credit_ledger_entries WHERE account_id=$1 AND ($2::bigint IS NULL OR id < $2) ORDER BY id DESC LIMIT $3`,
    [accountId, opts.before ?? null, Math.min(Math.max(opts.limit ?? 50, 1), 200)]);
  return rows.map((r) => ({ id: String(r.id), walletType: r.wallet_type, lotId: r.lot_id, entryType: r.entry_type, amount: Number(r.amount),
    balanceAfter: Number(r.balance_after), reason: r.reason, actorLabel: r.actor_label, refType: r.ref_type, refId: r.ref_id,
    operationId: r.operation_id, metadata: r.metadata, createdAt: r.created_at }));
}

export interface Lot { id: string; walletType: WalletType; granted: number; remaining: number; expiresAt: Date | null; expiredAt: Date | null; source: LotSource; createdAt: Date; spendable: boolean }

export async function listLots(accountId: string, opts: { includeEmpty?: boolean } = {}): Promise<Lot[]> {
  const rows = await query<{ id: string; wallet_type: WalletType; granted: string; remaining: string; expires_at: Date | null; expired_at: Date | null; source: LotSource; created_at: Date; spendable: boolean }>(
    `SELECT id, wallet_type, granted, remaining, expires_at, expired_at, source, created_at, (${SPENDABLE}) AS spendable
       FROM credit_lots WHERE account_id=$1 ${opts.includeEmpty ? "" : "AND remaining > 0"} ORDER BY expires_at ASC NULLS LAST, created_at LIMIT 200`, [accountId]);
  return rows.map((r) => ({ id: r.id, walletType: r.wallet_type, granted: Number(r.granted), remaining: Number(r.remaining), expiresAt: r.expires_at,
    expiredAt: r.expired_at, source: r.source, createdAt: r.created_at, spendable: r.spendable }));
}

/**
 * Recomputes the account's hash chain and checks that every lot's remaining balance equals the sum of its ledger
 * entries. Reports the first problem found.
 */
export async function verifyLedger(accountId: string): Promise<{ ok: boolean; entries: number; problem?: string }> {
  const rows = await query<{ id: string; account_id: string; wallet_type: WalletType; lot_id: string; entry_type: EntryType; amount: string; balance_after: string;
    reason: string | null; actor_label: string; ref_type: string | null; ref_id: string | null; operation_id: string; idempotency_key: string | null;
    metadata: Record<string, unknown>; created_at: Date; prev_hash: string; hash: string }>(
    "SELECT * FROM credit_ledger_entries WHERE account_id=$1 ORDER BY id", [accountId]);
  let prev = GENESIS_HASH;
  for (const r of rows) {
    const e: EntryContent = { accountId: r.account_id, walletType: r.wallet_type, lotId: r.lot_id, entryType: r.entry_type, amount: Number(r.amount),
      balanceAfter: Number(r.balance_after), reason: r.reason, actorLabel: r.actor_label, refType: r.ref_type, refId: r.ref_id, operationId: r.operation_id,
      idempotencyKey: r.idempotency_key, metadata: r.metadata, createdAt: r.created_at };
    if (r.prev_hash !== prev || entryHash(prev, e) !== r.hash) return { ok: false, entries: rows.length, problem: `ledger entry ${r.id} does not match its hash chain` };
    prev = r.hash;
  }
  const mismatch = await queryOne<{ id: string }>(
    `SELECT l.id FROM credit_lots l LEFT JOIN credit_ledger_entries e ON e.lot_id = l.id
      WHERE l.account_id=$1 GROUP BY l.id, l.remaining HAVING l.remaining <> COALESCE(sum(e.amount), 0) LIMIT 1`, [accountId]);
  if (mismatch) return { ok: false, entries: rows.length, problem: `lot ${mismatch.id} balance does not match its ledger entries` };
  return { ok: true, entries: rows.length };
}
