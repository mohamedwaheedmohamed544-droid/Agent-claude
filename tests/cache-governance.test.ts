/**
 * The runtime cache never serves an answer the current AI policy would not allow: entries are bound to the
 * workspace, the data classification, the agent's model pin and a fingerprint of the AI policy, and are re-validated
 * against the policy in force at lookup time.
 */
import { describe, expect, it } from "vitest";
import { query, queryOne } from "@/lib/db";
import { chat } from "@/lib/ai/llm";
import { cacheEntryRejection, cacheGet, cacheKey, cacheLevel, cachePut, policyFingerprint, type CacheCheck } from "@/lib/optimizer/cache";
import { parseSettings } from "@/lib/settings";
import { makeUser } from "./helpers";

const base = parseSettings({});
const req = (workspaceId: string, extra: Record<string, unknown> = {}) => ({
  system: "decide", messages: [{ role: "user" as const, content: "Is the KPI report needed?" }], cache: true,
  jsonSchema: { name: "c", schema: { type: "object", properties: {}, additionalProperties: false } },
  ctx: { workspaceId, purpose: "condition" }, ...extra,
});
const calls = async (workspaceId: string) =>
  (await query<{ model: string }>("SELECT model FROM usage_records WHERE workspace_id=$1 AND purpose='condition' ORDER BY id", [workspaceId])).map((r) => (r.model.startsWith("cache:") ? "hit" : "call"));
async function setAi(workspaceId: string, ai: Record<string, unknown>) {
  await query("UPDATE workspaces SET settings = jsonb_set(COALESCE(settings,'{}'::jsonb), '{ai}', $2::jsonb) WHERE id=$1", [workspaceId, JSON.stringify(ai)]);
}

describe("Cache identity and validation (end to end through chat)", () => {
  it("reuses an answer within the same workspace, classification and policy", async () => {
    const u = await makeUser();
    await chat(req(u.workspaceId));
    const second = await chat(req(u.workspaceId));
    expect(second.cached).toBe(true);
    expect(await calls(u.workspaceId)).toEqual(["call", "hit"]);
  });

  it("never shares entries between workspaces", async () => {
    const a = await makeUser();
    const b = await makeUser();
    await chat(req(a.workspaceId));
    expect((await chat(req(b.workspaceId))).cached).toBeFalsy();
  });

  it("does not reuse an answer across classification levels", async () => {
    const u = await makeUser();
    await chat(req(u.workspaceId, { classification: "internal" }));
    expect((await chat(req(u.workspaceId, { classification: "confidential" }))).cached).toBeFalsy();
    expect((await chat(req(u.workspaceId, { classification: "confidential" }))).cached).toBe(true);
    expect((await chat(req(u.workspaceId, { classification: "internal" }))).cached).toBe(true);
  });

  it("stops serving an entry once the AI policy changes, and deletes it", async () => {
    const u = await makeUser();
    await chat(req(u.workspaceId));
    expect(await queryOne("SELECT 1 FROM llm_cache WHERE workspace_id=$1", [u.workspaceId])).not.toBeNull();
    // e.g. an admin lowers Anthropic's ceiling or changes the approved list
    await setAi(u.workspaceId, { approvedProviders: ["anthropic"], classificationCeiling: { anthropic: "internal", openai: "internal", google: "internal" } });
    const after = await chat(req(u.workspaceId));
    expect(after.cached).toBeFalsy();
    expect(await calls(u.workspaceId)).toEqual(["call", "call"]);
    const rows = await query<{ policy_hash: string }>("SELECT policy_hash FROM llm_cache WHERE workspace_id=$1", [u.workspaceId]);
    expect(rows).toHaveLength(1); // the stale entry was replaced by one written under the new policy
  });

  it("does not let a pinned agent reuse another provider's answer", async () => {
    const u = await makeUser();
    await chat(req(u.workspaceId));
    expect((await chat(req(u.workspaceId, { provider: "anthropic", modelOverride: "claude-sonnet-5-5" }))).cached).toBeFalsy();
  });

  it("never caches calls with an unrecognised classification label", async () => {
    const u = await makeUser();
    await expect(chat(req(u.workspaceId, { classification: "top-secret" }))).rejects.toMatchObject({ code: "no_approved_provider" });
    expect(await calls(u.workspaceId)).toEqual([]);
    expect(await queryOne("SELECT 1 FROM llm_cache WHERE workspace_id=$1", [u.workspaceId])).toBeNull();
  });
});

