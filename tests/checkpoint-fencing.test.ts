/**
 * Ownership of a step's checkpoint, tool calls and delegation (real PostgreSQL). The model is scripted and individual
 * model calls, tool handlers and agent lookups can be held open, so a second runner can take a step over while the
 * first is mid-flight. Counters record how many times each external action really ran.
 */
import { beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { z } from "zod";
import { query, queryOne } from "@/lib/db";
import { ensureSystemAgents } from "@/lib/agents/store";
import { MAX_ROUNDS } from "@/lib/agents/runner";
import { syncToolRegistry } from "@/lib/tools/registry";
import { defineTool, type ToolDefinition } from "@/lib/tools/types";
import { approvalHash } from "@/lib/tools/executor";
import { decideApproval } from "@/lib/approvals";
import { sendAgentMessage } from "@/lib/office/events";
import { makeUser } from "./helpers";

vi.stubEnv("NEXUS_LEASE_HEARTBEAT_MS", "100");

type Gate = Map<number, () => void>;
const hold = (gates: Gate, n: number) => new Promise<void>((r) => gates.set(n, r));
const release = (gates: Gate, n: number) => { gates.get(n)!(); gates.delete(n); };

// ── Scripted model: answers with the configured tool calls until tool results arrive, then with a final text.
const model = {
  calls: 0, holdAt: new Set<number>(), gates: new Map() as Gate, tools: [] as Array<{ name: string; input: object }>, marker: "", finalOnly: false,
  // Tool specs (names) the mocked chat() actually received on each call, in order — used to prove the tools array
  // sent alongside a checkpoint's messages stays the one resolved when the checkpoint was created/first resumed.
  toolsSeen: [] as Array<string[]>,
  // When true, keeps answering with a tool call every round (ignoring a round's own tool_result) instead of
  // finalizing as soon as one is available — used to drive a step all the way to MAX_ROUNDS.
  keepCallingTools: false,
  // What the scripted model answers on the MAX_ROUNDS fallback ("agent_step_final") call specifically: "text" is the
  // normal case; the other three probe a provider that still tries to call a tool on that call.
  finalMode: "text" as "text" | "toolOnly" | "toolAndText" | "empty",
  // Tier (hence model) the mocked chat() actually received on each call, in order — used to document that, unlike
  // `tools`/`systemStableChars`, nothing freezes this across a checkpoint retry (see "Model/tier changes" below).
  tiersSeen: [] as Array<string | undefined>,
  // stickyProvider the mocked chat() actually received on each call, in order — used to prove the round-limit
  // fallback call ("agent_step_final") is pinned to the conversation's own provider exactly like every earlier
  // round, not left unset (PR#41 final remediation: "apply stickyProvider to the final-answer request").
  stickyProviderSeen: [] as Array<string | null | undefined>,
};
// Deterministic tier escalation for the "Model/tier changes across a checkpoint retry" case: the real chooseTier
// reads workspace history from the DB, which this suite doesn't script — it is swapped out only for that one
// describe block, keyed purely off retryAfterFailure so the test is reproducible.
const tierPolicy = { escalateOnRetry: false };
// ── External effects.
const effects = { counter: 0, slowStarted: 0, slowGates: new Map() as Gate, holdSlow: false, approvalStarted: 0, approvalGates: new Map() as Gate, holdApproval: false };
// ── Agent lookups (runStep fetches the agent right before announcing the delegation).
const lookups = { calls: 0, holdAt: new Set<number>(), gates: new Map() as Gate };
// ── Extra tools granted to the "operations" agent on top of its normal allowedTools — mutable so a test can change
// an agent's tool permissions between two runAgentStep/runTask invocations on the same checkpoint.
const agentTools = { names: [] as string[] };

const counterTool = defineTool({
  name: "test_counter", description: "test: counted read", category: "operations", riskLevel: 1,
  input: z.object({ note: z.string().optional() }).passthrough(), output: {}, requiredPermissions: [],
  handler: async () => { effects.counter++; return { counted: effects.counter }; },
}) as ToolDefinition;
const slowTool = defineTool({
  name: "test_slow", description: "test: slow external call", category: "operations", riskLevel: 1,
  input: z.object({ note: z.string().optional() }).passthrough(), output: {}, requiredPermissions: [], timeoutMs: 20_000,
  handler: async () => { const n = effects.slowStarted++; if (effects.holdSlow) await hold(effects.slowGates, n); return { ok: true }; },
}) as ToolDefinition;
const approvalTool = defineTool({
  name: "test_send", description: "test: non-repeatable external action", category: "communication", riskLevel: 4,
  input: z.object({ to: z.string() }), output: {}, requiredPermissions: [], timeoutMs: 20_000,
  preview: (i) => ({ summary: `Send to ${i.to}` }),
  handler: async () => { const n = effects.approvalStarted++; if (effects.holdApproval) await hold(effects.approvalGates, n); return { sent: true }; },
}) as ToolDefinition;
const TEST_TOOLS = [counterTool, slowTool, approvalTool];

vi.mock("@/lib/tools/registry", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/tools/registry")>();
  const find = (n: string) => TEST_TOOLS.find((t) => t.name === n);
  return {
    ...actual,
    getTool: (n: string) => find(n) ?? actual.getTool(n),
    globallyEnabledTools: async () => new Set([...(await actual.globallyEnabledTools()), ...TEST_TOOLS.map((t) => t.name)]),
    toolSpecs: (names: string[]) => [
      ...actual.toolSpecs(names.filter((n) => !find(n))),
      ...names.filter((n) => find(n)).map((n) => ({ name: n, description: "test", input_schema: { type: "object" as const, properties: {} } })),
    ],
  };
});
vi.mock("@/lib/agents/store", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/agents/store")>();
  return {
    ...actual,
    getAgent: async (...args: Parameters<typeof actual.getAgent>) => {
      const cfg = await actual.getAgent(...args);
      if (cfg && args[1] === "operations") {
        const n = lookups.calls++;
        if (lookups.holdAt.has(n)) await hold(lookups.gates, n);
        return { ...cfg, allowedTools: [...cfg.allowedTools, ...agentTools.names], permissions: { ...cfg.permissions, maxRiskLevel: 4 } };
      }
      return cfg;
    },
  };
});
vi.mock("@/lib/optimizer/policy", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/optimizer/policy")>();
  return {
    ...actual,
    chooseTier: async (p: Parameters<typeof actual.chooseTier>[0]) => {
      if (!tierPolicy.escalateOnRetry) return actual.chooseTier(p);
      return { tier: p.retryAfterFailure ? "advanced" : "fast", reason: p.retryAfterFailure ? "escalate" : "configured", explored: false } as const;
    },
  };
});
vi.mock("@/lib/ai/llm", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/ai/llm")>();
  return {
    ...actual,
    chat: async (req: Parameters<typeof actual.chat>[0]) => {
      if (req.ctx.purpose !== "agent_step" && req.ctx.purpose !== "agent_step_final") return actual.chat(req);
      const n = model.calls++;
      model.toolsSeen.push((req.tools ?? []).map((t) => t.name));
      model.tiersSeen.push(req.tier);
      model.stickyProviderSeen.push(req.stickyProvider);
      if (model.holdAt.has(n)) await hold(model.gates, n);
      const last = req.messages[req.messages.length - 1];
      const hasResults = Array.isArray(last?.content) && last.content.some((b) => (b as { type: string }).type === "tool_result");
      const isFinal = req.ctx.purpose === "agent_step_final"; // the MAX_ROUNDS fallback call: always answers in text
      const usage = { promptTokens: 1, completionTokens: 1, costUsd: 0 };
      if (isFinal && model.finalMode !== "text") {
        // Probes a provider that still tries a tool call on the round-limit fallback call, despite the user turn
        // asking for a final answer. The fallback call never runs completeToolRound, so any tool_use here must be
        // ignored, never executed — these only vary content/toolCalls, never stopReason/assistantContent shape.
        const toolUse = { type: "tool_use" as const, id: `call_final_${n}`, name: "test_counter", input: {} };
        if (model.finalMode === "toolOnly") {
          return { content: null, toolCalls: [{ id: toolUse.id, name: toolUse.name, input: toolUse.input }], stopReason: "tool_use", model: "mock", usage, usedFallback: false, provider: "anthropic", assistantContent: [toolUse] } as unknown as Awaited<ReturnType<typeof actual.chat>>;
        }
        if (model.finalMode === "toolAndText") {
          const text = "final answer (with an unwanted tool call)";
          return { content: text, toolCalls: [{ id: toolUse.id, name: toolUse.name, input: toolUse.input }], stopReason: "tool_use", model: "mock", usage, usedFallback: false, provider: "anthropic", assistantContent: [{ type: "text", text, citations: null }, toolUse] } as unknown as Awaited<ReturnType<typeof actual.chat>>;
        }
        // "empty": no text, no tool call at all.
        return { content: "", toolCalls: [], assistantContent: [], stopReason: "end_turn", model: "mock", usage, usedFallback: false, provider: "anthropic" } as unknown as Awaited<ReturnType<typeof actual.chat>>;
      }
      if (isFinal || (hasResults && !model.keepCallingTools) || model.finalOnly || !model.tools.length) {
        const text = `final answer${model.marker ? ` (${model.marker})` : ""}`;
        return { content: text, toolCalls: [], assistantContent: [{ type: "text", text, citations: null }], stopReason: "end_turn", model: "mock", usage, usedFallback: false, provider: "anthropic" } as unknown as Awaited<ReturnType<typeof actual.chat>>;
      }
      const toolCalls = model.tools.map((t, i) => ({ id: `call_${n}_${i}`, name: t.name, input: { ...t.input, ...(model.marker && t.name !== "test_send" ? { note: model.marker } : {}) } }));
      return {
        content: null, toolCalls, stopReason: "tool_use", model: "mock", usage, usedFallback: false, provider: "anthropic",
        assistantContent: toolCalls.map((c) => ({ type: "tool_use", id: c.id, name: c.name, input: c.input })),
      } as unknown as Awaited<ReturnType<typeof actual.chat>>;
    },
  };
});

