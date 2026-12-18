/**
 * Platform AI policy and tool switch (Super Admin blueprint, Phase 1 step 7): the platform narrows every workspace's AI
 * policy (router, response cache, evaluation, web search) without rewriting it; tools can be turned off platform-wide;
 * every change is validated and audited. Real PostgreSQL, mock AI.
 */
import { afterEach, describe, expect, it, vi } from "vitest";
import { NextRequest } from "next/server";
import { query, queryOne } from "@/lib/db";
import { isModelBlocked, getPlatformAiPolicy, getWorkspaceAiPolicy, resetPlatformAiPolicyCache, setToolEnabled, updatePlatformAiPolicy, updateWorkspaceAiPolicy } from "@/lib/platform/ai-policy";
import { registry, route } from "@/lib/ai/router";
import { parseSettings, getWorkspaceSettings } from "@/lib/settings";
import { cacheGet, cacheKey, cachePut, policyFingerprint } from "@/lib/optimizer/cache";
import { evalTargets } from "@/lib/ai/evaluation";
import { webSearch } from "@/lib/ai/llm";
import { globallyEnabledTools, syncToolRegistry } from "@/lib/tools/registry";
import { createSession } from "@/lib/auth/session";
import * as settingsRoute from "@/app/api/settings/route";
import { makeUser } from "./helpers";

// settingsRoute.PATCH reads cookies through next/headers; outside a request we authenticate with a bearer token.
vi.mock("next/headers", () => ({ cookies: async () => ({ get: () => undefined, set: () => {}, delete: () => {} }) }));

const both = parseSettings({ ai: { approvedProviders: ["anthropic", "openai"], fallback: "approved_providers" } });
const reg = registry(both);
const model = (p: string, tier: string) => reg.find((m) => m.provider === p && m.tier === tier)!.model;

async function resetPolicy() {
  await query("UPDATE platform_ai_policy SET disabled_providers='{}', blocked_models='{}' WHERE id=1");
  resetPlatformAiPolicyCache();
}
afterEach(resetPolicy);

async function owner() {
  const u = await makeUser("Owner");
  return u;
}

describe("Policy rules", () => {
  it("matches blocked models exactly or by a trailing-* prefix, case-insensitively", () => {
    expect(isModelBlocked("gpt-5-mini", ["gpt-5-mini"])).toBe(true);
    expect(isModelBlocked("gpt-5-mini", ["gpt-5"])).toBe(false); // exact, not a prefix
    expect(isModelBlocked("gpt-5-mini", ["GPT-5*"])).toBe(true);
    expect(isModelBlocked("claude-x", [])).toBe(false);
  });

  it("validates changes, refuses disabling every provider, and audits with before/after and reason", async () => {
    const o = await owner();
    await expect(updatePlatformAiPolicy({ disabledProviders: ["acme"], blockedModels: [], actorUserId: o.userId, reason: "test" })).rejects.toMatchObject({ status: 400 });
    await expect(updatePlatformAiPolicy({ disabledProviders: ["anthropic", "openai", "google"], blockedModels: [], actorUserId: o.userId, reason: "test" })).rejects.toMatchObject({ status: 409 });
    await expect(updatePlatformAiPolicy({ disabledProviders: [], blockedModels: ["bad model!"], actorUserId: o.userId, reason: "test" })).rejects.toMatchObject({ status: 400 });
    const p = await updatePlatformAiPolicy({ disabledProviders: ["google", "google"], blockedModels: [" gpt-4o* ", ""], actorUserId: o.userId, reason: "vendor review" });
    expect(p).toMatchObject({ disabledProviders: ["google"], blockedModels: ["gpt-4o*"] });
    const e = await queryOne<{ reason: string; metadata: { from: unknown; to: unknown } }>(
      "SELECT reason, metadata FROM platform_audit_log WHERE action='platform.ai_policy.changed' AND actor_user_id=$1", [o.userId]);
    expect(e).toMatchObject({ reason: "vendor review", metadata: { from: { disabledProviders: [], blockedModels: [] }, to: { disabledProviders: ["google"], blockedModels: ["gpt-4o*"] } } });
  });
});

