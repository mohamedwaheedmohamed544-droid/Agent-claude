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
import { fundWorkspace, makeUser } from "./helpers";

type Captured = { body: { system?: Array<{ type: string; text: string; cache_control?: { type: string } }>; output_config?: { format?: { type?: string } } } };
const captured: Captured[] = [];
let server: http.Server;
const saved: Record<string, string | undefined> = {};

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
      res.writeHead(200, { "content-type": "text/event-stream" });
      sse(res, "message_start", { message: { id: "msg_test", type: "message", role: "assistant", model: body.model, content: [], stop_reason: null, stop_sequence: null, usage: { input_tokens: 100, output_tokens: 1, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 } } });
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
});
