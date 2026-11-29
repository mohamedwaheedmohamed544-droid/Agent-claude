import { workspaceRoute } from "@/lib/api";
import { anthropic, isMockMode } from "@/lib/ai/llm";
import { DEFAULT_MODEL } from "@/lib/ai/models";
import { providerConfigured, registry } from "@/lib/ai/router";
import { ADAPTERS, PROVIDERS } from "@/lib/ai/providers";
import { getWorkspaceSettings } from "@/lib/settings";

export const dynamic = "force-dynamic";
let cache: { at: number; models: Array<{ id: string; displayName: string }> } | null = null;

async function claudeModels(): Promise<{ models: Array<{ id: string; displayName: string }>; checked: boolean }> {
  if (isMockMode()) return { models: [{ id: DEFAULT_MODEL, displayName: "Claude Opus 5.5" }, { id: "claude-sonnet-5-5", displayName: "Claude Sonnet 5.5" }, { id: "claude-haiku-5-5", displayName: "Claude Haiku 5.5" }], checked: true };
  if (!process.env.ANTHROPIC_API_KEY) return { models: [], checked: false };
  if (!cache || Date.now() - cache.at > 600_000) {
    try {
      const models: Array<{ id: string; displayName: string }> = [];
      for await (const m of anthropic().models.list()) models.push({ id: m.id, displayName: m.display_name });
      cache = { at: Date.now(), models };
    } catch {
      return { models: [], checked: false };
    }
  }
  return { models: cache.models, checked: true };
}

/**
 * Models an agent can be set to: Claude models available to this account (Models API, cached 10 min), plus the
 * workspace's providers with their approval state and per-tier models, for the agent's provider policy.
 */
export const GET = workspaceRoute(async ({ workspaceId }) => {
  const settings = await getWorkspaceSettings(workspaceId);
  const claude = await claudeModels();
  const reg = registry(settings);
  const providers = PROVIDERS.map((p) => ({
    id: p, label: ADAPTERS[p].label, approved: settings.ai.approvedProviders.includes(p), configured: providerConfigured(p),
    models: [...new Set(reg.filter((m) => m.provider === p).map((m) => m.model))],
  }));
  return { ...claude, defaultModel: process.env.ANTHROPIC_MODEL || DEFAULT_MODEL, providers };
});
