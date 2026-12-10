/**
 * Prompt caching for meetings (platform-consumption-reduction #3): a working meeting makes several participant
 * calls per round and a final chair call, all against a local fake of the real Anthropic Messages API (not the
 * mock LLM), so the actual request shape sent to Anthropic can be verified. Each participant's system prompt is
 * identical across every round of the meeting (and every other call that agent makes), and the chair's SAFETY_POLICY
 * prefix is identical on every chair call platform-wide — both must be sent as a separate, cached ("ephemeral")
 * leading block, with only the per-call suffix left uncached, exactly as runner.ts does for ordinary agent steps.
 */
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import http from "node:http";
import type { AddressInfo } from "node:net";
import { ensureSystemAgents, getAgent } from "@/lib/agents/store";
import { SAFETY_POLICY } from "@/lib/agents/definitions";
import { syncToolRegistry } from "@/lib/tools/registry";
import { handleChatMessage } from "@/lib/orchestrator/chat";
import { runTask } from "@/lib/orchestrator/engine";
import { query } from "@/lib/db";
import { fundWorkspace, makeUser } from "./helpers";

type Captured = { body: { system?: Array<{ type: string; text: string; cache_control?: { type: string } }>; output_config?: { format?: { type?: string } };
  messages?: Array<{ role: string; content: string }> } };
const captured: Captured[] = [];
let server: http.Server;
const saved: Record<string, string | undefined> = {};
// Queue of per-call usage overrides (shifted in request order); defaults to no cache activity when empty, matching
// the original fixture. Lets a test simulate a real cache miss (creation) on an agent's first call and a cache hit
// (read) on its later ones, to verify those numbers actually reach usage_records rather than being dropped.
let nextUsage: Array<{ cache_read_input_tokens?: number; cache_creation_input_tokens?: number; input_tokens?: number }> = [];

function sse(res: http.ServerResponse, event: string, data: unknown) {
  res.write(`event: ${event}\ndata: ${JSON.stringify({ type: event, ...(data as object) })}\n\n`);
}

