/** Anthropic Claude adapter (Messages API, streaming, adaptive thinking, structured outputs, prompt caching). */
import Anthropic from "@anthropic-ai/sdk";
import { ProviderError, providerTimeoutMs, type ProviderAdapter, type ProviderRequest, type ProviderResult } from "./types";

let client: Anthropic | null = null;
/**
 * System prompt as cacheable blocks: with a stable prefix, the cache breakpoint sits after it and the per-call part
 * follows uncached, so a changing date, skill index or memory no longer invalidates the agent's cached prompt.
 */
export function systemBlocks(system: string, stableChars?: number) {
  const n = stableChars ?? 0;
  if (n <= 0 || n >= system.length) return [{ type: "text" as const, text: system, cache_control: { type: "ephemeral" as const } }];
  return [
    { type: "text" as const, text: system.slice(0, n), cache_control: { type: "ephemeral" as const } },
    { type: "text" as const, text: system.slice(n) },
  ];
}

export function anthropicClient(): Anthropic {
  if (!process.env.ANTHROPIC_API_KEY) throw new ProviderError("anthropic", "account", "ANTHROPIC_API_KEY is not configured");
  if (!client) client = new Anthropic({ apiKey: process.env.ANTHROPIC_API_KEY, maxRetries: 2, timeout: providerTimeoutMs() });
  return client;
}

const effort = (t: ProviderRequest["tier"]) => (t === "fast" ? "low" : t === "advanced" ? "high" : "medium");

export function classifyAnthropic(e: unknown): ProviderError {
  const msg = e instanceof Error ? e.message : String(e);
  if (e instanceof ProviderError) return e;
  if (e instanceof Anthropic.AuthenticationError) return new ProviderError("anthropic", "account", "The Anthropic API key was rejected. Check ANTHROPIC_API_KEY in the deployment settings.", 401, "ai_auth_error");
  if (e instanceof Anthropic.PermissionDeniedError) return new ProviderError("anthropic", "account", "The Anthropic API key is not allowed to use this model or feature. Check the key's workspace permissions.", 403, "ai_permission_error");
  if (/credit balance is too low|purchase credits|billing/i.test(msg)) {
    return new ProviderError("anthropic", "account", "The Anthropic account has run out of API credits. Add credits at console.anthropic.com → Plans & Billing, then retry the task.", 402, "ai_credit_exhausted");
  }
  if (e instanceof Anthropic.NotFoundError || e instanceof Anthropic.RateLimitError || e instanceof Anthropic.InternalServerError || e instanceof Anthropic.APIConnectionError) {
    return new ProviderError("anthropic", "retryable", msg, (e as { status?: number }).status);
  }
  if (e instanceof Anthropic.APIError && (e.status === 529 || e.status === 503)) return new ProviderError("anthropic", "retryable", msg, e.status);
  return new ProviderError("anthropic", "fatal", msg, (e as { status?: number }).status);
}

export const anthropicAdapter: ProviderAdapter = {
  id: "anthropic",
  label: "Anthropic Claude",
  configured: () => Boolean(process.env.ANTHROPIC_API_KEY),
  async call(req): Promise<ProviderResult> {
    try {
      const stream = anthropicClient().beta.messages.stream({
        model: req.model,
        max_tokens: req.maxTokens,
        system: systemBlocks(req.system, req.systemStableChars),
        messages: req.messages,
        ...(req.tools?.length ? { tools: req.tools } : {}),
        output_config: {
          effort: effort(req.tier),
          ...(req.jsonSchema ? { format: { type: "json_schema" as const, schema: req.jsonSchema.schema } } : {}),
        },
        betas: ["server-side-fallback-2026-07-01"],
        fallbacks: "default",
      });
      const res = await stream.finalMessage();
      const u = res.usage;
      const details = (res as { stop_details?: { category?: string | null } }).stop_details;
      return {
        content: res.content.filter((b): b is Anthropic.Beta.BetaTextBlock => b.type === "text").map((b) => b.text).join("") || null,
        toolCalls: res.content.filter((b): b is Anthropic.Beta.BetaToolUseBlock => b.type === "tool_use").map((b) => ({ id: b.id, name: b.name, input: b.input })),
        assistantContent: res.content,
        stopReason: res.stop_reason,
        model: res.model ?? req.model,
        usage: {
          input: u?.input_tokens ?? 0, output: u?.output_tokens ?? 0, cacheRead: u?.cache_read_input_tokens ?? 0, cacheWrite: u?.cache_creation_input_tokens ?? 0,
          cacheWrite1h: (u as { cache_creation?: { ephemeral_1h_input_tokens?: number } } | undefined)?.cache_creation?.ephemeral_1h_input_tokens ?? 0,
          searches: (u as { server_tool_use?: { web_search_requests?: number } } | undefined)?.server_tool_use?.web_search_requests ?? 0,
        },
        requestId: res.id ?? null,
        refusal: res.stop_reason === "refusal" ? details?.category ?? "declined" : null,
      };
    } catch (e) {
      throw classifyAnthropic(e);
    }
  },
  async listModels() {
    const ids: string[] = [];
    for await (const m of anthropicClient().models.list({ limit: 100 })) ids.push(m.id);
    return ids;
  },
};
