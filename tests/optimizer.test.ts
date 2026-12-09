/**
 * Self-optimizing runtime: the learned tier policy (exploit only with evidence, explore a small deterministic share,
 * escalate on failure, revert when quality drops, learn from ratings), context compaction, reuse of identical
 * planning decisions, and the savings ledger — exercised through real task runs with the mock model.
 */
import { beforeAll, describe, expect, it } from "vitest";
import { query, queryOne } from "@/lib/db";
import { ensureSystemAgents, getAgent } from "@/lib/agents/store";
import { syncToolRegistry } from "@/lib/tools/registry";
import { handleChatMessage } from "@/lib/orchestrator/chat";
import { runTask } from "@/lib/orchestrator/engine";
import { decideTier, recordOutcome, unitHash, wilsonLower, TIERS, type TierStats } from "@/lib/optimizer/policy";
import { compactHistory, historyTokens, stripThinkingFrom } from "@/lib/optimizer/compaction";
import { optimizerReport } from "@/lib/optimizer/report";
import { submitFeedback } from "@/lib/learning";
import type { ChatMessage } from "@/lib/ai/llm";
import type { ModelTier } from "@/lib/ai/models";
import { makeUser } from "./helpers";

beforeAll(async () => { await ensureSystemAgents(true); await syncToolRegistry(true); });

const stats = (s: Partial<Record<ModelTier, [number, number]>>): Record<ModelTier, TierStats> =>
  Object.fromEntries(TIERS.map((t) => [t, { n: s[t]?.[0] ?? 0, successes: s[t]?.[1] ?? 0, meanCost: 0 }])) as Record<ModelTier, TierStats>;
const keyWith = (pred: (u: number) => boolean) => { for (let i = 0; ; i++) if (pred(unitHash(`k${i}`))) return `k${i}`; };
const base = { mode: "auto" as const, pinnedModel: false, retryAfterFailure: false };

describe("Tier policy (pure)", () => {
  it("uses a cheaper tier only once its measured success matches the configured tier", () => {
    const k = keyWith((u) => u >= 0.15);
    expect(decideTier({ ...base, configured: "standard", stats: stats({ fast: [12, 12], standard: [12, 12] }), exploreKey: k })).toMatchObject({ tier: "fast", reason: "exploit" });
    expect(decideTier({ ...base, configured: "standard", stats: stats({ fast: [12, 8], standard: [12, 12] }), exploreKey: k })).toMatchObject({ tier: "standard", reason: "configured" });
    expect(decideTier({ ...base, configured: "advanced", stats: stats({ fast: [10, 5], standard: [20, 20], advanced: [20, 20] }), exploreKey: k })).toMatchObject({ tier: "standard", reason: "exploit" });
    expect(decideTier({ ...base, configured: "standard", stats: stats({ fast: [5, 5], standard: [12, 12] }), exploreKey: k })).toMatchObject({ tier: "standard" }); // too little evidence
  });

  it("explores a cheaper tier for a small, deterministic share of steps while evidence is missing", () => {
    expect(decideTier({ ...base, configured: "standard", stats: stats({}), exploreKey: keyWith((u) => u < 0.15) })).toMatchObject({ tier: "fast", reason: "explore", explored: true });
    expect(decideTier({ ...base, configured: "standard", stats: stats({}), exploreKey: keyWith((u) => u >= 0.15) })).toMatchObject({ tier: "standard", explored: false });
    expect(decideTier({ ...base, configured: "fast", stats: stats({}), exploreKey: keyWith((u) => u < 0.15) })).toMatchObject({ tier: "fast", reason: "configured" });
    const share = Array.from({ length: 2000 }, (_, i) => unitHash(`step-${i}`) < 0.15).filter(Boolean).length / 2000;
    expect(share).toBeGreaterThan(0.12);
    expect(share).toBeLessThan(0.18);
  });

  it("escalates a retry after a quality failure, above the configured tier if needed", () => {
    expect(decideTier({ ...base, configured: "standard", stats: stats({}), retryAfterFailure: true, previousTier: "fast", exploreKey: "x" })).toMatchObject({ tier: "standard", reason: "escalate" });
    expect(decideTier({ ...base, configured: "standard", stats: stats({}), retryAfterFailure: true, previousTier: "standard", exploreKey: "x" })).toMatchObject({ tier: "advanced", reason: "escalate" });
    expect(decideTier({ ...base, configured: "advanced", stats: stats({}), retryAfterFailure: true, previousTier: "advanced", exploreKey: "x" })).toMatchObject({ tier: "advanced" });
  });

  it("respects off, observe and pinned models", () => {
    const s = stats({ fast: [20, 20], standard: [20, 20] });
    expect(decideTier({ ...base, mode: "off", configured: "standard", stats: s, exploreKey: "x" })).toMatchObject({ tier: "standard", reason: "off" });
    expect(decideTier({ ...base, mode: "observe", configured: "standard", stats: s, exploreKey: "x" })).toMatchObject({ tier: "standard", reason: "observe" });
    expect(decideTier({ ...base, pinnedModel: true, configured: "standard", stats: s, exploreKey: "x" })).toMatchObject({ tier: "standard", reason: "pinned" });
  });

  it("computes a conservative confidence floor", () => {
    expect(wilsonLower(0, 0)).toBe(0);
    expect(wilsonLower(10, 10)).toBeGreaterThan(0.85);
    expect(wilsonLower(10, 10)).toBeLessThan(1);
    expect(wilsonLower(50, 100)).toBeLessThan(0.5);
  });
});