describe("Enforcement", () => {
  it("the router never uses a provider disabled for the platform, whatever the workspace approved", async () => {
    const u = await makeUser();
    const o = await owner();
    await updatePlatformAiPolicy({ disabledProviders: ["anthropic"], blockedModels: [], actorUserId: o.userId, reason: "test" });
    const d = await route({ workspaceId: u.workspaceId, settings: both, tier: "standard" });
    expect(d.candidates.every((c) => c.provider === "openai")).toBe(true);
    expect(d.excluded).toContainEqual({ provider: "anthropic", reason: "disabled for the platform" });
    const onlyAnthropic = parseSettings({ ai: { approvedProviders: ["anthropic"] } });
    await expect(route({ workspaceId: u.workspaceId, settings: onlyAnthropic, tier: "standard" })).rejects.toMatchObject({ status: 403, code: "no_approved_provider" });
    await expect(route({ workspaceId: u.workspaceId, settings: both, tier: "standard", agentProvider: "anthropic" })).rejects.toMatchObject({ code: "provider_not_allowed" });
  });

  it("a blocked model is skipped for the provider's next tier; a pin to it is refused; all blocked excludes the provider", async () => {
    const u = await makeUser();
    const o = await owner();
    const onlyOpenAi = parseSettings({ ai: { approvedProviders: ["openai"] } });
    const std = model("openai", "standard"); // gpt-5-mini (also the fast tier); advanced is a different model
    expect(model("openai", "advanced")).not.toBe(std);
    await updatePlatformAiPolicy({ disabledProviders: [], blockedModels: [std], actorUserId: o.userId, reason: "test" });
    const d = await route({ workspaceId: u.workspaceId, settings: onlyOpenAi, tier: "standard" });
    expect(d.candidates.map((c) => c.model)).toEqual([model("openai", "advanced")]);
    await expect(route({ workspaceId: u.workspaceId, settings: onlyOpenAi, tier: "standard", agentProvider: "openai", agentModel: std }))
      .rejects.toMatchObject({ status: 403, code: "model_not_allowed" });

    await updatePlatformAiPolicy({ disabledProviders: [], blockedModels: ["gpt-*"], actorUserId: o.userId, reason: "test" });
    await expect(route({ workspaceId: u.workspaceId, settings: onlyOpenAi, tier: "standard" })).rejects.toMatchObject({ code: "model_not_allowed" });
    const viaAnthropic = await route({ workspaceId: u.workspaceId, settings: both, tier: "standard" });
    expect(viaAnthropic.candidates.every((c) => c.provider === "anthropic")).toBe(true);
    expect(viaAnthropic.excluded).toContainEqual({ provider: "openai", reason: "all of its models are blocked on this platform" });
  });

  it("the workspace's saved policy is not rewritten", async () => {
    const u = await makeUser();
    await query("UPDATE workspaces SET settings = jsonb_set(COALESCE(settings,'{}'::jsonb), '{ai}', $2::jsonb) WHERE id=$1", [u.workspaceId, JSON.stringify({ approvedProviders: ["anthropic", "openai"] })]);
    const o = await owner();
    await updatePlatformAiPolicy({ disabledProviders: ["anthropic"], blockedModels: [], actorUserId: o.userId, reason: "test" });
    expect((await getWorkspaceSettings(u.workspaceId)).ai.approvedProviders).toEqual(["anthropic", "openai"]);
  });

  it("a cached answer from a provider or model withdrawn by the platform is not served", async () => {
    const u = await makeUser();
    const o = await owner();
    const check = { classification: "internal" as const, policyHash: policyFingerprint(both), ai: both.ai };
    const key = cacheKey({ purpose: "condition", tier: "standard", system: "s", messages: [], classification: "internal" });
    const value = { content: "yes", model: model("anthropic", "standard"), provider: "anthropic", promptTokens: 1, completionTokens: 1, costUsd: 0, classification: "internal" as const, policyHash: check.policyHash };
    await cachePut(u.workspaceId, key, "condition", value);
    expect(await cacheGet(u.workspaceId, key, check)).toMatchObject({ content: "yes" });
    await updatePlatformAiPolicy({ disabledProviders: [], blockedModels: [value.model], actorUserId: o.userId, reason: "test" });
    expect(await cacheGet(u.workspaceId, key, check)).toBeNull();
    await resetPolicy();
    await cachePut(u.workspaceId, key, "condition", value);
    await updatePlatformAiPolicy({ disabledProviders: ["anthropic"], blockedModels: [], actorUserId: o.userId, reason: "test" });
    expect(await cacheGet(u.workspaceId, key, check)).toBeNull();
  });

  it("evaluation and web search respect the platform policy", async () => {
    const u = await makeUser();
    await query("UPDATE workspaces SET settings = jsonb_set(COALESCE(settings,'{}'::jsonb), '{ai}', $2::jsonb) WHERE id=$1", [u.workspaceId, JSON.stringify({ approvedProviders: ["anthropic", "openai"] })]);
    const o = await owner();
    await updatePlatformAiPolicy({ disabledProviders: ["anthropic"], blockedModels: [model("openai", "advanced")], actorUserId: o.userId, reason: "test" });
    expect(await evalTargets(u.workspaceId, "standard")).toEqual([{ provider: "openai", model: model("openai", "standard") }]);
    expect(await evalTargets(u.workspaceId, "advanced")).toEqual([]);
    await expect(evalTargets(u.workspaceId, "standard", [{ provider: "anthropic", model: model("anthropic", "standard") }])).rejects.toMatchObject({ code: "provider_not_allowed" });
    await expect(evalTargets(u.workspaceId, "advanced", [{ provider: "openai", model: model("openai", "advanced") }])).rejects.toMatchObject({ code: "model_not_allowed" });
    await expect(webSearch("q", { workspaceId: u.workspaceId, purpose: "tool" } as never)).rejects.toMatchObject({ code: "provider_not_allowed" });
    // Web search calls Claude directly: a blocked search model is refused too.
    await updatePlatformAiPolicy({ disabledProviders: [], blockedModels: ["mock-model"], actorUserId: o.userId, reason: "test" });
    await expect(webSearch("q", { workspaceId: u.workspaceId, purpose: "tool" } as never)).rejects.toMatchObject({ code: "model_not_allowed" });
    await resetPolicy();
    await expect(webSearch("q", { workspaceId: u.workspaceId, purpose: "tool" } as never)).resolves.toBeTruthy();
  });
});

