/**
 * Pricing engine (Commercial Billing Engine V1.0 §2–§3).
 *
 *   provider cost (USD) = Σ usage component × published rate (rate card in force for the provider and model)
 *   direct cost (SAR)   = provider cost × USD→SAR rate (+ tool / infrastructure costs: none configured yet)
 *   target price (SAR)  = direct cost ÷ (1 − target margin)            (65% → ÷ 0.35)
 *   credits             = CEILING(target price ÷ credit value)          (SAR 0.01 per credit)
 *
 * Nothing is hard-coded: rates, exchange rate, margin and credit value come from versioned, audited records, and every
 * quote says which versions it used. Rounding up happens once, on the total of a whole execution (callers sum exact SAR
 * prices and call creditsFor once), and the minimum charge applies per execution.
 */
import { query, queryOne, transaction, type Queryable } from "../db";
import { badRequest, conflict, notFound } from "../errors";
import { platformAudit } from "../platform/audit";
import { getBillingSettings, settingsChangeListeners, type BillingSettings } from "./settings";

export const RATE_PROVIDERS = ["anthropic", "openai", "google", "voyage"] as const;
export type RateProvider = (typeof RATE_PROVIDERS)[number];

/** USD prices for one model: per 1M tokens of each kind, and per web search. */
export interface Rates {
  inputPerMtok: number; outputPerMtok: number; cacheReadPerMtok: number; cacheWritePerMtok: number; cacheWrite1hPerMtok: number; perSearch: number;
}
export interface RateItem extends Rates { modelPattern: string }

/** Usage of one AI call (the components recorded in usage_records). */
export interface CallUsage { input: number; output: number; cacheRead?: number; cacheWrite?: number; cacheWrite1h?: number; searches?: number }

export interface CostLine { unit: "input" | "output" | "cache_read" | "cache_write_5m" | "cache_write_1h" | "search"; quantity: number; rateUsd: number; usd: number }

// ───────────────────────── Pure calculations ─────────────────────────

/** True when a pattern matches a model id: exact, or a prefix ending in '*'. */
export function patternMatches(pattern: string, model: string): boolean {
  return pattern.endsWith("*") ? model.startsWith(pattern.slice(0, -1)) : pattern === model;
}

/** The most specific item for a model: an exact match first, then the longest matching prefix. */
export function pickItem<T extends { modelPattern: string }>(items: T[], model: string): T | null {
  const matching = items.filter((i) => patternMatches(i.modelPattern, model));
  if (!matching.length) return null;
  return matching.sort((a, b) => Number(b.modelPattern === model) - Number(a.modelPattern === model) || b.modelPattern.length - a.modelPattern.length)[0];
}

/** Exact provider cost of a call, line by line. Cache writes are split into 5-minute and 1-hour shares. */
export function costOfUsage(r: Rates, u: CallUsage): { lines: CostLine[]; usd: number } {
  const write1h = Math.min(u.cacheWrite1h ?? 0, u.cacheWrite ?? 0);
  const write5m = Math.max(0, (u.cacheWrite ?? 0) - write1h);
  const per = (n: number, perMtok: number) => (n * perMtok) / 1_000_000;
  const lines: CostLine[] = [
    { unit: "input", quantity: u.input, rateUsd: r.inputPerMtok, usd: per(u.input, r.inputPerMtok) },
    { unit: "output", quantity: u.output, rateUsd: r.outputPerMtok, usd: per(u.output, r.outputPerMtok) },
    { unit: "cache_read", quantity: u.cacheRead ?? 0, rateUsd: r.cacheReadPerMtok, usd: per(u.cacheRead ?? 0, r.cacheReadPerMtok) },
    { unit: "cache_write_5m", quantity: write5m, rateUsd: r.cacheWritePerMtok, usd: per(write5m, r.cacheWritePerMtok) },
    { unit: "cache_write_1h", quantity: write1h, rateUsd: r.cacheWrite1hPerMtok, usd: per(write1h, r.cacheWrite1hPerMtok) },
    { unit: "search", quantity: u.searches ?? 0, rateUsd: r.perSearch, usd: (u.searches ?? 0) * r.perSearch },
  ].filter((l) => l.quantity > 0) as CostLine[];
  return { lines, usd: lines.reduce((s, l) => s + l.usd, 0) };
}

