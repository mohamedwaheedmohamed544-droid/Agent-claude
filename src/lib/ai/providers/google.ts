/**
 * Google Gemini adapter (Generative Language API generateContent over fetch). Translates the canonical
 * conversation to contents/parts (functionCall / functionResponse), function declarations (schemas reduced to
 * the subset Gemini accepts) and JSON output. Verified against a local fake of the API in tests.
 */
import { ProviderError, providerTimeoutMs, readError, readJson, textBlocks, type ChatMessage, type ProviderAdapter, type ProviderRequest, type ProviderResult } from "./types";

const base = () => (process.env.GOOGLE_AI_BASE_URL || "https://generativelanguage.googleapis.com/v1beta").replace(/\/+$/, "");
const key = () => process.env.GEMINI_API_KEY ?? "";

type Part = { text?: string; functionCall?: { name: string; args: unknown; id?: string }; functionResponse?: { name: string; response: Record<string, unknown> } };

const KEEP = new Set(["type", "properties", "required", "items", "enum", "description", "nullable", "format", "minItems", "maxItems", "minimum", "maximum", "anyOf"]);

/** Reduces a JSON Schema to the OpenAPI subset Gemini accepts (no additionalProperties, $schema, etc.). */
export function toGeminiSchema(s: unknown): unknown {
  if (!s || typeof s !== "object") return s;
  if (Array.isArray(s)) return s.map(toGeminiSchema);
  const o = s as Record<string, unknown>;
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(o)) {
    if (!KEEP.has(k)) continue;
    if (k === "type" && Array.isArray(v)) {
      const t = v.filter((x) => x !== "null");
      out.type = t[0] ?? "string";
      if (v.includes("null")) out.nullable = true;
    } else if (k === "properties") {
      out.properties = Object.fromEntries(Object.entries(v as object).map(([pk, pv]) => [pk, toGeminiSchema(pv)]));
    } else out[k] = k === "items" || k === "anyOf" ? toGeminiSchema(v) : v;
  }
  return out;
}

export function toGeminiContents(messages: ChatMessage[]): Array<{ role: "user" | "model"; parts: Part[] }> {
  const names = new Map<string, string>();
  const out: Array<{ role: "user" | "model"; parts: Part[] }> = [];
  for (const m of messages) {
    const role = m.role === "assistant" ? "model" : "user";
    if (typeof m.content === "string") { out.push({ role, parts: [{ text: m.content }] }); continue; }
    const parts: Part[] = [];
    for (const b of m.content ?? []) {
      if (b.type === "text") parts.push({ text: (b as { text: string }).text });
      else if (b.type === "tool_use") {
        const u = b as { id: string; name: string; input: unknown };
        names.set(u.id, u.name);
        parts.push({ functionCall: { name: u.name, args: u.input ?? {} } });
      } else if (b.type === "tool_result") {
        const r = b as { tool_use_id: string; content?: string | Array<{ type: string; text?: string }>; is_error?: boolean };
        const text = typeof r.content === "string" ? r.content : (r.content ?? []).map((x) => x.text ?? "").join("\n");
        parts.push({ functionResponse: { name: names.get(r.tool_use_id) ?? "tool", response: r.is_error ? { error: text } : { content: text } } });
      }
    }
    if (!parts.length) parts.push({ text: textBlocks(m.content) || " " });
    out.push({ role, parts });
  }
  return out;
}

function classify(status: number, message: string, code?: string): ProviderError {
  if (status === 401 || status === 403 || /API key not valid|API_KEY_INVALID|PERMISSION_DENIED/i.test(`${code} ${message}`)) {
    return new ProviderError("google", "account", "The Gemini API key was rejected or lacks permission. Check GEMINI_API_KEY.", status, "ai_auth_error");
  }
  if (status === 429 && /billing|prepayment|credits/i.test(message)) return new ProviderError("google", "account", "The Gemini account has no remaining quota or credits. Check billing in Google AI Studio.", status, "ai_credit_exhausted");
  if (status === 429 || status === 404 || status === 408 || status >= 500) return new ProviderError("google", "retryable", message, status, code);
  return new ProviderError("google", "fatal", message, status, code);
}