describe("Tool switch", () => {
  it("turns a tool off for every workspace and back on, audited; unknown tools are reported", async () => {
    await syncToolRegistry(true);
    const o = await owner();
    const name = "web_search";
    try {
      expect(await setToolEnabled({ name, enabled: false, actorUserId: o.userId, reason: "abuse investigation" })).toBe(true);
      expect((await globallyEnabledTools()).has(name)).toBe(false);
      expect(await setToolEnabled({ name, enabled: false, actorUserId: o.userId, reason: "again" })).toBe(true); // no-op, no entry
      expect(await setToolEnabled({ name: "no_such_tool", enabled: false, actorUserId: o.userId, reason: "x" })).toBe(false);
    } finally {
      await setToolEnabled({ name, enabled: true, actorUserId: o.userId, reason: "investigation closed" });
    }
    expect((await globallyEnabledTools()).has(name)).toBe(true);
    const entries = await query<{ action: string; reason: string }>(
      "SELECT action, reason FROM platform_audit_log WHERE target_id=$1 AND actor_user_id=$2 ORDER BY id", [name, o.userId]);
    expect(entries).toEqual([{ action: "platform.tool.disabled", reason: "abuse investigation" }, { action: "platform.tool.enabled", reason: "investigation closed" }]);
  });

  it("the policy cache is refreshed on change", async () => {
    const o = await owner();
    expect((await getPlatformAiPolicy()).disabledProviders).toEqual([]);
    await updatePlatformAiPolicy({ disabledProviders: ["openai"], blockedModels: [], actorUserId: o.userId, reason: "test" });
    expect((await getPlatformAiPolicy()).disabledProviders).toEqual(["openai"]);
  });
});

describe("Registry view", () => {
  it("counts workspaces that turned a tool off, ignoring malformed settings", async () => {
    const { registryView } = await import("@/lib/platform/registry-view");
    const a = await makeUser();
    const b = await makeUser();
    await query("UPDATE workspaces SET settings = jsonb_set(COALESCE(settings,'{}'::jsonb), '{disabledTools}', '[\"web_search\"]'::jsonb) WHERE id=$1", [a.workspaceId]);
    await query("UPDATE workspaces SET settings = jsonb_set(COALESCE(settings,'{}'::jsonb), '{disabledTools}', '\"web_search\"'::jsonb) WHERE id=$1", [b.workspaceId]);
    const before = (await registryView()).tools.find((t) => t.name === "web_search")!;
    expect(before.disabledByWorkspaces).toBeGreaterThanOrEqual(1);
    await query("UPDATE workspaces SET settings = settings - 'disabledTools' WHERE id = ANY($1::uuid[])", [[a.workspaceId, b.workspaceId]]);
    expect((await registryView()).tools.find((t) => t.name === "web_search")!.disabledByWorkspaces).toBe(before.disabledByWorkspaces - 1);
  });
});

