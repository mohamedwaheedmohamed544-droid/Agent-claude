/**
 * Model registry and router (Blueprint §8.2–8.4).
 *
 * The router picks an ordered list of (provider, model) candidates for one call from:
 *  - the workspace policy: approved providers, a data-classification ceiling per provider, routing preference
 *    (quality / balanced / cost), fallback scope (same provider / any approved provider), preferred provider;
 *  - the agent's model policy (a pinned provider and/or model);
 *  - the request: tier, classification of the data in the call, need for tools / structured output;
 *  - health: models with repeated recent failures are skipped while others are available;
 *  - quality: evaluation pass rates (when the workspace has run evaluations).
 * It never returns a provider that is not approved or not allowed for the data's classification, so a fallback can
 * never send customer data somewhere the customer has not approved.
 */
import { query } from "../db";
import { AppError } from "../errors";
import { permits, rank } from "../security/classification";
import type { WorkspaceSettings } from "../settings";
import { estimateCostUsd, modelForTier, resolveModels, type ModelTier } from "./models";
import { capabilityGap, modelCapabilities } from "./capabilities";
import { ADAPTERS, PROVIDERS, type ProviderId } from "./providers";
import { getPlatformAiPolicy, isModelBlocked } from "../platform/ai-policy";

/** Platform defaults per provider and tier; workspaces can override per provider (settings.ai.models). */
function platformModels(p: ProviderId, settings: WorkspaceSettings): Record<ModelTier, string> {
  if (p === "anthropic") {
    const m = resolveModels(settings);
    return { fast: modelForTier(m, "fast")!, standard: modelForTier(m, "standard")!, advanced: modelForTier(m, "advanced")! };
  }
  const envName = p === "openai" ? "OPENAI_MODELS" : "GEMINI_MODELS";
  const defaults = p === "openai"
    ? { fast: "gpt-5-mini", standard: "gpt-5-mini", advanced: "gpt-5" }
    : { fast: "gemini-2.5-flash", standard: "gemini-2.5-flash", advanced: "gemini-2.5-pro" };
  try { return { ...defaults, ...(JSON.parse(process.env[envName] ?? "{}") as Partial<Record<ModelTier, string>>) }; } catch { return defaults; }
}

/** tools / structured: true = supported, false = not, null = unknown (see capabilities.ts). */
export interface RegistryModel { provider: ProviderId; tier: ModelTier; model: string; tools: boolean | null; structured: boolean | null; contextTokens: number; priceIn1k: number }

/** The model registry for a workspace: every provider × tier with capabilities and an estimated price. */
export function registry(settings: WorkspaceSettings): RegistryModel[] {
  const out: RegistryModel[] = [];
  for (const p of PROVIDERS) {
    const base = platformModels(p, settings);
    const over = settings.ai.models[p] ?? {};
    for (const tier of ["fast", "standard", "advanced"] as const) {
      const model = over[tier] || base[tier];
      out.push({ provider: p, tier, model, ...modelCapabilities(model), contextTokens: p === "google" ? 1_000_000 : p === "openai" ? 400_000 : 200_000,
        priceIn1k: estimateCostUsd(model, 1000, 1000) });
    }
  }
  return out;
}

export interface SplitPriceGap {
  tier: ModelTier;
  cheapest: { provider: ProviderId; model: string; priceIn1k: number };
  priciest: { provider: ProviderId; model: string; priceIn1k: number };
  ratio: number;
}

/**
 * The largest per-tier price gap among the providers a "split" policy actually weights (weight > 0), so a config
 * change can surface it before it becomes a cost surprise: a split sends a real share of calls to every weighted
 * provider, and two providers' models for the "same" tier are not necessarily priced alike. Null when there is
 * nothing to compare (fewer than two weighted providers with a known price) or every gap found is under
 * `threshold` (default 2×).
 */