const { createTaskFromPlan, runTask } = await import("@/lib/orchestrator/engine");

beforeAll(async () => {
  await ensureSystemAgents(true);
  await syncToolRegistry();
  for (const t of TEST_TOOLS) {
    await query(`INSERT INTO tool_registry(name, description, risk_level, category, input_schema, output_schema, required_permissions)
      VALUES ($1,'test',$2,'operations','{}','{}','{}') ON CONFLICT (name) DO NOTHING`, [t.name, t.riskLevel]);
  }
});
beforeEach(() => {
  Object.assign(model, { calls: 0, holdAt: new Set(), gates: new Map(), tools: [], marker: "", finalOnly: false, toolsSeen: [], keepCallingTools: false, finalMode: "text", tiersSeen: [], stickyProviderSeen: [] });
  tierPolicy.escalateOnRetry = false;
  Object.assign(effects, { counter: 0, slowStarted: 0, slowGates: new Map(), holdSlow: false, approvalStarted: 0, approvalGates: new Map(), holdApproval: false });
  Object.assign(lookups, { calls: 0, holdAt: new Set(), gates: new Map() });
  Object.assign(agentTools, { names: TEST_TOOLS.map((t) => t.name) }); // the usual default: every test tool granted
});

async function makeTask() {
  const u = await makeUser();
  const conv = await queryOne<{ id: string }>("INSERT INTO conversations(workspace_id, user_id, title) VALUES ($1,$2,'c') RETURNING id", [u.workspaceId, u.userId]);
  const taskId = await createTaskFromPlan({
    workspaceId: u.workspaceId, userId: u.userId, conversationId: conv!.id, objective: "checkpoint fencing",
    plan: { mode: "single", title: "Checkpoint fencing", reply: null, steps: [{ key: "a", agent: "operations", title: "Step A", instruction: "do it", expected_output: "", depends_on: [], condition: null }] },
  });
  const step = (await queryOne<{ id: string }>("SELECT id FROM task_steps WHERE task_id=$1", [taskId]))!.id;
  return { ...u, taskId, step };
}
const waitFor = async (cond: () => boolean | Promise<boolean>, ms = 8000) => {
  const end = Date.now() + ms;
  while (!(await cond())) { if (Date.now() > end) throw new Error("timeout"); await new Promise((r) => setTimeout(r, 20)); }
};
const expireLease = (taskId: string) => query("UPDATE tasks SET lock_owner='frozen-runner', locked_until=now() - interval '1 second' WHERE id=$1", [taskId]);
const checkpoint = async (step: string) => JSON.stringify((await queryOne<{ checkpoint: unknown }>("SELECT checkpoint FROM task_steps WHERE id=$1", [step]))!.checkpoint);
const count = async (sql: string, params: unknown[]) => (await query(sql, params)).length;
const finalMessages = (taskId: string) => query<{ content: string }>("SELECT content FROM messages WHERE task_id=$1 AND metadata->>'kind'='task_result'", [taskId]);

