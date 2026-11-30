/**
 * Per-provider health for admins (Blueprint §8): whether each provider is approved by the workspace, has a key on the
 * server, answers its model-list endpoint, and offers the models the workspace would route to. Only presence and
 * reachability are reported — never key values.
 */
import { redactSecrets } from "../security/crypto";
import { getPlatformAiPolicy } from "../platform/ai-policy";
import type { WorkspaceSettings } from "../settings";
import { ADAPTERS, PROVIDERS, type ProviderId } from "./providers";
import { registry } from "./router";

export interface ProviderHealth {
  provider: ProviderId;
  label: string;
  approved: boolean;
  /** Disabled for the whole platform (overrides the workspace approval). */
  platformDisabled?: boolean;
  configured: boolean;
  reachable: boolean | null;
  error: string | null;
  classificationCeiling: string;
  models: Array<{ tier: string; model: string; available: boolean | null }>;
}

const cache = new Map<string, { at: number; ids: Set<string> | null; error: string | null }>();

async function modelIds(p: ProviderId, force: boolean): Promise<{ ids: Set<string> | null; error: string | null }> {
  const hit = cache.get(p);
  if (!force && hit && Date.now() - hit.at < 600_000) return hit;
  let v: { ids: Set<string> | null; error: string | null };
  try { v = { ids: new Set(await ADAPTERS[p].listModels()), error: null }; } catch (e) {
    v = { ids: null, error: redactSecrets(e instanceof Error ? e.message : String(e)).slice(0, 200) };
  }
  cache.set(p, { at: Date.now(), ...v });
  return v;
}

export async function providerHealth(settings: WorkspaceSettings, force = false): Promise<ProviderHealth[]> {
  const mock = process.env.NEXUS_LLM_PROVIDER === "mock";
  const reg = registry(settings);
  const platform = await getPlatformAiPolicy();
  return Promise.all(PROVIDERS.map(async (p) => {
    const configured = mock || ADAPTERS[p].configured();
    const tiers = reg.filter((m) => m.provider === p);
    const base = { provider: p, label: ADAPTERS[p].label, approved: settings.ai.approvedProviders.includes(p), configured, classificationCeiling: settings.ai.classificationCeiling[p], platformDisabled: platform.disabledProviders.includes(p) };
    if (mock) return { ...base, reachable: true, error: null, models: tiers.map((m) => ({ tier: m.tier, model: m.model, available: true })) };
    if (!configured) return { ...base, reachable: null, error: null, models: tiers.map((m) => ({ tier: m.tier, model: m.model, available: null })) };
    const { ids, error } = await modelIds(p, force);
    // Providers list model ids without dated suffixes inconsistently; accept an exact id or a dated variant.
    const has = (m: string) => ids ? [...ids].some((id) => id === m || id.startsWith(`${m}-`)) : null;
    return { ...base, reachable: ids !== null, error, models: tiers.map((m) => ({ tier: m.tier, model: m.model, available: has(m.model) })) };
  }));
}
