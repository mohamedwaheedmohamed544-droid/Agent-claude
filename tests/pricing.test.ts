/**
 * Pricing engine: the 65% target-margin equation and rounding, rate-card resolution and immutability, exchange-rate
 * versioning, quotes, and detection of models no published card covers. Real PostgreSQL.
 */
import { beforeEach, describe, expect, it } from "vitest";
import { query, queryOne } from "@/lib/db";
import {
  cardInForce, costOfUsage, createDraft, creditsFor, currentFx, deleteDraft, getRateCard, listRateCards, patternMatches, pickItem, publishCard,
  quote, saveDraft, setFx, targetPriceSar, unpricedModels, type RateItem,
} from "@/lib/billing/pricing";
import { verifyPlatformAudit } from "@/lib/platform/audit";
import { makeUser } from "./helpers";

const ACTOR = { actorLabel: "admin-panel" };
const S = { targetMargin: 0.65, creditValueSar: 0.01, minExecutionCredits: 1 };
const opus: RateItem = { modelPattern: "claude-opus-5-5*", inputPerMtok: 4, outputPerMtok: 20, cacheReadPerMtok: 0.4, cacheWritePerMtok: 5, cacheWrite1hPerMtok: 8, perSearch: 0.01 };

/** Removes every card of a provider so a test starts clean (test database only: the immutability triggers are bypassed). */
async function resetProvider(provider: string) {
  await query("ALTER TABLE rate_cards DISABLE TRIGGER rate_cards_lock");
  await query("ALTER TABLE rate_card_items DISABLE TRIGGER rate_card_items_lock");
  try { await query("DELETE FROM rate_cards WHERE provider=$1", [provider]); }
  finally {
    await query("ALTER TABLE rate_cards ENABLE TRIGGER rate_cards_lock");
    await query("ALTER TABLE rate_card_items ENABLE TRIGGER rate_card_items_lock");
  }
}

describe("Equations", () => {
  it("prices a call at the 65% target margin: cost ÷ 0.35, then credits rounded up", () => {
    // 10,000 input + 2,000 output tokens at USD 4 / 20 per 1M = USD 0.08 → SAR 0.30 → SAR 0.857… → 86 credits.
    const { usd, lines } = costOfUsage(opus, { input: 10_000, output: 2_000 });
    expect(usd).toBeCloseTo(0.08, 10);
    expect(lines.map((l) => l.unit)).toEqual(["input", "output"]);
    const price = targetPriceSar(usd * 3.75, S);
    expect(price).toBeCloseTo(0.857142857, 8);
    expect(creditsFor(price, S)).toBe(86);
    // Every credit's direct cost stays within SAR 0.0035 (the 65% budget).
    expect((usd * 3.75) / creditsFor(price, S)).toBeLessThanOrEqual(0.0035);
  });

  it("splits cache writes into 5-minute and 1-hour shares and prices searches", () => {
    const r = costOfUsage(opus, { input: 0, output: 0, cacheRead: 1_000_000, cacheWrite: 300_000, cacheWrite1h: 100_000, searches: 4 });
    expect(r.lines).toEqual([
      { unit: "cache_read", quantity: 1_000_000, rateUsd: 0.4, usd: 0.4 },
      { unit: "cache_write_5m", quantity: 200_000, rateUsd: 5, usd: 1 },
      { unit: "cache_write_1h", quantity: 100_000, rateUsd: 8, usd: 0.8 },
      { unit: "search", quantity: 4, rateUsd: 0.01, usd: 0.04 },
    ]);
    expect(r.usd).toBeCloseTo(2.24, 10);
  });

  it("rounds up once and applies the minimum charge, without adding a credit for floating-point noise", () => {
    expect(creditsFor(0.0001, S)).toBe(1); // minimum charge
    expect(creditsFor(0.86, S)).toBe(86);
    expect(creditsFor(0.861, S)).toBe(87);
    expect(creditsFor(0.1 + 0.2, S)).toBe(30); // 0.30000000000000004 → 30, not 31
    expect(creditsFor(0, { ...S, minExecutionCredits: 0 })).toBe(0);
  });

  it("matches exact ids before the longest prefix", () => {
    const items = [{ modelPattern: "claude-opus-5*" }, { modelPattern: "claude-opus-5-5*" }, { modelPattern: "claude-opus-5-5-20260101" }];
    expect(patternMatches("claude-opus-5*", "claude-opus-5-5")).toBe(true);
    expect(patternMatches("gpt-5", "gpt-5-mini")).toBe(false);
    expect(pickItem(items, "claude-opus-5-5-20260101")?.modelPattern).toBe("claude-opus-5-5-20260101");
    expect(pickItem(items, "claude-opus-5-5-20270101")?.modelPattern).toBe("claude-opus-5-5*");
    expect(pickItem(items, "claude-opus-5-1")?.modelPattern).toBe("claude-opus-5*");
    expect(pickItem(items, "claude-sonnet-5")).toBeNull();
  });
});

describe("Seeded rate cards", () => {
  it("ships the former estimates as unpublished drafts: nothing is priced until the owner publishes", async () => {
    const seeded = (await listRateCards()).filter((c) => c.createdBy === "migration");
    expect(seeded.map((c) => [c.provider, c.status]).sort()).toEqual([["anthropic", "draft"], ["google", "draft"], ["openai", "draft"], ["voyage", "draft"]]);
    expect(await cardInForce("anthropic")).toBeNull();
    const q = await quote({ provider: "anthropic", model: "claude-opus-5-5", usage: { input: 1000, output: 1000 } });
    expect(q.rate).toBeNull();
    expect(q.costUsd).toBe(0);
  });
});