describe("Checkpoint ownership", () => {
  it("a stale runner cannot overwrite a newer runner's checkpoint, or save one after the takeover", async () => {
    const t = await makeTask();
    model.tools = [{ name: "test_counter", input: {} }];
    model.holdAt = new Set([0, 2]); // A's first model call, and B's call after its tool round
    const stale = runTask(t.taskId);
    await waitFor(() => model.gates.has(0));
    await expireLease(t.taskId);
    model.marker = "from-B";
    const newer = runTask(t.taskId);
    await waitFor(() => model.gates.has(2)); // B: tool call made, results checkpointed, now mid-step
    const newerCheckpoint = await checkpoint(t.step);
    expect(newerCheckpoint).toContain("from-B");
    expect(effects.counter).toBe(1);

    model.marker = "from-A";
    release(model.gates, 0); // A's late model response arrives after the takeover
    expect(await stale).toBe("locked");
    expect(await checkpoint(t.step)).toBe(newerCheckpoint); // untouched by A
    expect(effects.counter).toBe(1); // A ran no tool

    model.marker = "";
    release(model.gates, 2);
    expect(await newer).toBe("completed");
    expect(await checkpoint(t.step)).not.toContain("from-A");
    expect((await finalMessages(t.taskId))).toHaveLength(1);
  });

  it("a normal runner saves checkpoints and executes tools", async () => {
    const t = await makeTask();
    model.tools = [{ name: "test_counter", input: {} }];
    expect(await runTask(t.taskId)).toBe("completed");
    expect(effects.counter).toBe(1);
    expect(await checkpoint(t.step)).toContain("tool_result");
    expect(await count("SELECT 1 FROM agent_activity_events WHERE task_id=$1 AND event_type='tool_used'", [t.taskId])).toBe(1);
    expect(await finalMessages(t.taskId)).toHaveLength(1);
  });
});

