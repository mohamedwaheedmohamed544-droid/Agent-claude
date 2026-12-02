/**
 * Provider-independent AI interface (Blueprint §8.1, §8.3). The platform's canonical conversation format is the
 * Anthropic Messages shape (it is what agent checkpoints store); each adapter translates it to its provider's API
 * and back, so a step can move between providers (e.g. on fallback) without losing its history.
 */
import type Anthropic from "@anthropic-ai/sdk";

export type ProviderId = "anthropic" | "openai" | "google";
export const PROVIDERS: ProviderId[] = ["anthropic", "openai", "google"];

export type ChatMessage = Anthropic.Beta.BetaMessageParam;
export type ToolSpec = Anthropic.Beta.BetaTool;
export type AssistantContent = Anthropic.Beta.BetaContentBlock[];

export interface ProviderRequest {
  model: string;
  system: string;
  /** Length of the stable (cacheable) prefix of `system`; see ChatRequest.systemStableChars. */
  systemStableChars?: number;
  messages: ChatMessage[];
  tools?: ToolSpec[];
  jsonSchema?: { name: string; schema: Record<string, unknown> };
  maxTokens: number;
  tier: "fast" | "standard" | "advanced";
}

export interface ProviderResult {
  content: string | null;
  toolCalls: Array<{ id: string; name: string; input: unknown }>;
  /** Canonical (Anthropic-shaped) assistant blocks to append to the conversation. */
  assistantContent: AssistantContent;
  stopReason: string | null;
  model: string;
  /**
   * Authoritative usage from the provider's response. `input` excludes cached tokens. `cacheWrite1h` is the part of
   * `cacheWrite` written with a 1-hour lifetime (billed higher than 5-minute writes). `searches` = server-side web
   * searches run during the call. `reasoning` = reasoning tokens when the provider reports them (already included in
   * `output`, where every provider bills them).
   */
  usage: { input: number; output: number; cacheRead: number; cacheWrite: number; cacheWrite1h?: number; searches?: number; reasoning?: number };
  /** The provider's id for this request/response, for reconciliation with its usage reports. */
  requestId?: string | null;
  refusal: string | null;
}

/** How an error should be handled by the router. */
export type ErrorKind =
  | "account"     // key rejected, no credits, not permitted — no retry or fallback on the same provider helps
  | "retryable"   // rate limit, overload, server error, network, model unavailable — try the next approved candidate
  | "fatal";      // bad request etc. — stop

export class ProviderError extends Error {
  constructor(public provider: ProviderId, public kind: ErrorKind, message: string, public status?: number, public code?: string) {
    super(message);
  }
}

export interface ProviderAdapter {
  id: ProviderId;
  label: string;
  /** Whether credentials are present (never reveals them). */
  configured(): boolean;
  call(req: ProviderRequest): Promise<ProviderResult>;
  /** Model ids the account can use (for health checks and verification). */
  listModels(): Promise<string[]>;
}

/** Canonical helpers shared by adapters. */
export function textBlocks(content: ChatMessage["content"]): string {
  if (typeof content === "string") return content;
  return (content ?? []).filter((b) => b.type === "text").map((b) => (b as { text: string }).text).join("\n");
}

/**
 * Per-attempt time limit for a model call. It must stay below the serverless function limit (300 s on Vercel), so a
 * slow provider ends as a recorded, retryable error that can fall back to another approved provider, instead of the
 * platform killing the function mid-call. Override with NEXUS_LLM_TIMEOUT_MS.
 */
export function providerTimeoutMs(env: Record<string, string | undefined> = process.env): number {
  const v = Number(env.NEXUS_LLM_TIMEOUT_MS);
  return Number.isFinite(v) && v >= 1000 ? Math.min(v, 10 * 60 * 1000) : 240_000;
}

/** Parses a provider's success body; a truncated or non-JSON body is a retryable provider fault, not a crash. */
export async function readJson<T>(provider: ProviderId, res: Response): Promise<T> {
  const raw = await res.text();
  try {
    return JSON.parse(raw) as T;
  } catch {
    throw new ProviderError(provider, "retryable", `${provider} returned a response that is not valid JSON`, res.status, "invalid_response");
  }
}

export async function readError(res: Response): Promise<{ message: string; code?: string; raw: string }> {
  const raw = await res.text().catch(() => "");
  try {
    const j = JSON.parse(raw) as { error?: { message?: string; code?: string | number; type?: string; status?: string } };
    return { message: j.error?.message ?? raw.slice(0, 300), code: String(j.error?.code ?? j.error?.type ?? j.error?.status ?? ""), raw };
  } catch {
    return { message: raw.slice(0, 300), raw };
  }
}
