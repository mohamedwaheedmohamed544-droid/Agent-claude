/**
 * What the platform console shows for the model and tool registry: the platform AI policy, each provider's state,
 * the default models per tier with their capabilities, and every tool with its platform switch and how many
 * workspaces turned it off for themselves.
 */
import { query } from "../db";
import { ADAPTERS, PROVIDERS } from "../ai/providers";
import { providerConfigured, registry } from "../ai/router";
import { modelCapabilities } from "../ai/capabilities";
import { parseSettings } from "../settings";
import { allTools, syncToolRegistry } from "../tools/registry";
import { getPlatformAiPolicy, isModelBlocked } from "./ai-policy";

export async function registryView() {
  const policy = await getPlatformAiPolicy();
  const defaults = registry(parseSettings({}));
  await syncToolRegistry();
  const flags = new Map((await query<{ name: string; enabled: boolean }>("SELECT name, enabled FROM tool_registry")).map((r) => [r.name, r.enabled]));
  const optedOut = new Map((await query<{ name: string; n: number }>(
    `SELECT t.name, count(*)::int AS n FROM workspaces w, jsonb_array_elements_text(CASE WHEN jsonb_typeof(w.settings->'disabledTools') = 'array' THEN w.settings->'disabledTools' ELSE '[]'::jsonb END) AS t(name) GROUP BY t.name`)).map((r) => [r.name, r.n]));
  return {
    policy,
    providers: PROVIDERS.map((p) => ({ provider: p, label: ADAPTERS[p].label, configured: providerConfigured(p), disabled: policy.disabledProviders.includes(p) })),
    models: defaults.map((m) => ({ provider: m.provider, tier: m.tier, model: m.model, capabilities: modelCapabilities(m.model), blocked: isModelBlocked(m.model, policy.blockedModels) })),
    tools: allTools().map((t) => ({
      name: t.name, description: t.description, riskLevel: t.riskLevel, category: t.category, integration: t.integration ?? null,
      enabled: flags.get(t.name) ?? true, disabledByWorkspaces: optedOut.get(t.name) ?? 0,
    })).sort((a, b) => a.category.localeCompare(b.category) || a.name.localeCompare(b.name)),
  };
}