describe("No new tool call after the step is taken over", () => {
  it("stops before the next tool of a round once ownership is lost", async () => {
    const t = await makeTask();
    model.tools = [{ name: "test_slow", input: {} }, { name: "test_counter", input: {} }];
    effects.holdSlow = true;
    const stale = runTask(t.taskId);
    await waitFor(() => effects.slowGates.has(0)); // A is inside the first tool of the round
    await expireLease(t.taskId);
    const newer = runTask(t.taskId); // resumes the same round from the checkpoint and reaches its own first call
    await waitFor(() => effects.slowGates.has(1));
    release(effects.slowGates, 0); // A's in-flight call finishes after the takeover
    expect(await stale).toBe("locked");
    expect(effects.counter).toBe(0); // A did not start the round's second tool
    release(effects.slowGates, 1);
    expect(await newer).toBe("completed");
    expect(effects.counter).toBe(1); // run once, by the runner that holds the step
    // The read-only first call ran in both runners: an in-flight call cannot be recalled, and risk-1 reads are not
    // deduplicated (actions are; see the next test).
    expect(effects.slowStarted).toBe(2);
    expect(await finalMessages(t.taskId)).toHaveLength(1);
  });

  it("an approved non-repeatable action already in flight is not executed again by the newer runner", async () => {
    const t = await makeTask();
    const input = { to: "client@example.com" };
    model.tools = [{ name: "test_send", input }];
    expect(await runTask(t.taskId)).toBe("waiting_approval");
    const approval = (await queryOne<{ id: string }>("SELECT id FROM approvals WHERE step_id=$1 AND status='pending'", [t.step]))!;
    await decideApproval({ workspaceId: t.workspaceId, approvalId: approval.id, userId: t.userId, role: "owner", decision: "approve", paramsHash: approvalHash("test_send", input) });

    effects.holdApproval = true;
    const stale = runTask(t.taskId); // resumes the approved call and starts executing it
    await waitFor(() => effects.approvalGates.has(0));
    expect((await queryOne<{ status: string }>("SELECT status FROM approvals WHERE id=$1", [approval.id]))!.status).toBe("executing");
    await expireLease(t.taskId);
    const newer = runTask(t.taskId); // reaches the same call while it is still executing
    expect(await newer).toBe("completed");
    expect(effects.approvalStarted).toBe(1); // not replayed

    release(effects.approvalGates, 0);
    expect(await stale).toBe("locked");
    expect(effects.approvalStarted).toBe(1);
    expect((await queryOne<{ status: string }>("SELECT status FROM approvals WHERE id=$1", [approval.id]))!.status).toBe("executed");
    expect(await finalMessages(t.taskId)).toHaveLength(1);
  });

  it("approval and approval-resume still work for a single runner", async () => {
    const t = await makeTask();
    const input = { to: "partner@example.com" };
    model.tools = [{ name: "test_send", input }];
    expect(await runTask(t.taskId)).toBe("waiting_approval");
    const approval = (await queryOne<{ id: string }>("SELECT id FROM approvals WHERE step_id=$1 AND status='pending'", [t.step]))!;
    await decideApproval({ workspaceId: t.workspaceId, approvalId: approval.id, userId: t.userId, role: "owner", decision: "approve", paramsHash: approvalHash("test_send", input) });
    expect(await runTask(t.taskId)).toBe("completed");
    expect(effects.approvalStarted).toBe(1);
    expect((await queryOne<{ status: string }>("SELECT status FROM approvals WHERE id=$1", [approval.id]))!.status).toBe("executed");
    expect(await finalMessages(t.taskId)).toHaveLength(1);
  });
});

describe("Delegation ownership", () => {
  it("a stale runner cannot announce a new delegation after the takeover", async () => {
    const t = await makeTask();
    model.finalOnly = true;
    lookups.holdAt = new Set([0, 1]); // both runners pause right before announcing the delegation
    const stale = runTask(t.taskId);
    await waitFor(() => lookups.gates.has(0));
    await expireLease(t.taskId);
    const newer = runTask(t.taskId);
    await waitFor(() => lookups.gates.has(1));
    release(lookups.gates, 0); // the stale runner tries to delegate first
    expect(await stale).toBe("locked");
    expect(await count("SELECT 1 FROM agent_messages WHERE step_id=$1 AND kind='delegation'", [t.step])).toBe(0);
    expect(await count("SELECT 1 FROM agent_activity_events WHERE step_id=$1 AND event_type IN ('delegated','step_started')", [t.step])).toBe(0);
    expect(model.calls).toBe(0); // the stale runner never started the agent

    release(lookups.gates, 1);
    expect(await newer).toBe("completed");
    expect(await count("SELECT 1 FROM agent_messages WHERE step_id=$1 AND kind='delegation'", [t.step])).toBe(1);
    expect(await count("SELECT 1 FROM agent_activity_events WHERE step_id=$1 AND event_type='delegated'", [t.step])).toBe(1);
    expect(await count("SELECT 1 FROM agent_activity_events WHERE step_id=$1 AND event_type='step_started'", [t.step])).toBe(1);
  });

  it("an ownership-gated agent message is not persisted or announced for a step the sender does not hold", async () => {
    const t = await makeTask();
    await query("UPDATE task_steps SET status='running', lease_owner='current-runner' WHERE id=$1", [t.step]);
    const base = { workspaceId: t.workspaceId, from: "orchestrator", to: "operations", kind: "delegation" as const, content: "x", taskId: t.taskId, stepId: t.step };
    expect(await sendAgentMessage({ ...base, requireStepOwner: "stale-runner" })).toBeNull();
    expect(await count("SELECT 1 FROM agent_messages WHERE step_id=$1", [t.step])).toBe(0);
    expect(await count("SELECT 1 FROM agent_activity_events WHERE step_id=$1", [t.step])).toBe(0);
    expect(await sendAgentMessage({ ...base, requireStepOwner: "current-runner" })).toBeTruthy();
    expect(await sendAgentMessage(base)).toBeTruthy(); // ungated messages behave as before
    expect(await count("SELECT 1 FROM agent_messages WHERE step_id=$1", [t.step])).toBe(2);
  });
});