describe("Context compaction", () => {
  it("trims old tool results once the history is large, keeps recent rounds and pairing intact, and is idempotent", () => {
    const big = "x".repeat(40_000);
    const msgs: ChatMessage[] = [
      { role: "user", content: "assignment" },
      { role: "assistant", content: [{ type: "tool_use", id: "t1", name: "fetch_url", input: {} }] },
      { role: "user", content: [{ type: "tool_result", tool_use_id: "t1", content: big }] },
      { role: "assistant", content: [{ type: "tool_use", id: "t2", name: "fetch_url", input: {} }] },
      { role: "user", content: [{ type: "tool_result", tool_use_id: "t2", content: big }] },
      { role: "assistant", content: [{ type: "tool_use", id: "t3", name: "fetch_url", input: {} }] },
      { role: "user", content: [{ type: "tool_result", tool_use_id: "t3", content: big }] },
    ];
    const before = historyTokens(msgs);
    const removed = compactHistory(msgs);
    expect(removed).toBeGreaterThan(9_000);
    expect(historyTokens(msgs)).toBeLessThan(before - 9_000);
    const content = (i: number) => ((msgs[i].content as Array<{ content: string; tool_use_id: string }>)[0]);
    expect(content(2).content.length).toBeLessThan(1_500);
    expect(content(2).tool_use_id).toBe("t1");
    expect(content(4).content).toBe(big); // last two rounds untouched
    expect(content(6).content).toBe(big);
    expect(msgs[0].content).toBe("assignment");
    expect(compactHistory(msgs)).toBe(0);
  });

  it("leaves small histories alone", () => {
    const msgs: ChatMessage[] = [{ role: "user", content: "short" }];
    expect(compactHistory(msgs)).toBe(0);
  });

  it("strips thinking blocks that come after a tool_result it truncates, since their signature no longer verifies", () => {
    const big = "x".repeat(40_000);
    const msgs: ChatMessage[] = [
      { role: "user", content: "assignment" },
      { role: "assistant", content: [{ type: "tool_use", id: "t1", name: "fetch_url", input: {} }] },
      { role: "user", content: [{ type: "tool_result", tool_use_id: "t1", content: big }] }, // index 2: will be truncated
      // This thinking block was signed over the full (untruncated) history above; once index 2 is cut, its signature
      // no longer matches what will actually be resent, so it must be dropped rather than resent unchanged.
      { role: "assistant", content: [{ type: "thinking", thinking: "reasoning about t1", signature: "sig-stale" }, { type: "tool_use", id: "t2", name: "fetch_url", input: {} }] },
      { role: "user", content: [{ type: "tool_result", tool_use_id: "t2", content: big }] },
      { role: "assistant", content: [{ type: "thinking", thinking: "reasoning about t2", signature: "sig-recent" }, { type: "tool_use", id: "t3", name: "fetch_url", input: {} }] },
      { role: "user", content: [{ type: "tool_result", tool_use_id: "t3", content: big }] },
    ];
    const removed = compactHistory(msgs);
    expect(removed).toBeGreaterThan(0);
    // Only t1's result (index 2) was old enough to truncate; t2's and t3's results are within the protected recent
    // window and stay full. But every thinking block from index 3 onward was signed over the full history including
    // the now-truncated index 2, so truncating it invalidates all of them, not just the one immediately after it.
    const blocksOf = (i: number) => msgs[i].content as Array<{ type: string }>;
    expect(blocksOf(3).some((b) => b.type === "thinking")).toBe(false); // stale signature dropped
    expect(blocksOf(3).some((b) => b.type === "tool_use")).toBe(true); // tool_use kept
    expect(blocksOf(5).some((b) => b.type === "thinking")).toBe(false); // also stripped: it too was signed over index 2
    expect(blocksOf(5).some((b) => b.type === "tool_use")).toBe(true);
    expect((msgs[4].content as Array<{ content: string }>)[0].content).toBe(big); // protected tool_result: untouched
    expect((msgs[6].content as Array<{ content: string }>)[0].content).toBe(big);
    expect(compactHistory(msgs)).toBe(0); // idempotent: nothing left that a second pass would change
  });

  it("leaves thinking blocks alone when the history is under the threshold and nothing is truncated", () => {
    const msgs: ChatMessage[] = [
      { role: "user", content: "assignment" },
      { role: "assistant", content: [{ type: "tool_use", id: "t1", name: "fetch_url", input: {} }] },
      { role: "user", content: [{ type: "tool_result", tool_use_id: "t1", content: "small result" }] },
      { role: "assistant", content: [{ type: "thinking", thinking: "reasoning about t1", signature: "sig-valid" }, { type: "tool_use", id: "t2", name: "fetch_url", input: {} }] },
    ];
    expect(compactHistory(msgs)).toBe(0); // under threshold: nothing truncated, so nothing needs stripping either
    expect((msgs[3].content as Array<{ type: string }>).some((b) => b.type === "thinking")).toBe(true);
  });

  it("stripThinkingFrom removes only thinking/redacted_thinking blocks, only after the given index", () => {
    const msgs: ChatMessage[] = [
      { role: "assistant", content: [{ type: "thinking", thinking: "a", signature: "s1" }, { type: "text", text: "hi", citations: null }] },
      { role: "user", content: "ok" },
      { role: "assistant", content: [{ type: "redacted_thinking", data: "opaque" }, { type: "tool_use", id: "t1", name: "x", input: {} }] },
    ];
    stripThinkingFrom(msgs, 0);
    expect((msgs[0].content as Array<{ type: string }>).some((b) => b.type === "thinking")).toBe(true); // at/before afterIndex: untouched
    const kept = msgs[2].content as Array<{ type: string }>;
    expect(kept.some((b) => b.type === "redacted_thinking")).toBe(false);
    expect(kept.some((b) => b.type === "tool_use")).toBe(true);
  });
});