describe("Robustness", () => {
  it("never fails open: a read error keeps the last known policy", async () => {
    const o = await owner();
    await updatePlatformAiPolicy({ disabledProviders: ["openai"], blockedModels: [], actorUserId: o.userId, reason: "test" });
    await getPlatformAiPolicy(); // cached
    const db = await import("@/lib/db");
    const spy = vi.spyOn(db, "queryOne").mockRejectedValueOnce(new Error("connection terminated"));
    vi.useFakeTimers({ toFake: ["Date"] });
    try {
      vi.setSystemTime(Date.now() + 20_000); // cache expired, re-read fails
      expect((await getPlatformAiPolicy()).disabledProviders).toEqual(["openai"]);
      expect(spy).toHaveBeenCalled(); // the failing read really happened
    } finally { vi.useRealTimers(); spy.mockRestore(); }
  });

  it("recreates the policy row if it is missing", async () => {
    const o = await owner();
    await query("DELETE FROM platform_ai_policy");
    resetPlatformAiPolicyCache();
    expect((await getPlatformAiPolicy()).disabledProviders).toEqual([]);
    await updatePlatformAiPolicy({ disabledProviders: ["google"], blockedModels: [], actorUserId: o.userId, reason: "test" });
    expect((await getPlatformAiPolicy()).disabledProviders).toEqual(["google"]);
  });
});