let callCounter = 0;

export const googleAdapter: ProviderAdapter = {
  id: "google",
  label: "Google Gemini",
  configured: () => Boolean(process.env.GEMINI_API_KEY),
  async call(req: ProviderRequest): Promise<ProviderResult> {
    if (!key()) throw new ProviderError("google", "account", "GEMINI_API_KEY is not configured");
    const body = {
      systemInstruction: { parts: [{ text: req.system }] },
      contents: toGeminiContents(req.messages),
      ...(req.tools?.length ? { tools: [{ functionDeclarations: req.tools.map((t) => ({ name: t.name, description: t.description ?? "", parameters: toGeminiSchema(t.input_schema) })) }] } : {}),
      generationConfig: {
        maxOutputTokens: req.maxTokens,
        ...(req.jsonSchema ? { responseMimeType: "application/json", responseSchema: toGeminiSchema(req.jsonSchema.schema) } : {}),
      },
    };
    let res: Response;
    try {
      res = await fetch(`${base()}/models/${encodeURIComponent(req.model)}:generateContent`, {
        method: "POST", headers: { "x-goog-api-key": key(), "content-type": "application/json" },
        body: JSON.stringify(body), signal: AbortSignal.timeout(providerTimeoutMs()),
      });
    } catch (e) {
      throw new ProviderError("google", "retryable", `Gemini request failed: ${(e as Error).message}`);
    }
    if (!res.ok) { const e = await readError(res); throw classify(res.status, e.message, e.code); }
    const j = await readJson<{
      responseId?: string;
      modelVersion?: string;
      candidates?: Array<{ finishReason?: string; content?: { parts?: Part[] } }>;
      promptFeedback?: { blockReason?: string };
      usageMetadata?: { promptTokenCount?: number; candidatesTokenCount?: number; cachedContentTokenCount?: number; thoughtsTokenCount?: number };
    }>("google", res);
    const cand = j.candidates?.[0];
    const parts = cand?.content?.parts ?? [];
    const text = parts.filter((p) => typeof p.text === "string").map((p) => p.text).join("") || null;
    const toolCalls = parts.filter((p) => p.functionCall).map((p) => ({ id: p.functionCall!.id ?? `gm_${Date.now().toString(36)}_${++callCounter}`, name: p.functionCall!.name, input: p.functionCall!.args ?? {} }));
    const refusal = j.promptFeedback?.blockReason ?? (["SAFETY", "PROHIBITED_CONTENT", "BLOCKLIST", "SPII"].includes(cand?.finishReason ?? "") ? cand!.finishReason! : null);
    const u = j.usageMetadata ?? {};
    const cached = u.cachedContentTokenCount ?? 0;
    return {
      content: text,
      toolCalls,
      assistantContent: [
        ...(text ? [{ type: "text", text, citations: null }] : []),
        ...toolCalls.map((t) => ({ type: "tool_use", id: t.id, name: t.name, input: t.input })),
      ] as unknown as ProviderResult["assistantContent"],
      stopReason: refusal ? "refusal" : toolCalls.length ? "tool_use" : cand?.finishReason === "MAX_TOKENS" ? "max_tokens" : "end_turn",
      model: j.modelVersion ?? req.model,
      usage: { input: Math.max(0, (u.promptTokenCount ?? 0) - cached), output: (u.candidatesTokenCount ?? 0) + (u.thoughtsTokenCount ?? 0), cacheRead: cached, cacheWrite: 0,
        reasoning: u.thoughtsTokenCount ?? 0 },
      requestId: j.responseId ?? null,
      refusal,
    };
  },
  async listModels() {
    const res = await fetch(`${base()}/models?pageSize=200`, { headers: { "x-goog-api-key": key() }, signal: AbortSignal.timeout(15_000) });
    if (!res.ok) { const e = await readError(res); throw classify(res.status, e.message, e.code); }
    return ((await res.json()) as { models?: Array<{ name: string }> }).models?.map((m) => m.name.replace(/^models\//, "")) ?? [];
  },
};
