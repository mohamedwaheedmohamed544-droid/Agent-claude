/**
 * OpenAI adapter (Chat Completions API over fetch). Translates the canonical conversation (text, tool_use,
 * tool_result; thinking blocks are provider-specific and dropped), function tools and JSON-schema output.
 * Verified against a local fake of the API in tests; real-account behaviour is verified by the health check.
 */
import { ProviderError, providerTimeoutMs, readError, readJson, textBlocks, type ChatMessage, type ProviderAdapter, type ProviderRequest, type ProviderResult } from "./types";

const base = () => (process.env.OPENAI_BASE_URL || "https://api.openai.com/v1").replace(/\/+$/, "");
const key = () => process.env.OPENAI_API_KEY ?? "";

type OAIMessage =
  | { role: "system" | "user"; content: string }
  | { role: "assistant"; content: string | null; tool_calls?: Array<{ id: string; type: "function"; function: { name: string; arguments: string } }> }
  | { role: "tool"; tool_call_id: string; content: string };

export function toOpenAIMessages(system: string, messages: ChatMessage[]): OAIMessage[] {
  const out: OAIMessage[] = [{ role: "system", content: system }];
  for (const m of messages) {
    if (typeof m.content === "string") { out.push({ role: m.role, content: m.content } as OAIMessage); continue; }
    if (m.role === "assistant") {
      const text = m.content.filter((b) => b.type === "text").map((b) => (b as { text: string }).text).join("");
      const calls = m.content.filter((b) => b.type === "tool_use") as Array<{ id: string; name: string; input: unknown }>;
      out.push({ role: "assistant", content: text || null, ...(calls.length ? { tool_calls: calls.map((c) => ({ id: c.id, type: "function" as const, function: { name: c.name, arguments: JSON.stringify(c.input ?? {}) } })) } : {}) });
      continue;
    }
    // User turn: tool results become `tool` messages (they must directly follow the assistant tool_calls).
    for (const b of m.content ?? []) {
      if (b.type === "tool_result") {
        const r = b as { tool_use_id: string; content?: string | Array<{ type: string; text?: string }>; is_error?: boolean };
        const text = typeof r.content === "string" ? r.content : (r.content ?? []).map((x) => x.text ?? "").join("\n");
        out.push({ role: "tool", tool_call_id: r.tool_use_id, content: r.is_error ? `ERROR: ${text}` : text });
      }
    }
    const text = textBlocks(m.content);
    if (text) out.push({ role: "user", content: text });
  }
  return out;
}

/** OpenAI strict mode needs every object closed and every property required. */
export function isStrictCompatible(s: unknown): boolean {
  if (!s || typeof s !== "object") return true;
  const o = s as Record<string, unknown>;
  if (o.type === "object") {
    const props = Object.keys((o.properties ?? {}) as object);
    const req = (o.required ?? []) as string[];
    if (o.additionalProperties !== false || props.some((p) => !req.includes(p))) return false;
    return Object.values((o.properties ?? {}) as object).every(isStrictCompatible);
  }
  if (o.type === "array") return isStrictCompatible(o.items);
  if (Array.isArray(o.anyOf)) return o.anyOf.every(isStrictCompatible);
  return true;
}

function classify(status: number, message: string, code?: string): ProviderError {
  if (status === 401) return new ProviderError("openai", "account", "The OpenAI API key was rejected. Check OPENAI_API_KEY.", status, "ai_auth_error");
  if (status === 403) return new ProviderError("openai", "account", `OpenAI denied access: ${message}`, status, "ai_permission_error");
  if (status === 429 && /insufficient_quota|billing|exceeded your current quota/i.test(`${code} ${message}`)) {
    return new ProviderError("openai", "account", "The OpenAI account has no remaining quota or credits. Check billing on platform.openai.com.", status, "ai_credit_exhausted");
  }
  if (status === 429 || status === 404 || status === 408 || status >= 500) return new ProviderError("openai", "retryable", message, status, code);
  return new ProviderError("openai", "fatal", message, status, code);
}

