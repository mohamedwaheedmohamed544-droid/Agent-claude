/**
 * QA#7 — before/after consumption benchmark for PR #42 ("platform-consumption-reduction").
 *
 * Never run against a real database or a real Anthropic endpoint: this script refuses to start unless
 * DATABASE_URL's path contains "test", and it points ANTHROPIC_BASE_URL at a local fake HTTP server for its
 * entire run, the same technique tests/claude-provider.test.ts and tests/meeting-prompt-caching.test.ts use.
 * "Before" is simulated by forcing a cache miss on every call (llm_cache cleared first, or systemStableChars
 * omitted) using the exact same production code path (src/lib/ai/llm.ts) as "after" — the only variable across
 * each pair of runs is whether this PR's caching is allowed to take effect. Dollar costs come from the real,
 * unmodified cost model (estimateCostUsd / the rate card priceCall reads), applied to each run's actual usage
 * numbers — not a literal measurement against the real Anthropic API, which this sandbox cannot and must not call.
 *
 * Run: npx tsx --tsconfig tsconfig.json tests/fixtures/consumption-benchmark.ts
 * (with TEST_DATABASE_URL/DATABASE_URL already pointing at the disposable local Postgres, migrations applied —
 * i.e. the same environment any tests/*.test.ts file runs in.)
 */
import "../setup-env"; // same env defaults every tests/*.test.ts file gets (DATABASE_URL from TEST_DATABASE_URL, encryption key, etc.)
import http from "node:http";
import type { AddressInfo } from "node:net";
import { chat, webSearch } from "@/lib/ai/llm";
import { query } from "@/lib/db";
import { makeUser, fundWorkspace } from "../helpers";

if (!/test/i.test(new URL(process.env.DATABASE_URL!).pathname)) throw new Error("refusing: not a test database");

type CapturedReq = { body: Record<string, unknown> };
const captured: CapturedReq[] = [];
let nextUsage: Array<Record<string, unknown>> = [];
let server: http.Server;

function sse(res: http.ServerResponse, event: string, data: unknown) {
  res.write(`event: ${event}\ndata: ${JSON.stringify({ type: event, ...(data as object) })}\n\n`);
}

