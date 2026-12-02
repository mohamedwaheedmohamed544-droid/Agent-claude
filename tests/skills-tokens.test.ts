/**
 * NSIP phase 8 — Token Intelligence and learning integration: per-skill tier learning through the existing optimizer,
 * the per-step skill context budget, definition caching, progressive-loading savings in the optimizer ledger, and the
 * bounded performance signal in discovery ranking.
 */
import { afterEach, beforeAll, describe, expect, it } from "vitest";
import { query, queryOne } from "@/lib/db";
import { ensureWorkspaceSeeded, syncCatalog } from "@/lib/agents/registry";
import { getAgentRuntime } from "@/lib/agents/runtime";
import { handleChatMessage } from "@/lib/orchestrator/chat";
import { runTask } from "@/lib/orchestrator/engine";
import { executeTool } from "@/lib/tools/executor";
import { runSkill } from "@/lib/skills/store";
import { activateVersion, cacheStats, clearDefinitionCache, createSkill, getSkillVersion, saveVersion, setSkillAvailability, type Actor } from "@/lib/skills/library";
import { chooseSkillTier, skillTierStats } from "@/lib/skills/tokens";
import { clearPerformanceSignals, performanceSignals } from "@/lib/skills/discovery";
import { clearSkillSettingsCache, updateSkillSettings } from "@/lib/skills/settings";
import { skillsAnalytics } from "@/lib/skills/admin";
import { unitHash } from "@/lib/optimizer/policy";
import { systemBlocks } from "@/lib/ai/providers/anthropic";
import { makeUser } from "./helpers";

const owner: Actor = { label: "admin-panel", reason: "Phase 8 token test" };
const uid = () => Math.random().toString(36).slice(2, 8);
const contract = {
  inputs: [{ key: "text", label: "Text", type: "string", required: true }],
  outputs: [{ key: "summary", label: "Summary", type: "string", required: true }],
  procedure: "Summarise the text in one sentence.", requiredTools: [], requiredClearance: "internal", tests: [{ name: "basic", input: { text: "x" } }],
};
async function skill(over: Record<string, unknown> = {}, withContract = true) {
  const key = `tk_${uid()}`;
  await createSkill({ scope: null, key, contract: withContract ? contract : undefined, content: {
    name: `Token ${key}`, nameAr: `مهارة ${key}`, summary: `Summarises business text ${key} in one sentence for tests.`, keywords: [`kw${key}`],
    domainKey: "productivity_admin", instructions: "Summarise the text clearly.", ...over } }, owner);
  await setSkillAvailability({ scope: null, key, availability: "all" }, owner);
  await activateVersion({ scope: null, key, version: 1 }, owner);
  return key;
}
/** Synthetic run history (aggregates only matter): n runs that started at `tier`. */
async function history(workspaceId: string, key: string, tier: string, n: number, ok: boolean, cost = 0.01) {
  for (let i = 0; i < n; i++) {
    await query(`INSERT INTO skill_runs(workspace_id, skill_key, skill_version, agent_slug, is_test, input, status, issues, duration_ms, tier, start_tier, attempts, quality_score, cost_usd)
                 VALUES ($1,$2,1,'writing',false,'{}',$3,'[]',100,$4,$4,1,$5,$6)`, [workspaceId, key, ok ? "succeeded" : "invalid", tier, ok ? 1 : 0.3, cost]);
  }
}

let ws: { workspaceId: string; userId: string };
beforeAll(async () => {
  await syncCatalog();
  ws = await makeUser("Tokens");
  await ensureWorkspaceSeeded(ws.workspaceId);
});
afterEach(async () => { await updateSkillSettings({ contextBudgetTokens: 6000 }, owner); clearSkillSettingsCache(); });

describe("prompt caching", () => {
  it("splits the system prompt into a cached stable prefix and an uncached per-step part", () => {
    expect(systemBlocks("ABC", undefined)).toEqual([{ type: "text", text: "ABC", cache_control: { type: "ephemeral" } }]);
    expect(systemBlocks("ABC|tail", 3)).toEqual([{ type: "text", text: "ABC", cache_control: { type: "ephemeral" } }, { type: "text", text: "|tail" }]);
    expect(systemBlocks("ABC", 3)).toHaveLength(1);
  });
});