describe("Tool list frozen across a checkpoint resume", () => {
  it("keeps sending the tools array resolved at checkpoint creation, even after the agent's allowedTools changes before resume", async () => {
    const t = await makeTask();
    const input = { to: "client@example.com" };
    model.tools = [{ name: "test_send", input }];
    expect(await runTask(t.taskId)).toBe("waiting_approval"); // pauses after the first (checkpoint-creating) model call
    expect(model.toolsSeen).toHaveLength(1);
    const firstCallTools = model.toolsSeen[0];
    expect(firstCallTools).toContain("test_counter"); // granted when the checkpoint was built

    // An agent permission edit between the paused attempt and its resume (e.g. a workforce edit revoking a tool).
    // A real model's earlier thinking block (if any) was signed over the tools array sent on the first call; sending
    // a different, narrower array on resume would invalidate it.
    agentTools.names = agentTools.names.filter((n) => n !== "test_counter");

    const approval = (await queryOne<{ id: string }>("SELECT id FROM approvals WHERE step_id=$1 AND status='pending'", [t.step]))!;
    await decideApproval({ workspaceId: t.workspaceId, approvalId: approval.id, userId: t.userId, role: "owner", decision: "approve", paramsHash: approvalHash("test_send", input) });

    expect(await runTask(t.taskId)).toBe("completed"); // resumes the same checkpoint with the now-narrower allowedTools
    expect(model.toolsSeen).toHaveLength(2);
    // Still the array resolved at checkpoint creation, not one recomputed from the current (narrower) allowedTools.
    expect(model.toolsSeen[1]).toEqual(firstCallTools);
    expect(model.toolsSeen[1]).toContain("test_counter");
  });
});