describe("Learning from real runs", () => {
  it("runs a cheaper tier once it has proven itself, records the outcome, and learns from a 'needs work' rating", async () => {
    const u = await makeUser();
    const agent = (await getAgent(u.workspaceId, "analytics"))!;
    const configured = agent.tier;
    const ci = TIERS.indexOf(configured);
    expect(ci).toBeGreaterThan(0); // the starter analytics agent is above the fast tier
    const cheaper = TIERS[0];
    for (let i = 0; i < 12; i++) {
      await query("INSERT INTO optimizer_observations(workspace_id, agent_slug, tier, configured_tier, success, cost_usd) VALUES ($1,'analytics',$2,$3,true,0.01)", [u.workspaceId, cheaper, configured]);
      await query("INSERT INTO optimizer_observations(workspace_id, agent_slug, tier, configured_tier, success, cost_usd) VALUES ($1,'analytics',$2,$2,true,0.05)", [u.workspaceId, configured]);
    }
    const r = await handleChatMessage({ workspaceId: u.workspaceId, userId: u.userId, locale: "en", text: "Analyse our KPI data trends" });
    expect(await runTask(r.taskId!)).toBe("completed");
    const step = await queryOne<{ id: string; output_meta: { tier?: string } }>("SELECT id, output_meta FROM task_steps WHERE task_id=$1", [r.taskId]);
    expect(step!.output_meta.tier).toBe(cheaper);
    const obs = await queryOne<{ tier: string; success: boolean }>("SELECT tier, success FROM optimizer_observations WHERE step_id=$1", [step!.id]);
    expect(obs).toEqual({ tier: cheaper, success: true });
    expect(await queryOne("SELECT 1 FROM optimizer_events WHERE workspace_id=$1 AND kind='downgrade'", [u.workspaceId])).not.toBeNull();

    await submitFeedback(u.workspaceId, u.userId, "owner", { taskId: r.taskId!, stepId: step!.id, rating: -1 });
    expect((await queryOne<{ success: boolean }>("SELECT success FROM optimizer_observations WHERE step_id=$1", [step!.id]))!.success).toBe(false);
  });

  it("stops using a cheaper tier when its results drop, and logs the reversal", async () => {
    const u = await makeUser();
    const agent = (await getAgent(u.workspaceId, "analytics"))!;
    expect(TIERS.indexOf(agent.tier)).toBeGreaterThan(0);
    // Every tier below the configured one (not just `fast`) gets enough degraded observations: with fewer than
    // MIN_SAMPLES an intermediate tier would be explored on a hash of the step's random id, making the test flaky.
    const cheaperTiers = TIERS.slice(0, TIERS.indexOf(agent.tier));
    for (let i = 0; i < 12; i++) {
      for (const t of cheaperTiers) {
        await query("INSERT INTO optimizer_observations(workspace_id, agent_slug, tier, configured_tier, success) VALUES ($1,'analytics',$2,$3,$4)", [u.workspaceId, t, agent.tier, i < 6]);
      }
      await query("INSERT INTO optimizer_observations(workspace_id, agent_slug, tier, configured_tier, success) VALUES ($1,'analytics',$2,$2,true)", [u.workspaceId, agent.tier]);
    }
    await query("INSERT INTO optimizer_events(workspace_id, kind, agent_slug, detail) VALUES ($1,'downgrade','analytics',$2)", [u.workspaceId, { to: "fast" }]);
    const r = await handleChatMessage({ workspaceId: u.workspaceId, userId: u.userId, locale: "en", text: "Analyse our KPI data trends" });
    expect(await runTask(r.taskId!)).toBe("completed");
    const step = await queryOne<{ output_meta: { tier?: string } }>("SELECT output_meta FROM task_steps WHERE task_id=$1", [r.taskId]);
    expect(step!.output_meta.tier).toBe(agent.tier);
    expect(await queryOne("SELECT 1 FROM optimizer_events WHERE workspace_id=$1 AND kind='revert'", [u.workspaceId])).not.toBeNull();
  });

  it("keeps the configured tier when the workspace turns the optimizer off", async () => {
    const u = await makeUser();
    const agent = (await getAgent(u.workspaceId, "analytics"))!;
    await query("UPDATE workspaces SET settings = COALESCE(settings,'{}'::jsonb) || '{\"optimizer\":{\"mode\":\"off\"}}'::jsonb WHERE id=$1", [u.workspaceId]);
    for (let i = 0; i < 12; i++) await recordOutcome({ workspaceId: u.workspaceId, stepId: crypto.randomUUID(), agentSlug: "analytics", tier: "fast", configured: agent.tier, success: true, costUsd: 0, tokens: 0, explored: false }).catch(() => {});
    const r = await handleChatMessage({ workspaceId: u.workspaceId, userId: u.userId, locale: "en", text: "Analyse our KPI data trends" });
    expect(await runTask(r.taskId!)).toBe("completed");
    expect((await queryOne<{ output_meta: { tier?: string } }>("SELECT output_meta FROM task_steps WHERE task_id=$1", [r.taskId]))!.output_meta.tier).toBe(agent.tier);
  });
});