describe("per-skill tier learning (existing optimizer)", () => {
  // Pick explore keys whose deterministic hash does / does not explore.
  const noExplore = Array.from({ length: 50 }, (_, i) => `k${i}`).find((k) => unitHash(k) >= 0.15)!;
  const explore = Array.from({ length: 200 }, (_, i) => `e${i}`).find((k) => unitHash(k) < 0.15)!;

  it("moves a skill to the cheaper tier once it has proven itself there, and records the saving", async () => {
    const key = await skill();
    expect(await chooseSkillTier({ workspaceId: ws.workspaceId, key, exploreKey: noExplore })).toMatchObject({ tier: "standard" });
    expect(await chooseSkillTier({ workspaceId: ws.workspaceId, key, exploreKey: explore })).toMatchObject({ tier: "fast", reason: "explore" });
    // The optimizer needs statistical confidence (Wilson lower bound), not just a few good runs.
    await history(ws.workspaceId, key, "standard", 20, true, 0.02);
    await history(ws.workspaceId, key, "fast", 10, true, 0.005);
    expect(await chooseSkillTier({ workspaceId: ws.workspaceId, key, exploreKey: noExplore })).toMatchObject({ tier: "standard" });
    await history(ws.workspaceId, key, "fast", 10, true, 0.005);
    expect((await skillTierStats(key)).fast).toMatchObject({ n: 20, successes: 20 });
    expect(await chooseSkillTier({ workspaceId: ws.workspaceId, key, exploreKey: noExplore })).toMatchObject({ tier: "fast", reason: "exploit" });
    const ev = await queryOne<{ kind: string; usd_saved: string }>("SELECT kind, usd_saved FROM optimizer_events WHERE workspace_id=$1 AND purpose=$2 AND kind='downgrade' ORDER BY created_at DESC LIMIT 1", [ws.workspaceId, `skill:${key}`]);
    expect(ev?.kind).toBe("downgrade");
    expect(Number(ev!.usd_saved)).toBeCloseTo(0.015, 3);

    // A real run starts at the learned tier and records it.
    const r = await runSkill({ workspaceId: ws.workspaceId, key, input: { text: "fine" }, userId: ws.userId, agentSlug: "writing" });
    expect(r.tier).toBe("fast");
    expect((await queryOne<{ s: string }>("SELECT start_tier AS s FROM skill_runs WHERE id=$1", [r.runId]))!.s).toBe("fast");
  });

  it("keeps the configured tier when the cheaper one is worse, and respects the workspace optimizer mode", async () => {
    const key = await skill();
    await history(ws.workspaceId, key, "standard", 10, true);
    await history(ws.workspaceId, key, "fast", 10, false);
    expect(await chooseSkillTier({ workspaceId: ws.workspaceId, key, exploreKey: noExplore })).toMatchObject({ tier: "standard" });
    const good = await skill();
    await history(ws.workspaceId, good, "standard", 20, true);
    await history(ws.workspaceId, good, "fast", 20, true);
    expect(await chooseSkillTier({ workspaceId: ws.workspaceId, key: good, exploreKey: noExplore })).toMatchObject({ tier: "fast" });
    const off = await makeUser("Optimizer off");
    await query("UPDATE workspaces SET settings = jsonb_set(coalesce(settings, '{}'::jsonb), '{optimizer}', '{\"mode\":\"off\"}') WHERE id=$1", [off.workspaceId]);
    expect(await chooseSkillTier({ workspaceId: off.workspaceId, key: good, exploreKey: noExplore })).toMatchObject({ tier: "standard", reason: "off" });
  });
});

