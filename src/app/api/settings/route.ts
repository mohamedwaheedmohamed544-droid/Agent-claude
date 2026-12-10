import { z } from "zod";
import { readJson, workspaceRoute } from "@/lib/api";
import { query, queryOne, transaction } from "@/lib/db";
import { audit } from "@/lib/audit";
import { WorkspaceSettingsSchema, getWorkspaceSettings } from "@/lib/settings";
import { resolveModels } from "@/lib/ai/models";
import { deletionStatus } from "@/lib/data-lifecycle";
import { AppError } from "@/lib/errors";
import { registry, providerConfigured } from "@/lib/ai/router";
import { ADAPTERS, PROVIDERS } from "@/lib/ai/providers";
import { getPlatformAiPolicy } from "@/lib/platform/ai-policy";

export const GET = workspaceRoute(async ({ workspaceId }) => {
  const settings = await getWorkspaceSettings(workspaceId);
  const ws = await queryOne<{ name: string }>("SELECT name FROM workspaces WHERE id=$1", [workspaceId]);
  const reg = registry(settings);
  const platform = await getPlatformAiPolicy();
  // Provider catalog for the AI policy screen: presence of a server key only, never its value; and whether the
  // platform has disabled the provider (the workspace's approval is kept but has no effect while it is).
  const providers = PROVIDERS.map((p) => ({ id: p, label: ADAPTERS[p].label, configured: providerConfigured(p), platformDisabled: platform.disabledProviders.includes(p),
    models: Object.fromEntries(reg.filter((m) => m.provider === p).map((m) => [m.tier, m.model])) }));
  return { workspaceName: ws?.name, settings, effectiveModels: resolveModels(settings), providers };
});

const level = z.enum(["public", "internal", "confidential", "restricted"]);
const provider = z.enum(["anthropic", "openai", "google"]);
const modelId = z.string().trim().max(100).regex(/^$|^[a-z0-9][a-z0-9.\-]*$/i, "invalid model id");
const tierModels = z.object({ fast: modelId, standard: modelId, advanced: modelId }).partial();
/** AI policy patch: every field optional and merged onto the current policy (no defaults that could reset it). */
const AiPatch = z.object({
  approvedProviders: z.array(provider).min(1).max(3),
  classificationCeiling: z.object({ anthropic: level, openai: level, google: level }).partial(),
  routing: z.enum(["quality", "balanced", "cost"]),
  fallback: z.enum(["same_provider", "approved_providers"]),
  preferredProvider: provider.nullable(),
  models: z.object({ anthropic: tierModels, openai: tierModels, google: tierModels }).partial(),
}).partial().strict();

const Patch = WorkspaceSettingsSchema.omit({ ai: true }).partial().extend({
  workspaceName: z.string().trim().min(1).max(120).optional(),
  ai: AiPatch.optional(),
}).strict();

export const PATCH = workspaceRoute(async ({ req, workspaceId, user, ip }) => {
  const body = await readJson(req);
  // AI models, providers and tools are platform settings, managed only from the admin panel. Checked on the keys the
  // client sent (the parsed patch fills in schema defaults for every key).
  if (body && typeof body === "object" && ["ai", "models", "disabledTools"].some((k) => k in (body as object))) {
    throw new AppError(403, "managed_by_platform", "AI models, providers and tools are managed by the platform administrator.");
  }
  // Zod 4 applies field defaults inside .partial(), so the parsed patch carries a default for every key. Keep only the
  // keys the client actually sent; otherwise saving one setting would reset all the others (emergency stop included).
  const parsed = Patch.parse(body);
  const sent = new Set(Object.keys(body as object));
  const patch = Object.fromEntries(Object.entries(parsed).filter(([k]) => sent.has(k))) as typeof parsed;
  const { workspaceName, ...rest } = patch;
  // Locks the same workspace row updateWorkspaceAiPolicy() locks (platform/ai-policy.ts), for the same reason: this
  // read-modify-write replaces the whole settings column, `ai` carried through from `current` unchanged below —
  // without the lock, a concurrent AI-policy change committed between this read and this write would be silently
  // discarded (or would itself discard a concurrent change made here to emergencyStop, maxParallelSteps, etc.), a
  // classic lost update. Locking only the AI-policy side is not enough: both writers of this column must take the
  // same row lock for either one's lock to actually serialize against the other.
  const next = await transaction(async (c) => {
    const current = await getWorkspaceSettings(workspaceId, c, true);
    if (rest.emergencyStop === false && current.emergencyStop && (await deletionStatus(workspaceId))) {
      throw new AppError(409, "deletion_scheduled", "This workspace is scheduled for deletion. Cancel the deletion to resume work.");
    }
    // `ai` can never be in `rest`: the guard above already rejected any request body that carries that key.
    const merged = WorkspaceSettingsSchema.parse({ ...current, ...rest, ai: current.ai, models: { ...current.models, ...(rest.models ?? {}) } });
    await query("UPDATE workspaces SET settings=$2, name=COALESCE($3,name), updated_at=now() WHERE id=$1", [workspaceId, merged, workspaceName ?? null], c);
    return merged;
  });
  await audit({ workspaceId, userId: user.id, actorType: "user", action: "settings.updated", metadata: { changed: Object.keys(patch) }, ip });
  return { settings: next };
}, { minRole: "admin" });
