/**
 * Exercises the real Anthropic SDK code path (not the mock LLM) against a local fake of the
 * Messages API that streams genuine SSE events. Verifies request shape and response handling.
 */
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import http from "node:http";
import type { AddressInfo } from "node:net";
import { chat, chatJson, webSearch, embed } from "@/lib/ai/llm";
import { query, queryOne } from "@/lib/db";
import { billingScopeOf } from "@/lib/billing/customer";
import { balancesOf, ensureBillingAccount } from "@/lib/billing/wallets";
import { cacheKey, cachePut, cacheLevel, policyFingerprint } from "@/lib/optimizer/cache";
import { getWorkspaceSettings } from "@/lib/settings";
import { fundWorkspace, makeUser } from "./helpers";

type Captured = { headers: http.IncomingHttpHeaders; body: Record<string, unknown> };
const captured: Captured[] = [];
/** delayMs: holds the response open before writing anything, so a test can race a second call against this one while it is still genuinely in flight. */
let nextResponses: Array<{ blocks: Array<Record<string, unknown>>; stop: string; usage?: Record<string, unknown>; delayMs?: number }> = [];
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
      const respond = () => {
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
      };
      if (next.delayMs) setTimeout(respond, next.delayMs); else respond();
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

  it("a cache row with unparseable JSON content is treated as a miss, not a crash", async () => {
    const u = await makeUser();
    await fundWorkspace(u.workspaceId);
    const settings = await getWorkspaceSettings(u.workspaceId);
    const normalized = "corrupt json entry".trim().toLowerCase().replace(/\s+/g, " ");
    const key = cacheKey({ purpose: "web_search", tier: "n/a", system: "", messages: normalized, model: "claude-opus-5-5", classification: "internal" });
    await cachePut(u.workspaceId, key, "web_search", {
      content: "{this is not valid json", model: "claude-opus-5-5", provider: "anthropic",
      promptTokens: 10, completionTokens: 10, costUsd: 0.01,
      classification: cacheLevel(null)!, policyHash: policyFingerprint(settings),
    });
    const row = (await query<{ response: { content: string } }>("SELECT response FROM llm_cache WHERE workspace_id=$1 AND key_hash=$2", [u.workspaceId, key]))[0];
    expect(row.response.content).toBe("{this is not valid json"); // seeded row confirmed corrupt before the call

    const before = captured.length;
    nextResponses = [{ stop: "end_turn", blocks: [{ type: "text", text: "A fresh, valid answer." }] }];
    const result = await webSearch("corrupt json entry", { workspaceId: u.workspaceId, purpose: "web_search" });
    expect(captured.length - before).toBe(1); // the corrupt entry was not served; a real search ran instead
    expect(result.answer).toContain("fresh, valid answer");

    const after = (await query<{ response: { content: string } }>("SELECT response FROM llm_cache WHERE workspace_id=$1 AND key_hash=$2", [u.workspaceId, key]))[0];
    expect(after.response.content).not.toBe("{this is not valid json"); // the bad entry was dropped and replaced
  });

  it("a cache row with valid JSON that is the wrong shape is treated as a miss, not returned as-is", async () => {
    const u = await makeUser();
    await fundWorkspace(u.workspaceId);
    const settings = await getWorkspaceSettings(u.workspaceId);
    const normalized = "wrong shape entry".trim().toLowerCase().replace(/\s+/g, " ");
    const key = cacheKey({ purpose: "web_search", tier: "n/a", system: "", messages: normalized, model: "claude-opus-5-5", classification: "internal" });
    // Valid JSON, but missing the WebSearchResult shape entirely (e.g. a row from a schema that changed).
    await cachePut(u.workspaceId, key, "web_search", {
      content: JSON.stringify({ unrelatedField: "not a WebSearchResult" }), model: "claude-opus-5-5", provider: "anthropic",
      promptTokens: 10, completionTokens: 10, costUsd: 0.01,
      classification: cacheLevel(null)!, policyHash: policyFingerprint(settings),
    });
    const before = captured.length;
    nextResponses = [{ stop: "end_turn", blocks: [{ type: "text", text: "Another fresh answer." }] }];
    const result = await webSearch("wrong shape entry", { workspaceId: u.workspaceId, purpose: "web_search" });
    expect(captured.length - before).toBe(1); // malformed-shape entry was not served; a real search ran
    expect(result.answer).toContain("Another fresh answer");
    expect(result.sources).toEqual([]);
  });

  it("a cache row with a sources array of the wrong element shape is also treated as a miss", async () => {
    const u = await makeUser();
    await fundWorkspace(u.workspaceId);
    const settings = await getWorkspaceSettings(u.workspaceId);
    const normalized = "bad source shape entry".trim().toLowerCase().replace(/\s+/g, " ");
    const key = cacheKey({ purpose: "web_search", tier: "n/a", system: "", messages: normalized, model: "claude-opus-5-5", classification: "internal" });
    // answer/sources are present, but one source element is missing its url — still corrupt by isWebSearchResult's check.
    await cachePut(u.workspaceId, key, "web_search", {
      content: JSON.stringify({ answer: "stale", sources: [{ title: "Missing URL" }] }), model: "claude-opus-5-5", provider: "anthropic",
      promptTokens: 10, completionTokens: 10, costUsd: 0.01,
      classification: cacheLevel(null)!, policyHash: policyFingerprint(settings),
    });
    const before = captured.length;
    nextResponses = [{ stop: "end_turn", blocks: [{ type: "text", text: "Replacement answer." }] }];
    const result = await webSearch("bad source shape entry", { workspaceId: u.workspaceId, purpose: "web_search" });
    expect(captured.length - before).toBe(1);
    expect(result.answer).toContain("Replacement answer");
  });

  it("queries that differ by more than case or whitespace never collide in the cache, even when very similar", async () => {
    const u = await makeUser();
    await fundWorkspace(u.workspaceId);
    const before = captured.length;
    nextResponses = [{ stop: "end_turn", blocks: [{ type: "text", text: "Answer for the hyphenated form." }] }];
    const a = await webSearch("dubai-logistics hub", { workspaceId: u.workspaceId, purpose: "web_search" });
    nextResponses = [{ stop: "end_turn", blocks: [{ type: "text", text: "Answer for the spaced form." }] }];
    const b = await webSearch("dubai logistics hub", { workspaceId: u.workspaceId, purpose: "web_search" });
    // A hyphen is not whitespace, so normalization never folds "dubai-logistics" into "dubai logistics": two
    // distinct provider calls, two distinct answers, no accidental collision from normalization.
    expect(captured.length - before).toBe(2);
    expect(a.answer).not.toBe(b.answer);
  });

  it("simultaneous identical searches share one provider call and one charge, not one per caller", async () => {
    const u = await makeUser();
    await fundWorkspace(u.workspaceId);
    const before = captured.length;
    // Large enough usage that the rate card prices it above zero credits, so a real duplicate charge (not just a
    // duplicate provider call) would be visible on the ledger if the dedup failed to prevent it.
    nextResponses = [{
      stop: "end_turn",
      usage: { input_tokens: 5000, output_tokens: 500, server_tool_use: { web_search_requests: 3 } },
      blocks: [{ type: "text", text: "Shared concurrent answer.", citations: [{ type: "web_search_result_location", url: "https://example.org/x", title: "X", cited_text: "x", encrypted_index: "e" }] }],
    }];
    // Five callers ask the exact same question at the same moment — e.g. several agent steps or meeting
    // participants all triggering the same lookup before any of them has a cached answer to reuse. Without the
    // in-flight join (dedupeInFlightSearch in llm.ts), each would independently pass its own budget/credit check
    // and hit the provider, so this would be 5 provider calls and 5 billing/usage records for one real question.
    const concurrency = 5;
    const results = await Promise.all(Array.from({ length: concurrency }, () => webSearch("concurrent dedup query", { workspaceId: u.workspaceId, purpose: "web_search" })));
    expect(captured.length - before).toBe(1); // only one of the five actually reached the provider
    for (const r of results) expect(r).toEqual(results[0]); // every caller got the same answer
    // recordUsage always writes a usage_records row on success, so this is reliable regardless of pricing: exactly
    // one row for the round, not five.
    const usageRows = await query<{ id: number; price_sar: string }>("SELECT id, price_sar FROM usage_records WHERE workspace_id=$1 AND purpose='web_search'", [u.workspaceId]);
    expect(usageRows.length).toBe(1);
    // chargeForUsage/chargeAttempt only ever write a ledger row when the priced amount rounds to >0 credits, so a
    // genuinely free-tier rate card could legitimately leave this at 0 — but it can never be more than 1, which is
    // the actual duplicate-charge case this dedup prevents. The usage here is sized so the rate card in these tests
    // prices it above zero, so a real duplicate charge would show up as 2+ rows if the dedup were not working.
    const ledgerRows = await query<{ id: number }>(
      "SELECT id FROM credit_ledger_entries WHERE entry_type='consume' AND metadata->>'workspaceId'=$1 AND ref_type='web_search'", [u.workspaceId]);
    expect(ledgerRows.length).toBeLessThanOrEqual(1);
    if (Number(usageRows[0].price_sar) > 0) expect(ledgerRows.length).toBe(1);
    const ledgerRowsAfterFirstRound = ledgerRows.length;
    // A second, later batch after the first has fully settled is a fresh round, served from the now-populated
    // cache (not the in-flight map, which is already empty): still no further provider calls or usage/ledger rows.
    const secondBatch = await Promise.all(Array.from({ length: concurrency }, () => webSearch("concurrent dedup query", { workspaceId: u.workspaceId, purpose: "web_search" })));
    expect(captured.length - before).toBe(1);
    for (const r of secondBatch) expect(r).toEqual(results[0]);
    expect((await query<{ id: number }>("SELECT id FROM usage_records WHERE workspace_id=$1 AND purpose='web_search'", [u.workspaceId])).length).toBe(1);
    expect((await query<{ id: number }>(
      "SELECT id FROM credit_ledger_entries WHERE entry_type='consume' AND metadata->>'workspaceId'=$1 AND ref_type='web_search'", [u.workspaceId])).length).toBe(ledgerRowsAfterFirstRound);
  });

  it("concurrent searches for genuinely different queries are never deduped against each other", async () => {
    const u = await makeUser();
    await fundWorkspace(u.workspaceId);
    const before = captured.length;
    nextResponses = [
      { stop: "end_turn", blocks: [{ type: "text", text: "Answer one." }] },
      { stop: "end_turn", blocks: [{ type: "text", text: "Answer two." }] },
      { stop: "end_turn", blocks: [{ type: "text", text: "Answer three." }] },
    ];
    const [a, b, c] = await Promise.all([
      webSearch("dedup distinct query one", { workspaceId: u.workspaceId, purpose: "web_search" }),
      webSearch("dedup distinct query two", { workspaceId: u.workspaceId, purpose: "web_search" }),
      webSearch("dedup distinct query three", { workspaceId: u.workspaceId, purpose: "web_search" }),
    ]);
    expect(captured.length - before).toBe(3); // the in-flight map is keyed by query, so distinct queries never join
    expect(new Set([a.answer, b.answer, c.answer]).size).toBe(3);
  });

  it("a search cache entry can never be served to a non-search caller: purpose is part of the hashed key", async () => {
    // Seed a well-formed *search* cache entry's key, then confirm its key differs from the key an internal "test"
    // purpose chat() call would use for literally the same normalized text, so a search answer can never be
    // returned in place of a planning/condition decision (or vice versa) purely because the text coincides.
    const normalized = "shared text across purposes";
    const searchKeyForText = cacheKey({ purpose: "web_search", tier: "n/a", system: "", messages: normalized });
    const chatKeyForText = cacheKey({ purpose: "test", tier: "fast", system: "s", messages: [{ role: "user", content: normalized }], classification: null });
    expect(searchKeyForText).not.toBe(chatKeyForText);
  });

  // ───────────────────────── QA#4: web-search cache governance ─────────────────────────

  it("a web-search cache entry past its TTL is a miss: the provider is called again, not the stale answer", async () => {
    const u = await makeUser();
    await fundWorkspace(u.workspaceId);
    nextResponses = [{ stop: "end_turn", blocks: [{ type: "text", text: "Original, soon-to-expire answer." }] }];
    const first = await webSearch("ttl expiry query", { workspaceId: u.workspaceId, purpose: "web_search" });
    expect(first.answer).toContain("Original");
    // CACHEABLE.web_search is a 1-hour TTL (see src/lib/optimizer/cache.ts); force it into the past rather than
    // waiting, the same technique the generic cache-governance suite uses for the "condition" purpose.
    const exp = await queryOne<{ hours: number }>(
      "SELECT round(extract(epoch FROM expires_at - created_at)/3600)::int AS hours FROM llm_cache WHERE workspace_id=$1 AND purpose='web_search'", [u.workspaceId]);
    expect(exp!.hours).toBe(1);
    await query("UPDATE llm_cache SET expires_at = now() - interval '1 second' WHERE workspace_id=$1 AND purpose='web_search'", [u.workspaceId]);
    const before = captured.length;
    nextResponses = [{ stop: "end_turn", blocks: [{ type: "text", text: "Fresh answer after expiry." }] }];
    const second = await webSearch("ttl expiry query", { workspaceId: u.workspaceId, purpose: "web_search" });
    expect(captured.length - before).toBe(1); // the expired entry was not served; a real search ran
    expect(second.answer).toContain("Fresh answer after expiry");
  });

  it("a workspace AI policy change invalidates its web-search cache, the same as every other cached answer", async () => {
    const u = await makeUser();
    await fundWorkspace(u.workspaceId);
    nextResponses = [{ stop: "end_turn", blocks: [{ type: "text", text: "Answer under the old policy." }] }];
    const first = await webSearch("policy change query", { workspaceId: u.workspaceId, purpose: "web_search" });
    expect(first.answer).toContain("old policy");
    expect(await queryOne("SELECT 1 FROM llm_cache WHERE workspace_id=$1 AND purpose='web_search'", [u.workspaceId])).not.toBeNull();
    // An admin tightens (or loosens) what Anthropic may receive. Anthropic stays approved — a cache *lookup* must
    // still be attempted — but policyFingerprint() changes, so the stored entry can no longer be trusted. Replace
    // the whole `ai` object (not a deep jsonb_set path) since workspaces.settings starts as '{}' for a fresh
    // workspace and jsonb_set does not create missing intermediate objects along a multi-level path.
    const before1 = await getWorkspaceSettings(u.workspaceId);
    await query("UPDATE workspaces SET settings = jsonb_set(COALESCE(settings,'{}'::jsonb), '{ai}', $2::jsonb) WHERE id=$1",
      [u.workspaceId, JSON.stringify({ ...before1.ai, classificationCeiling: { ...before1.ai.classificationCeiling, anthropic: "restricted" } })]);
    const before = captured.length;
    nextResponses = [{ stop: "end_turn", blocks: [{ type: "text", text: "Answer under the new policy." }] }];
    const second = await webSearch("policy change query", { workspaceId: u.workspaceId, purpose: "web_search" });
    expect(captured.length - before).toBe(1); // the stale-policy entry was not served; a real search ran
    expect(second.answer).toContain("new policy");
    const rows = await query<{ policy_hash: string }>("SELECT policy_hash FROM llm_cache WHERE workspace_id=$1 AND purpose='web_search'", [u.workspaceId]);
    expect(rows).toHaveLength(1); // the stale entry was replaced by one written under the new policy, not duplicated
  });

  it("emergency stop blocks web search outright — a cache hit does not bypass it, and nothing is charged", async () => {
    const u = await makeUser();
    await fundWorkspace(u.workspaceId);
    const accountId = await ensureBillingAccount((await billingScopeOf(u.workspaceId)).customer);
    nextResponses = [{ stop: "end_turn", blocks: [{ type: "text", text: "Answer before emergency stop." }] }];
    await webSearch("emergency stop query", { workspaceId: u.workspaceId, purpose: "web_search" });
    expect(await queryOne("SELECT 1 FROM llm_cache WHERE workspace_id=$1 AND purpose='web_search'", [u.workspaceId])).not.toBeNull();
    const balanceBeforeStop = (await balancesOf(accountId)).total;

    await query("UPDATE workspaces SET settings = jsonb_set(COALESCE(settings,'{}'::jsonb), '{emergencyStop}', 'true'::jsonb) WHERE id=$1", [u.workspaceId]);
    const before = captured.length;
    // The same query that is a valid, unexpired, same-policy cache hit is still refused: emergency stop is checked
    // before the cache lookup is even reached (see webSearch in llm.ts), exactly like chat()/callModel().
    await expect(webSearch("emergency stop query", { workspaceId: u.workspaceId, purpose: "web_search" })).rejects.toMatchObject({ code: "emergency_stop", status: 423 });
    // A genuinely new query is refused the same way, not just the one that happened to be cached.
    await expect(webSearch("a brand new query never searched before", { workspaceId: u.workspaceId, purpose: "web_search" })).rejects.toMatchObject({ code: "emergency_stop" });
    expect(captured.length - before).toBe(0); // neither attempt reached the provider
    expect((await balancesOf(accountId)).total).toBe(balanceBeforeStop); // neither attempt was charged
  });

  it("a cache hit never writes a second usage or ledger row: duplicate-charge prevention also holds without concurrency", async () => {
    const u = await makeUser();
    await fundWorkspace(u.workspaceId);
    nextResponses = [{
      stop: "end_turn",
      usage: { input_tokens: 5000, output_tokens: 500, server_tool_use: { web_search_requests: 3 } },
      blocks: [{ type: "text", text: "Answer that gets reused from cache." }],
    }];
    await webSearch("sequential duplicate-charge query", { workspaceId: u.workspaceId, purpose: "web_search" });
    const usageAfterFirst = await query<{ id: number }>("SELECT id FROM usage_records WHERE workspace_id=$1 AND purpose='web_search'", [u.workspaceId]);
    const ledgerAfterFirst = await query<{ id: number }>(
      "SELECT id FROM credit_ledger_entries WHERE entry_type='consume' AND metadata->>'workspaceId'=$1 AND ref_type='web_search'", [u.workspaceId]);
    expect(usageAfterFirst.length).toBe(1);
    expect(ledgerAfterFirst.length).toBeLessThanOrEqual(1);

    const before = captured.length;
    // Three later, plain sequential repeats (no concurrency involved at all) of the exact same question.
    for (let i = 0; i < 3; i++) await webSearch("sequential duplicate-charge query", { workspaceId: u.workspaceId, purpose: "web_search" });
    expect(captured.length - before).toBe(0); // every repeat was served from cache
    // Neither table grew: a cache hit is never itself billed, so it can never add a second consume entry — checked
    // directly on the ledger, not inferred from the HTTP call count or the wallet's rounded total.
    expect((await query<{ id: number }>("SELECT id FROM usage_records WHERE workspace_id=$1 AND purpose='web_search'", [u.workspaceId])).length).toBe(1);
    expect((await query<{ id: number }>(
      "SELECT id FROM credit_ledger_entries WHERE entry_type='consume' AND metadata->>'workspaceId'=$1 AND ref_type='web_search'", [u.workspaceId])).length).toBe(ledgerAfterFirst.length);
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

  // ───────────────────────── PR#42: classification enforcement + model identity in cache/dedup keys ─────────────────────────

  it("web search sent to Anthropic is gated by the workspace's Anthropic classification ceiling, same as chat()", async () => {
    const u = await makeUser();
    await fundWorkspace(u.workspaceId);
    // jsonb_set can't create a nested path through a missing intermediate key (a fresh workspace has no `ai` key
    // at all), so this replaces the whole `ai` object, like the equivalent helper in multi-provider.test.ts.
    await query("UPDATE workspaces SET settings = jsonb_set(COALESCE(settings,'{}'::jsonb), '{ai}', $2::jsonb) WHERE id=$1",
      [u.workspaceId, JSON.stringify({ approvedProviders: ["anthropic"], classificationCeiling: { anthropic: "internal", openai: "internal", google: "internal" } })]);
    const before = captured.length;
    await expect(webSearch("confidential rollup", { workspaceId: u.workspaceId, purpose: "web_search", classification: "confidential" }))
      .rejects.toMatchObject({ status: 403, code: "no_approved_provider" });
    expect(captured.length).toBe(before); // blocked before any provider call
    // Data at or below the ceiling still goes through.
    nextResponses = [{ stop: "end_turn", blocks: [{ type: "text", text: "Internal answer." }] }];
    const r = await webSearch("internal rollup", { workspaceId: u.workspaceId, purpose: "web_search", classification: "internal" });
    expect(r.answer).toContain("Internal answer");
    expect(captured.length - before).toBe(1);
  });

  it("a web-search cache entry is never served across classification levels, even for the identical query text", async () => {
    const u = await makeUser();
    await fundWorkspace(u.workspaceId);
    const before = captured.length;
    nextResponses = [{ stop: "end_turn", blocks: [{ type: "text", text: "Internal-level answer." }] }];
    const internalResult = await webSearch("same query, different levels", { workspaceId: u.workspaceId, purpose: "web_search", classification: "internal" });
    nextResponses = [{ stop: "end_turn", blocks: [{ type: "text", text: "Public-level answer." }] }];
    const publicResult = await webSearch("same query, different levels", { workspaceId: u.workspaceId, purpose: "web_search", classification: "public" });
    expect(captured.length - before).toBe(2); // the second call was not served from the first's cache entry
    expect(publicResult.answer).not.toBe(internalResult.answer);
  });

  it("a model change between calls (e.g. ANTHROPIC_SEARCH_MODEL updated) is never joined to the other model's cached or in-flight answer", async () => {
    const u = await makeUser();
    await fundWorkspace(u.workspaceId);
    const before = captured.length;
    nextResponses = [{ stop: "end_turn", blocks: [{ type: "text", text: "Answer under the first model." }] }];
    const first = await webSearch("model identity query", { workspaceId: u.workspaceId, purpose: "web_search" });
    expect(captured.length - before).toBe(1);

    process.env.ANTHROPIC_SEARCH_MODEL = "claude-some-other-search-model";
    try {
      nextResponses = [{ stop: "end_turn", blocks: [{ type: "text", text: "Answer under the second model." }] }];
      const second = await webSearch("model identity query", { workspaceId: u.workspaceId, purpose: "web_search" });
      // A resolved-model change is a cache miss, not a hit on the first model's stale entry.
      expect(captured.length - before).toBe(2);
      expect(second.answer).not.toBe(first.answer);
    } finally {
      delete process.env.ANTHROPIC_SEARCH_MODEL;
    }
  });

  // ───────────────────────── Final remediation: policy-fingerprint dedup identity, classification rejection, mid-flight policy change ─────────────────────────

  it("an unrecognized classification label is rejected outright, not silently downgraded to a lower level", async () => {
    const u = await makeUser();
    await fundWorkspace(u.workspaceId);
    const before = captured.length;
    // A typo'd or otherwise unrecognized label must never be treated as governable data by quietly substituting a
    // default — see cacheLevel's own fallback, which exists only to decide cacheability, not enforcement.
    await expect(webSearch("garbled classification query", { workspaceId: u.workspaceId, purpose: "web_search", classification: "ultra-secret-typo" }))
      .rejects.toMatchObject({ status: 400, code: "invalid_classification" });
    expect(captured.length).toBe(before); // never reached the provider
    // null/undefined/empty are a genuine absence of a label, not a garbled one, and still default to "internal".
    nextResponses = [{ stop: "end_turn", blocks: [{ type: "text", text: "Defaulted to internal." }] }];
    const r = await webSearch("unlabeled classification query", { workspaceId: u.workspaceId, purpose: "web_search" });
    expect(r.answer).toContain("Defaulted to internal");
  });

  it("an in-flight search is never joined by a caller under a different workspace AI policy, even for the identical query/model/classification", async () => {
    const u = await makeUser();
    await fundWorkspace(u.workspaceId);
    await query("UPDATE workspaces SET settings = jsonb_set(COALESCE(settings,'{}'::jsonb), '{ai}', $2::jsonb) WHERE id=$1",
      [u.workspaceId, JSON.stringify({ approvedProviders: ["anthropic"], classificationCeiling: { anthropic: "confidential", openai: "internal", google: "internal" }, routing: "balanced" })]);
    const before = captured.length;
    // The first call's response is held open by the fake server so it is still a genuinely unresolved promise in
    // dedupeInFlightSearch's map when the second call's own policy check runs below.
    nextResponses = [{ stop: "end_turn", delayMs: 250, blocks: [{ type: "text", text: "Answer under the first policy." }] }];
    const pFirst = webSearch("policy identity dedup query", { workspaceId: u.workspaceId, purpose: "web_search" });
    await new Promise((r) => setTimeout(r, 40));
    // Only `routing` changes (not approvedProviders/classificationCeiling, so the per-caller governance checks and
    // the resolved model/classification stay identical for both calls) — enough on its own to change
    // policyFingerprint(settings), since it hashes the whole `ai` object. (routing is one of "quality"|"balanced"|
    // "cost" — see WorkspaceSettingsSchema.shape.ai; an invalid value here would silently reset the whole `ai`
    // field to defaults, masking the very policy change this test depends on.)
    await query("UPDATE workspaces SET settings = jsonb_set(COALESCE(settings,'{}'::jsonb), '{ai}', $2::jsonb) WHERE id=$1",
      [u.workspaceId, JSON.stringify({ approvedProviders: ["anthropic"], classificationCeiling: { anthropic: "confidential", openai: "internal", google: "internal" }, routing: "quality" })]);
    nextResponses.push({ stop: "end_turn", blocks: [{ type: "text", text: "Answer under the second policy." }] });
    const second = await webSearch("policy identity dedup query", { workspaceId: u.workspaceId, purpose: "web_search" });
    const first = await pFirst;
    // Same query, same resolved model, same classification — yet two genuinely separate provider calls, because the
    // policy fingerprint differs between them. Before the fix, the second call would have joined the first's
    // still-running in-flight promise (same searchKey) despite answering to a different policy snapshot.
    expect(captured.length - before).toBe(2);
    expect(first.answer).not.toBe(second.answer);
  });

  it("a policy change while a search is still in flight never changes that search's own resolved model or classification", async () => {
    const u = await makeUser();
    await fundWorkspace(u.workspaceId);
    await query("UPDATE workspaces SET settings = jsonb_set(COALESCE(settings,'{}'::jsonb), '{ai}', $2::jsonb) WHERE id=$1",
      [u.workspaceId, JSON.stringify({ approvedProviders: ["anthropic"], classificationCeiling: { anthropic: "confidential", openai: "internal", google: "internal" } })]);
    const before = captured.length;
    nextResponses = [{ stop: "end_turn", delayMs: 250, blocks: [{ type: "text", text: "Answer resolved under the original policy." }] }];
    const pending = webSearch("mid-flight policy change query", { workspaceId: u.workspaceId, purpose: "web_search", classification: "confidential" });
    await new Promise((r) => setTimeout(r, 40));
    // Tighten the ceiling (confidential no longer allowed) and change the search model, both while the call above is
    // still running — neither must retroactively affect it: model and classification were resolved once, before the
    // provider call, and passed by value into runWebSearch, never re-read from live settings mid-flight.
    await query("UPDATE workspaces SET settings = jsonb_set(COALESCE(settings,'{}'::jsonb), '{ai}', $2::jsonb) WHERE id=$1",
      [u.workspaceId, JSON.stringify({ approvedProviders: ["anthropic"], classificationCeiling: { anthropic: "internal", openai: "internal", google: "internal" } })]);
    process.env.ANTHROPIC_SEARCH_MODEL = "claude-some-other-search-model";
    try {
      const result = await pending;
      expect(result.answer).toContain("original policy"); // the already-running call completed, unaffected
      expect(captured.length - before).toBe(1);
      const row = await queryOne<{ classification: string; model: string; policy_hash: string }>(
        "SELECT classification, model, policy_hash FROM llm_cache WHERE workspace_id=$1 AND purpose='web_search'", [u.workspaceId]);
      // The cache entry it wrote reflects what was resolved at its own start, not the change made while in flight.
      expect(row!.classification).toBe("confidential");
      expect(row!.model).not.toBe("claude-some-other-search-model");
      // A brand-new call made after the change is governed by the new policy going forward: confidential data is
      // now rejected (enforcement is prospective, not retroactive on a call already running)...
      await expect(webSearch("mid-flight policy change query 2", { workspaceId: u.workspaceId, purpose: "web_search", classification: "confidential" }))
        .rejects.toMatchObject({ status: 403, code: "no_approved_provider" });
      // ...and an allowed classification now resolves under the new model.
      nextResponses = [{ stop: "end_turn", blocks: [{ type: "text", text: "Answer under the new policy and model." }] }];
      const afterChange = await webSearch("mid-flight policy change query 3", { workspaceId: u.workspaceId, purpose: "web_search", classification: "internal" });
      expect(afterChange.answer).toContain("new policy and model");
    } finally {
      delete process.env.ANTHROPIC_SEARCH_MODEL;
    }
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