describe("per-step context budget", () => {
  it("shortens loads that exceed the budget and refuses once it is used up; loads are accounted per skill", async () => {
    const long = "Step. ".repeat(3000); // ~4–5k tokens of instructions
    const key = await skill({ instructions: long, methodology: long }, false);
    await updateSkillSettings({ contextBudgetTokens: 1000 }, owner);
    const chat = await handleChatMessage({ workspaceId: ws.workspaceId, userId: ws.userId, locale: "en", text: "Draft a note to the team about the offsite" });
    const step = (await queryOne<{ id: string }>("SELECT id FROM task_steps WHERE task_id=$1", [chat.taskId]))!;
    const rt = (await getAgentRuntime(ws.workspaceId, "writing"))!;
    const ctx = { workspaceId: ws.workspaceId, userId: ws.userId, taskId: chat.taskId!, stepId: step.id, agentSlug: "writing", conversationId: null };
    const first = await executeTool("load_skill", { skill: key }, ctx, rt.allowedTools);
    expect(first.status).toBe("ok");
    const out = (first as { output: { tokens: number; note?: string } }).output;
    expect(out.note).toContain("context budget");
    expect(out.tokens).toBeLessThanOrEqual(1000);
    const used = await queryOne<{ t: number }>("SELECT loaded_tokens AS t FROM skill_step_usage WHERE step_id=$1 AND skill_key=$2", [step.id, key]);
    expect(used!.t).toBe(out.tokens);
    // Load until the budget is exhausted.
    let last = first;
    for (let i = 0; i < 6 && last.status === "ok"; i++) last = await executeTool("load_skill", { skill: key }, ctx, rt.allowedTools);
    expect(last.status).not.toBe("ok");
    expect((last as { error: string }).error).toContain("budget");
  });
});

describe("definition cache", () => {
  it("serves released versions from memory, never drafts, and never a stale built-in", async () => {
    const key = await skill();
    clearDefinitionCache();
    await getSkillVersion(null, key, 1);
    await getSkillVersion(null, key, 1);
    expect(cacheStats).toEqual({ hits: 1, misses: 1 });
    await saveVersion({ scope: null, key, content: { name: "Draft", nameAr: "مسودة", summary: "A draft that must always be read fresh from the database.", instructions: "Do the draft thing." } }, owner);
    const m0 = cacheStats.misses, h0 = cacheStats.hits;
    await getSkillVersion(null, key, 2); await getSkillVersion(null, key, 2);
    expect([cacheStats.misses - m0, cacheStats.hits - h0]).toEqual([2, 0]); // drafts are never cached
    // A built-in updated in place by a release has a new content hash → a different cache key.
    await getSkillVersion(null, "web_research", 1);
    const before = cacheStats.misses;
    await query("UPDATE skill_versions SET content_hash = 'release-' || content_hash WHERE workspace_id IS NULL AND skill_key='web_research' AND version=1");
    await getSkillVersion(null, "web_research", 1);
    expect(cacheStats.misses).toBe(before + 1);
    await query("UPDATE skill_versions SET content_hash = substring(content_hash from 9) WHERE workspace_id IS NULL AND skill_key='web_research' AND version=1");
  });
});

describe("savings and learning signals", () => {
  it("records tokens saved by the compact skill index in the optimizer ledger and reports them", async () => {
    const r = await handleChatMessage({ workspaceId: ws.workspaceId, userId: ws.userId, locale: "en", text: "Extract the mandatory requirements from the RFP contract clause [load-skill]" });
    expect(await runTask(r.taskId!)).toBe("completed");
    const ev = await queryOne<{ tokens_saved: number }>("SELECT tokens_saved FROM optimizer_events WHERE workspace_id=$1 AND purpose='skill_index' ORDER BY created_at DESC LIMIT 1", [ws.workspaceId]);
    expect(ev!.tokens_saved).toBeGreaterThan(0);
    expect((await skillsAnalytics(7)).savings!.indexTokens).toBeGreaterThan(0);
  });

  it("ranks proven skills slightly higher and weak or rarely chosen ones lower, bounded to ±0.05", async () => {
    const good = await skill(), weak = await skill(), shy = await skill();
    await history(ws.workspaceId, good, "standard", 10, true);
    await history(ws.workspaceId, weak, "standard", 10, false);
    for (let i = 0; i < 20; i++) await query("INSERT INTO skill_step_usage(workspace_id, agent_slug, skill_key, offered) VALUES ($1,'writing',$2,true)", [ws.workspaceId, shy]);
    clearPerformanceSignals();
    const s = await performanceSignals();
    expect(s.get(good)).toBe(0.05);
    expect(s.get(weak)).toBe(-0.05);
    expect(s.get(shy)).toBe(-0.03);
    for (const v of s.values()) expect(Math.abs(v)).toBeLessThanOrEqual(0.05);
  });
});