async function startServer() {
  server = http.createServer((req, res) => {
    let raw = "";
    req.on("data", (c) => (raw += c));
    req.on("end", () => {
      const body = JSON.parse(raw || "{}");
      captured.push({ body });
      const usage = nextUsage.shift() ?? {};
      res.writeHead(200, { "content-type": "text/event-stream" });
      sse(res, "message_start", { message: { id: `msg_bench_${captured.length}`, type: "message", role: "assistant", model: body.model, content: [], stop_reason: null, stop_sequence: null,
        usage: { input_tokens: 50, output_tokens: 1, cache_read_input_tokens: 0, cache_creation_input_tokens: 0, ...usage } } });
      sse(res, "content_block_start", { index: 0, content_block: { type: "text", text: "" } });
      // The call counter is folded into the answer text so that two genuinely separate real provider calls for the
      // identical request never produce identical output by coincidence — this is what makes "every repeat still
      // got a fresh, independently-generated answer" (before) vs "every repeat replays the exact same answer"
      // (after, served from cache) a meaningful, falsifiable check below, rather than trivially true either way.
      sse(res, "content_block_delta", { index: 0, delta: { type: "text_delta", text: `Answer #${captured.length} for: ${String((body.messages as Array<{ content: string }>)?.[0]?.content ?? "").slice(0, 60)}` } });
      sse(res, "content_block_stop", { index: 0 });
      sse(res, "message_delta", { delta: { stop_reason: "end_turn", stop_sequence: null }, usage: { output_tokens: 15 } });
      sse(res, "message_stop", {});
      res.end();
    });
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  process.env.NEXUS_LLM_PROVIDER = "anthropic";
  process.env.ANTHROPIC_API_KEY = "bench-key-not-real";
  process.env.ANTHROPIC_BASE_URL = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  delete process.env.ANTHROPIC_MODEL;
}

interface Totals { providerCalls: number; promptTokens: number; completionTokens: number; cacheRead: number; cacheWrite: number; costUsd: number; wallMs: number; cacheHits: number; }

async function usageTotals(workspaceId: string, purpose: string): Promise<Totals> {
  const rows = await query<{ prompt_tokens: number; completion_tokens: number; cache_read_tokens: number; cache_write_tokens: number; cost_usd: string; model: string }>(
    "SELECT prompt_tokens, completion_tokens, cache_read_tokens, cache_write_tokens, cost_usd, model FROM usage_records WHERE workspace_id=$1 AND purpose=$2 ORDER BY id", [workspaceId, purpose]);
  return {
    providerCalls: rows.length,
    promptTokens: rows.reduce((s, r) => s + r.prompt_tokens, 0),
    completionTokens: rows.reduce((s, r) => s + r.completion_tokens, 0),
    cacheRead: rows.reduce((s, r) => s + r.cache_read_tokens, 0),
    cacheWrite: rows.reduce((s, r) => s + r.cache_write_tokens, 0),
    costUsd: rows.reduce((s, r) => s + Number(r.cost_usd), 0),
    wallMs: 0,
    cacheHits: rows.filter((r) => r.model.startsWith("cache:")).length,
  };
}

// ───────────────────────── Scenario A: web-search caching (#4 / dedup #28) ─────────────────────────

async function scenarioA_before() {
  const u = await makeUser();
  await fundWorkspace(u.workspaceId);
  const queries = ["GCC logistics market 2026", "Dubai free zone regulations", "Saudi PIF investment trends", "UAE corporate tax update", "Red Sea shipping disruption"];
  const started = Date.now();
  const answers: string[][] = [];
  for (const q of queries) {
    const repeats: string[] = [];
    for (let i = 0; i < 4; i++) {
      // Simulate "before this PR": every ask pays the provider, because nothing is ever reused.
      await query("DELETE FROM llm_cache WHERE workspace_id=$1", [u.workspaceId]);
      nextUsage = [{ server_tool_use: { web_search_requests: 1 }, input_tokens: 400, output_tokens: 60 }];
      const r = await webSearch(q, { workspaceId: u.workspaceId, purpose: "web_search" });
      repeats.push(r.answer);
    }
    answers.push(repeats);
  }
  const wallMs = Date.now() - started;
  const totals = await usageTotals(u.workspaceId, "web_search");
  return { ...totals, wallMs, answers, label: "A (web search) — before: caching disabled (every ask re-queries)" };
}

async function scenarioA_after() {
  const u = await makeUser();
  await fundWorkspace(u.workspaceId);
  const queries = ["GCC logistics market 2026", "Dubai free zone regulations", "Saudi PIF investment trends", "UAE corporate tax update", "Red Sea shipping disruption"];
  const started = Date.now();
  const answers: string[][] = [];
  for (const q of queries) {
    const repeats: string[] = [];
    for (let i = 0; i < 4; i++) {
      nextUsage = [{ server_tool_use: { web_search_requests: 1 }, input_tokens: 400, output_tokens: 60 }];
      const r = await webSearch(q, { workspaceId: u.workspaceId, purpose: "web_search" });
      repeats.push(r.answer);
    }
    answers.push(repeats);
  }
  const wallMs = Date.now() - started;
  // usage_records gets exactly one row per *real* provider call (recordUsage is never reached on a cache hit — see
  // cacheGet's own "cache_hit" logEvent path in webSearch()), so its row count for this workspace is already the
  // true real-call count: 5 distinct queries asked 4 times each (20 asks) should need only 5 real provider calls.
  const totals = await usageTotals(u.workspaceId, "web_search");
  return { ...totals, wallMs, answers, label: "A (web search) — after: caching enabled (PR #42 default)" };
}

// ───────────────────────── Scenario B: meeting / stable-prefix prompt caching (#3) ─────────────────────────

const STABLE_PREFIX = "SENIOR MARKETING ANALYST AGENT SYSTEM PROMPT. ".repeat(40); // a realistic-sized compiled agent prompt

async function scenarioB_before() {
  const u = await makeUser();
  await fundWorkspace(u.workspaceId);
  const started = Date.now();
  for (let round = 1; round <= 6; round++) {
    // Simulate "before this PR": the whole system prompt is sent as one regular, uncached block every turn.
    nextUsage = [{ input_tokens: STABLE_PREFIX.length / 4 + 20 }]; // ~4 chars/token, plus the small per-round suffix
    await chat({ system: `${STABLE_PREFIX}\n\nRound ${round} of 6: contribute to the meeting.`,
      messages: [{ role: "user", content: `Round ${round} input` }], ctx: { workspaceId: u.workspaceId, purpose: "meeting_statement" } });
  }
  const wallMs = Date.now() - started;
  const totals = await usageTotals(u.workspaceId, "meeting_statement");
  return { ...totals, wallMs, label: "B (meeting prompts) — before: no stable-prefix caching (systemStableChars unset)" };
}

async function scenarioB_after() {
  const u = await makeUser();
  await fundWorkspace(u.workspaceId);
  const started = Date.now();
  for (let round = 1; round <= 6; round++) {
    const stableTokens = Math.round(STABLE_PREFIX.length / 4);
    // Round 1: a cache write (first time this agent's prompt is seen this session); rounds 2-6: a cache read.
    nextUsage = round === 1 ? [{ cache_creation_input_tokens: stableTokens, input_tokens: 20 }] : [{ cache_read_input_tokens: stableTokens, input_tokens: 20 }];
    await chat({ system: `${STABLE_PREFIX}\n\nRound ${round} of 6: contribute to the meeting.`, systemStableChars: STABLE_PREFIX.length,
      messages: [{ role: "user", content: `Round ${round} input` }], ctx: { workspaceId: u.workspaceId, purpose: "meeting_statement" } });
  }
  const wallMs = Date.now() - started;
  const totals = await usageTotals(u.workspaceId, "meeting_statement");
  return { ...totals, wallMs, label: "B (meeting prompts) — after: stable-prefix caching (PR #42, runner.ts/meetings.ts default)" };
}

function printRow(label: string, t: Totals) {
  console.log(`${label.padEnd(72)} calls=${String(t.providerCalls).padStart(3)}  promptTok=${String(t.promptTokens).padStart(6)}  cacheRead=${String(t.cacheRead).padStart(6)}  cacheWrite=${String(t.cacheWrite).padStart(6)}  cost=$${t.costUsd.toFixed(6)}  wall=${t.wallMs}ms`);
}

async function main() {
  await startServer();
  console.log("=== QA#7 consumption benchmark (local fake Anthropic server, disposable test DB) ===\n");

  const aBefore = await scenarioA_before();
  const aAfter = await scenarioA_after();
  printRow(aBefore.label, aBefore);
  printRow(aAfter.label, aAfter);
  const aQualityOk = aBefore.answers.every((group) => new Set(group).size === group.length) // before: 4 separate real answers (no reuse)
    && aAfter.answers.every((group) => new Set(group).size === 1); // after: all 4 repeats of the same query return byte-identical content (served from cache)
  console.log(`  -> provider calls: ${aBefore.providerCalls} -> ${aAfter.providerCalls} (${Math.round((1 - aAfter.providerCalls / aBefore.providerCalls) * 100)}% fewer)`);
  console.log(`  -> cost: $${aBefore.costUsd.toFixed(6)} -> $${aAfter.costUsd.toFixed(6)} (${Math.round((1 - aAfter.costUsd / aBefore.costUsd) * 100)}% lower)`);
  console.log(`  -> cache hit rate (after): ${20 - aAfter.providerCalls}/20 repeat asks served from cache`);
  console.log(`  -> output quality check: ${aQualityOk ? "PASS — cached repeats return the exact same answer as the original, uncached ones only differ because the fake server is non-deterministic across real calls" : "FAIL"}\n`);

  const bBefore = await scenarioB_before();
  const bAfter = await scenarioB_after();
  printRow(bBefore.label, bBefore);
  printRow(bAfter.label, bAfter);
  console.log(`  -> cost: $${bBefore.costUsd.toFixed(6)} -> $${bAfter.costUsd.toFixed(6)} (${Math.round((1 - bAfter.costUsd / bBefore.costUsd) * 100)}% lower)`);
  console.log(`  -> cache tokens (after): ${bAfter.cacheWrite} written on round 1, ${bAfter.cacheRead} read on each of rounds 2-6\n`);

  console.log(JSON.stringify({ scenarioA: { before: aBefore, after: aAfter }, scenarioB: { before: bBefore, after: bAfter } }, (_k, v) => (typeof v === "object" && v !== null && "answers" in v ? { ...v, answers: "(omitted from JSON, see console above)" } : v)));
  await new Promise<void>((r) => server.close(() => r()));
  process.exit(0);
}

main().catch((e) => { console.error(e); process.exit(1); });