/** Target commercial price in SAR for a direct cost in SAR, at the target margin. */
export function targetPriceSar(directCostSar: number, s: Pick<BillingSettings, "targetMargin">): number {
  return directCostSar / (1 - s.targetMargin);
}

/**
 * Credits for a whole execution's price: rounded up once, at least the minimum execution charge.
 * A tiny epsilon keeps floating-point noise (e.g. 85.0000000001) from adding a credit.
 */
export function creditsFor(priceSar: number, s: Pick<BillingSettings, "creditValueSar" | "minExecutionCredits">): number {
  const exact = priceSar / s.creditValueSar;
  return Math.max(s.minExecutionCredits, Math.ceil(exact - 1e-9));
}

// ───────────────────────── Exchange rates ─────────────────────────

export interface FxRate { version: number; sarPerUsd: number; reason: string | null; createdBy: string; createdAt: Date }
const toFx = (r: { version: number; sar_per_unit: string; reason: string | null; created_by: string; created_at: Date }): FxRate =>
  ({ version: r.version, sarPerUsd: Number(r.sar_per_unit), reason: r.reason, createdBy: r.created_by, createdAt: r.created_at });

export async function currentFx(client?: Queryable): Promise<FxRate> {
  const r = await queryOne<{ version: number; sar_per_unit: string; reason: string | null; created_by: string; created_at: Date }>(
    "SELECT * FROM fx_rates ORDER BY version DESC LIMIT 1", [], client);
  if (!r) throw new Error("fx_rates has no version (migration 043 not applied)");
  return toFx(r);
}

export async function fxHistory(limit = 20): Promise<FxRate[]> {
  return (await query<{ version: number; sar_per_unit: string; reason: string | null; created_by: string; created_at: Date }>(
    "SELECT * FROM fx_rates ORDER BY version DESC LIMIT $1", [limit])).map(toFx);
}

export async function setFx(p: { sarPerUsd: number; reason: string; actorLabel: string; ip?: string | null }): Promise<FxRate> {
  if (!(p.sarPerUsd > 0) || p.sarPerUsd > 1000) throw badRequest("Enter a valid SAR per USD rate.");
  if (p.reason.trim().length < 3) throw badRequest("A reason is required.");
  return transaction(async (c) => {
    await query("SELECT pg_advisory_xact_lock(hashtext('nexus:fx'))", [], c);
    const before = await currentFx(c);
    const r = await queryOne<{ version: number; sar_per_unit: string; reason: string | null; created_by: string; created_at: Date }>(
      "INSERT INTO fx_rates(version, sar_per_unit, reason, created_by) VALUES ($1,$2,$3,$4) RETURNING *", [before.version + 1, p.sarPerUsd, p.reason.trim(), p.actorLabel], c);
    invalidatePricingCache();
    await platformAudit({ actorLabel: p.actorLabel, action: "billing.fx.updated", targetType: "fx_rate", targetId: String(r!.version), reason: p.reason, ip: p.ip ?? null,
      metadata: { from: before.sarPerUsd, to: p.sarPerUsd } }, c);
    return toFx(r!);
  });
}

// ───────────────────────── Rate cards ─────────────────────────

export interface RateCard {
  id: string; provider: RateProvider; version: number; status: "draft" | "published" | "retired"; effectiveFrom: Date | null; notes: string;
  createdBy: string; createdAt: Date; publishedBy: string | null; publishedAt: Date | null; items: RateItem[];
}