beforeAll(async () => {
  await ensureSystemAgents(true);
  await syncToolRegistry(true);
  server = http.createServer((req, res) => {
    let raw = "";
    req.on("data", (c) => (raw += c));
    req.on("end", () => {
      const body = JSON.parse(raw || "{}");
      captured.push({ body });
      const usage = nextUsage.shift() ?? {};
      res.writeHead(200, { "content-type": "text/event-stream" });
      // A unique id per call: recordUsage's INSERT dedupes on (workspace_id, provider, provider_request_id), so a
      // fixed "msg_test" id (the original fixture) silently drops every usage_records row after the first one for
      // the same workspace — real Anthropic responses never repeat an id, so this matches reality, not just makes
      // the test pass.
      sse(res, "message_start", { message: { id: `msg_test_${captured.length}`, type: "message", role: "assistant", model: body.model, content: [], stop_reason: null, stop_sequence: null, usage: { input_tokens: 100, output_tokens: 1, cache_read_input_tokens: 0, cache_creation_input_tokens: 0, ...usage } } });
      const text = body.output_config?.format?.type === "json_schema"
        ? JSON.stringify({ summary: "Agreed priorities.", decisions: ["Ship the campaign"], action_items: [] })
        : "A concrete, evidence-based contribution.";
      sse(res, "content_block_start", { index: 0, content_block: { type: "text", text: "" } });
      sse(res, "content_block_delta", { index: 0, delta: { type: "text_delta", text } });
      sse(res, "content_block_stop", { index: 0 });
      sse(res, "message_delta", { delta: { stop_reason: "end_turn", stop_sequence: null }, usage: { output_tokens: 10 } });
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

describe("Prompt caching in meetings (real Anthropic request shape)", () => {
  it("caches each participant's own system prompt as a stable, ephemeral prefix on every round", async () => {
    const u = await makeUser();
    await fundWorkspace(u.workspaceId);
    const marketing = await getAgent(u.workspaceId, "marketing");
    const r = await handleChatMessage({
      workspaceId: u.workspaceId, userId: u.userId, locale: "en",
      text: "Agree the Q3 marketing priorities and who owns each", meetingParticipants: ["marketing", "analytics"],
    });
    const outcome = await runTask(r.taskId!);
    expect(outcome).toBe("completed");

    const statementCalls = captured.filter((c) => {
      const blocks = c.body.system;
      return Array.isArray(blocks) && blocks[0]?.text === marketing!.systemPrompt;
    });
    expect(statementCalls.length).toBeGreaterThan(0); // marketing spoke at least once
    for (const call of statementCalls) {
      const blocks = call.body.system!;
      expect(blocks[0]).toMatchObject({ type: "text", text: marketing!.systemPrompt, cache_control: { type: "ephemeral" } });
      expect(blocks[1].cache_control).toBeUndefined(); // only the stable prefix is cached, not the per-round suffix
      expect(blocks[1].text.startsWith("\n\n")).toBe(true);
    }
  });

  it("caches SAFETY_POLICY as the chair's stable prefix on the meeting-summary call", async () => {
    const u = await makeUser();
    await fundWorkspace(u.workspaceId);
    const r = await handleChatMessage({
      workspaceId: u.workspaceId, userId: u.userId, locale: "en",
      text: "Agree the Q3 marketing priorities and who owns each", meetingParticipants: ["marketing", "analytics"],
    });
    await runTask(r.taskId!);

    const chairCall = captured.find((c) => c.body.system?.[0]?.text === SAFETY_POLICY);
    expect(chairCall).toBeTruthy();
    const blocks = chairCall!.body.system!;
    expect(blocks[0]).toMatchObject({ type: "text", text: SAFETY_POLICY, cache_control: { type: "ephemeral" } });
    expect(blocks[1].cache_control).toBeUndefined();
  });

  it("the uncached system suffix reflects this meeting's own participants, not a frozen shared value", async () => {
    captured.length = 0; // isolate this test's own calls from the earlier tests' accumulated captures
    const u = await makeUser();
    await fundWorkspace(u.workspaceId);
    const marketing = await getAgent(u.workspaceId, "marketing");
    // Two different meetings for the same agent, with different co-participants: the per-meeting suffix (block 1 —
    // "who else is in the room") must vary with that, even though the agent's own stable prefix (block 0) never does.
    const r1 = await handleChatMessage({
      workspaceId: u.workspaceId, userId: u.userId, locale: "en",
      text: "Agree the Q3 marketing priorities and who owns each", meetingParticipants: ["marketing", "analytics"],
    });
    await runTask(r1.taskId!);
    const firstMeetingCalls = captured.filter((c) => c.body.system?.[0]?.text === marketing!.systemPrompt);
    expect(firstMeetingCalls.length).toBe(2); // one per meeting round (MEETING_ROUNDS = 2)
    for (const call of firstMeetingCalls) expect(call.body.system![1].cache_control).toBeUndefined();
    // Within one meeting, the suffix is the same on every round (the participant list doesn't change round to
    // round) — it is the per-*meeting* dynamic part, not per-round; round-specific content lives in the user
    // message instead (see the next test), which this split never touches.
    expect(firstMeetingCalls[0].body.system![1].text).toBe(firstMeetingCalls[1].body.system![1].text);
    const firstMeetingSuffix = firstMeetingCalls[0].body.system![1].text;

    captured.length = 0;
    const r2 = await handleChatMessage({
      workspaceId: u.workspaceId, userId: u.userId, locale: "en",
      text: "Agree the Q4 budget allocation", meetingParticipants: ["marketing", "operations"],
    });
    await runTask(r2.taskId!);
    const secondMeetingCalls = captured.filter((c) => c.body.system?.[0]?.text === marketing!.systemPrompt);
    expect(secondMeetingCalls.length).toBeGreaterThan(0);
    const secondMeetingSuffix = secondMeetingCalls[0].body.system![1].text;
    // Same agent, same cached stable prefix, but a different co-participant (operations instead of analytics): the
    // uncached suffix must reflect that, proving it is live per-meeting data and not something the caching split
    // could ever cause to go stale across meetings.
    expect(secondMeetingSuffix).not.toBe(firstMeetingSuffix);
  });

  it("the dynamic per-round content in the user message (round number, growing transcript) is never dropped by prompt caching", async () => {
    captured.length = 0;
    const u = await makeUser();
    await fundWorkspace(u.workspaceId);
    const marketing = await getAgent(u.workspaceId, "marketing");
    const r = await handleChatMessage({
      workspaceId: u.workspaceId, userId: u.userId, locale: "en",
      text: "Agree the Q3 marketing priorities and who owns each", meetingParticipants: ["marketing", "analytics"],
    });
    await runTask(r.taskId!);

    const marketingCalls = captured.filter((c) => c.body.system?.[0]?.text === marketing!.systemPrompt);
    expect(marketingCalls.length).toBe(2); // one per meeting round (MEETING_ROUNDS = 2)
    const userMessages = marketingCalls.map((c) => c.body.messages![0].content);
    // The round-specific instruction and the growing transcript live in the *user* message, which this caching
    // scheme never splits or caches at all — only the system prompt is split into a stable/dynamic pair.
    expect(userMessages[0]).toContain("Round 1 of 2");
    expect(userMessages[1]).toContain("Round 2 of 2");
    // Round 2's transcript must include round 1's own statement (the whole point of a multi-round meeting) — proof
    // that caching the system prompt's stable prefix never truncates or stales the growing, round-specific context
    // that actually drives the conversation.
    const round1Content = (await query<{ content: string }>(
      "SELECT content FROM meeting_messages WHERE workspace_id=$1 AND agent_slug='marketing' AND round=1 AND kind='statement' ORDER BY created_at LIMIT 1",
      [u.workspaceId]))[0]?.content;
    expect(round1Content).toBeTruthy();
    expect(userMessages[1]).toContain(round1Content!.slice(0, 40));
  });

  it("cache-token accounting: cache creation and cache read tokens from the provider reach usage_records for meeting calls, not just chat() in general", async () => {
    const u = await makeUser();
    await fundWorkspace(u.workspaceId);
    // Simulate what a real cache does across this meeting's 5 calls (2 participants x 2 rounds, then the chair):
    // the first call for each agent/role creates the cache (cache_creation_input_tokens), every later call for
    // that same stable prefix reads it (cache_read_input_tokens) instead of paying full input price again.
    nextUsage = [
      { cache_creation_input_tokens: 400 }, // round 1, marketing: cache miss, writes the prefix
      { cache_creation_input_tokens: 350 }, // round 1, analytics: a different stable prefix, its own cache write
      { cache_read_input_tokens: 400 }, // round 2, marketing: reads its own round-1 cache write
      { cache_read_input_tokens: 350 }, // round 2, analytics: reads its own round-1 cache write
      { cache_creation_input_tokens: 600 }, // chair (SAFETY_POLICY prefix): first use in this test run
    ];
    const r = await handleChatMessage({
      workspaceId: u.workspaceId, userId: u.userId, locale: "en",
      text: "Agree the Q3 marketing priorities and who owns each", meetingParticipants: ["marketing", "analytics"],
    });
    const outcome = await runTask(r.taskId!);
    expect(outcome).toBe("completed");

    const marketingRows = await query<{ cache_write_tokens: number; cache_read_tokens: number; cost_usd: string }>(
      "SELECT cache_write_tokens, cache_read_tokens, cost_usd FROM usage_records WHERE workspace_id=$1 AND purpose='meeting_statement' AND agent_slug='marketing' ORDER BY id",
      [u.workspaceId]);
    expect(marketingRows.length).toBe(2);
    expect(marketingRows[0]).toMatchObject({ cache_write_tokens: 400, cache_read_tokens: 0 }); // round 1: a cache write, not a read
    expect(marketingRows[1]).toMatchObject({ cache_write_tokens: 0, cache_read_tokens: 400 }); // round 2: a cache read, not a write
    // A cache read is priced at a fraction of a full input token (see estimateCostUsd / claude-provider.test.ts's
    // "records every billable usage component" test) — the round-2 call must cost strictly less than round 1's,
    // not the same amount, or the cache-read discount is not actually reaching billing for this call path.
    expect(Number(marketingRows[1].cost_usd)).toBeLessThan(Number(marketingRows[0].cost_usd));

    const chairRow = (await query<{ cache_write_tokens: number }>(
      "SELECT cache_write_tokens FROM usage_records WHERE workspace_id=$1 AND purpose='meeting_summary'", [u.workspaceId]))[0];
    expect(chairRow.cache_write_tokens).toBe(600);
  });
});