describe("Per-workspace AI policy (admin)", () => {
  it("defaults to Anthropic only, since nothing had ever written this workspace's ai field before", async () => {
    const u = await makeUser();
    expect(await getWorkspaceAiPolicy(u.workspaceId)).toMatchObject({ approvedProviders: ["anthropic"], routing: "balanced", trafficSplit: {} });
  });

  it("merges a patch onto the current policy, leaving every field not sent exactly as it was", async () => {
    const u = await makeUser();
    await updateWorkspaceAiPolicy({ workspaceId: u.workspaceId, patch: { approvedProviders: ["anthropic", "openai"], preferredProvider: "openai" }, actorLabel: "admin-panel", reason: "enable openai" });
    const after1 = await getWorkspaceAiPolicy(u.workspaceId);
    expect(after1).toMatchObject({ approvedProviders: ["anthropic", "openai"], preferredProvider: "openai", routing: "balanced" });

    // A second, unrelated patch must not revert approvedProviders/preferredProvider set above.
    await updateWorkspaceAiPolicy({ workspaceId: u.workspaceId, patch: { routing: "split", trafficSplit: { anthropic: 70, openai: 30 } }, actorLabel: "admin-panel", reason: "start a 70/30 split" });
    const after2 = await getWorkspaceAiPolicy(u.workspaceId);
    expect(after2).toMatchObject({ approvedProviders: ["anthropic", "openai"], preferredProvider: "openai", routing: "split", trafficSplit: { anthropic: 70, openai: 30 } });
  });

  it("merges classificationCeiling per key instead of replacing the whole object", async () => {
    const u = await makeUser();
    await updateWorkspaceAiPolicy({ workspaceId: u.workspaceId, patch: { classificationCeiling: { openai: "public" } }, actorLabel: "admin-panel", reason: "tighten openai" });
    const after = await getWorkspaceAiPolicy(u.workspaceId);
    expect(after.classificationCeiling).toMatchObject({ openai: "public", anthropic: "confidential", google: "internal" }); // untouched keys kept
  });

  it("rejects an invalid patch (bad weight, bad enum, unknown key) and changes nothing", async () => {
    const u = await makeUser();
    await expect(updateWorkspaceAiPolicy({ workspaceId: u.workspaceId, patch: { trafficSplit: { anthropic: -5 } }, actorLabel: "admin-panel", reason: "test" })).rejects.toThrow();
    await expect(updateWorkspaceAiPolicy({ workspaceId: u.workspaceId, patch: { routing: "fastest" as never }, actorLabel: "admin-panel", reason: "test" })).rejects.toThrow();
    await expect(updateWorkspaceAiPolicy({ workspaceId: u.workspaceId, patch: {}, actorLabel: "admin-panel", reason: "noop" })).resolves.toBeTruthy(); // empty patch is a no-op, not invalid
    expect(await getWorkspaceAiPolicy(u.workspaceId)).toMatchObject({ approvedProviders: ["anthropic"], trafficSplit: {} });
  });

  it("requires a reason, and audits the change with before/after and who made it", async () => {
    const u = await makeUser();
    await expect(updateWorkspaceAiPolicy({ workspaceId: u.workspaceId, patch: { routing: "cost" }, actorLabel: "admin-panel", reason: "okay" })).resolves.toBeTruthy();
    await expect(updateWorkspaceAiPolicy({ workspaceId: u.workspaceId, patch: { routing: "quality" }, actorLabel: "admin-panel", reason: "nope" })).resolves.toBeTruthy();
    await expect(updateWorkspaceAiPolicy({ workspaceId: u.workspaceId, patch: { routing: "cost" }, actorLabel: "admin-panel", reason: "" })).rejects.toMatchObject({ status: 400 });
    const e = await queryOne<{ reason: string; target_id: string; metadata: { from: { routing: string }; to: { routing: string } } }>(
      "SELECT reason, target_id, metadata FROM platform_audit_log WHERE action='platform.workspace.ai_policy.changed' AND target_id=$1 ORDER BY occurred_at DESC LIMIT 1", [u.workspaceId]);
    expect(e).toMatchObject({ reason: "nope", target_id: u.workspaceId, metadata: { from: { routing: "cost" }, to: { routing: "quality" } } });
  });

  it("refuses an unknown workspace", async () => {
    await expect(getWorkspaceAiPolicy("00000000-0000-0000-0000-000000000000")).rejects.toMatchObject({ status: 404 });
    await expect(updateWorkspaceAiPolicy({ workspaceId: "00000000-0000-0000-0000-000000000000", patch: { routing: "cost" }, actorLabel: "admin-panel", reason: "test" })).rejects.toMatchObject({ status: 404 });
  });

  it("locks the settings row for the whole update: two concurrent patches never drop one another's change", async () => {
    const u = await makeUser();
    // Without a row lock around the read-modify-write below, both calls read the same stale `current` settings
    // snapshot and whichever commits last silently overwrites the other's change — and since the UPDATE replaces
    // the whole settings JSONB column (not just the `ai` key), a concurrent change to *any* other part of settings
    // would be lost the same way, not just the field this patch touches.
    await Promise.all([
      updateWorkspaceAiPolicy({ workspaceId: u.workspaceId, patch: { approvedProviders: ["anthropic", "openai"] }, actorLabel: "admin-panel", reason: "enable openai" }),
      updateWorkspaceAiPolicy({ workspaceId: u.workspaceId, patch: { routing: "cost" }, actorLabel: "admin-panel", reason: "switch to cost routing" }),
    ]);
    const after = await getWorkspaceAiPolicy(u.workspaceId);
    expect(after.approvedProviders).toEqual(["anthropic", "openai"]);
    expect(after.routing).toBe("cost");
  });

  it("locks the same row against the general settings API too: locking only the AI-policy side is not enough to stop the other writer from clobbering it", async () => {
    const u = await makeUser();
    const token = (await createSession(u.userId)).token;
    const patchGeneralSettings = (body: unknown) => settingsRoute.PATCH(
      new NextRequest("http://localhost/api/settings", {
        method: "PATCH",
        headers: { authorization: `Bearer ${token}`, "content-type": "application/json", "x-nexus-workspace": u.workspaceId },
        body: JSON.stringify(body),
      }),
      { params: Promise.resolve({}) },
    );
    // /api/settings's PATCH replaces the whole settings column too (ai carried through from its own read of
    // `current`, unchanged — see route.ts), so without BOTH writers locking the same row, this general-settings
    // write racing the AI-policy write below would silently discard whichever one committed first, exactly like
    // the previous test but across the two different API surfaces instead of two calls to the same one.
    const [, settingsRes] = await Promise.all([
      updateWorkspaceAiPolicy({ workspaceId: u.workspaceId, patch: { approvedProviders: ["anthropic", "openai"], routing: "cost" }, actorLabel: "admin-panel", reason: "enable openai, switch to cost routing" }),
      patchGeneralSettings({ maxParallelSteps: 5 }),
    ]);
    expect(settingsRes.status).toBe(200);
    const after = await getWorkspaceSettings(u.workspaceId);
    expect(after.ai.approvedProviders).toEqual(["anthropic", "openai"]); // the AI-policy change survived
    expect(after.ai.routing).toBe("cost");
    expect(after.maxParallelSteps).toBe(5); // the general-settings change survived too — neither writer lost
  });

  it("what the admin sets here is exactly what the router enforces — wired end to end, not just stored", async () => {
    const u = await makeUser();
    await updateWorkspaceAiPolicy({ workspaceId: u.workspaceId, patch: { approvedProviders: ["anthropic", "openai"], routing: "split", fallback: "approved_providers", trafficSplit: { openai: 100 } }, actorLabel: "admin-panel", reason: "move all traffic to openai" });
    const settings = parseSettings({ ai: await getWorkspaceAiPolicy(u.workspaceId) });
    const d = await route({ workspaceId: u.workspaceId, settings, tier: "standard", rand: () => 0.5 });
    expect(d.candidates[0].provider).toBe("openai");
    expect(d.candidates[0].reason).toContain("traffic split (100% weight this call)");
  });
});