interface CardRow { id: string; provider: RateProvider; version: number; status: RateCard["status"]; effective_from: Date | null; notes: string; created_by: string; created_at: Date; published_by: string | null; published_at: Date | null }
interface ItemRow { card_id: string; model_pattern: string; input_per_mtok: string; output_per_mtok: string; cache_read_per_mtok: string; cache_write_per_mtok: string; cache_write_1h_per_mtok: string; per_search: string }

const toItem = (r: ItemRow): RateItem => ({
  modelPattern: r.model_pattern, inputPerMtok: Number(r.input_per_mtok), outputPerMtok: Number(r.output_per_mtok), cacheReadPerMtok: Number(r.cache_read_per_mtok),
  cacheWritePerMtok: Number(r.cache_write_per_mtok), cacheWrite1hPerMtok: Number(r.cache_write_1h_per_mtok), perSearch: Number(r.per_search),
});

async function loadCards(where: string, params: unknown[], client?: Queryable): Promise<RateCard[]> {
  const cards = await query<CardRow>(`SELECT * FROM rate_cards ${where}`, params, client);
  if (!cards.length) return [];
  const items = await query<ItemRow>("SELECT * FROM rate_card_items WHERE card_id = ANY($1::uuid[]) ORDER BY model_pattern", [cards.map((c) => c.id)], client);
  return cards.map((c) => ({
    id: c.id, provider: c.provider, version: c.version, status: c.status, effectiveFrom: c.effective_from, notes: c.notes, createdBy: c.created_by, createdAt: c.created_at,
    publishedBy: c.published_by, publishedAt: c.published_at, items: items.filter((i) => i.card_id === c.id).map(toItem),
  }));
}

export async function listRateCards(): Promise<RateCard[]> {
  return loadCards("ORDER BY provider, version DESC", []);
}

export async function getRateCard(id: string, client?: Queryable): Promise<RateCard> {
  const [c] = await loadCards("WHERE id=$1", [id], client);
  if (!c) throw notFound("Rate card not found");
  return c;
}

/** The provider's card in force at `at`: published, latest effective_from not after `at`. */
export async function cardInForce(provider: string, at: Date = new Date(), client?: Queryable): Promise<RateCard | null> {
  const [c] = await loadCards("WHERE provider=$1 AND status='published' AND effective_from <= $2 ORDER BY effective_from DESC, version DESC LIMIT 1", [provider, at], client);
  return c ?? null;
}

/** New draft for a provider, copying the items of an existing card (or empty). */
export async function createDraft(p: { provider: RateProvider; copyFrom?: string | null; notes?: string; actorLabel: string; ip?: string | null }): Promise<RateCard> {
  if (!(RATE_PROVIDERS as readonly string[]).includes(p.provider)) throw badRequest("Unknown provider");
  const id = await transaction(async (c) => {
    await query("SELECT pg_advisory_xact_lock(hashtext('nexus:rate-cards:' || $1))", [p.provider], c);
    if (await queryOne("SELECT 1 FROM rate_cards WHERE provider=$1 AND status='draft'", [p.provider], c)) throw conflict("This provider already has a draft. Edit or delete it first.");
    const next = (await queryOne<{ n: number }>("SELECT COALESCE(max(version),0)::int + 1 AS n FROM rate_cards WHERE provider=$1", [p.provider], c))!.n;
    const card = await queryOne<{ id: string }>("INSERT INTO rate_cards(provider, version, notes, created_by) VALUES ($1,$2,$3,$4) RETURNING id", [p.provider, next, p.notes ?? "", p.actorLabel], c);
    if (p.copyFrom) {
      const src = await queryOne<{ provider: string }>("SELECT provider FROM rate_cards WHERE id=$1", [p.copyFrom], c);
      if (!src || src.provider !== p.provider) throw badRequest("Copy from a card of the same provider.");
      await query(
        `INSERT INTO rate_card_items(card_id, model_pattern, input_per_mtok, output_per_mtok, cache_read_per_mtok, cache_write_per_mtok, cache_write_1h_per_mtok, per_search)
         SELECT $1, model_pattern, input_per_mtok, output_per_mtok, cache_read_per_mtok, cache_write_per_mtok, cache_write_1h_per_mtok, per_search FROM rate_card_items WHERE card_id=$2`,
        [card!.id, p.copyFrom], c);
    }
    await platformAudit({ actorLabel: p.actorLabel, action: "billing.rate_card.draft_created", targetType: "rate_card", targetId: card!.id, ip: p.ip ?? null,
      metadata: { provider: p.provider, version: next, copyFrom: p.copyFrom ?? null } }, c);
    return card!.id;
  });
  return getRateCard(id);
}

