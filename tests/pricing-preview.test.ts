/**
 * Step 3: every AI call is priced when recorded (nobody is charged), and the admin panel's preview shows what each
 * customer would have been charged — rounded per execution exactly as charging will do it. Real PostgreSQL.
 */
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { query } from "@/lib/db";
import { chat } from "@/lib/ai/llm";
import { createDraft, invalidatePricingCache, priceCall, publishCard, saveDraft, type RateItem } from "@/lib/billing/pricing";
import { pricingPreview } from "@/lib/billing/preview";
import { createOrganization, createOrgWorkspace } from "@/lib/organizations";
import { balancesOf, ensureBillingAccount } from "@/lib/billing/wallets";
import { makeUser } from "./helpers";

const ACTOR = { actorLabel: "admin-panel" };
// The mock model used by tests: USD 4 / 20 per 1M input / output tokens.
const mockItem: RateItem = { modelPattern: "mock", inputPerMtok: 4, outputPerMtok: 20, cacheReadPerMtok: 0.4, cacheWritePerMtok: 5, cacheWrite1hPerMtok: 8, perSearch: 0.01 };
const opus: RateItem = { ...mockItem, modelPattern: "claude-opus-5-5*" };

/** Anthropic cards as they were before this file ran (other test files rely on the seeded draft). */
let saved: { cards: Array<Record<string, unknown>>; items: Array<Record<string, unknown>> } = { cards: [], items: [] };

/** Runs `fn` with the rate-card immutability triggers off (test database only). */
async function unlocked(fn: () => Promise<void>) {
  await query("ALTER TABLE rate_cards DISABLE TRIGGER rate_cards_lock");
  await query("ALTER TABLE rate_card_items DISABLE TRIGGER rate_card_items_lock");
  try { await fn(); } finally {
    await query("ALTER TABLE rate_cards ENABLE TRIGGER rate_cards_lock");
    await query("ALTER TABLE rate_card_items ENABLE TRIGGER rate_card_items_lock");
    invalidatePricingCache();
  }
}

const clearAnthropic = () => query("DELETE FROM rate_cards WHERE provider='anthropic'");

async function insertRows(table: string, rows: Array<Record<string, unknown>>) {
  for (const row of rows) {
    const cols = Object.keys(row);
    await query(`INSERT INTO ${table}(${cols.join(",")}) VALUES (${cols.map((_, i) => `$${i + 1}`).join(",")})`, cols.map((k) => row[k]));
  }
}

async function resetCards() {
  saved = {
    cards: await query("SELECT * FROM rate_cards WHERE provider='anthropic'"),
    items: await query("SELECT i.* FROM rate_card_items i JOIN rate_cards c ON c.id = i.card_id WHERE c.provider='anthropic'"),
  };
  await unlocked(async () => { await clearAnthropic(); });
}

async function restoreCards() {
  await unlocked(async () => {
    await clearAnthropic();
    await insertRows("rate_cards", saved.cards);
    await insertRows("rate_card_items", saved.items);
  });
}

/** Inserts a priced call directly (as recordUsage would) for preview arithmetic. */
async function pricedCall(workspaceId: string, priceSar: number, taskId: string | null = null, status = "priced") {
  await query(`INSERT INTO usage_records(workspace_id, task_id, model, purpose, provider, prompt_tokens, completion_tokens, pricing_status, cost_sar, price_sar)
               VALUES ($1,$2,'claude-opus-5-5','agent_step','anthropic',1,1,$3,$4,$5)`, [workspaceId, taskId, status, priceSar * 0.35, priceSar]);
}
async function task(workspaceId: string) {
  return (await query<{ id: string }>("INSERT INTO tasks(workspace_id, title, objective, status) VALUES ($1,'t','t','completed') RETURNING id", [workspaceId]))[0].id;
}

beforeAll(resetCards);
afterAll(restoreCards);