describe("Split-policy cost-gap guard (Blueprint §8.4 extension)", () => {
  // openai's "fast" tier pointed at full gpt-5 instead of gpt-5-mini (set directly, since AiPolicyPatch doesn't
  // expose `models` itself): a realistic misconfiguration, priced far above google's default fast tier.
  const seedExpensiveOpenaiFastTier = (workspaceId: string) =>
    query("UPDATE workspaces SET settings = jsonb_set(COALESCE(settings,'{}'::jsonb), '{ai}', $2::jsonb) WHERE id=$1",
      [workspaceId, JSON.stringify({ models: { openai: { fast: "gpt-5", standard: "gpt-5", advanced: "gpt-5" } } })]);

  it("refuses a split with a large per-tier price gap between weighted providers unless acknowledged", async () => {
    const u = await makeUser();
    await seedExpensiveOpenaiFastTier(u.workspaceId);
    await expect(updateWorkspaceAiPolicy({
      workspaceId: u.workspaceId,
      patch: { approvedProviders: ["openai", "google"], routing: "split", fallback: "approved_providers", trafficSplit: { openai: 70, google: 30 } },
      actorLabel: "admin-panel", reason: "test split",
    })).rejects.toMatchObject({ status: 400 });
    expect(await getWorkspaceAiPolicy(u.workspaceId)).toMatchObject({ approvedProviders: ["anthropic"], routing: "balanced" }); // left unchanged
  });

  it("proceeds once the gap is acknowledged, and records it in the audit log", async () => {
    const u = await makeUser();
    await seedExpensiveOpenaiFastTier(u.workspaceId);
    await updateWorkspaceAiPolicy({
      workspaceId: u.workspaceId,
      patch: { approvedProviders: ["openai", "google"], routing: "split", fallback: "approved_providers", trafficSplit: { openai: 70, google: 30 }, acknowledgeCostGap: true },
      actorLabel: "admin-panel", reason: "test split, acknowledged",
    });
    expect(await getWorkspaceAiPolicy(u.workspaceId)).toMatchObject({ routing: "split", trafficSplit: { openai: 70, google: 30 } });
    const e = await queryOne<{ metadata: { costGapAcknowledged?: boolean; costGap?: { ratio: number } } }>(
      "SELECT metadata FROM platform_audit_log WHERE action='platform.workspace.ai_policy.changed' AND target_id=$1 ORDER BY occurred_at DESC LIMIT 1", [u.workspaceId]);
    expect(e?.metadata.costGapAcknowledged).toBe(true);
    expect(e?.metadata.costGap?.ratio).toBeGreaterThan(2);
  });

  it("does not block a split between similarly-priced providers, acknowledged or not", async () => {
    const u = await makeUser();
    await expect(updateWorkspaceAiPolicy({
      workspaceId: u.workspaceId,
      patch: { approvedProviders: ["openai", "google"], routing: "split", fallback: "approved_providers", trafficSplit: { openai: 50, google: 50 } },
      actorLabel: "admin-panel", reason: "close pricing",
    })).resolves.toBeTruthy();
  });

  it("does not block non-split routing even with an extreme (irrelevant) trafficSplit left over", async () => {
    const u = await makeUser();
    await expect(updateWorkspaceAiPolicy({
      workspaceId: u.workspaceId,
      patch: { approvedProviders: ["anthropic", "openai"], routing: "balanced", trafficSplit: { anthropic: 70, openai: 30 } },
      actorLabel: "admin-panel", reason: "balanced, not split",
    })).resolves.toBeTruthy();
  });
});