export function splitPriceSpread(
  settings: WorkspaceSettings, approvedProviders: ProviderId[], trafficSplit: Partial<Record<ProviderId, number>>, threshold = 2,
): SplitPriceGap | null {
  const weighted = approvedProviders.filter((p) => (trafficSplit[p] ?? 0) > 0);
  if (weighted.length < 2) return null;
  const reg = registry(settings);
  let worst: SplitPriceGap | null = null;
  for (const tier of ["fast", "standard", "advanced"] as const) {
    const entries = weighted.map((p) => reg.find((m) => m.provider === p && m.tier === tier)!).filter((m) => m.priceIn1k > 0);
    if (entries.length < 2) continue;
    const cheapest = entries.reduce((a, b) => (b.priceIn1k < a.priceIn1k ? b : a));
    const priciest = entries.reduce((a, b) => (b.priceIn1k > a.priceIn1k ? b : a));
    const ratio = priciest.priceIn1k / cheapest.priceIn1k;
    if (ratio >= threshold && (!worst || ratio > worst.ratio)) {
      worst = {
        tier, ratio: Math.round(ratio * 10) / 10,
        cheapest: { provider: cheapest.provider, model: cheapest.model, priceIn1k: cheapest.priceIn1k },
        priciest: { provider: priciest.provider, model: priciest.model, priceIn1k: priciest.priceIn1k },
      };
    }
  }
  return worst;
}

export const providerConfigured = (p: ProviderId) => process.env.NEXUS_LLM_PROVIDER === "mock" || ADAPTERS[p].configured();

// ───────────────────────── Health & quality signals ─────────────────────────

const signalCache = new Map<string, { at: number; open: Set<string>; quality: Map<string, number> }>();

/** Models with ≥3 failures and no success in the last 5 minutes are "open" (skipped while alternatives exist). */
async function signals(workspaceId: string) {
  const hit = signalCache.get(workspaceId);
  if (hit && Date.now() - hit.at < 15_000) return hit;
  const rows = await query<{ provider: string; model: string; failures: number; successes: number }>(
    `SELECT provider, model, count(*) FILTER (WHERE NOT success AND (error IS NULL OR error NOT ILIKE '%declined%'))::int AS failures,
            count(*) FILTER (WHERE success)::int AS successes
       FROM usage_records WHERE workspace_id=$1 AND created_at > now() - interval '5 minutes' GROUP BY provider, model`, [workspaceId]).catch(() => []);
  const evals = await query<{ provider: string; model: string; rate: number }>(
    `SELECT provider, model, avg(CASE WHEN passed THEN 1 ELSE 0 END)::float AS rate FROM model_eval_results
      WHERE workspace_id=$1 AND created_at > now() - interval '30 days' GROUP BY provider, model`, [workspaceId]).catch(() => []);
  const v = {
    at: Date.now(),
    open: new Set(rows.filter((r) => r.failures >= 3 && r.successes === 0).map((r) => `${r.provider}:${r.model}`)),
    quality: new Map(evals.map((e) => [`${e.provider}:${e.model}`, e.rate])),
  };
  signalCache.set(workspaceId, v);
  return v;
}
export function resetRouterSignals() { signalCache.clear(); }

// ───────────────────────── Routing ─────────────────────────

export interface RouteInput {
  workspaceId: string;
  settings: WorkspaceSettings;
  tier: ModelTier;
  /** Highest classification of the data in this call (default internal). */
  classification?: string | null;
  /** Agent model policy: a pinned provider ("auto" = let the router choose) and/or a specific model. */
  agentProvider?: ProviderId | "auto" | null;
  agentModel?: string | null;
  needsTools?: boolean;
  needsStructured?: boolean;
  /** Source of randomness for routing="split"; defaults to Math.random. Inject a fixed one in tests. */
  rand?: () => number;
  /**
   * The provider that answered an earlier round of this same conversation (see runner.ts's Checkpoint.
   * conversationProvider). When set and still allowed, this call is pinned to it for this call only — the weighted
   * split roll (and the balanced/cost/quality ordering) never runs — without claiming the "agent policy" pin
   * reason, since no agent-level pin is actually in force. routing="split" draws a fresh weighted pick on every
   * call with no memory of which provider answered a prior round; under a non-pinned agent, two different rounds
   * of one multi-round step can land on two different providers, and a checkpoint's message history (including a
   * signed Anthropic thinking block from an earlier round) is sent as-is to whichever provider is picked next —
   * a thinking block's signature is bound to Anthropic and to the exact model/tools it was produced under, so a
   * different provider receiving it would corrupt or crash the call. Ignored (never throws) if the sticky
   * provider is no longer allowed (disapproved, disabled, or blocked meanwhile): the call re-routes normally,
   * accepting that risk rather than refusing to run at all — the same trade-off a mid-task classification change
   * already makes for routing in general.
   */
  stickyProvider?: ProviderId | null;
}
export interface Candidate { provider: ProviderId; model: string; reason: string }
export interface RouteDecision { candidates: Candidate[]; excluded: Array<{ provider: ProviderId; reason: string }>; explanation: string }