describe("Stored metadata", () => {
  const check: CacheCheck = { classification: "internal", policyHash: policyFingerprint(base), ai: base.ai };
  const value = { content: "yes", model: "m", provider: "anthropic", promptTokens: 1, completionTokens: 1, costUsd: 0 };

  it("bypasses and deletes entries with missing or stale classification/policy metadata", async () => {
    const u = await makeUser();
    const key = cacheKey({ purpose: "condition", tier: "standard", system: "s", messages: [], classification: "internal" });
    await cachePut(u.workspaceId, key, "condition", { ...value, classification: "internal", policyHash: check.policyHash });
    expect(await cacheGet(u.workspaceId, key, check)).toMatchObject({ content: "yes" });

    await query("UPDATE llm_cache SET policy_hash=NULL WHERE workspace_id=$1", [u.workspaceId]); // pre-migration row
    expect(await cacheGet(u.workspaceId, key, check)).toBeNull();
    expect(await queryOne("SELECT 1 FROM llm_cache WHERE workspace_id=$1", [u.workspaceId])).toBeNull();

    await cachePut(u.workspaceId, key, "condition", { ...value, classification: "internal", policyHash: "old-policy" });
    expect(await cacheGet(u.workspaceId, key, check)).toBeNull();

    await cachePut(u.workspaceId, key, "condition", { ...value, classification: "internal", policyHash: check.policyHash });
    await query("UPDATE llm_cache SET classification='' WHERE workspace_id=$1", [u.workspaceId]);
    expect(await cacheGet(u.workspaceId, key, check)).toBeNull();
  });

  it("explains each rejection", () => {
    const ok = { classification: "internal", policy_hash: check.policyHash, provider: "anthropic" };
    expect(cacheEntryRejection(ok, check)).toBeNull();
    expect(cacheEntryRejection({ ...ok, classification: null }, check)).toBe("missing classification");
    expect(cacheEntryRejection({ ...ok, classification: "confidential" }, check)).toBe("classification mismatch");
    expect(cacheEntryRejection({ ...ok, policy_hash: null }, check)).toBe("missing policy fingerprint");
    expect(cacheEntryRejection({ ...ok, policy_hash: "x" }, check)).toBe("AI policy changed since the entry was written");
    expect(cacheEntryRejection({ ...ok, provider: "openai" }, check)).toBe("provider no longer approved");
    const restricted: CacheCheck = { ...check, classification: "restricted" };
    expect(cacheEntryRejection({ ...ok, classification: "restricted" }, restricted)).toBe("provider no longer allowed to receive this classification");
    expect(cacheLevel(undefined)).toBe("internal");
    expect(cacheLevel("bogus")).toBeNull();
  });

  it("keeps the existing expiry behaviour", async () => {
    const u = await makeUser();
    const key = cacheKey({ purpose: "condition", tier: "standard", system: "s", messages: [] });
    await cachePut(u.workspaceId, key, "condition", { ...value, classification: "internal", policyHash: check.policyHash });
    const exp = await queryOne<{ hours: number }>("SELECT round(extract(epoch FROM expires_at - created_at)/3600)::int AS hours FROM llm_cache WHERE workspace_id=$1", [u.workspaceId]);
    expect(exp!.hours).toBe(24); // CACHEABLE.condition
    await query("UPDATE llm_cache SET expires_at = now() - interval '1 second' WHERE workspace_id=$1", [u.workspaceId]);
    expect(await cacheGet(u.workspaceId, key, check)).toBeNull();
    await cachePut(u.workspaceId, cacheKey({ purpose: "agent_step", tier: "standard", system: "s", messages: [] }), "agent_step", { ...value, classification: "internal", policyHash: check.policyHash });
    expect((await query("SELECT 1 FROM llm_cache WHERE workspace_id=$1 AND purpose='agent_step'", [u.workspaceId])).length).toBe(0); // not cacheable
  });
});
