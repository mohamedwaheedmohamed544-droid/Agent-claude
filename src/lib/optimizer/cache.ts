/**
 * Reuse of deterministic internal decisions (planning, step conditions). The key is a hash of everything that
 * determines the answer — purpose, tier, system prompt (which carries the live agent roster), messages and the
 * output schema — so any change in inputs is a different key. Entries are scoped to one workspace (never shared),
 * expire, keep the input's classification, and are only written for successful, validated responses. Calls with
 * tools are never cached (they act on the world).
 */
import { createHash } from "node:crypto";
import { query, queryOne } from "../db";

export const CACHEABLE: Record<string, number> = { planning: 7 * 24, condition: 24 }; // purpose → TTL hours

export function cacheKey(parts: { purpose: string; tier: string; system: string; messages: unknown; jsonSchema?: unknown }): string {
  return createHash("sha256").update(JSON.stringify([parts.purpose, parts.tier, parts.system, parts.messages, parts.jsonSchema ?? null])).digest("hex");
}

export interface CachedResponse {
  content: string | null; model: string; provider: string; promptTokens: number; completionTokens: number; costUsd: number;
}

export async function cacheGet(workspaceId: string, key: string): Promise<CachedResponse | null> {
  const r = await queryOne<{ response: { content: string | null }; model: string; provider: string; prompt_tokens: number; completion_tokens: number; cost_usd: string }>(
    `UPDATE llm_cache SET hits = hits + 1 WHERE workspace_id=$1 AND key_hash=$2 AND expires_at > now()
     RETURNING response, model, provider, prompt_tokens, completion_tokens, cost_usd`, [workspaceId, key]);
  return r ? { content: r.response.content, model: r.model, provider: r.provider, promptTokens: r.prompt_tokens, completionTokens: r.completion_tokens, costUsd: Number(r.cost_usd) } : null;
}

export async function cachePut(workspaceId: string, key: string, purpose: string, v: CachedResponse & { classification?: string | null }) {
  const ttl = CACHEABLE[purpose];
  if (!ttl) return;
  await query(
    `INSERT INTO llm_cache(workspace_id, key_hash, purpose, response, model, provider, prompt_tokens, completion_tokens, cost_usd, classification, expires_at)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10, now() + make_interval(hours => $11))
     ON CONFLICT (workspace_id, key_hash) DO UPDATE SET response=EXCLUDED.response, expires_at=EXCLUDED.expires_at`,
    [workspaceId, key, purpose, { content: v.content }, v.model, v.provider, v.promptTokens, v.completionTokens, v.costUsd, v.classification ?? "internal", ttl],
  ).catch((e) => console.error("[optimizer] cache write failed", e.message));
}

/** Drops a cached answer that its caller found invalid, so it is never served again. */
export async function cacheDrop(workspaceId: string, key: string) {
  await query("DELETE FROM llm_cache WHERE workspace_id=$1 AND key_hash=$2", [workspaceId, key]);
}

export async function pruneCache() {
  await query("DELETE FROM llm_cache WHERE expires_at < now()");
}
