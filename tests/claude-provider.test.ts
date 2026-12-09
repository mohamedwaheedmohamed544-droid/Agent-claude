/**
 * Exercises the real Anthropic SDK code path (not the mock LLM) against a local fake of the
 * Messages API that streams genuine SSE events. Verifies request shape and response handling.
 */
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import http from "node:http";
import type { AddressInfo } from "node:net";
import { chat, chatJson, webSearch, embed } from "@/lib/ai/llm";
import { query } from "@/lib/db";
import { billingScopeOf } from "@/lib/billing/customer";
import { balancesOf, ensureBillingAccount } from "@/lib/billing/wallets";
import { fundWorkspace, makeUser } from "./helpers";

type Captured = { headers: http.IncomingHttpHeaders; body: Record<string, unknown> };
const captured: Captured[] = [];
let nextResponses: Array<{ blocks: Array<Record<string, unknown>>; stop: string; usage?: Record<string, unknown> }> = [];
let nextError: { status: number; body: unknown } | null = null;
let server: http.Server;
const saved: Record<string, string | undefined> = {};

function sse(res: http.ServerResponse, event: string, data: unknown) {
  res.write(`event: ${event}\ndata: ${JSON.stringify({ type: event, ...(data as object) })}\n\n`);
}

beforeAll(async () => {
  server = http.createServer((req, res) => {
    let raw = "";
    req.on("data", (c) => (raw += c));
    req.on("end", () => {
      const body = JSON.parse(raw || "{}");
      captured.push({ headers: req.headers, body });
      if (nextError) {
        res.writeHead(nextError.status, { "content-type": "application/json" });
        res.end(JSON.stringify(nextError.body));
        return;
      }
      const next = nextResponses.shift() ?? { blocks: [{ type: "text", text: "ok" }], stop: "end_turn" };
      res.writeHead(200, { "content-type": "text/event-stream" });
      sse(res, "message_start", { message: { id: "msg_test", type: "message", role: "assistant", model: body.model, content: [], stop_reason: null, stop_sequence: null, usage: { input_tokens: 100, output_tokens: 1, cache_read_input_tokens: 50, cache_creation_input_tokens: 0, ...(next.usage ?? {}) } } });
      next.blocks.forEach((b, index) => {
        if (b.type === "text") {
          sse(res, "content_block_start", { index, content_block: { type: "text", text: "", ...(b.citations ? { citations: [] } : {}) } });
          sse(res, "content_block_delta", { index, delta: { type: "text_delta", text: b.text } });
          for (const c of (b.citations as unknown[]) ?? []) sse(res, "content_block_delta", { index, delta: { type: "citations_delta", citation: c } });
        } else if (b.type === "tool_use") {
          sse(res, "content_block_start", { index, content_block: { type: "tool_use", id: b.id, name: b.name, input: {} } });
          sse(res, "content_block_delta", { index, delta: { type: "input_json_delta", partial_json: JSON.stringify(b.input) } });
        } else if (b.type === "thinking") {
          sse(res, "content_block_start", { index, content_block: { type: "thinking", thinking: "", signature: "" } });
          sse(res, "content_block_delta", { index, delta: { type: "signature_delta", signature: b.signature } });
        } else {
          sse(res, "content_block_start", { index, content_block: b });
        }
        sse(res, "content_block_stop", { index });
      });
      sse(res, "message_delta", { delta: { stop_reason: next.stop, stop_sequence: null }, usage: { output_tokens: 40 } });
      sse(res, "message_stop", {});
      res.end();
    });
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  for (const k of ["NEXUS_LLM_PROVIDER", "ANTHROPIC_API_KEY", "ANTHROPIC_BASE_URL", "ANTHROPIC_MODEL", "VOYAGE_API_KEY"]) saved[k] = process.env[k];
  process.env.NEXUS_LLM_PROVIDER = "anthropic";
  process.env.ANTHROPIC_API_KEY = "test-key-not-real";
  process.env.ANTHROPIC_BASE_URL = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  delete process.env.ANTHROPIC_MODEL;
  delete process.env.VOYAGE_API_KEY;
});

afterAll(async () => {
  for (const [k, v] of Object.entries(saved)) if (v === undefined) delete process.env[k]; else process.env[k] = v;
  await new Promise<void>((r) => server.close(() => r()));
});

describe("Claude provider (real SDK path, local fake API)", () => {
  it("sends a well-formed request and parses tool calls while preserving thinking blocks", async () => {
    const u = await makeUser();
    await fundWorkspace(u.workspaceId);
    nextResponses = [{
      stop: "tool_use",
      blocks: [
        { type: "thinking", signature: "sig-abc" },
        { type: "text", text: "Let me search." },
        { type: "tool_use", id: "toolu_1", name: "knowledge_search", input: { query: "tender" } },
      ],
    }];
    const r = await chat({
      system: "SYSTEM PROMPT", tier: "advanced",
      messages: [{ role: "user", content: "Find the tender" }],
      tools: [{ name: "knowledge_search", description: "Search", input_schema: { type: "object", properties: { query: { type: "string" } } } }],
      ctx: { workspaceId: u.workspaceId, userId: u.userId, purpose: "test" },
    });
    const req = captured.at(-1)!;
    expect(req.body.model).toBe("claude-opus-5-5");
    expect(req.body.stream).toBe(true);
    expect(req.body.fallbacks).toBe("default");
    expect(String(req.headers["anthropic-beta"])).toContain("server-side-fallback-2026-07-01");
    expect(req.body.output_config).toEqual({ effort: "high" });
    expect(req.body.thinking).toBeUndefined(); // adaptive thinking is the default; never disabled
    expect(req.body.tool_choice).toBeUndefined(); // forced tool choice is not allowed on current models
    expect(req.body.system).toEqual([{ type: "text", text: "SYSTEM PROMPT", cache_control: { type: "ephemeral" } }]);
    expect(r.toolCalls).toEqual([{ id: "toolu_1", name: "knowledge_search", input: { query: "tender" } }]);
    expect(r.assistantContent[0]).toMatchObject({ type: "thinking", signature: "sig-abc" });
    expect(r.content).toBe("Let me search.");
    const usage = await query<{ model: string; prompt_tokens: number; cost_usd: string }>("SELECT model, prompt_tokens, cost_usd FROM usage_records WHERE workspace_id=$1", [u.workspaceId]);
    expect(usage[0].model).toBe("claude-opus-5-5");
    expect(usage[0].prompt_tokens).toBe(150);
    expect(Number(usage[0].cost_usd)).toBeGreaterThan(0);
  });

  it("records every billable usage component and the provider's request id", async () => {
    const u = await makeUser();
    await fundWorkspace(u.workspaceId);
    nextResponses = [{ stop: "end_turn", blocks: [{ type: "text", text: "done" }],
      usage: { input_tokens: 120, cache_read_input_tokens: 900, cache_creation_input_tokens: 300,
        cache_creation: { ephemeral_5m_input_tokens: 100, ephemeral_1h_input_tokens: 200 }, server_tool_use: { web_search_requests: 3 } } }];
    await chat({ system: "s", messages: [{ role: "user", content: "x" }], ctx: { workspaceId: u.workspaceId, purpose: "agent_step" } });
    const row = (await query<Record<string, unknown>>(
      `SELECT provider, prompt_tokens, completion_tokens, input_tokens, cache_read_tokens, cache_write_tokens, cache_write_1h_tokens, search_requests,
              provider_request_id, cost_usd FROM usage_records WHERE workspace_id=$1`, [u.workspaceId]))[0];
    expect(row).toMatchObject({ provider: "anthropic", prompt_tokens: 1320, completion_tokens: 40, input_tokens: 120, cache_read_tokens: 900,
      cache_write_tokens: 300, cache_write_1h_tokens: 200, search_requests: 3, provider_request_id: "msg_test" });
    // Searches are part of the cost (USD 10 per 1,000) and 1-hour cache writes cost more than 5-minute ones.
    const inRate = 4 / 1e6, outRate = 20 / 1e6;
    const expected = 120 * inRate + 900 * inRate * 0.1 + 100 * inRate * 1.25 + 200 * inRate * 2 + 40 * outRate + 3 * 0.01;
    expect(Number(row.cost_usd)).toBeCloseTo(expected, 6);
  });

  it("records Voyage embeddings as provider voyage, not anthropic", async () => {
    const u = await makeUser();
    await fundWorkspace(u.workspaceId);
    process.env.VOYAGE_API_KEY = "voyage-test-key";
    const realFetch = globalThis.fetch;
    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      if (String(input).startsWith("https://api.voyageai.com/")) {
        return new Response(JSON.stringify({ data: [{ index: 0, embedding: new Array(1024).fill(0.01) }], usage: { total_tokens: 37 } }), { status: 200, headers: { "content-type": "application/json" } });
      }
      return realFetch(input, init);
    }) as typeof fetch;
    try {
      await embed(["hello"], { workspaceId: u.workspaceId, purpose: "embedding" });
    } finally {
      globalThis.fetch = realFetch;
      delete process.env.VOYAGE_API_KEY;
    }
    const row = (await query<{ provider: string; input_tokens: number; model: string }>("SELECT provider, input_tokens, model FROM usage_records WHERE workspace_id=$1", [u.workspaceId]))[0];
    expect(row).toMatchObject({ provider: "voyage", input_tokens: 37 });
  });

  it("caches only the stable prefix of the system prompt when one is given", async () => {
    const u = await makeUser();
    await fundWorkspace(u.workspaceId);
    await chat({ system: "STABLE AGENT PROMPT\n\nToday: 2026-12-02. Skills library: …", systemStableChars: "STABLE AGENT PROMPT".length,
      messages: [{ role: "user", content: "x" }], ctx: { workspaceId: u.workspaceId, purpose: "test" } });
    expect(captured.at(-1)!.body.system).toEqual([
      { type: "text", text: "STABLE AGENT PROMPT", cache_control: { type: "ephemeral" } },
      { type: "text", text: "\n\nToday: 2026-12-02. Skills library: …" },
    ]);
  });

  it("uses structured outputs for JSON and maps tiers to effort", async () => {
    const u = await makeUser();
    await fundWorkspace(u.workspaceId);
    nextResponses = [{ stop: "end_turn", blocks: [{ type: "text", text: '{"proceed":true,"reason":"ok"}' }] }];
    const { data } = await chatJson<{ proceed: boolean }>({
      system: "s", tier: "fast", messages: [{ role: "user", content: "x" }],
      jsonSchema: { name: "step_condition", schema: { type: "object", additionalProperties: false, required: ["proceed"], properties: { proceed: { type: "boolean" } } } },
      ctx: { workspaceId: u.workspaceId, purpose: "test" },
    });
    expect(data.proceed).toBe(true);
    const cfg = captured.at(-1)!.body.output_config as { effort: string; format: { type: string } };
    expect(cfg.effort).toBe("low");
    expect(cfg.format.type).toBe("json_schema");
  });

  it("surfaces refusals as a clear error", async () => {
    const u = await makeUser();
    await fundWorkspace(u.workspaceId);
    nextResponses = [{ stop: "refusal", blocks: [] }];
    await expect(chat({ system: "s", messages: [{ role: "user", content: "x" }], ctx: { workspaceId: u.workspaceId, purpose: "test" } })).rejects.toThrow(/declined/);
  });

  it("web search uses Claude's server tool and collects cited sources", async () => {
    const u = await makeUser();
    await fundWorkspace(u.workspaceId);
    nextResponses = [{
      stop: "end_turn",
      usage: { server_tool_use: { web_search_requests: 1 } },
      blocks: [
        { type: "server_tool_use", id: "srvtoolu_1", name: "web_search", input: { query: "GCC events" } },
        { type: "web_search_tool_result", tool_use_id: "srvtoolu_1", content: [{ type: "web_search_result", url: "https://example.org/report", title: "Events Report", encrypted_content: "x", page_age: null }] },
        { type: "text", text: "The market is growing.", citations: [{ type: "web_search_result_location", url: "https://example.org/report", title: "Events Report", cited_text: "growing", encrypted_index: "e" }] },
      ],
    }];
    const r = await webSearch("GCC events market", { workspaceId: u.workspaceId, purpose: "web_search" });
    expect(r.answer).toContain("growing");
    expect(r.sources).toEqual([{ title: "Events Report", url: "https://example.org/report" }]);
    const tools = captured.at(-1)!.body.tools as Array<{ type: string }>;
    expect(tools[0].type).toBe("web_search_20260209");
  });

  it("a repeated identical search is served from cache: no provider call, no second charge", async () => {
    const u = await makeUser();
    await fundWorkspace(u.workspaceId);
    const accountId = await ensureBillingAccount((await billingScopeOf(u.workspaceId)).customer);
    nextResponses = [{
      stop: "end_turn",
      usage: { server_tool_use: { web_search_requests: 1 } },
      blocks: [{ type: "text", text: "Dubai is the largest hub.", citations: [{ type: "web_search_result_location", url: "https://example.org/hub", title: "Hub Report", cited_text: "hub", encrypted_index: "e" }] }],
    }];
    const before = captured.length;
    const first = await webSearch("Dubai logistics hub", { workspaceId: u.workspaceId, purpose: "web_search" });
    expect(captured.length - before).toBe(1);
    const balanceAfterFirst = (await balancesOf(accountId)).total;

    // Different case/whitespace, same normalized query: still a hit.
    const second = await webSearch("  Dubai Logistics   hub  ", { workspaceId: u.workspaceId, purpose: "web_search" });
    expect(captured.length - before).toBe(1); // no new provider call
    expect(second).toEqual(first);
    expect((await balancesOf(accountId)).total).toBe(balanceAfterFirst); // not charged again

    // A genuinely different query is not a hit.
    nextResponses = [{ stop: "end_turn", blocks: [{ type: "text", text: "Unrelated answer." }] }];
    await webSearch("something else entirely", { workspaceId: u.workspaceId, purpose: "web_search" });
    expect(captured.length - before).toBe(2);
  });

  it("the search cache is never shared across workspaces", async () => {
    const a = await makeUser();
    const b = await makeUser();
    await fundWorkspace(a.workspaceId);
    await fundWorkspace(b.workspaceId);
    const before = captured.length;
    nextResponses = [{ stop: "end_turn", blocks: [{ type: "text", text: "Answer for A." }] }];
    await webSearch("shared query text", { workspaceId: a.workspaceId, purpose: "web_search" });
    nextResponses = [{ stop: "end_turn", blocks: [{ type: "text", text: "Answer for B." }] }];
    await webSearch("shared query text", { workspaceId: b.workspaceId, purpose: "web_search" });
    expect(captured.length - before).toBe(2); // each workspace's first search still reaches the provider
  });

  it("an exhausted credit balance becomes a clear, non-retryable error (no fallback, no retries)", async () => {
    const u = await makeUser();
    await fundWorkspace(u.workspaceId);
    nextError = { status: 400, body: { type: "error", error: { type: "invalid_request_error", message: "Your credit balance is too low to access the Anthropic API. Please go to Plans & Billing to upgrade or purchase credits." } } };
    const before = captured.length;
    try {
      await expect(chat({ system: "s", messages: [{ role: "user", content: "x" }], ctx: { workspaceId: u.workspaceId, purpose: "test" } }))
        .rejects.toMatchObject({ code: "ai_credit_exhausted", status: 402, message: expect.stringContaining("Plans & Billing") });
      expect(captured.length - before).toBe(1); // 400 is not retried by the SDK or our fallback
    } finally {
      nextError = null;
    }
  });

  it("without a Voyage key, embeddings are reported unavailable (keyword search is used)", async () => {
    const u = await makeUser();
    await fundWorkspace(u.workspaceId);
    await expect(embed(["hello"], { workspaceId: u.workspaceId, purpose: "test" })).rejects.toThrow(/VOYAGE_API_KEY/);
  });

  // embed() and webSearch() call Voyage/Anthropic directly and bypass callModel() entirely, so they need their own
  // credit pre-flight check (callModel()'s enforceCredits does not cover them) — this is exactly the gap a user hit
  // in production: AI calls that were metered but never blocked, or charged, against an empty wallet.
  it("embed() enforces the credit pre-flight check on an empty wallet, same as chat()", async () => {
    const u = await makeUser(); // not funded
    process.env.VOYAGE_API_KEY = "voyage-test-key";
    try {
      await expect(embed(["hello"], { workspaceId: u.workspaceId, purpose: "embedding" })).rejects.toMatchObject({ code: "insufficient_credits" });
    } finally {
      delete process.env.VOYAGE_API_KEY;
    }
  });

  it("webSearch() enforces the credit pre-flight check on an empty wallet, same as chat()", async () => {
    const u = await makeUser(); // not funded
    await expect(webSearch("GCC events", { workspaceId: u.workspaceId, purpose: "web_search" })).rejects.toMatchObject({ code: "insufficient_credits" });
  });

  it("batches Voyage calls at 128 texts and never charges a repeated identical call twice", async () => {
    const u = await makeUser();
    await fundWorkspace(u.workspaceId);
    process.env.VOYAGE_API_KEY = "voyage-test-key";
    const realFetch = globalThis.fetch;
    let voyageCalls = 0;
    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      if (String(input).startsWith("https://api.voyageai.com/")) {
        voyageCalls++;
        const body = JSON.parse(String(init?.body)) as { input: string[] };
        return new Response(JSON.stringify({ data: body.input.map((_, i) => ({ index: i, embedding: new Array(1024).fill(0.01) })), usage: { total_tokens: 37 } }), { status: 200, headers: { "content-type": "application/json" } });
      }
      return realFetch(input, init);
    }) as typeof fetch;
    try {
      const accountId = await ensureBillingAccount((await billingScopeOf(u.workspaceId)).customer);
      const texts = Array.from({ length: 140 }, (_, i) => `doc ${i}`); // > 128: two Voyage batches, one charge
      const before = (await balancesOf(accountId)).total;
      await embed(texts, { workspaceId: u.workspaceId, purpose: "embedding" });
      expect(voyageCalls).toBe(2); // accumulated across batches and charged once (asserted directly on chargeForUsage in billing.test.ts)
      const afterFirst = (await balancesOf(accountId)).total;
      expect(afterFirst).toBeLessThanOrEqual(before);
      voyageCalls = 0;
      await embed(texts, { workspaceId: u.workspaceId, purpose: "embedding" }); // identical content+ctx: same content-hash idempotency key
      expect(voyageCalls).toBe(2); // Voyage is still called again (no response caching)...
      expect((await balancesOf(accountId)).total).toBe(afterFirst); // ...but the wallet is not charged a second time
    } finally {
      globalThis.fetch = realFetch;
      delete process.env.VOYAGE_API_KEY;
    }
  });
});