describe("MAX_ROUNDS final-answer call", () => {
  it("still sends the step's tools on the round-limit fallback call, same as every earlier round", async () => {
    const t = await makeTask();
    model.tools = [{ name: "test_counter", input: {} }];
    model.keepCallingTools = true; // never finalizes on its own: forces the step all the way to MAX_ROUNDS
    expect(await runTask(t.taskId)).toBe("completed");
    expect(effects.counter).toBe(MAX_ROUNDS); // one tool call per round, each one completed
    // One real model call per round, plus the final fallback call once the round budget is exhausted.
    expect(model.toolsSeen).toHaveLength(MAX_ROUNDS + 1);
    for (const seen of model.toolsSeen) expect(seen).toContain("test_counter"); // including the final call
    const [{ content }] = await finalMessages(t.taskId);
    expect(content).toContain("final answer"); // the fallback call answered in text, not with another tool call
  });

  it("the round-limit fallback call is pinned to the conversation's own provider too (PR#41 final remediation)", async () => {
    const t = await makeTask();
    model.tools = [{ name: "test_counter", input: {} }];
    model.keepCallingTools = true; // never finalizes on its own: forces the step all the way to MAX_ROUNDS
    expect(await runTask(t.taskId)).toBe("completed");
    // One real model call per round, plus the final fallback call once the round budget is exhausted.
    expect(model.stickyProviderSeen).toHaveLength(MAX_ROUNDS + 1);
    expect(model.stickyProviderSeen[0]).toBeNull(); // round 1: no provider pinned yet
    // Every later round, the fallback/final call included, is pinned to whatever round 1's response set
    // (cp.conversationProvider — this mock always answers as "anthropic"): before this fix, the final call
    // omitted stickyProvider entirely and would have re-rolled under routing="split".
    for (const seen of model.stickyProviderSeen.slice(1)) expect(seen).toBe("anthropic");
  });

  it("tool calls with no text on the fallback call: fails cleanly, never runs the extra tool call", async () => {
    const t = await makeTask();
    model.tools = [{ name: "test_counter", input: {} }];
    model.keepCallingTools = true;
    model.finalMode = "toolOnly";
    expect(await runTask(t.taskId)).toBe("failed");
    expect(effects.counter).toBe(MAX_ROUNDS); // only the per-round calls; the fallback call's own tool_use never ran
    const step = (await queryOne<{ status: string }>("SELECT status FROM task_steps WHERE id=$1", [t.step]))!;
    expect(step.status).toBe("failed");
  });

  it("tool calls with text on the fallback call: completes from the text, ignores the tool call", async () => {
    const t = await makeTask();
    model.tools = [{ name: "test_counter", input: {} }];
    model.keepCallingTools = true;
    model.finalMode = "toolAndText";
    expect(await runTask(t.taskId)).toBe("completed");
    expect(effects.counter).toBe(MAX_ROUNDS); // the fallback call's own tool_use never ran
    const [{ content }] = await finalMessages(t.taskId);
    expect(content).toContain("final answer (with an unwanted tool call)");
  });

  it("empty output on the fallback call: fails cleanly instead of returning an empty result", async () => {
    const t = await makeTask();
    model.tools = [{ name: "test_counter", input: {} }];
    model.keepCallingTools = true;
    model.finalMode = "empty";
    expect(await runTask(t.taskId)).toBe("failed");
    expect(effects.counter).toBe(MAX_ROUNDS);
  });

  it("retrying a failed fallback call does not duplicate the budget-exhausted instruction or redo any tool call", async () => {
    const t = await makeTask();
    model.tools = [{ name: "test_counter", input: {} }];
    model.keepCallingTools = true;
    model.finalMode = "empty"; // first attempt: the fallback call fails
    expect(await runTask(t.taskId)).toBe("failed");
    expect(effects.counter).toBe(MAX_ROUNDS);
    const countBudgetMsgs = (cpJson: string) => (cpJson.match(/Tool budget exhausted/g) ?? []).length;
    expect(countBudgetMsgs(await checkpoint(t.step))).toBe(1);

    // Re-queue the failed step on the same checkpoint, the same way the task-level "retry" action does.
    model.finalMode = "text"; // this time the provider answers properly
    await query("UPDATE task_steps SET status='pending', attempts=0, error=NULL, completed_at=NULL WHERE id=$1", [t.step]);
    await query("UPDATE tasks SET status='running', error=NULL, completed_at=NULL WHERE id=$1", [t.taskId]);
    expect(await runTask(t.taskId)).toBe("completed");

    expect(effects.counter).toBe(MAX_ROUNDS); // no extra tool round ran on the retry
    expect(countBudgetMsgs(await checkpoint(t.step))).toBe(1); // still exactly one, not duplicated
  });
});

describe("Legacy checkpoint recovery (written before `tools`/`systemStableChars` existed on it)", () => {
  it("drops a pre-existing thinking block and computes tools/systemStableChars fresh on first touch, instead of crashing or resending a block signed over an unknown context", async () => {
    const t = await makeTask();
    const input = { to: "client@example.com" };
    model.tools = [{ name: "test_send", input }];
    expect(await runTask(t.taskId)).toBe("waiting_approval"); // checkpoint created, paused on approval

    // Simulate a checkpoint written before this build added `tools`/`systemStableChars`, carrying a thinking block
    // from a provider turn this build has no record of, plus an allowedTools change made in the interim (e.g. a
    // workforce edit) that such a checkpoint has no way to know about.
    const row = (await queryOne<{ checkpoint: Record<string, unknown> }>("SELECT checkpoint FROM task_steps WHERE id=$1", [t.step]))!;
    const cp = row.checkpoint as { tools?: unknown; systemStableChars?: unknown; messages: Array<{ role: string; content: unknown }> };
    delete cp.tools;
    delete cp.systemStableChars;
    const lastMsg = cp.messages[cp.messages.length - 1] as { role: string; content: Array<Record<string, unknown>> };
    expect(lastMsg.role).toBe("assistant");
    lastMsg.content = [{ type: "thinking", thinking: "reasoning from a past, now-unverifiable context", signature: "stale-sig" }, ...lastMsg.content];
    await query("UPDATE task_steps SET checkpoint=$2 WHERE id=$1", [t.step, cp]);
    agentTools.names = agentTools.names.filter((n) => n !== "test_counter"); // the "in-between" permission change

    const approval = (await queryOne<{ id: string }>("SELECT id FROM approvals WHERE step_id=$1 AND status='pending'", [t.step]))!;
    await decideApproval({ workspaceId: t.workspaceId, approvalId: approval.id, userId: t.userId, role: "owner", decision: "approve", paramsHash: approvalHash("test_send", input) });

    expect(await runTask(t.taskId)).toBe("completed"); // doesn't crash on the legacy checkpoint

    const after = JSON.parse(await checkpoint(t.step)) as { tools: Array<{ name: string }>; systemStableChars: number; messages: Array<{ role: string; content: unknown }> };
    expect(after.tools.map((x) => x.name)).not.toContain("test_counter"); // computed fresh from the now-current allowedTools
    expect(typeof after.systemStableChars).toBe("number");
    // The stale thinking block is gone from every message, never resent against a tools/system boundary it was
    // never actually verified against in this run.
    for (const m of after.messages) {
      const blocks = Array.isArray(m.content) ? (m.content as Array<{ type: string }>) : [];
      expect(blocks.some((b) => b.type === "thinking")).toBe(false);
    }
  });
});