describe("Pricing at record time", () => {
  it("records calls as unpriced until a card is published, then priced with the versions used", async () => {
    const u = await makeUser();
    await chat({ system: "s", messages: [{ role: "user", content: "hello" }], ctx: { workspaceId: u.workspaceId, purpose: "agent_step" } });
    const before = (await query<{ pricing_status: string; price_sar: string }>("SELECT pricing_status, price_sar FROM usage_records WHERE workspace_id=$1", [u.workspaceId]))[0];
    expect(before).toMatchObject({ pricing_status: "unpriced" });
    expect(Number(before.price_sar)).toBe(0);

    const draft = await createDraft({ provider: "anthropic", ...ACTOR });
    await saveDraft({ id: draft.id, items: [mockItem, opus], ...ACTOR });
    await publishCard({ id: draft.id, reason: "Verified", ...ACTOR });

    await chat({ system: "s", messages: [{ role: "user", content: "hello again" }], ctx: { workspaceId: u.workspaceId, purpose: "agent_step" } });
    const row = (await query<{ pricing_status: string; prompt_tokens: number; completion_tokens: number; cost_usd: string; cost_sar: string; price_sar: string; pricing: Record<string, unknown> }>(
      "SELECT pricing_status, prompt_tokens, completion_tokens, cost_usd, cost_sar, price_sar, pricing FROM usage_records WHERE workspace_id=$1 ORDER BY id DESC LIMIT 1", [u.workspaceId]))[0];
    expect(row.pricing_status).toBe("priced");
    const usd = (row.prompt_tokens * 4 + row.completion_tokens * 20) / 1e6;
    expect(Number(row.cost_usd)).toBeCloseTo(usd, 8);
    expect(Number(row.cost_sar)).toBeCloseTo(usd * 3.75, 8);
    expect(Number(row.price_sar)).toBeCloseTo((usd * 3.75) / 0.35, 8);
    expect(row.pricing).toMatchObject({ card: draft.id, pattern: "mock", fx: expect.any(Number), settings: expect.any(Number) });
  });

  it("treats calls with nothing billable as free and never throws", async () => {
    expect(await priceCall("anthropic", "claude-opus-5-5", { input: 0, output: 0 })).toMatchObject({ status: "free", priceSar: 0 });
    expect(await priceCall("nobody", "x", { input: 5, output: 5 })).toMatchObject({ status: "unpriced" });
    const p = await priceCall("anthropic", "claude-opus-5-5", { input: 10_000, output: 2_000 });
    expect(p.status).toBe("priced");
    expect(p.priceSar).toBeCloseTo(0.857142857, 8);
  });
});

describe("Pricing preview", () => {
  it("rounds once per task, applies the minimum per execution, and never charges anyone", async () => {
    const u = await makeUser();
    const t1 = await task(u.workspaceId);
    // Task: 0.304 + 0.304 SAR = 0.608 → 61 credits (not 31 + 31 = 62).
    await pricedCall(u.workspaceId, 0.304, t1);
    await pricedCall(u.workspaceId, 0.304, t1);
    // A call outside any task, tiny: minimum charge 1 credit.
    await pricedCall(u.workspaceId, 0.0001);
    // Free (cached) and unpriced calls add no credits.
    await pricedCall(u.workspaceId, 0, null, "free");
    await pricedCall(u.workspaceId, 0, null, "unpriced");
    const p = await pricingPreview(7);
    const c = p.customers.find((x) => x.id === u.workspaceId)!;
    expect(c).toMatchObject({ kind: "workspace", executions: 4, calls: 5, unpricedCalls: 1, credits: 62 });
    expect(c.revenueSar).toBeCloseTo(0.62, 10);
    expect(c.costSar).toBeCloseTo((0.304 * 2 + 0.0001) * 0.35, 8);
    expect(c.margin).toBeGreaterThan(0.65);
    // Nothing was charged.
    expect((await balancesOf(await ensureBillingAccount({ kind: "workspace", id: u.workspaceId }))).total).toBe(0);
    expect((await query("SELECT 1 FROM credit_ledger_entries WHERE entry_type='consume' AND metadata->>'workspaceId'=$1", [u.workspaceId])).length).toBe(0);
  });

  it("groups an organization's workspaces into one customer", async () => {
    const owner = await makeUser("Org Owner");
    const org = await createOrganization(owner.userId, "Preview Org");
    const a = await createOrgWorkspace(org.id, owner.userId, "A");
    const b = await createOrgWorkspace(org.id, owner.userId, "B");
    await pricedCall(a, 0.5);
    await pricedCall(b, 0.25);
    const p = await pricingPreview(7);
    const c = p.customers.find((x) => x.id === org.id)!;
    expect(c).toMatchObject({ kind: "organization", name: "Preview Org", executions: 2, credits: 75 });
    expect(p.customers.some((x) => x.id === a || x.id === b)).toBe(false);
    expect(p.totals.credits).toBeGreaterThanOrEqual(75);
    expect(p.models.some((m) => m.model === "claude-opus-5-5" && m.status === "priced")).toBe(true);
  });
});