describe("Reusing identical decisions", () => {
  it("serves an identical plan from the workspace cache instead of calling the model, and never across workspaces", async () => {
    const u = await makeUser();
    const other = await makeUser("Other");
    const text = "Analyse our monthly KPI dashboard data trends";
    await handleChatMessage({ workspaceId: u.workspaceId, userId: u.userId, locale: "en", text });
    await handleChatMessage({ workspaceId: u.workspaceId, userId: u.userId, locale: "en", text });
    const planning = await query<{ model: string }>("SELECT model FROM usage_records WHERE workspace_id=$1 AND purpose='planning' ORDER BY id", [u.workspaceId]);
    expect(planning.map((p) => p.model.startsWith("cache:"))).toEqual([false, true]);
    expect(await queryOne("SELECT 1 FROM optimizer_events WHERE workspace_id=$1 AND kind='cache_hit' AND purpose='planning'", [u.workspaceId])).not.toBeNull();

    await handleChatMessage({ workspaceId: other.workspaceId, userId: other.userId, locale: "en", text });
    const otherPlanning = await query<{ model: string }>("SELECT model FROM usage_records WHERE workspace_id=$1 AND purpose='planning'", [other.workspaceId]);
    expect(otherPlanning.every((p) => !p.model.startsWith("cache:"))).toBe(true);
  });

  it("reports savings and the learned policy", async () => {
    const u = await makeUser();
    await query("INSERT INTO optimizer_events(workspace_id, kind, purpose, tokens_saved, usd_saved) VALUES ($1,'cache_hit','planning',1200,0.01),($1,'compaction','agent_step',9000,0)", [u.workspaceId]);
    await query("INSERT INTO optimizer_observations(workspace_id, agent_slug, tier, configured_tier, success) VALUES ($1,'analytics','standard','standard',true)", [u.workspaceId]);
    await getAgent(u.workspaceId, "analytics");
    const rep = await optimizerReport(u.workspaceId);
    expect(rep.mode).toBe("auto");
    expect(rep.totals.events).toBe(2);
    expect(JSON.stringify(rep)).not.toMatch(/token|usd|cost/i); // customers see what was optimized, not tokens or prices
    expect(rep.savings.map((s) => s.kind)).toEqual(["cache_hit", "compaction"]);
    expect(rep.policy.find((p) => p.agent === "analytics")).toBeTruthy();
  });
});
