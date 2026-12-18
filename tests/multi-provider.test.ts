/**
 * Multi-provider AI (Blueprint §8): the OpenAI and Gemini adapters against local fakes of their APIs, and the
 * router's policy guarantees — approved providers only, classification ceilings, agent pinning, cost/quality
 * ordering, health-based skipping, and fallbacks that never leave the approved list.
 * These fakes verify request/response translation; they are not evidence that a real account works.
 */
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import http from "node:http";
import type { AddressInfo } from "node:net";
import { chat, chatJson } from "@/lib/ai/llm";
import { route, resetRouterSignals, weightedPick, splitPriceSpread } from "@/lib/ai/router";
import { isStrictCompatible, toOpenAIMessages } from "@/lib/ai/providers/openai";
import { toGeminiSchema } from "@/lib/ai/providers/google";
import { query, queryOne } from "@/lib/db";
import { parseSettings } from "@/lib/settings";
import { fundWorkspace, makeUser } from "./helpers";

type Reply = { status?: number; body: unknown; raw?: string; delayMs?: number };
type Captured = { path: string; headers: http.IncomingHttpHeaders; body: Record<string, unknown> };
const captured: Captured[] = [];
const queues: Record<"openai" | "google", Reply[]> = { openai: [], google: [] };
const asReply = (r: { status?: number; body: unknown }): Reply => r;
let server: http.Server;
const saved: Record<string, string | undefined> = {};
const ENV = ["NEXUS_LLM_PROVIDER", "OPENAI_API_KEY", "OPENAI_BASE_URL", "GEMINI_API_KEY", "GOOGLE_AI_BASE_URL", "ANTHROPIC_API_KEY", "OPENAI_MODELS", "GEMINI_MODELS"];

const oaiText = (text: string, extra: Record<string, unknown> = {}) => ({
  body: { model: "gpt-5-mini-2025", choices: [{ finish_reason: "stop", message: { content: text } }], usage: { prompt_tokens: 120, completion_tokens: 30, prompt_tokens_details: { cached_tokens: 20 } }, ...extra },
});
const gemText = (text: string) => ({
  body: { modelVersion: "gemini-2.5-flash", candidates: [{ finishReason: "STOP", content: { parts: [{ text }] } }], usageMetadata: { promptTokenCount: 200, candidatesTokenCount: 10, thoughtsTokenCount: 5 } },
});

async function setAi(workspaceId: string, ai: Record<string, unknown>) {
  await query("UPDATE workspaces SET settings = jsonb_set(COALESCE(settings,'{}'::jsonb), '{ai}', $2::jsonb) WHERE id=$1", [workspaceId, JSON.stringify(ai)]);
  resetRouterSignals();
}
const ctx = (workspaceId: string) => ({ workspaceId, purpose: "test" });

