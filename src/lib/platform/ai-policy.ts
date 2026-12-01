/**
 * Platform AI policy (Super Admin blueprint, Phase 1 step 7): providers disabled and models blocked for every customer.
 *
 * It narrows, never widens: the effective policy for a call is the workspace's own AI policy minus what the platform
 * disallows. Customers' saved settings are not rewritten, so re-enabling a provider restores their previous choices.
 * Read through a short in-process cache (15 s); a change made on another server instance applies within that time.
 */
import { query, queryOne, transaction } from "../db";
import { badRequest, conflict } from "../errors";
import { platformAudit } from "./audit";

export const AI_PROVIDERS = ["anthropic", "openai", "google"] as const;
export type AiProvider = (typeof AI_PROVIDERS)[number];

export interface PlatformAiPolicy { disabledProviders: AiProvider[]; blockedModels: string[]; updatedAt: Date | null; updatedBy: string | null }

const TTL_MS = 15_000;
let cached: { at: number; value: PlatformAiPolicy } | null = null;
export function resetPlatformAiPolicyCache() { cached = null; }

export async function getPlatformAiPolicy(): Promise<PlatformAiPolicy> {
  if (cached && Date.now() - cached.at < TTL_MS) return cached.value;
  let r: { disabled_providers: string[]; blocked_models: string[]; updated_at: Date; updated_by: string | null } | null;
  try {
    r = await queryOne("SELECT disabled_providers, blocked_models, updated_at, updated_by FROM platform_ai_policy WHERE id=1");
  } catch (e) {
    // Never fail open: keep enforcing the last known policy; with none known, the call fails rather than ignoring it.
    if (cached) return cached.value;
    throw e;
  }
  const value: PlatformAiPolicy = {
    disabledProviders: (r?.disabled_providers ?? []).filter((p): p is AiProvider => (AI_PROVIDERS as readonly string[]).includes(p)),
    blockedModels: r?.blocked_models ?? [],
    updatedAt: r?.updated_at ?? null,
    updatedBy: r?.updated_by ?? null,
  };
  cached = { at: Date.now(), value };
  return value;
}

/** True when `model` matches a blocked entry: an exact id, or a prefix written with a trailing '*'. */
export function isModelBlocked(model: string, blocked: string[]): boolean {
  const id = model.toLowerCase();
  return blocked.some((b) => {
    const e = b.toLowerCase();
    return e.endsWith("*") ? id.startsWith(e.slice(0, -1)) : id === e;
  });
}

const MODEL_RE = /^[a-z0-9][a-z0-9._:/@-]{1,99}\*?$/i;

/**
 * Changes the platform AI policy (admin panel; checked by the caller). Disabling every provider is refused, since it
 * would stop all AI work on the platform. Recorded in the platform audit log with the reason, in the same transaction.
 */
export async function updatePlatformAiPolicy(a: {
  disabledProviders: string[]; blockedModels: string[]; actorUserId?: string | null; actorLabel?: string; reason: string; ip?: string | null;
}): Promise<PlatformAiPolicy> {
  const disabled = [...new Set(a.disabledProviders)];
  if (disabled.some((p) => !(AI_PROVIDERS as readonly string[]).includes(p))) throw badRequest("Unknown provider");
  if (disabled.length >= AI_PROVIDERS.length) throw conflict("At least one AI provider must stay enabled for the platform");
  const blocked = [...new Set(a.blockedModels.map((m) => m.trim()).filter(Boolean))];
  if (blocked.length > 100 || blocked.some((m) => !MODEL_RE.test(m))) throw badRequest("Invalid model id (letters, digits and . _ : / @ -, optionally ending with *)");
  await transaction(async (c) => {
    const before = await queryOne<{ disabled_providers: string[]; blocked_models: string[] }>(
      "SELECT disabled_providers, blocked_models FROM platform_ai_policy WHERE id=1 FOR UPDATE", [], c);
    await query(
      `INSERT INTO platform_ai_policy(id, disabled_providers, blocked_models, updated_by, updated_at) VALUES (1, $1, $2, $3, now())
       ON CONFLICT (id) DO UPDATE SET disabled_providers=EXCLUDED.disabled_providers, blocked_models=EXCLUDED.blocked_models,
         updated_by=EXCLUDED.updated_by, updated_at=now()`,
      [disabled, blocked, a.actorUserId ?? null], c);
    await platformAudit({ actorUserId: a.actorUserId ?? null, actorLabel: a.actorLabel, action: "platform.ai_policy.changed", reason: a.reason, ip: a.ip,
      metadata: { from: { disabledProviders: before?.disabled_providers ?? [], blockedModels: before?.blocked_models ?? [] }, to: { disabledProviders: disabled, blockedModels: blocked } } }, c);
  });
  resetPlatformAiPolicyCache();
  return getPlatformAiPolicy();
}

/** Turns a tool on or off for every workspace (admin panel; checked by the caller). Audited with the reason. */
export async function setToolEnabled(a: { name: string; enabled: boolean; actorUserId?: string | null; actorLabel?: string; reason: string; ip?: string | null }): Promise<boolean> {
  return transaction(async (c) => {
    const row = await queryOne<{ enabled: boolean }>("SELECT enabled FROM tool_registry WHERE name=$1 FOR UPDATE", [a.name], c);
    if (!row) return false;
    if (row.enabled !== a.enabled) {
      await query("UPDATE tool_registry SET enabled=$2, updated_at=now() WHERE name=$1", [a.name, a.enabled], c);
      await platformAudit({ actorUserId: a.actorUserId ?? null, actorLabel: a.actorLabel, action: a.enabled ? "platform.tool.enabled" : "platform.tool.disabled",
        targetType: "tool", targetId: a.name, reason: a.reason, ip: a.ip }, c);
    }
    return true;
  });
}