describe("Revoked tool permission enforced at execution time", () => {
  it("blocks a tool revoked between a paused approval and its resume, even though the frozen tools list still advertises it to the model: no external effect, no stale permission restored", async () => {
    const t = await makeTask();
    const input = { to: "client@example.com" };
    // One round, two tool calls: the approval-gated one first, then a plain one that gets revoked while the first
    // is still awaiting approval.
    model.tools = [{ name: "test_send", input }, { name: "test_counter", input: {} }];
    expect(await runTask(t.taskId)).toBe("waiting_approval");
    expect(effects.counter).toBe(0); // the round stopped at the approval-gated call; test_counter never ran

    agentTools.names = agentTools.names.filter((n) => n !== "test_counter"); // revoked before resume

    const approval = (await queryOne<{ id: string }>("SELECT id FROM approvals WHERE step_id=$1 AND status='pending'", [t.step]))!;
    await decideApproval({ workspaceId: t.workspaceId, approvalId: approval.id, userId: t.userId, role: "owner", decision: "approve", paramsHash: approvalHash("test_send", input) });

    expect(await runTask(t.taskId)).toBe("completed"); // test_send runs; test_counter is blocked but the step still finishes
    expect(effects.counter).toBe(0); // the revoked tool never actually ran: no external effect
    expect(effects.approvalStarted).toBe(1); // the approved tool still ran exactly once

    const after = JSON.parse(await checkpoint(t.step)) as { toolCalls: Array<{ name: string; status: string }> };
    const counterCall = after.toolCalls.find((c) => c.name === "test_counter")!;
    expect(counterCall.status).toBe("blocked"); // no stale permission silently restored for it

    // What's advertised to the model stays frozen (same invariant as "Tool list frozen" above); the live permission
    // check that actually blocked execution is a separate, independent enforcement point.
    expect(model.toolsSeen[0]).toContain("test_counter");
  });
});

describe("Legacy checkpoint recovery: tools resolved but systemStableChars never was", () => {
  it("drops a pre-existing thinking block and resolves systemStableChars, for a checkpoint written between the tools-freeze and the systemStableChars-freeze", async () => {
    const t = await makeTask();
    const input = { to: "client@example.com" };
    model.tools = [{ name: "test_send", input }];
    expect(await runTask(t.taskId)).toBe("waiting_approval");

    // Simulate a checkpoint from a build that already froze `tools` but not yet `systemStableChars` — unlike the
    // fully-legacy case above, cp.tools is present here, so only the systemStableChars-undefined half of the guard
    // is what must catch this.
    const row = (await queryOne<{ checkpoint: Record<string, unknown> }>("SELECT checkpoint FROM task_steps WHERE id=$1", [t.step]))!;
    const cp = row.checkpoint as { tools?: unknown; systemStableChars?: unknown; messages: Array<{ role: string; content: unknown }> };
    expect(cp.tools).toBeDefined();
    delete cp.systemStableChars;
    const lastMsg = cp.messages[cp.messages.length - 1] as { role: string; content: Array<Record<string, unknown>> };
    lastMsg.content = [{ type: "thinking", thinking: "reasoning signed before systemStableChars existed", signature: "stale-sig" }, ...lastMsg.content];
    await query("UPDATE task_steps SET checkpoint=$2 WHERE id=$1", [t.step, cp]);

    const approval = (await queryOne<{ id: string }>("SELECT id FROM approvals WHERE step_id=$1 AND status='pending'", [t.step]))!;
    await decideApproval({ workspaceId: t.workspaceId, approvalId: approval.id, userId: t.userId, role: "owner", decision: "approve", paramsHash: approvalHash("test_send", input) });

    expect(await runTask(t.taskId)).toBe("completed");

    const after = JSON.parse(await checkpoint(t.step)) as { systemStableChars: number; messages: Array<{ role: string; content: unknown }> };
    expect(typeof after.systemStableChars).toBe("number"); // resolved, not left undefined/absent
    for (const m of after.messages) {
      const blocks = Array.isArray(m.content) ? (m.content as Array<{ type: string }>) : [];
      expect(blocks.some((b) => b.type === "thinking")).toBe(false); // stale block dropped even though cp.tools was fine
    }
  });
});