beforeAll(async () => {
  server = http.createServer((req, res) => {
    let raw = "";
    req.on("data", (c) => (raw += c));
    req.on("end", () => {
      const path = req.url ?? "";
      captured.push({ path, headers: req.headers, body: JSON.parse(raw || "{}") });
      const which = path.startsWith("/oai") ? "openai" : "google";
      if (req.method === "GET") {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify(which === "openai" ? { data: [{ id: "gpt-5-mini" }, { id: "gpt-5" }] } : { models: [{ name: "models/gemini-2.5-flash" }] }));
        return;
      }
      const next: Reply = queues[which].shift() ?? asReply(which === "openai" ? oaiText("ok") : gemText("ok"));
      setTimeout(() => {
        if (res.destroyed) return;
        res.writeHead(next.status ?? 200, { "content-type": "application/json" });
        res.end(next.raw ?? JSON.stringify(next.body));
      }, next.delayMs ?? 0);
    });
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  for (const k of ENV) saved[k] = process.env[k];
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  process.env.NEXUS_LLM_PROVIDER = "live";
  process.env.OPENAI_API_KEY = "sk-test-not-real";
  process.env.OPENAI_BASE_URL = `${base}/oai`;
  process.env.GEMINI_API_KEY = "gm-test-not-real";
  process.env.GOOGLE_AI_BASE_URL = `${base}/gem`;
  delete process.env.ANTHROPIC_API_KEY; // Anthropic is approved by default but unconfigured here → excluded, never called
  delete process.env.OPENAI_MODELS;
  delete process.env.GEMINI_MODELS;
});

afterAll(async () => {
  for (const [k, v] of Object.entries(saved)) if (v === undefined) delete process.env[k]; else process.env[k] = v;
  await new Promise<void>((r) => server.close(() => r()));
});

beforeEach(() => { captured.length = 0; queues.openai = []; queues.google = []; resetRouterSignals(); });

describe("OpenAI adapter (local fake API)", () => {
  it("translates the conversation, tools and usage, and records provider and routing reason", async () => {
    const u = await makeUser();
    await fundWorkspace(u.workspaceId);
    await setAi(u.workspaceId, { approvedProviders: ["openai"] });
    queues.openai.push({ body: { model: "gpt-5-mini", choices: [{ finish_reason: "tool_calls", message: { content: null, tool_calls: [{ id: "call_1", type: "function", function: { name: "search_knowledge", arguments: "{\"q\":\"pricing\"}" } }] } }], usage: { prompt_tokens: 50, completion_tokens: 5 } } });
    const res = await chat({
      system: "You are helpful.",
      messages: [
        { role: "user", content: "Find our pricing" },
        { role: "assistant", content: [{ type: "thinking", thinking: "x", signature: "s" }, { type: "tool_use", id: "toolu_1", name: "search_knowledge", input: { q: "a" } }] },
        { role: "user", content: [{ type: "tool_result", tool_use_id: "toolu_1", content: "nothing" }] },
      ],
      tools: [{ name: "search_knowledge", description: "Search", input_schema: { type: "object", properties: { q: { type: "string" } }, required: ["q"] } }],
      ctx: ctx(u.workspaceId),
    });
    expect(res.provider).toBe("openai");
    expect(res.toolCalls).toEqual([{ id: "call_1", name: "search_knowledge", input: { q: "pricing" } }]);
    expect(res.stopReason).toBe("tool_use");
    const req = captured.find((c) => c.path === "/oai/chat/completions")!;
    expect(req.headers.authorization).toBe("Bearer sk-test-not-real");
    expect(req.body.model).toBe("gpt-5-mini");
    const msgs = req.body.messages as Array<Record<string, unknown>>;
    expect(msgs[0]).toEqual({ role: "system", content: "You are helpful." });
    expect(msgs[2]).toMatchObject({ role: "assistant", tool_calls: [{ id: "toolu_1", function: { name: "search_knowledge", arguments: "{\"q\":\"a\"}" } }] });
    expect(msgs[3]).toEqual({ role: "tool", tool_call_id: "toolu_1", content: "nothing" });
    expect((req.body.tools as Array<{ function: { name: string } }>)[0].function.name).toBe("search_knowledge");
    const rec = await queryOne<{ provider: string; model: string; route_reason: string; success: boolean; prompt_tokens: number }>(
      "SELECT provider, model, route_reason, success, prompt_tokens FROM usage_records WHERE workspace_id=$1 ORDER BY created_at DESC LIMIT 1", [u.workspaceId]);
    expect(rec).toMatchObject({ provider: "openai", model: "gpt-5-mini", success: true, prompt_tokens: 50 });
    expect(rec!.route_reason).toMatch(/excluded anthropic \(not approved/);
  });

  it("sends structured output with strict mode only when the schema is strict-compatible", async () => {
    const u = await makeUser();
    await fundWorkspace(u.workspaceId);
    await setAi(u.workspaceId, { approvedProviders: ["openai"] });
    queues.openai.push(oaiText("{\"ok\":true}"));
    const { data } = await chatJson<{ ok: boolean }>({
      system: "s", messages: [{ role: "user", content: "go" }],
      jsonSchema: { name: "r", schema: { type: "object", properties: { ok: { type: "boolean" } }, required: ["ok"], additionalProperties: false } },
      ctx: ctx(u.workspaceId),
    });
    expect(data).toEqual({ ok: true });
    const rf = captured[0].body.response_format as { json_schema: { strict: boolean } };
    expect(rf.json_schema.strict).toBe(true);
    expect(isStrictCompatible({ type: "object", properties: { a: { type: "string" } }, required: [] })).toBe(false);
  });

  it("maps a quota error to a clear account error without retrying on the same provider", async () => {
    const u = await makeUser();
    await fundWorkspace(u.workspaceId);
    await setAi(u.workspaceId, { approvedProviders: ["openai"] });
    queues.openai.push({ status: 429, body: { error: { message: "You exceeded your current quota", code: "insufficient_quota" } } });
    await expect(chat({ system: "s", messages: [{ role: "user", content: "x" }], ctx: ctx(u.workspaceId) })).rejects.toMatchObject({ status: 402, code: "ai_credit_exhausted" });
    expect(captured.filter((c) => c.path.endsWith("/chat/completions"))).toHaveLength(1);
  });

  it("reports a refusal as model_refusal and does not shop it to another provider", async () => {
    const u = await makeUser();
    await fundWorkspace(u.workspaceId);
    await setAi(u.workspaceId, { approvedProviders: ["openai", "google"], fallback: "approved_providers" });
    queues.openai.push(oaiText("", { choices: [{ finish_reason: "stop", message: { content: null, refusal: "I can't help with that." } }] }));
    queues.google.push(gemText("would have answered"));
    await expect(chat({ system: "s", messages: [{ role: "user", content: "x" }], ctx: ctx(u.workspaceId) })).rejects.toMatchObject({ code: "model_refusal" });
    expect(captured.some((c) => c.path.startsWith("/gem"))).toBe(false);
  });

  it("translates assistant text and tool results in order", () => {
    const out = toOpenAIMessages("sys", [
      { role: "user", content: [{ type: "text", text: "hi" }] },
      { role: "assistant", content: [{ type: "text", text: "hello" }] },
    ]);
    expect(out).toEqual([{ role: "system", content: "sys" }, { role: "user", content: "hi" }, { role: "assistant", content: "hello" }]);
  });
});

describe("Gemini adapter (local fake API)", () => {
  it("translates function calls/responses, reduces schemas, and counts thinking tokens as output", async () => {
    const u = await makeUser();
    await fundWorkspace(u.workspaceId);
    await setAi(u.workspaceId, { approvedProviders: ["google"] });
    queues.google.push({ body: { modelVersion: "gemini-2.5-flash", candidates: [{ finishReason: "STOP", content: { parts: [{ functionCall: { name: "lookup", args: { id: 7 } } }] } }], usageMetadata: { promptTokenCount: 80, candidatesTokenCount: 4, thoughtsTokenCount: 6 } } });
    const res = await chat({
      system: "sys",
      messages: [
        { role: "user", content: "go" },
        { role: "assistant", content: [{ type: "tool_use", id: "toolu_9", name: "lookup", input: { id: 1 } }] },
        { role: "user", content: [{ type: "tool_result", tool_use_id: "toolu_9", content: "found" }] },
      ],
      tools: [{ name: "lookup", description: "Look up", input_schema: { type: "object", properties: { id: { type: ["integer", "null"] } }, required: ["id"], additionalProperties: false } }],
      ctx: ctx(u.workspaceId),
    });
    expect(res.provider).toBe("google");
    expect(res.toolCalls[0]).toMatchObject({ name: "lookup", input: { id: 7 } });
    expect(res.toolCalls[0].id).toMatch(/^gm_/);
    expect(res.usage).toMatchObject({ promptTokens: 80, completionTokens: 10 });
    const req = captured.find((c) => c.path.includes(":generateContent"))!;
    expect(req.path).toBe("/gem/models/gemini-2.5-flash:generateContent");
    expect(req.headers["x-goog-api-key"]).toBe("gm-test-not-real");
    expect(req.body.systemInstruction).toEqual({ parts: [{ text: "sys" }] });
    const contents = req.body.contents as Array<{ role: string; parts: Array<Record<string, unknown>> }>;
    expect(contents[1]).toEqual({ role: "model", parts: [{ functionCall: { name: "lookup", args: { id: 1 } } }] });
    expect(contents[2].parts[0]).toEqual({ functionResponse: { name: "lookup", response: { content: "found" } } });
    const decl = (req.body.tools as Array<{ functionDeclarations: Array<{ parameters: Record<string, unknown> }> }>)[0].functionDeclarations[0];
    expect(decl.parameters).toEqual({ type: "object", properties: { id: { type: "integer", nullable: true } }, required: ["id"] });
  });

  it("requests JSON output with a reduced response schema", async () => {
    const u = await makeUser();
    await fundWorkspace(u.workspaceId);
    await setAi(u.workspaceId, { approvedProviders: ["google"] });
    queues.google.push(gemText("{\"n\":3}"));
    const { data } = await chatJson<{ n: number }>({
      system: "s", messages: [{ role: "user", content: "count" }],
      jsonSchema: { name: "r", schema: { $schema: "x", type: "object", properties: { n: { type: "integer" } }, required: ["n"], additionalProperties: false } },
      ctx: ctx(u.workspaceId),
    });
    expect(data).toEqual({ n: 3 });
    const gc = captured[0].body.generationConfig as Record<string, unknown>;
    expect(gc.responseMimeType).toBe("application/json");
    expect(gc.responseSchema).toEqual(toGeminiSchema({ type: "object", properties: { n: { type: "integer" } }, required: ["n"] }));
  });

  it("treats a rejected API key as an account error", async () => {
    const u = await makeUser();
    await fundWorkspace(u.workspaceId);
    await setAi(u.workspaceId, { approvedProviders: ["google"] });
    queues.google.push({ status: 400, body: { error: { message: "API key not valid. Please pass a valid API key.", status: "INVALID_ARGUMENT" } } });
    await expect(chat({ system: "s", messages: [{ role: "user", content: "x" }], ctx: ctx(u.workspaceId) })).rejects.toMatchObject({ code: "ai_auth_error" });
  });
});

describe("Provider failure contract", () => {
  const twoProviders = { approvedProviders: ["openai", "google"], fallback: "approved_providers", preferredProvider: "openai", models: { openai: { fast: "gpt-5-mini", standard: "gpt-5-mini", advanced: "gpt-5-mini" } } };

  it("ends a hung call at the time limit and falls back to another approved provider", async () => {
    const u = await makeUser();
    await fundWorkspace(u.workspaceId);
    await setAi(u.workspaceId, twoProviders);
    process.env.NEXUS_LLM_TIMEOUT_MS = "1000";
    try {
      queues.openai.push({ ...oaiText("too late"), delayMs: 3000 });
      queues.google.push(gemText("answered in time"));
      const started = Date.now();
      const res = await chat({ system: "s", messages: [{ role: "user", content: "x" }], ctx: ctx(u.workspaceId) });
      expect(res).toMatchObject({ provider: "google", content: "answered in time", usedFallback: true });
      expect(Date.now() - started).toBeLessThan(2900);
      const failed = await queryOne<{ error: string }>("SELECT error FROM usage_records WHERE workspace_id=$1 AND success=false", [u.workspaceId]);
      expect(failed!.error).toMatch(/OpenAI request failed/);
    } finally {
      delete process.env.NEXUS_LLM_TIMEOUT_MS;
    }
  });

  it("treats a rate limit (429 without quota exhaustion) as retryable and falls back", async () => {
    const u = await makeUser();
    await fundWorkspace(u.workspaceId);
    await setAi(u.workspaceId, twoProviders);
    queues.openai.push({ status: 429, body: { error: { message: "Rate limit reached for requests", code: "rate_limit_exceeded" } } });
    queues.google.push(gemText("from gemini"));
    expect(await chat({ system: "s", messages: [{ role: "user", content: "x" }], ctx: ctx(u.workspaceId) })).toMatchObject({ provider: "google", usedFallback: true });
  });

  it("treats a non-JSON success body as a provider fault, not a crash", async () => {
    const u = await makeUser();
    await fundWorkspace(u.workspaceId);
    await setAi(u.workspaceId, twoProviders);
    queues.openai.push({ body: null, raw: "<html>502 Bad Gateway</html>" });
    queues.google.push(gemText("from gemini"));
    expect(await chat({ system: "s", messages: [{ role: "user", content: "x" }], ctx: ctx(u.workspaceId) })).toMatchObject({ provider: "google", content: "from gemini" });
  });

  it("never runs a tool call whose arguments are malformed", async () => {
    const u = await makeUser();
    await fundWorkspace(u.workspaceId);
    await setAi(u.workspaceId, { approvedProviders: ["openai"] });
    queues.openai.push({ body: { model: "gpt-5-mini", choices: [{ finish_reason: "tool_calls", message: { content: null, tool_calls: [{ id: "c1", function: { name: "send_email", arguments: "{\"to\": \"a@b.c\", " } }] } }], usage: { prompt_tokens: 1, completion_tokens: 1 } } });
    queues.openai.push({ status: 500, body: { error: { message: "boom" } } });
    await expect(chat({ system: "s", messages: [{ role: "user", content: "x" }], tools: [{ name: "send_email", description: "d", input_schema: { type: "object", properties: {} } }], ctx: ctx(u.workspaceId) }))
      .rejects.toMatchObject({ code: "ai_provider_error" });
  });

  it("rejects malformed structured output with a clear error", async () => {
    const u = await makeUser();
    await fundWorkspace(u.workspaceId);
    await setAi(u.workspaceId, { approvedProviders: ["openai"] });
    queues.openai.push(oaiText("{not json"));
    await expect(chatJson({ system: "s", messages: [{ role: "user", content: "x" }], jsonSchema: { name: "x", schema: { type: "object", properties: {}, additionalProperties: false } }, ctx: ctx(u.workspaceId) }))
      .rejects.toMatchObject({ code: "invalid_model_output" });
  });

  it("never puts the API key in a recorded or returned error", async () => {
    const u = await makeUser();
    await fundWorkspace(u.workspaceId);
    await setAi(u.workspaceId, { approvedProviders: ["openai"] });
    queues.openai.push({ status: 500, body: { error: { message: "upstream echoed Authorization: Bearer sk-test-not-real-1234567890" } } });
    const e = await chat({ system: "s", messages: [{ role: "user", content: "x" }], ctx: ctx(u.workspaceId) }).catch((x) => x);
    expect(String(e.message)).not.toContain("sk-test-not-real");
    const rows = await query<{ error: string }>("SELECT error FROM usage_records WHERE workspace_id=$1 AND success=false", [u.workspaceId]);
    expect(rows.length).toBeGreaterThan(0);
    for (const r of rows) expect(r.error).not.toContain("sk-test-not-real");
  });
});

describe("Router policy", () => {
  it("never falls back to a provider that is not approved", async () => {
    const u = await makeUser();
    await fundWorkspace(u.workspaceId);
    await setAi(u.workspaceId, { approvedProviders: ["openai"], fallback: "approved_providers" });
    queues.openai.push({ status: 500, body: { error: { message: "boom" } } }, { status: 500, body: { error: { message: "boom" } } }, { status: 500, body: { error: { message: "boom" } } });
    await expect(chat({ system: "s", messages: [{ role: "user", content: "x" }], ctx: ctx(u.workspaceId) })).rejects.toMatchObject({ code: "ai_provider_error" });
    expect(captured.some((c) => c.path.startsWith("/gem"))).toBe(false);
  });

  it("falls back across approved providers only when the policy allows it, and records the origin", async () => {
    const u = await makeUser();
    await fundWorkspace(u.workspaceId);
    await setAi(u.workspaceId, { approvedProviders: ["openai", "google"], fallback: "approved_providers", preferredProvider: "openai", models: { openai: { fast: "gpt-5-mini", standard: "gpt-5-mini", advanced: "gpt-5-mini" } } });
    queues.openai.push({ status: 503, body: { error: { message: "overloaded" } } });
    queues.google.push(gemText("from gemini"));
    const res = await chat({ system: "s", messages: [{ role: "user", content: "x" }], ctx: ctx(u.workspaceId) });
    expect(res).toMatchObject({ provider: "google", content: "from gemini", usedFallback: true });
    const rows = await query<{ provider: string; success: boolean; fallback_from: string | null }>(
      "SELECT provider, success, fallback_from FROM usage_records WHERE workspace_id=$1 ORDER BY id", [u.workspaceId]);
    expect(rows).toEqual([
      { provider: "openai", success: false, fallback_from: null },
      { provider: "google", success: true, fallback_from: "openai/gpt-5-mini" },
    ]);

    await setAi(u.workspaceId, { approvedProviders: ["openai", "google"], fallback: "same_provider", preferredProvider: "openai", models: { openai: { fast: "gpt-5-mini", standard: "gpt-5-mini", advanced: "gpt-5-mini" } } });
    captured.length = 0;
    queues.openai.push({ status: 503, body: { error: { message: "overloaded" } } });
    await expect(chat({ system: "s", messages: [{ role: "user", content: "x" }], ctx: ctx(u.workspaceId) })).rejects.toMatchObject({ code: "ai_provider_error" });
    expect(captured.some((c) => c.path.startsWith("/gem"))).toBe(false);
  });

  it("routes by data classification ceiling and blocks when no provider may receive the data", async () => {
    const u = await makeUser();
    await fundWorkspace(u.workspaceId);
    const settings = parseSettings({ ai: { approvedProviders: ["openai", "google"], classificationCeiling: { anthropic: "confidential", openai: "internal", google: "confidential" } } });
    const d = await route({ workspaceId: u.workspaceId, settings, tier: "standard", classification: "confidential" });
    expect(d.candidates.every((c) => c.provider === "google")).toBe(true);
    expect(d.excluded).toContainEqual({ provider: "openai", reason: "not allowed to receive confidential data (ceiling: internal)" });
    await expect(route({ workspaceId: u.workspaceId, settings, tier: "standard", classification: "restricted" })).rejects.toMatchObject({ status: 403, code: "no_approved_provider" });
  });

  it("re-routes mid-task when an agent step reads more sensitive data", async () => {
    const u = await makeUser();
    await fundWorkspace(u.workspaceId);
    await setAi(u.workspaceId, { approvedProviders: ["openai", "google"], classificationCeiling: { anthropic: "confidential", openai: "internal", google: "confidential" }, preferredProvider: "openai" });
    const a = await chat({ system: "s", messages: [{ role: "user", content: "x" }], classification: "internal", ctx: ctx(u.workspaceId) });
    const b = await chat({ system: "s", messages: [{ role: "user", content: "x" }], classification: "confidential", ctx: ctx(u.workspaceId) });
    expect([a.provider, b.provider]).toEqual(["openai", "google"]);
  });

  it("enforces an agent's pinned provider and refuses when the workspace policy forbids it", async () => {
    const u = await makeUser();
    await fundWorkspace(u.workspaceId);
    const settings = parseSettings({ ai: { approvedProviders: ["openai", "google"], fallback: "approved_providers" } });
    const d = await route({ workspaceId: u.workspaceId, settings, tier: "advanced", agentProvider: "google", agentModel: "gemini-2.5-pro" });
    expect(d.candidates[0]).toMatchObject({ provider: "google", model: "gemini-2.5-pro" });
    expect(d.candidates.every((c) => c.provider === "google")).toBe(true); // pinned: no cross-provider fallback
    await expect(route({ workspaceId: u.workspaceId, settings, tier: "standard", agentProvider: "anthropic" })).rejects.toMatchObject({ code: "provider_not_allowed" });
  });

  it("orders by cost, or by evaluated quality, as the workspace chooses", async () => {
    const u = await makeUser();
    await fundWorkspace(u.workspaceId);
    const cost = parseSettings({ ai: { approvedProviders: ["openai", "google"], routing: "cost", fallback: "approved_providers" } });
    expect((await route({ workspaceId: u.workspaceId, settings: cost, tier: "fast" })).candidates[0].provider).toBe("openai"); // gpt-5-mini is cheaper per 1k in+out
    const run = await queryOne<{ id: string }>("INSERT INTO model_eval_runs(workspace_id, dataset) VALUES ($1,'t') RETURNING id", [u.workspaceId]);
    for (const [provider, model, passed] of [["google", "gemini-2.5-flash", true], ["google", "gemini-2.5-flash", true], ["openai", "gpt-5-mini", false], ["openai", "gpt-5-mini", true]] as const) {
      await query("INSERT INTO model_eval_results(run_id, workspace_id, provider, model, case_key, category, passed) VALUES ($1,$2,$3,$4,'c','x',$5)", [run!.id, u.workspaceId, provider, model, passed]);
    }
    resetRouterSignals();
    const quality = parseSettings({ ai: { approvedProviders: ["openai", "google"], routing: "quality", fallback: "approved_providers" } });
    const d = await route({ workspaceId: u.workspaceId, settings: quality, tier: "fast" });
    expect([...new Set(d.candidates.map((c) => c.provider))]).toEqual(["google", "openai"]);
    expect(d.candidates[0].model).toBe("gemini-2.5-flash");
  });

  it("moves a model with repeated recent failures behind healthy alternatives", async () => {
    const u = await makeUser();
    await fundWorkspace(u.workspaceId);
    for (let i = 0; i < 3; i++) {
      await query("INSERT INTO usage_records(workspace_id, model, purpose, provider, success, error) VALUES ($1,'gpt-5-mini','t','openai',false,'503')", [u.workspaceId]);
    }
    const settings = parseSettings({ ai: { approvedProviders: ["openai", "google"], preferredProvider: "openai", fallback: "approved_providers", models: { openai: { fast: "gpt-5-mini", standard: "gpt-5-mini", advanced: "gpt-5-mini" } } } });
    const d = await route({ workspaceId: u.workspaceId, settings, tier: "standard" });
    expect(d.candidates[0].provider).toBe("google");
    expect(d.candidates.at(-1)).toMatchObject({ provider: "openai", reason: expect.stringContaining("recent failures") });
  });

  it("keeps the legacy default: Anthropic only", () => {
    expect(parseSettings({}).ai).toMatchObject({ approvedProviders: ["anthropic"], fallback: "same_provider" });
  });
});

describe("Model evaluation harness", () => {
  it("scores each approved provider on the synthetic dataset, without fallback, and feeds quality routing", async () => {
    const { runEvaluation, evalTargets, evaluationSummary, CASES } = await import("@/lib/ai/evaluation");
    const u = await makeUser();
    await fundWorkspace(u.workspaceId);
    await setAi(u.workspaceId, { approvedProviders: ["openai", "google"], fallback: "approved_providers", routing: "quality" });
    queues.openai.push(
      oaiText("{\"number\":\"INV-2041\",\"vendor\":\"Al Noor Trading\",\"total\":12650,\"currency\":\"SAR\"}"),
      oaiText("APPROVED"),
      oaiText("عاصمة المملكة العربية السعودية هي الرياض."),
      { body: { model: "gpt-5-mini", choices: [{ finish_reason: "tool_calls", message: { content: null, tool_calls: [{ id: "c1", type: "function", function: { name: "get_customer_balance", arguments: "{\"customer_id\":\"C-778\"}" } }] } }], usage: { prompt_tokens: 10, completion_tokens: 5 } } },
      oaiText("42"),
      oaiText("{\"items\":[{\"owner\":\"Sara\",\"task\":\"Send the revised quotation\"},{\"owner\":\"Omar\",\"task\":\"Book the warehouse inspection\"}]}"),
    );
    // Gemini answers "ok" to everything (fails every case) and one call errors: errors are scored, not retried elsewhere.
    queues.google.push({ status: 503, body: { error: { message: "overloaded" } } });
    const targets = await evalTargets(u.workspaceId, "standard");
    expect(targets).toEqual([{ provider: "openai", model: "gpt-5-mini" }, { provider: "google", model: "gemini-2.5-flash" }]);
    await runEvaluation(u.workspaceId, u.userId, targets);
    const s = await evaluationSummary(u.workspaceId);
    const oai = s.models.find((m) => m.provider === "openai")!;
    const gem = s.models.find((m) => m.provider === "google")!;
    expect(oai).toMatchObject({ cases: CASES.length, passRate: 1 });
    expect(oai.costPerPassedCase).toBeGreaterThan(0);
    expect(gem).toMatchObject({ cases: CASES.length, passRate: 0, costPerPassedCase: null });
    expect(captured.filter((c) => c.path.startsWith("/oai")).length).toBe(CASES.length); // no fallback calls
    const evalCalls = await query<{ purpose: string }>("SELECT DISTINCT purpose FROM usage_records WHERE workspace_id=$1", [u.workspaceId]);
    expect(evalCalls).toEqual([{ purpose: "model_eval" }]);

    const settings = parseSettings({ ai: { approvedProviders: ["openai", "google"], routing: "quality", fallback: "approved_providers", preferredProvider: null } });
    const d = await route({ workspaceId: u.workspaceId, settings, tier: "standard" });
    expect(d.candidates[0].provider).toBe("openai");
  });

  it("refuses to evaluate a provider the workspace has not approved", async () => {
    const { evalTargets } = await import("@/lib/ai/evaluation");
    const u = await makeUser();
    await fundWorkspace(u.workspaceId);
    await setAi(u.workspaceId, { approvedProviders: ["openai"] });
    await expect(evalTargets(u.workspaceId, "standard", [{ provider: "google", model: "gemini-2.5-flash" }])).rejects.toMatchObject({ code: "provider_not_allowed" });
    expect(await evalTargets(u.workspaceId, "standard")).toEqual([{ provider: "openai", model: "gpt-5-mini" }]);
  });
});

describe("weightedPick (pure)", () => {
  it("splits in exact proportion to weight: evenly spaced draws land each entry its share of the time", () => {
    const weights: Array<["a" | "b" | "c", number]> = [["a", 80], ["b", 15], ["c", 5]];
    const counts = { a: 0, b: 0, c: 0 };
    const N = 1000;
    for (let i = 0; i < N; i++) counts[weightedPick(weights, () => i / N)!]++;
    expect(counts).toEqual({ a: 800, b: 150, c: 50 });
  });

  it("never returns an entry with weight 0, and returns null when every weight is 0", () => {
    expect(weightedPick([["a", 0], ["b", 0]], () => 0.5)).toBeNull();
    for (let i = 0; i < 50; i++) expect(weightedPick([["a", 0], ["b", 10]], () => i / 50)).toBe("b");
  });

  it("ignores a negative weight instead of letting it cancel another entry's share", () => {
    expect(weightedPick([["a", -50], ["b", 10]], () => 0)).toBe("b");
  });
});

describe("Traffic split routing (Blueprint §8.4 extension)", () => {
  it("genuinely splits calls across approved providers by configured weight, not just a deterministic winner", async () => {
    const u = await makeUser();
    const settings = parseSettings({ ai: { approvedProviders: ["openai", "google"], routing: "split", fallback: "approved_providers", trafficSplit: { openai: 80, google: 20 } } });
    const N = 100;
    const picks = { openai: 0, google: 0 };
    for (let i = 0; i < N; i++) {
      const d = await route({ workspaceId: u.workspaceId, settings, tier: "standard", rand: () => i / N });
      picks[d.candidates[0].provider as "openai" | "google"]++;
    }
    expect(picks).toEqual({ openai: 80, google: 20 });
  });

  it("records the split draw in the candidate's reason, including its share of this call", async () => {
    const u = await makeUser();
    const settings = parseSettings({ ai: { approvedProviders: ["openai", "google"], routing: "split", fallback: "approved_providers", trafficSplit: { openai: 1, google: 3 } } });
    const d = await route({ workspaceId: u.workspaceId, settings, tier: "standard", rand: () => 0.9 }); // 0.9*4=3.6 -> past openai's 1, into google's share
    expect(d.candidates[0].provider).toBe("google");
    expect(d.candidates[0].reason).toContain("traffic split (75% weight this call)");
  });

  it("a preferred provider overrides the split draw entirely, deterministically", async () => {
    const u = await makeUser();
    const settings = parseSettings({ ai: { approvedProviders: ["openai", "google"], routing: "split", fallback: "approved_providers", preferredProvider: "google", trafficSplit: { openai: 99, google: 1 } } });
    for (const rand of [() => 0, () => 0.5, () => 0.99]) {
      const d = await route({ workspaceId: u.workspaceId, settings, tier: "standard", rand });
      expect(d.candidates[0].provider).toBe("google");
    }
  });

  it("never rolls a provider the request's data classification excludes, however much weight it has", async () => {
    const u = await makeUser();
    const settings = parseSettings({ ai: {
      approvedProviders: ["openai", "google"], routing: "split", fallback: "approved_providers",
      classificationCeiling: { anthropic: "confidential", openai: "internal", google: "confidential" },
      trafficSplit: { openai: 1, google: 99 }, // overwhelmingly weighted to the provider this call cannot use
    } });
    for (const rand of [() => 0, () => 0.5, () => 0.99]) {
      const d = await route({ workspaceId: u.workspaceId, settings, tier: "standard", classification: "confidential", rand });
      expect(d.candidates.every((c) => c.provider === "google")).toBe(true); // openai excluded by ceiling, not by the roll
    }
  });

  it("falls back to balanced ordering when routing is split but no weight has been configured yet", async () => {
    const u = await makeUser();
    const split = parseSettings({ ai: { approvedProviders: ["openai", "google"], routing: "split", fallback: "approved_providers" } }); // trafficSplit defaults to {}
    const balanced = parseSettings({ ai: { approvedProviders: ["openai", "google"], routing: "balanced", fallback: "approved_providers" } });
    const a = await route({ workspaceId: u.workspaceId, settings: split, tier: "fast", rand: () => 0.5 });
    const b = await route({ workspaceId: u.workspaceId, settings: balanced, tier: "fast" });
    expect(a.candidates.map((c) => c.provider)).toEqual(b.candidates.map((c) => c.provider));
  });

  it("an agent pinned to one provider is unaffected by split weights (there is nothing to split among)", async () => {
    const u = await makeUser();
    const settings = parseSettings({ ai: { approvedProviders: ["openai", "google"], routing: "split", trafficSplit: { openai: 1, google: 99 } } });
    const d = await route({ workspaceId: u.workspaceId, settings, tier: "standard", agentProvider: "openai", rand: () => 0.999 });
    expect(d.candidates.every((c) => c.provider === "openai")).toBe(true);
  });

  // PR#41 correction: route() re-rolls the weighted split on every call with no memory of earlier rounds. Without
  // stickyProvider, two rounds of one non-pinned agent's multi-round step could land on two different providers,
  // and the step's message history (built from provider A's response) would then be sent to provider B — notably
  // a signed Anthropic thinking block, whose signature is meaningless (and invalid) to any other provider.
  describe("stickyProvider (PR#41 correction: mid-conversation provider switching)", () => {
    it("overrides the weighted roll entirely, however the dice would otherwise land", async () => {
      const u = await makeUser();
      const settings = parseSettings({ ai: { approvedProviders: ["openai", "google"], routing: "split", fallback: "approved_providers", trafficSplit: { openai: 99, google: 1 } } });
      for (const rand of [() => 0, () => 0.01, () => 0.99]) {
        const d = await route({ workspaceId: u.workspaceId, settings, tier: "standard", stickyProvider: "google", rand });
        expect(d.candidates[0].provider).toBe("google");
        expect(d.candidates[0].reason).toContain("sticky");
      }
    });

    it("is never confused with an agent-level pin: it does not claim the 'agent policy' reason", async () => {
      const u = await makeUser();
      const settings = parseSettings({ ai: { approvedProviders: ["openai", "google"], routing: "balanced" } });
      const d = await route({ workspaceId: u.workspaceId, settings, tier: "standard", stickyProvider: "google" });
      expect(d.candidates[0].reason).not.toContain("agent policy");
    });

    it("is ignored (never throws) once the sticky provider is no longer allowed, and routes normally instead", async () => {
      const u = await makeUser();
      // Only openai is approved now; a conversation that started on google (recorded before the policy changed)
      // must not fail outright just because its sticky provider fell out of the approved list.
      const settings = parseSettings({ ai: { approvedProviders: ["openai"], routing: "balanced" } });
      const d = await route({ workspaceId: u.workspaceId, settings, tier: "standard", stickyProvider: "google" });
      expect(d.candidates.every((c) => c.provider === "openai")).toBe(true);
    });

    it("a preferred provider does not override stickiness; the conversation's own provider still wins", async () => {
      const u = await makeUser();
      const settings = parseSettings({ ai: { approvedProviders: ["openai", "google"], routing: "split", fallback: "approved_providers", preferredProvider: "openai", trafficSplit: { openai: 50, google: 50 } } });
      const d = await route({ workspaceId: u.workspaceId, settings, tier: "standard", stickyProvider: "google", rand: () => 0.5 });
      expect(d.candidates[0].provider).toBe("google");
    });

    it("never offers a cross-provider fallback candidate once sticky, even when the workspace's own fallback scope allows one", async () => {
      const u = await makeUser();
      const settings = parseSettings({ ai: { approvedProviders: ["openai", "google"], routing: "balanced", fallback: "approved_providers" } });
      // Baseline, no sticky provider: fallback: "approved_providers" means a non-first candidate from a different
      // provider is a normal, expected part of the candidate list.
      const noSticky = await route({ workspaceId: u.workspaceId, settings, tier: "standard" });
      expect(noSticky.candidates.some((c) => c.provider !== noSticky.candidates[0].provider)).toBe(true);
      // Sticky to google: callModel() sends req.messages — which can hold content bound to google specifically,
      // such as a signed Anthropic thinking block in a real conversation — to each candidate in turn on an
      // availability error. A cross-provider candidate here would mean genuinely falling back mid-call to a
      // provider that was never meant to see this conversation's history, the exact risk stickyProvider exists to
      // prevent. Only candidates for the sticky provider itself (its own fallback model/tiers) remain.
      const sticky = await route({ workspaceId: u.workspaceId, settings, tier: "standard", stickyProvider: "google" });
      expect(sticky.candidates.every((c) => c.provider === "google")).toBe(true);
      // openai is still a generally approved, usable provider — just never offered as a fallback for this one
      // sticky call — so it is not reported as excluded either.
      expect(sticky.excluded).not.toContainEqual(expect.objectContaining({ provider: "openai" }));
    });

    it("end to end through chat(): a later call in the same conversation is pinned to the first call's provider, even when the roll would otherwise flip it", async () => {
      const u = await makeUser();
      await fundWorkspace(u.workspaceId);
      await setAi(u.workspaceId, { approvedProviders: ["openai", "google"], routing: "split", fallback: "approved_providers", trafficSplit: { openai: 50, google: 50 } });
      const randSpy = vi.spyOn(Math, "random");
      try {
        randSpy.mockReturnValueOnce(0.01); // round 1's roll: openai
        const round1 = await chat({ system: "s", messages: [{ role: "user", content: "x" }], ctx: { workspaceId: u.workspaceId, purpose: "test" } });
        expect(round1.provider).toBe("openai");
        randSpy.mockReturnValueOnce(0.99); // round 2's roll, uncorrected, would land on google
        const round2 = await chat({
          system: "s", messages: [{ role: "user", content: "x" }], stickyProvider: round1.provider,
          ctx: { workspaceId: u.workspaceId, purpose: "test" },
        });
        expect(round2.provider).toBe("openai"); // pinned to round 1's provider, not the fresh roll
      } finally {
        randSpy.mockRestore();
      }
    });
  });
});

describe("splitPriceSpread (pure)", () => {
  it("flags a large per-tier price gap between weighted providers", () => {
    // openai's "fast" tier pointed at full gpt-5 instead of gpt-5-mini: a realistic misconfiguration, priced far
    // above google's default fast tier (gemini-2.5-flash).
    const settings = parseSettings({ ai: { approvedProviders: ["openai", "google"], models: { openai: { fast: "gpt-5", standard: "gpt-5", advanced: "gpt-5" } } } });
    const gap = splitPriceSpread(settings, ["openai", "google"], { openai: 70, google: 30 });
    expect(gap).not.toBeNull();
    expect(gap!.ratio).toBeGreaterThan(2);
    expect([gap!.cheapest.provider, gap!.priciest.provider].sort()).toEqual(["google", "openai"]);
  });

  it("returns null when every weighted provider is priced closely (openai vs google)", () => {
    const settings = parseSettings({ ai: { approvedProviders: ["openai", "google"] } });
    expect(splitPriceSpread(settings, ["openai", "google"], { openai: 50, google: 50 })).toBeNull();
  });

  it("returns null with fewer than two weighted providers", () => {
    const settings = parseSettings({ ai: { approvedProviders: ["anthropic", "openai"] } });
    expect(splitPriceSpread(settings, ["anthropic", "openai"], { anthropic: 100, openai: 0 })).toBeNull();
  });

  it("ignores a provider that is approved but not weighted in this split", () => {
    const settings = parseSettings({ ai: { approvedProviders: ["anthropic", "openai", "google"] } });
    // anthropic (expensive) has zero weight, so only openai vs google (close) should be compared.
    expect(splitPriceSpread(settings, ["anthropic", "openai", "google"], { anthropic: 0, openai: 50, google: 50 })).toBeNull();
  });
});
