/**
 * Platform AI policy (Super Admin blueprint, Phase 1 step 7): providers disabled and models blocked for every customer.
 *
 * It narrows, never widens: the effective policy for a call is the workspace's own AI policy minus what the platform
 * disallows. Customers' saved settings are not rewritten, so re-enabling a provider restores their previous choices.
 * Read through a short in-process cache (15 s); a change made on another server instance applies within that time.
 */
import { z } from "zod";
import { query, queryOne, transaction } from "../db";
import { badRequest, conflict, notFound } from "../errors";
import { parseSettings, WorkspaceSettingsSchema, type WorkspaceSettings } from "../settings";
import { splitPriceSpread } from "../ai/router";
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

// ───────────────────────── Per-workspace AI policy (admin panel) ─────────────────────────
// A workspace's own AI policy — which providers it approves, how it routes between them, and (routing="split") the
// weights of a genuine multi-provider traffic split — is "managed by the platform administrator" (see
// /api/settings's PATCH): the workspace route refuses to touch it, and until now nothing wrote it either, so in
// practice every workspace was stuck on its schema default (Anthropic only). These are the admin-panel read/write
// side of that policy, reusing WorkspaceSettingsSchema's own `ai` validation so it can never drift from what the
// router actually enforces.

const level = z.enum(["public", "internal", "confidential", "restricted"]);
const provider = z.enum(AI_PROVIDERS);
export const AiPolicyPatch = z.object({
  approvedProviders: z.array(provider).min(1).max(3),
  classificationCeiling: z.object({ anthropic: level, openai: level, google: level }).partial(),
  routing: z.enum(["quality", "balanced", "cost", "split"]),
  fallback: z.enum(["same_provider", "approved_providers"]),
  preferredProvider: provider.nullable(),
  trafficSplit: z.object({ anthropic: z.number().min(0).max(1000), openai: z.number().min(0).max(1000), google: z.number().min(0).max(1000) }).partial(),
  /** Confirms a "split" policy whose weighted providers have a large per-tier price gap (see splitPriceSpread).
   * Not stored: it only lets this one call through the check below. */
  acknowledgeCostGap: z.boolean(),
}).partial().strict();
export type AiPolicyPatchInput = z.infer<typeof AiPolicyPatch>;

async function loadWorkspaceSettings(workspaceId: string, c?: Parameters<typeof queryOne>[2], forUpdate = false) {
  const row = await queryOne<{ settings: unknown }>(`SELECT settings FROM workspaces WHERE id=$1${forUpdate ? " FOR UPDATE" : ""}`, [workspaceId], c);
  if (!row) throw notFound("Workspace not found");
  return parseSettings(row.settings);
}

/** The workspace's current AI policy (never the platform-wide narrowing policy above — see getPlatformAiPolicy). */
export async function getWorkspaceAiPolicy(workspaceId: string): Promise<WorkspaceSettings["ai"]> {
  return (await loadWorkspaceSettings(workspaceId)).ai;
}

/**
 * Merges `patch` onto a workspace's AI policy and saves it. Every field is optional and merges onto the current
 * value (an omitted field, including inside classificationCeiling/models, is left exactly as it was) — the same
 * "never reset what wasn't sent" contract /api/settings's PATCH uses for the rest of a workspace's settings.
 */
export async function updateWorkspaceAiPolicy(a: { workspaceId: string; patch: AiPolicyPatchInput; actorLabel: string; reason: string; ip?: string | null }): Promise<WorkspaceSettings["ai"]> {
  if (a.reason.trim().length < 3) throw badRequest("A reason is required.");
  const { acknowledgeCostGap, ...patch } = a.patch;
  return transaction(async (c) => {
    // Locks the row for the rest of this transaction: without it, two concurrent PATCHes (or a PATCH racing
    // /api/settings's own general settings write, which replaces the same JSONB column) each read the same stale
    // `current` snapshot and the one that commits last silently discards the other's change to *any* part of
    // settings, not just `ai` — a classic unlocked read-modify-write on a column replaced wholesale below. Mirrors
    // wallets.ts's lockAccount/debitInTx pattern for the same reason. /api/settings's own general PATCH takes the
    // same row lock (via getWorkspaceSettings's forUpdate option) so the two writers actually serialize against
    // each other, not just against themselves — locking only one side would leave the other free to still clobber
    // it. The broader settings subsystem beyond these two writers (onboarding, emergency-stop's own route) keeps
    // the same unlocked pattern pre-existing elsewhere and is left as-is: a larger, separate change out of scope here.
    const current = await loadWorkspaceSettings(a.workspaceId, c, true);
    const next = WorkspaceSettingsSchema.shape.ai.parse({
      ...current.ai, ...patch,
      classificationCeiling: { ...current.ai.classificationCeiling, ...(patch.classificationCeiling ?? {}) },
      trafficSplit: patch.trafficSplit ?? current.ai.trafficSplit,
    });
    // A "split" policy sends a real share of calls to every weighted provider; two providers' models for the "same"
    // tier are not necessarily priced alike, so an uninformed split can quietly cost far more than a single
    // provider would have. Surfaced here, not in the router, so it is seen once at configuration time rather than
    // discovered later as a bill. Mirrors pricing.ts's publishCard: refused by default, proceeds once acknowledged.
    const gap = next.routing === "split" ? splitPriceSpread({ ...current, ai: next }, next.approvedProviders, next.trafficSplit) : null;
    if (gap && !acknowledgeCostGap) {
      throw badRequest(
        `This split would send real traffic to ${gap.priciest.provider} at about ${gap.ratio}x the per-call cost of ` +
        `${gap.cheapest.provider} for the ${gap.tier} tier (${gap.priciest.model} vs ${gap.cheapest.model}). ` +
        `Resend with acknowledgeCostGap: true to proceed anyway.`,
      );
    }
    await query("UPDATE workspaces SET settings=$2, updated_at=now() WHERE id=$1", [a.workspaceId, { ...current, ai: next }], c);
    await platformAudit({ actorLabel: a.actorLabel, action: "platform.workspace.ai_policy.changed", targetType: "workspace", targetId: a.workspaceId,
      customerRef: a.workspaceId, reason: a.reason, ip: a.ip ?? null, metadata: { from: current.ai, to: next, costGapAcknowledged: gap ? true : undefined, costGap: gap } }, c);
    return next;
  });
}
