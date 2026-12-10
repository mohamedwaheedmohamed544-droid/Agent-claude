/**
 * Reuse of deterministic internal decisions (planning, step conditions). The key is a hash of everything that
 * determines the answer — purpose, tier, system prompt (which carries the live agent roster), messages and the
 * output schema — so any change in inputs is a different key. Entries are scoped to one workspace (never shared),
 * expire, keep the input's classification, and are only written for successful, validated responses. Calls with
 * tools are never cached (they act on the world).
 *
 * Governance: the cache must never become a way around the workspace's current AI policy. The key also covers the
 * data classification and the agent's model pin, and each entry records a fingerprint of the AI policy in force when it
 * was written. A hit is served only if, under the policy in force *now*, the classification matches, the policy
 * fingerprint matches, and the provider that produced the answer is still approved and still allowed to receive data
 * of that classification. Anything else — missing or stale metadata, a changed policy — is a miss and the entry is
 * deleted, so the request goes through normal routing.
 */
import { createHash } from "node:crypto";
import { getPlatformAiPolicy, isModelBlocked } from "../platform/ai-policy";
import { query, queryOne } from "../db";
import { isLevel, permits, type Level } from "../security/classification";
import type { WorkspaceSettings } from "../settings";

type AiPolicy = WorkspaceSettings["ai"];

/** Deterministic JSON (sorted object keys) so equal policies always hash equally. */
function stable(v: unknown): string {
  if (Array.isArray(v)) return `[${v.map(stable).join(",")}]`;
  if (v && typeof v === "object") return `{${Object.keys(v).sort().map((k) => `${JSON.stringify(k)}:${stable((v as Record<string, unknown>)[k])}`).join(",")}}`;
  return JSON.stringify(v ?? null);
}

/**
 * Fingerprint of everything in the workspace settings that decides which provider and model may answer: the AI policy
 * (approved providers, classification ceilings, routing, fallback, preferred provider, per-provider models) and the
 * Claude model configuration. Any change produces a new fingerprint, which retires entries written under the old one.
 */
export function policyFingerprint(settings: Pick<WorkspaceSettings, "ai" | "models">): string {
  return createHash("sha256").update(stable({ ai: settings.ai, models: settings.models ?? null })).digest("hex").slice(0, 32);
}

/** Cache classification for a call: a known level, internal when unlabelled, null (do not cache) when unrecognised. */
export function cacheLevel(classification: string | null | undefined): Level | null {
  if (classification === null || classification === undefined || classification === "") return "internal";
  return isLevel(classification) ? classification : null;
}

export const CACHEABLE: Record<string, number> = { planning: 7 * 24, condition: 24, web_search: 1 }; // purpose → TTL hours

export function cacheKey(parts: {
  purpose: string; tier: string; system: string; messages: unknown; jsonSchema?: unknown;
  /** Data classification of the call (see cacheLevel). Different levels never share an entry. */
  classification?: string | null;
  /** Agent model policy: a pinned provider/model must not be answered by an entry another provider produced. */
  provider?: string | null; model?: string | null;
}): string {
  return createHash("sha256").update(JSON.stringify([
    parts.purpose, parts.tier, parts.system, parts.messages, parts.jsonSchema ?? null,
    cacheLevel(parts.classification) ?? "unrecognised", parts.provider ?? null, parts.model ?? null,
  ])).digest("hex");
}

/** What a hit is validated against: the classification of the current call and the policy in force now. */
export interface CacheCheck {
  classification: Level;
  policyHash: string;
  ai: Pick<AiPolicy, "approvedProviders" | "classificationCeiling">;
}

export interface CachedResponse {
  content: string | null; model: string; provider: string; promptTokens: number; completionTokens: number; costUsd: number;
}

/** Why a stored entry may not be served under the current policy (null = it may). Exposed for tests and diagnostics. */
export function cacheEntryRejection(
  entry: { classification: string | null; policy_hash: string | null; provider: string },
  check: CacheCheck,
): string | null {
  if (!entry.classification || !isLevel(entry.classification)) return "missing classification";
  if (entry.classification !== check.classification) return "classification mismatch";
  if (!entry.policy_hash) return "missing policy fingerprint";
  if (entry.policy_hash !== check.policyHash) return "AI policy changed since the entry was written";
  const provider = entry.provider as keyof AiPolicy["classificationCeiling"];
  if (!(check.ai.approvedProviders as string[]).includes(entry.provider)) return "provider no longer approved";
  if (!permits(check.ai.classificationCeiling[provider], check.classification)) return "provider no longer allowed to receive this classification";
  return null;
}

/**
 * Returns a cached answer only if it is still valid under the current policy (see the module comment). An entry that
 * fails validation is deleted and reported as a miss. Never logs the cached content.
 */
export async function cacheGet(workspaceId: string, key: string, check: CacheCheck): Promise<CachedResponse | null> {
  const row = await queryOne<{ response: { content: string | null }; model: string; provider: string; prompt_tokens: number; completion_tokens: number; cost_usd: string; classification: string | null; policy_hash: string | null }>(
    `SELECT response, model, provider, prompt_tokens, completion_tokens, cost_usd, classification, policy_hash
       FROM llm_cache WHERE workspace_id=$1 AND key_hash=$2 AND expires_at > now()`, [workspaceId, key]);
  if (!row) return null;
  // The platform policy can also withdraw a provider or a model after the answer was cached.
  const platform = await getPlatformAiPolicy();
  if (cacheEntryRejection(row, check) || platform.disabledProviders.includes(row.provider as never) || isModelBlocked(row.model, platform.blockedModels)) {
    await query("DELETE FROM llm_cache WHERE workspace_id=$1 AND key_hash=$2", [workspaceId, key]).catch(() => {});
    return null;
  }
  await query("UPDATE llm_cache SET hits = hits + 1 WHERE workspace_id=$1 AND key_hash=$2", [workspaceId, key]).catch(() => {});
  return { content: row.response.content, model: row.model, provider: row.provider, promptTokens: row.prompt_tokens, completionTokens: row.completion_tokens, costUsd: Number(row.cost_usd) };
}

export async function cachePut(workspaceId: string, key: string, purpose: string, v: CachedResponse & { classification: Level; policyHash: string }) {
  const ttl = CACHEABLE[purpose];
  if (!ttl) return;
  await query(
    `INSERT INTO llm_cache(workspace_id, key_hash, purpose, response, model, provider, prompt_tokens, completion_tokens, cost_usd, classification, policy_hash, expires_at)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11, now() + make_interval(hours => $12))
     ON CONFLICT (workspace_id, key_hash) DO UPDATE SET response=EXCLUDED.response, model=EXCLUDED.model, provider=EXCLUDED.provider,
       prompt_tokens=EXCLUDED.prompt_tokens, completion_tokens=EXCLUDED.completion_tokens, cost_usd=EXCLUDED.cost_usd,
       classification=EXCLUDED.classification, policy_hash=EXCLUDED.policy_hash, expires_at=EXCLUDED.expires_at, hits=0, created_at=now()`,
    [workspaceId, key, purpose, { content: v.content }, v.model, v.provider, v.promptTokens, v.completionTokens, v.costUsd, v.classification, v.policyHash, ttl],
  ).catch((e) => console.error("[optimizer] cache write failed", e.message));
}

/** Drops a cached answer that its caller found invalid, so it is never served again. */
export async function cacheDrop(workspaceId: string, key: string) {
  await query("DELETE FROM llm_cache WHERE workspace_id=$1 AND key_hash=$2", [workspaceId, key]);
}

export async function pruneCache() {
  await query("DELETE FROM llm_cache WHERE expires_at < now()");
}