describe("systemStableChars \"no stable prefix\" sentinel survives a checkpoint resume", () => {
  it("persists as -1, not as an absent key that would be recomputed from the agent's current systemPrompt next time", async () => {
    const t = await makeTask();
    const input = { to: "client@example.com" };
    model.tools = [{ name: "test_send", input }];
    expect(await runTask(t.taskId)).toBe("waiting_approval");

    // Force stablePrefix(agent, cp) to resolve to "no stable prefix" (undefined) on the upcoming resume: corrupt
    // cp.system so the live agent's systemPrompt is no longer a prefix of it, the same situation an agent prompt
    // edit made after this checkpoint's creation would cause.
    const row = (await queryOne<{ checkpoint: Record<string, unknown> }>("SELECT checkpoint FROM task_steps WHERE id=$1", [t.step]))!;
    const cp = row.checkpoint as { system: string; systemStableChars?: unknown };
    delete cp.systemStableChars;
    cp.system = `unrelated prefix that does not match the agent's prompt\n\n${cp.system}`;
    await query("UPDATE task_steps SET checkpoint=$2 WHERE id=$1", [t.step, cp]);

    const approval = (await queryOne<{ id: string }>("SELECT id FROM approvals WHERE step_id=$1 AND status='pending'", [t.step]))!;
    await decideApproval({ workspaceId: t.workspaceId, approvalId: approval.id, userId: t.userId, role: "owner", decision: "approve", paramsHash: approvalHash("test_send", input) });

    expect(await runTask(t.taskId)).toBe("completed");

    // Resolved to the persisted sentinel for "no stable prefix" — a real, JSON-round-trippable value, not undefined
    // (which `JSON.stringify` would have dropped as a key, making this indistinguishable from "never resolved" and
    // letting a later resume recompute it from whatever the agent's systemPrompt happens to be at that moment).
    const after = JSON.parse(await checkpoint(t.step)) as { systemStableChars: number };
    expect(after.systemStableChars).toBe(-1);
  });
});

describe("Model/tier changes across a checkpoint retry — documented residual risk, not fixed by this round", () => {
  it("lets tier (and so model) change across a quality-failure retry while old thinking blocks are resent unchanged", async () => {
    // Unlike `tools` and `systemStableChars`, nothing in this checkpoint format freezes `tier` across a retry of
    // the same checkpoint: runAgentStep re-resolves it via chooseTier(..., retryAfterFailure: true) whenever the
    // previous attempt failed on quality, and the resolved tier feeds directly into which model is requested.
    // Whether Anthropic's thinking-signature check is sensitive to model identity (as opposed to system/tools/
    // messages) cannot be verified here — that needs a live call, and none was made. This test only documents the
    // current, unchanged behavior: tier really does change across the retry, and the checkpoint's own messages
    // (thinking blocks included) are carried forward exactly as they were, with no stripping or freezing applied
    // on account of that change.
    tierPolicy.escalateOnRetry = true;
    const t = await makeTask();
    model.tools = [{ name: "test_counter", input: {} }];
    model.keepCallingTools = true;
    model.finalMode = "empty"; // first attempt's fallback call fails on quality -> cp.lastAttemptFailed = true
    expect(await runTask(t.taskId)).toBe("failed");
    // The orchestrator itself already retries a quality failure a few times before giving up (independently of the
    // manual re-queue below): tier already changed within this single runTask call, with no freezing in between.
    expect(model.tiersSeen[0]).toBe("fast"); // attempt 1 started on the freshly-chosen tier
    expect(model.tiersSeen).toContain("advanced"); // a later attempt already escalated, same checkpoint/messages

    // A thinking block "signed" during attempt 1 (fast tier), still sitting in the checkpoint's history.
    const row = (await queryOne<{ checkpoint: Record<string, unknown> }>("SELECT checkpoint FROM task_steps WHERE id=$1", [t.step]))!;
    const cp = row.checkpoint as { messages: Array<{ role: string; content: unknown }> };
    const firstAssistant = cp.messages.find((m) => m.role === "assistant") as { content: Array<Record<string, unknown>> };
    firstAssistant.content = [{ type: "thinking", thinking: "reasoning produced on the fast tier", signature: "fast-tier-sig" }, ...firstAssistant.content];
    await query("UPDATE task_steps SET checkpoint=$2 WHERE id=$1", [t.step, cp]);

    model.finalMode = "text"; // the retry's fallback call succeeds
    await query("UPDATE task_steps SET status='pending', attempts=0, error=NULL, completed_at=NULL WHERE id=$1", [t.step]);
    await query("UPDATE tasks SET status='running', error=NULL, completed_at=NULL WHERE id=$1", [t.taskId]);
    expect(await runTask(t.taskId)).toBe("completed");

    expect(model.tiersSeen.at(-1)).toBe("advanced"); // the retry really did run on a different tier/model
    const after = JSON.parse(await checkpoint(t.step)) as { messages: Array<{ role: string; content: Array<{ type: string }> }> };
    const resent = after.messages.find((m) => Array.isArray(m.content) && m.content.some((b) => b.type === "thinking"));
    // Current behavior, not a desired one: the fast-tier-signed thinking block is still there, unstripped, about to
    // be resent under the advanced tier's model on the very next call this checkpoint makes, if any.
    expect(resent).toBeDefined();
  });
});