function checkItem(i: RateItem) {
  if (!/^[A-Za-z0-9][A-Za-z0-9._:/-]{0,99}\*?$/.test(i.modelPattern)) throw badRequest(`"${i.modelPattern}" is not a valid model id or prefix (end a prefix with *).`);
  for (const [k, v] of Object.entries(i)) {
    if (k !== "modelPattern" && (typeof v !== "number" || !(v >= 0) || v > 100_000)) throw badRequest(`Invalid price for ${i.modelPattern}: ${k}`);
  }
}

/** Replaces a draft's items and notes. */
export async function saveDraft(p: { id: string; items: RateItem[]; notes?: string; actorLabel: string; ip?: string | null }): Promise<RateCard> {
  p.items.forEach(checkItem);
  if (new Set(p.items.map((i) => i.modelPattern)).size !== p.items.length) throw badRequest("Each model appears once.");
  await transaction(async (c) => {
    const card = await queryOne<{ status: string; provider: string; version: number }>("SELECT status, provider, version FROM rate_cards WHERE id=$1 FOR UPDATE", [p.id], c);
    if (!card) throw notFound("Rate card not found");
    if (card.status !== "draft") throw conflict("Only drafts can be edited. Create a new draft from this card.");
    await query("DELETE FROM rate_card_items WHERE card_id=$1", [p.id], c);
    for (const i of p.items) {
      await query(
        `INSERT INTO rate_card_items(card_id, model_pattern, input_per_mtok, output_per_mtok, cache_read_per_mtok, cache_write_per_mtok, cache_write_1h_per_mtok, per_search)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8)`,
        [p.id, i.modelPattern, i.inputPerMtok, i.outputPerMtok, i.cacheReadPerMtok, i.cacheWritePerMtok, i.cacheWrite1hPerMtok, i.perSearch], c);
    }
    if (p.notes !== undefined) await query("UPDATE rate_cards SET notes=$2 WHERE id=$1", [p.id, p.notes], c);
    await platformAudit({ actorLabel: p.actorLabel, action: "billing.rate_card.draft_saved", targetType: "rate_card", targetId: p.id, ip: p.ip ?? null,
      metadata: { provider: card.provider, version: card.version, items: p.items } }, c);
  });
  return getRateCard(p.id);
}

export async function deleteDraft(p: { id: string; actorLabel: string; ip?: string | null }): Promise<void> {
  await transaction(async (c) => {
    const card = await queryOne<{ status: string; provider: string; version: number }>("SELECT status, provider, version FROM rate_cards WHERE id=$1 FOR UPDATE", [p.id], c);
    if (!card) throw notFound("Rate card not found");
    if (card.status !== "draft") throw conflict("Only drafts can be deleted.");
    await query("DELETE FROM rate_cards WHERE id=$1", [p.id], c);
    await platformAudit({ actorLabel: p.actorLabel, action: "billing.rate_card.draft_deleted", targetType: "rate_card", targetId: p.id, ip: p.ip ?? null,
      metadata: { provider: card.provider, version: card.version } }, c);
  });
}

/**
 * Publishes a draft: it becomes immutable and prices calls from `effectiveFrom` (now by default). Refused while any of
 * its items has a zero input or output price (an unverified price would give work away), unless explicitly allowed.
 */