export const openaiAdapter: ProviderAdapter = {
  id: "openai",
  label: "OpenAI",
  configured: () => Boolean(process.env.OPENAI_API_KEY),
  async call(req: ProviderRequest): Promise<ProviderResult> {
    if (!key()) throw new ProviderError("openai", "account", "OPENAI_API_KEY is not configured");
    const body = {
      model: req.model,
      messages: toOpenAIMessages(req.system, req.messages),
      max_completion_tokens: req.maxTokens,
      ...(req.tools?.length ? { tools: req.tools.map((t) => ({ type: "function", function: { name: t.name, description: t.description ?? "", parameters: t.input_schema } })) } : {}),
      ...(req.jsonSchema ? { response_format: { type: "json_schema", json_schema: { name: req.jsonSchema.name, schema: req.jsonSchema.schema, strict: isStrictCompatible(req.jsonSchema.schema) } } } : {}),
    };
    let res: Response;
    try {
      res = await fetch(`${base()}/chat/completions`, {
        method: "POST", headers: { authorization: `Bearer ${key()}`, "content-type": "application/json" },
        body: JSON.stringify(body), signal: AbortSignal.timeout(providerTimeoutMs()),
      });
    } catch (e) {
      throw new ProviderError("openai", "retryable", `OpenAI request failed: ${(e as Error).message}`);
    }
    if (!res.ok) { const e = await readError(res); throw classify(res.status, e.message, e.code); }
    const j = await readJson<{
      id?: string;
      model?: string;
      choices: Array<{ finish_reason: string; message: { content: string | null; refusal?: string | null; tool_calls?: Array<{ id: string; function: { name: string; arguments: string } }> } }>;
      usage?: { prompt_tokens?: number; completion_tokens?: number; prompt_tokens_details?: { cached_tokens?: number }; completion_tokens_details?: { reasoning_tokens?: number } };
    }>("openai", res);
    const c = j.choices?.[0];
    if (!c) throw new ProviderError("openai", "retryable", "OpenAI returned no choices");
    const toolCalls = (c.message.tool_calls ?? []).map((t) => {
      let input: unknown = {};
      // Malformed arguments are a provider fault: never run a tool with guessed (empty) input.
      try { input = JSON.parse(t.function.arguments || "{}"); } catch { throw new ProviderError("openai", "retryable", `OpenAI returned malformed arguments for tool ${t.function.name}`, 200, "invalid_tool_arguments"); }
      return { id: t.id, name: t.function.name, input };
    });
    const text = c.message.content ?? null;
    const cached = j.usage?.prompt_tokens_details?.cached_tokens ?? 0;
    const refusal = c.message.refusal || (c.finish_reason === "content_filter" ? "content_filter" : null);
    return {
      content: text,
      toolCalls,
      assistantContent: [
        ...(text ? [{ type: "text", text, citations: null }] : []),
        ...toolCalls.map((t) => ({ type: "tool_use", id: t.id, name: t.name, input: t.input })),
      ] as unknown as ProviderResult["assistantContent"],
      stopReason: refusal ? "refusal" : toolCalls.length ? "tool_use" : c.finish_reason === "length" ? "max_tokens" : "end_turn",
      model: j.model ?? req.model,
      usage: { input: Math.max(0, (j.usage?.prompt_tokens ?? 0) - cached), output: j.usage?.completion_tokens ?? 0, cacheRead: cached, cacheWrite: 0,
        reasoning: j.usage?.completion_tokens_details?.reasoning_tokens ?? 0 },
      requestId: j.id ?? null,
      refusal,
    };
  },
  async listModels() {
    const res = await fetch(`${base()}/models`, { headers: { authorization: `Bearer ${key()}` }, signal: AbortSignal.timeout(15_000) });
    if (!res.ok) { const e = await readError(res); throw classify(res.status, e.message, e.code); }
    return ((await res.json()) as { data: Array<{ id: string }> }).data.map((m) => m.id);
  },
};