export async function route(r: RouteInput): Promise<RouteDecision> {
  const ai = r.settings.ai;
  const level = r.classification ?? "internal";
  const excluded: RouteDecision["excluded"] = [];
  // The platform's AI policy narrows the workspace's: disabled providers and blocked models are never used.
  const platform = await getPlatformAiPolicy();
  const blocked = (model: string) => isModelBlocked(model, platform.blockedModels);
  let allowed = PROVIDERS.filter((p) => {
    if (platform.disabledProviders.includes(p)) { excluded.push({ provider: p, reason: "disabled for the platform" }); return false; }
    if (!ai.approvedProviders.includes(p)) { excluded.push({ provider: p, reason: "not approved for this workspace" }); return false; }
    if (!providerConfigured(p)) { excluded.push({ provider: p, reason: "no API key configured on the server" }); return false; }
    if (!permits(ai.classificationCeiling[p], level)) { excluded.push({ provider: p, reason: `not allowed to receive ${level} data (ceiling: ${ai.classificationCeiling[p]})` }); return false; }
    return true;
  });

  const pinned = r.agentProvider && r.agentProvider !== "auto" ? r.agentProvider : null;
  if (pinned) {
    if (!allowed.includes(pinned)) {
      const why = excluded.find((e) => e.provider === pinned)?.reason ?? "unavailable";
      throw new AppError(403, "provider_not_allowed", `This agent is set to use ${ADAPTERS[pinned].label}, which is ${why}. Change the agent's model policy or the workspace AI policy.`);
    }
    allowed = [pinned];
  }
  if (!allowed.length) {
    throw new AppError(403, "no_approved_provider",
      `No approved AI provider may process this request (${level} data). ${excluded.map((e) => `${ADAPTERS[e.provider].label}: ${e.reason}`).join("; ")}.`);
  }

  const reg = registry(r.settings);
  const sig = await signals(r.workspaceId);
  const needs = { needsTools: r.needsTools, needsStructured: r.needsStructured };
  const capable = (model: string) => !blocked(model) && !capabilityGap(model, needs);
  // The agent's chosen model applies to its pinned provider (or, legacy, to Anthropic when no provider is pinned).
  const agentModelFor = (p: ProviderId) => (p === pinned && r.agentModel) || (!pinned && p === "anthropic" && r.agentModel) || null;
  // An explicit model pin is honoured as chosen: if it lacks a capability this request needs, refuse rather than
  // substitute another model. The pin is in force when its provider is pinned, or (legacy model-only pin) when
  // Anthropic is among the providers allowed for this request; otherwise it never applied, as before.
  const pinProvider: ProviderId | null = r.agentModel ? (pinned ?? (allowed.includes("anthropic") ? "anthropic" : null)) : null;
  if (pinProvider && r.agentModel && blocked(r.agentModel)) {
    throw new AppError(403, "model_not_allowed",
      `This agent is set to use ${r.agentModel}, which is not allowed on this platform. Choose another model for the agent.`);
  }
  if (pinProvider && r.agentModel && !capable(r.agentModel)) {
    throw new AppError(422, "model_capability_missing",
      `This agent is set to use ${r.agentModel}, but ${capabilityGap(r.agentModel, needs)}. Choose a model that supports what this task needs.`);
  }
  /**
   * The model for a provider at the requested tier — or, if that model lacks a required capability, the provider's
   * nearest other tier that has it. null = the provider has no capable model and is excluded.
   */
  const tierOrder: Record<ModelTier, ModelTier[]> = { fast: ["fast", "standard", "advanced"], standard: ["standard", "advanced", "fast"], advanced: ["advanced", "standard", "fast"] };
  const modelChoice = new Map<ProviderId, string | null>();
  const resolveModel = (p: ProviderId): string | null => {
    if (modelChoice.has(p)) return modelChoice.get(p)!;
    const preferred = agentModelFor(p);
    if (preferred) { modelChoice.set(p, preferred); return preferred; } // explicit pin: verified capable above, never substituted
    let choice: string | null = null;
    for (const t of tierOrder[r.tier]) {
      if (choice) break;
      const m = reg.find((x) => x.provider === p && x.tier === t)?.model;
      if (m && capable(m)) choice = m;
    }
    modelChoice.set(p, choice);
    return choice;
  };
  if (r.needsTools || r.needsStructured || platform.blockedModels.length) {
    allowed = allowed.filter((p) => {
      if (resolveModel(p)) return true;
      const m = agentModelFor(p) || reg.find((x) => x.provider === p && x.tier === r.tier)?.model || "";
      excluded.push({ provider: p, reason: blocked(m) && !capabilityGap(m, needs)
        ? "all of its models are blocked on this platform"
        : `no configured model supports this request (${capabilityGap(m, needs) ?? "its models are blocked on this platform"})` });
      return false;
    });
    if (!allowed.length) {
      if (!r.needsTools && !r.needsStructured) {
        throw new AppError(403, "model_not_allowed",
          `No approved AI model is allowed on this platform for this request. ${excluded.map((e) => `${ADAPTERS[e.provider].label}: ${e.reason}`).join("; ")}.`);
      }
      throw new AppError(422, "no_capable_model",
        `No approved AI model can handle this request (it needs ${[r.needsTools && "tool calls", r.needsStructured && "structured output"].filter(Boolean).join(" and ")}). ${excluded.map((e) => `${ADAPTERS[e.provider].label}: ${e.reason}`).join("; ")}.`);
    }
  }
  const modelFor = (p: ProviderId) => resolveModel(p) ?? reg.find((m) => m.provider === p && m.tier === r.tier)!.model;
  const score = (p: ProviderId) => sig.quality.get(`${p}:${modelFor(p)}`) ?? 0.75;
  const price = (p: ProviderId) => estimateCostUsd(modelFor(p), 1000, 1000) || Number.MAX_SAFE_INTEGER;

  const balancedOrder = (ps: ProviderId[]) => [...ps].sort((a, b) => {
    if (ai.preferredProvider === a && ai.preferredProvider !== b) return -1;
    if (ai.preferredProvider === b && ai.preferredProvider !== a) return 1;
    if (ai.routing === "cost") return price(a) - price(b) || score(b) - score(a);
    if (ai.routing === "quality") return score(b) - score(a) || PROVIDERS.indexOf(a) - PROVIDERS.indexOf(b);
    // balanced (and split's own fallback order, and split's fallback-after-the-roll order): quality in bands of 10
    // points, then cost.
    return Math.round(score(b) * 10) - Math.round(score(a) * 10) || price(a) - price(b);
  });

  // split: roll a weighted draw among the allowed providers for which spot genuinely gets this call. A preferred
  // provider always overrides the roll (it is a hard operator choice, stronger than a probabilistic one). If every
  // allowed provider has weight 0 (routing set to "split" before any weight was configured), there is nothing to
  // roll, so behave exactly like "balanced" — never throws, never silently drops a provider.
  let splitPick: { provider: ProviderId; weightPct: number } | null = null;
  let ordered: ProviderId[];
  const sticky = r.stickyProvider && allowed.includes(r.stickyProvider) ? r.stickyProvider : null;
  if (sticky) {
    ordered = [sticky, ...balancedOrder(allowed.filter((p) => p !== sticky))];
  } else if (ai.routing === "split" && !ai.preferredProvider && allowed.length > 1) {
    const weights: Array<[ProviderId, number]> = allowed.map((p) => [p, Math.max(0, ai.trafficSplit[p] ?? 0)]);
    const total = weights.reduce((s, [, w]) => s + w, 0);
    const chosen = total > 0 ? weightedPick(weights, r.rand) : null;
    if (chosen) {
      splitPick = { provider: chosen, weightPct: Math.round(((ai.trafficSplit[chosen] ?? 0) / total) * 1000) / 10 };
      ordered = [chosen, ...balancedOrder(allowed.filter((p) => p !== chosen))];
    } else {
      ordered = balancedOrder(allowed);
    }
  } else {
    ordered = balancedOrder(allowed);
  }

  const candidates: Candidate[] = [];
  // Every candidate, fallbacks included, must have the capabilities the request needs.
  const add = (p: ProviderId, model: string, reason: string) => { if (model && capable(model) && !candidates.some((c) => c.provider === p && c.model === model)) candidates.push({ provider: p, model, reason }); };
  const first = ordered[0];
  const substituted = (p: ProviderId) => {
    const wanted = agentModelFor(p) || reg.find((m) => m.provider === p && m.tier === r.tier)!.model;
    return wanted !== modelFor(p) ? `; ${capabilityGap(wanted, needs)}, using ${modelFor(p)}` : "";
  };
  const routingReason = sticky && first === sticky
    ? "same provider as the rest of this conversation (sticky)"
    : splitPick && first === splitPick.provider
      ? `traffic split (${splitPick.weightPct}% weight this call)`
      : `${ai.routing} routing`;
  add(first, modelFor(first), `${routingReason}; ${r.tier} tier; ${level} data allowed for ${ADAPTERS[first].label}${pinned ? "; agent policy" : ""}${substituted(first)}`);
  // Same-provider fallbacks: the configured fallback model (Anthropic) and the provider's other tiers.
  if (first === "anthropic") add("anthropic", resolveModels(r.settings).fallback ?? "", "configured fallback model");
  for (const t of ["standard", "advanced", "fast"] as const) add(first, reg.find((m) => m.provider === first && m.tier === t)!.model, "same-provider fallback");
  // Cross-provider fallback is never offered once a conversation is sticky (see RouteInput.stickyProvider), whatever
  // the workspace's own fallback scope says: this call's candidate list is the actual, ordered sequence callModel()
  // tries in turn on an availability error, each one sent req.messages verbatim — and messages bound to the sticky
  // provider (e.g. a signed Anthropic thinking block) would corrupt or crash a different provider's adapter just as
  // surely falling back to it mid-call as being sent to it on a later round would. Only the sticky provider's own
  // fallback model and tiers (added above) remain as candidates; if all of those fail too, the call fails outright
  // rather than silently crossing providers.
  if (ai.fallback === "approved_providers" && !pinned && !sticky) {
    for (const p of ordered.slice(1)) add(p, modelFor(p), `fallback to approved provider ${ADAPTERS[p].label}${substituted(p)}`);
  }

  // Health: push open-circuit models to the end (still usable if nothing else works).
  const healthy = candidates.filter((c) => !sig.open.has(`${c.provider}:${c.model}`));
  const unhealthy = candidates.filter((c) => sig.open.has(`${c.provider}:${c.model}`)).map((c) => ({ ...c, reason: `${c.reason} (recent failures)` }));
  const final = [...healthy, ...unhealthy];
  return {
    candidates: final,
    excluded,
    explanation: `${final[0].provider}/${final[0].model}: ${final[0].reason}${excluded.length ? ` · excluded ${excluded.map((e) => `${e.provider} (${e.reason})`).join(", ")}` : ""}`,
  };
}

export const classificationRank = rank;

/**
 * Picks one entry at random, weighted by its number (a "roulette wheel" draw): the chance of each entry is its
 * weight ÷ the total of all of them. Entries with weight ≤ 0 can never be picked. null when every weight is ≤ 0.
 * `rand` must return a value in [0, 1) (default Math.random); passing one makes the draw deterministic for tests.
 */
export function weightedPick<P extends string>(weights: Array<[P, number]>, rand: () => number = Math.random): P | null {
  const total = weights.reduce((s, [, w]) => s + Math.max(0, w), 0);
  if (!(total > 0)) return null;
  let x = rand() * total;
  for (const [p, w] of weights) {
    x -= Math.max(0, w);
    if (x < 0) return p;
  }
  return weights[weights.length - 1][0]; // floating-point rounding safety net
}