export async function publishCard(p: { id: string; effectiveFrom?: Date | null; reason: string; allowZeroPrices?: boolean; actorLabel: string; ip?: string | null }): Promise<RateCard> {
  if (p.reason.trim().length < 3) throw badRequest("A reason is required.");
  await transaction(async (c) => {
    const card = await getRateCard(p.id, c);
    if (card.status !== "draft") throw conflict("Only drafts can be published.");
    if (!card.items.length) throw badRequest("Add at least one model before publishing.");
    // Embedding models (Voyage) have only an input price; chat models need both.
    const needsOutput = card.provider !== "voyage";
    const zero = card.items.filter((i) => !(i.inputPerMtok > 0) || (needsOutput && !(i.outputPerMtok > 0)));
    if (zero.length && !p.allowZeroPrices) {
      throw badRequest(`These models have no price yet: ${zero.map((i) => i.modelPattern).join(", ")}. Enter their prices, or confirm that they are free.`, { code: "zero_prices", models: zero.map((i) => i.modelPattern) });
    }
    const at = p.effectiveFrom ?? new Date();
    const last = await queryOne<{ at: Date }>("SELECT max(effective_from) AS at FROM rate_cards WHERE provider=$1 AND status='published'", [card.provider], c);
    if (last?.at && at.getTime() < last.at.getTime()) throw badRequest("The effective date must not be earlier than the provider's latest published card.");
    await query("UPDATE rate_cards SET status='published', effective_from=$2, published_by=$3, published_at=now() WHERE id=$1", [p.id, at, p.actorLabel], c);
    invalidatePricingCache();
    await platformAudit({ actorLabel: p.actorLabel, action: "billing.rate_card.published", targetType: "rate_card", targetId: p.id, reason: p.reason, ip: p.ip ?? null,
      metadata: { provider: card.provider, version: card.version, effectiveFrom: at, items: card.items } }, c);
  });
  return getRateCard(p.id);
}

// ───────────────────────── Quotes ─────────────────────────

export interface Quote {
  provider: string; model: string;
  rate: { cardId: string; cardVersion: number; modelPattern: string } | null;
  lines: CostLine[];
  costUsd: number; fx: { version: number; sarPerUsd: number }; costSar: number;
  settings: { version: number; targetMargin: number; creditValueSar: number; minExecutionCredits: number };
  priceSar: number;
  /** Credits if this were a whole execution (rounded up once, minimum charge applied). */
  credits: number;
  /** The exact, unrounded credit value (what an execution accumulates call by call). */
  exactCredits: number;
}

/**
 * Prices one call (or a hypothetical one, for the calculator) with the rate card in force, the current exchange rate
 * and the current billing settings. `rate` is null when no published card covers the model (it must not be priced).
 */
export async function quote(p: { provider: string; model: string; usage: CallUsage; at?: Date; cardId?: string | null }): Promise<Quote> {
  const [settings, fx] = await Promise.all([getBillingSettings(), currentFx()]);
  const card = p.cardId ? await getRateCard(p.cardId) : await cardInForce(p.provider, p.at ?? new Date());
  const item = card ? pickItem(card.items, p.model) : null;
  const { lines, usd } = item ? costOfUsage(item, p.usage) : { lines: [], usd: 0 };
  const costSar = usd * fx.sarPerUsd;
  const priceSar = targetPriceSar(costSar, settings);
  return {
    provider: p.provider, model: p.model, rate: item && card ? { cardId: card.id, cardVersion: card.version, modelPattern: item.modelPattern } : null,
    lines, costUsd: usd, fx: { version: fx.version, sarPerUsd: fx.sarPerUsd }, costSar,
    settings: { version: settings.version, targetMargin: settings.targetMargin, creditValueSar: settings.creditValueSar, minExecutionCredits: settings.minExecutionCredits },
    priceSar, exactCredits: priceSar / settings.creditValueSar, credits: creditsFor(priceSar, settings),
  };
}