describe("Rate cards", () => {
  beforeEach(async () => { await resetProvider("anthropic"); });

  it("drafts are edited, then published (immutable) and used from their effective date", async () => {
    const seed = await createDraft({ provider: "anthropic", ...ACTOR });
    await expect(createDraft({ provider: "anthropic", ...ACTOR })).rejects.toThrow(/already has a draft/);
    const draft = await saveDraft({ id: seed.id, items: [opus], notes: "Checked against the price list", ...ACTOR });
    expect(draft.items).toEqual([opus]);
    await expect(saveDraft({ id: seed.id, items: [{ ...opus, inputPerMtok: -1 }], ...ACTOR })).rejects.toThrow(/Invalid price/);
    const published = await publishCard({ id: seed.id, reason: "Verified", ...ACTOR });
    expect(published.status).toBe("published");
    expect((await cardInForce("anthropic"))?.id).toBe(seed.id);

    // Immutable: no edits, no item changes, no deletion — even directly in SQL.
    await expect(saveDraft({ id: seed.id, items: [opus], ...ACTOR })).rejects.toThrow(/Only drafts/);
    await expect(query("UPDATE rate_card_items SET input_per_mtok=1 WHERE card_id=$1", [seed.id])).rejects.toThrow(/immutable/);
    await expect(query("UPDATE rate_cards SET notes='x' WHERE id=$1", [seed.id])).rejects.toThrow(/immutable/);
    await expect(query("DELETE FROM rate_cards WHERE id=$1", [seed.id])).rejects.toThrow(/cannot be deleted/);

    // A new version takes over from its effective date; the old one keeps pricing calls before it.
    const v2 = await createDraft({ provider: "anthropic", copyFrom: seed.id, ...ACTOR });
    expect(v2.version).toBe(seed.version + 1);
    await saveDraft({ id: v2.id, items: [{ ...opus, inputPerMtok: 3 }], ...ACTOR });
    const later = new Date(Date.now() + 3_600_000);
    await publishCard({ id: v2.id, effectiveFrom: later, reason: "Price cut", ...ACTOR });
    expect((await cardInForce("anthropic"))?.version).toBe(seed.version);
    expect((await cardInForce("anthropic", new Date(later.getTime() + 1)))?.version).toBe(v2.version);
    expect((await verifyPlatformAudit()).ok).toBe(true);
  });

  it("refuses to publish models without a price unless confirmed, and only drafts can be deleted", async () => {
    const seed = await createDraft({ provider: "anthropic", ...ACTOR });
    await saveDraft({ id: seed.id, items: [opus, { ...opus, modelPattern: "claude-new-model*", inputPerMtok: 0, outputPerMtok: 0 }], ...ACTOR });
    await expect(publishCard({ id: seed.id, reason: "Verified", ...ACTOR })).rejects.toThrow(/no price yet: claude-new-model\*/);
    await deleteDraft({ id: seed.id, ...ACTOR });
    await expect(getRateCard(seed.id)).rejects.toThrow(/not found/);
  });
});

describe("Exchange rate and quotes", () => {
  beforeEach(async () => { await resetProvider("anthropic"); });

  it("versions the USD→SAR rate and prices quotes with the versions in force", async () => {
    const fx0 = await currentFx();
    expect(fx0.sarPerUsd).toBe(3.75);
    const draft = await createDraft({ provider: "anthropic", ...ACTOR });
    await saveDraft({ id: draft.id, items: [opus], ...ACTOR });
    await publishCard({ id: draft.id, reason: "Verified", ...ACTOR });

    const q = await quote({ provider: "anthropic", model: "claude-opus-5-5", usage: { input: 10_000, output: 2_000 } });
    expect(q).toMatchObject({ rate: { cardId: draft.id, modelPattern: "claude-opus-5-5*" }, fx: { version: fx0.version, sarPerUsd: 3.75 }, credits: 86 });
    expect(q.costSar).toBeCloseTo(0.3, 10);
    expect(q.priceSar).toBeCloseTo(0.857142857, 8);

    const fx1 = await setFx({ sarPerUsd: 3.76, reason: "test", ...ACTOR });
    expect(fx1.version).toBe(fx0.version + 1);
    await expect(query("UPDATE fx_rates SET sar_per_unit=1")).rejects.toThrow(/append-only/);
    const q2 = await quote({ provider: "anthropic", model: "claude-opus-5-5", usage: { input: 10_000, output: 2_000 } });
    expect(q2.fx.version).toBe(fx1.version);
    await setFx({ sarPerUsd: 3.75, reason: "back to peg", ...ACTOR });
  });

  it("lists models used recently that no published card covers", async () => {
    const u = await makeUser();
    await query("INSERT INTO usage_records(workspace_id, model, purpose, provider, prompt_tokens, completion_tokens) VALUES ($1,'claude-opus-5-5','t','anthropic',1,1),($1,'gpt-9','t','openai',1,1)", [u.workspaceId]);
    let missing = await unpricedModels();
    expect(missing.some((m) => m.model === "claude-opus-5-5")).toBe(true);
    const draft = await createDraft({ provider: "anthropic", ...ACTOR });
    await saveDraft({ id: draft.id, items: [opus], ...ACTOR });
    await publishCard({ id: draft.id, reason: "Verified", ...ACTOR });
    missing = await unpricedModels();
    expect(missing.some((m) => m.model === "claude-opus-5-5")).toBe(false);
    expect(missing.some((m) => m.provider === "openai" && m.model === "gpt-9")).toBe(true);
    expect(await queryOne("SELECT 1 FROM platform_audit_log WHERE action='billing.rate_card.published'")).not.toBeNull();
  });
});