/** Models used in the last `days` days that no published rate card covers (they cannot be priced). */
export async function unpricedModels(days = 30): Promise<Array<{ provider: string; model: string; calls: number; lastUsedAt: Date }>> {
  const used = await query<{ provider: string; model: string; calls: number; last_used: Date }>(
    `SELECT provider, model, count(*)::int AS calls, max(created_at) AS last_used FROM usage_records
      WHERE created_at > now() - make_interval(days => $1) AND success AND model NOT LIKE 'cache:%' AND model <> 'mock'
      GROUP BY provider, model ORDER BY calls DESC`, [days]);
  const out = [];
  const cards = new Map<string, RateCard | null>();
  for (const u of used) {
    if (!cards.has(u.provider)) cards.set(u.provider, await cardInForce(u.provider));
    const card = cards.get(u.provider);
    if (!card || !pickItem(card.items, u.model)) out.push({ provider: u.provider, model: u.model, calls: u.calls, lastUsedAt: u.last_used });
  }
  return out;
}

// ───────────────────────── Pricing at record time ─────────────────────────

export interface CallPricing {
  status: "priced" | "unpriced" | "free";
  costUsd: number | null;
  costSar: number;
  priceSar: number;
  versions: { card: string; cardVersion: number; pattern: string; fx: number; settings: number } | null;
}

const CACHE_MS = 30_000;
let cache: { at: number; cards: Map<string, RateCard[]>; fx: FxRate; settings: BillingSettings } | null = null;

/** Drops this instance's cached cards / exchange rate / settings (called after any change; others expire in 30 s). */
export function invalidatePricingCache() { cache = null; }
settingsChangeListeners.push(invalidatePricingCache);

async function pricingContext() {
  if (cache && Date.now() - cache.at < CACHE_MS) return cache;
  const [published, fx, settings] = await Promise.all([
    loadCards("WHERE status='published' ORDER BY provider, effective_from DESC, version DESC", []), currentFx(), getBillingSettings(),
  ]);
  const cards = new Map<string, RateCard[]>();
  for (const c of published) cards.set(c.provider, [...(cards.get(c.provider) ?? []), c]);
  cache = { at: Date.now(), cards, fx, settings };
  return cache;
}

/**
 * Prices one recorded call with the card in force for its provider and model, the current exchange rate and settings.
 * Calls with no billable usage are 'free'; models no published card covers are 'unpriced'. Never throws: a pricing
 * problem must not lose the usage record (it is recorded as unpriced and logged).
 */
export async function priceCall(provider: string, model: string, usage: CallUsage, at: Date = new Date()): Promise<CallPricing> {
  const billable = usage.input + usage.output + (usage.cacheRead ?? 0) + (usage.cacheWrite ?? 0) + (usage.searches ?? 0);
  if (!billable) return { status: "free", costUsd: 0, costSar: 0, priceSar: 0, versions: null };
  try {
    const ctx = await pricingContext();
    const card = (ctx.cards.get(provider) ?? []).find((c) => c.effectiveFrom && c.effectiveFrom.getTime() <= at.getTime()) ?? null;
    const item = card ? pickItem(card.items, model) : null;
    if (!card || !item) return { status: "unpriced", costUsd: null, costSar: 0, priceSar: 0, versions: null };
    const { usd } = costOfUsage(item, usage);
    const costSar = usd * ctx.fx.sarPerUsd;
    return {
      status: "priced", costUsd: usd, costSar, priceSar: targetPriceSar(costSar, ctx.settings),
      versions: { card: card.id, cardVersion: card.version, pattern: item.modelPattern, fx: ctx.fx.version, settings: ctx.settings.version },
    };
  } catch (e) {
    console.error(JSON.stringify({ level: "error", msg: "pricing.failed", provider, model, error: (e as Error).message }));
    return { status: "unpriced", costUsd: null, costSar: 0, priceSar: 0, versions: null };
  }
}
