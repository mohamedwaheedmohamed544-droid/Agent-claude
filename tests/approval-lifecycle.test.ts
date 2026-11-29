/**
 * Approval and execution state machine: exact-parameter binding, rejection, expiry, duplicate-request races,
 * concurrent execution, uncertain outcomes (timeouts) and recovery after a worker crash. Two test tools stand in for
 * a non-repeatable external action (like sending email) and a provider-deduplicated one (like a calendar event); a
 * counter records how many times each external effect really ran.
 */
import { beforeAll, describe, expect, it, vi } from "vitest";
import { z } from "zod";
import { query, queryOne } from "@/lib/db";
import { ApprovalRequiredError, approvalHash, executeTool } from "@/lib/tools/executor";
import { decideApproval } from "@/lib/approvals";
import { defineTool, ToolUserError, type ToolDefinition } from "@/lib/tools/types";
import { makeUser } from "./helpers";

const effects = { send: 0, safe: 0, keys: [] as string[] };
const mode = { send: "ok" as "ok" | "timeout" | "user_error" | "server_error" };

const sendTool = defineTool({
  name: "test_external_send", description: "test: non-repeatable external action", category: "communication", riskLevel: 4,
  input: z.object({ to: z.string(), body: z.string() }), output: {}, requiredPermissions: [], timeoutMs: 200,
  preview: (i) => ({ summary: `Send to ${i.to}` }),
  handler: async (_i, ctx) => {
    if (mode.send === "user_error") throw new ToolUserError("recipient rejected (400)");
    if (mode.send === "server_error") { const e = new ToolUserError("provider error (502)"); (e as unknown as { status: number }).status = 502; effects.send++; throw e; }
    effects.send++;
    effects.keys.push(ctx.idempotencyKey ?? "");
    if (mode.send === "timeout") await new Promise((r) => setTimeout(r, 1000));
    return { sent: true };
  },
}) as ToolDefinition;
const safeTool = defineTool({
  name: "test_external_safe", description: "test: provider-deduplicated action", category: "operations", riskLevel: 4, repeatSafe: true,
  input: z.object({ title: z.string() }), output: {}, requiredPermissions: [],
  handler: async (_i, ctx) => { effects.safe++; effects.keys.push(ctx.idempotencyKey ?? ""); return { created: true }; },
}) as ToolDefinition;

vi.mock("@/lib/tools/registry", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/tools/registry")>();
  return {
    ...actual,
    getTool: (n: string) => (n === sendTool.name ? sendTool : n === safeTool.name ? safeTool : actual.getTool(n)),
    globallyEnabledTools: async () => new Set([...(await actual.globallyEnabledTools()), sendTool.name, safeTool.name]),
  };
});

beforeAll(async () => {
  for (const t of [sendTool, safeTool]) {
    await query(`INSERT INTO tool_registry(name, description, risk_level, category, input_schema, output_schema, required_permissions)
      VALUES ($1,'test',4,'operations','{}','{}','{}') ON CONFLICT (name) DO NOTHING`, [t.name]);
  }
});

async function setup() {
  const u = await makeUser();
  const t = await queryOne<{ id: string }>("INSERT INTO tasks(workspace_id, created_by, title, objective, status, mode) VALUES ($1,$2,'t','o','running','single') RETURNING id", [u.workspaceId, u.userId]);
  const s = await queryOne<{ id: string }>("INSERT INTO task_steps(task_id, workspace_id, step_key, position, agent_slug, title, input, status) VALUES ($1,$2,'s1',0,'operations','s','x','running') RETURNING id", [t!.id, u.workspaceId]);
  const ctx = { workspaceId: u.workspaceId, userId: u.userId, taskId: t!.id, stepId: s!.id, agentSlug: "operations", conversationId: null };
  return { u, ctx };
}
const tools = [sendTool.name, safeTool.name];
const run = (ctx: object, name: string, input: object) => executeTool(name, input, ctx as never, tools);
async function requestApproval(ctx: object, name: string, input: object): Promise<string> {
  const e = await run(ctx, name, input).then(() => null, (err) => err);
  expect(e).toBeInstanceOf(ApprovalRequiredError);
  return (e as ApprovalRequiredError).approvalId;
}
async function approve(u: { workspaceId: string; userId: string }, id: string, name: string, input: object) {
  await decideApproval({ workspaceId: u.workspaceId, approvalId: id, userId: u.userId, role: "owner", decision: "approve", paramsHash: approvalHash(name, input) });
}
const status = async (id: string) => (await queryOne<{ status: string }>("SELECT status FROM approvals WHERE id=$1", [id]))!.status;

describe("Approval binding", () => {
  it("executes exactly the approved parameters, once, and never a changed or rejected action", async () => {
    const { u, ctx } = await setup();
    mode.send = "ok";
    const input = { to: "client@example.com", body: "Quote attached" };
    const id = await requestApproval(ctx, sendTool.name, input);
    await expect(decideApproval({ workspaceId: u.workspaceId, approvalId: id, userId: u.userId, role: "owner", decision: "approve", paramsHash: approvalHash(sendTool.name, { ...input, to: "other@example.com" }) }))
      .rejects.toMatchObject({ code: "params_changed" });
    await approve(u, id, sendTool.name, input);
    const before = effects.send;
    // Changed parameters need a new approval; the approved one is not used for them.
    const changedId = await requestApproval(ctx, sendTool.name, { ...input, body: "Different text" });
    expect(changedId).not.toBe(id);
    expect(effects.send).toBe(before);
    // Rejected → never runs.
    await decideApproval({ workspaceId: u.workspaceId, approvalId: changedId, userId: u.userId, role: "owner", decision: "reject", paramsHash: approvalHash(sendTool.name, { ...input, body: "Different text" }) });
    expect(await run(ctx, sendTool.name, { ...input, body: "Different text" })).toMatchObject({ status: "rejected" });
    // The approved exact action runs once; repeating returns the recorded result.
    expect(await run(ctx, sendTool.name, input)).toMatchObject({ status: "ok" });
    expect(await run(ctx, sendTool.name, input)).toMatchObject({ status: "ok" });
    expect(effects.send).toBe(before + 1);
    expect(await status(id)).toBe("executed");
  });

  it("cannot be decided from another workspace", async () => {
    const a = await setup();
    const b = await setup();
    const id = await requestApproval(a.ctx, sendTool.name, { to: "x@example.com", body: "b" });
    await expect(decideApproval({ workspaceId: b.u.workspaceId, approvalId: id, userId: b.u.userId, role: "owner", decision: "approve", paramsHash: approvalHash(sendTool.name, { to: "x@example.com", body: "b" }) }))
      .rejects.toMatchObject({ status: 404 });
  });

  it("never executes an expired approval", async () => {
    const { u, ctx } = await setup();
    const input = { to: "late@example.com", body: "b" };
    const id = await requestApproval(ctx, sendTool.name, input);
    await approve(u, id, sendTool.name, input);
    await query("UPDATE approvals SET expires_at = now() - interval '1 minute' WHERE id=$1", [id]);
    const before = effects.send;
    const next = await requestApproval(ctx, sendTool.name, input); // a fresh decision is required
    expect(next).not.toBe(id);
    expect(await status(id)).toBe("expired");
    expect(effects.send).toBe(before);
  });
});

describe("Races", () => {
  it("creates one approval for simultaneous identical requests", async () => {
    const { ctx } = await setup();
    const input = { to: "race@example.com", body: "b" };
    const results = await Promise.allSettled(Array.from({ length: 6 }, () => run(ctx, sendTool.name, input)));
    const ids = new Set(results.map((r) => (r as PromiseRejectedResult).reason?.approvalId));
    expect(ids.size).toBe(1);
    expect((await query("SELECT 1 FROM approvals WHERE step_id=$1 AND status='pending'", [ctx.stepId])).length).toBe(1);
  });

  it("executes an approved action once even when several workers try at the same time", async () => {
    const { u, ctx } = await setup();
    mode.send = "ok";
    const input = { to: "once@example.com", body: "b" };
    const id = await requestApproval(ctx, sendTool.name, input);
    await approve(u, id, sendTool.name, input);
    const before = effects.send;
    const results = await Promise.all(Array.from({ length: 5 }, () => run(ctx, sendTool.name, input)));
    expect(effects.send).toBe(before + 1);
    expect(results.filter((r) => r.status === "ok").length).toBeGreaterThanOrEqual(1);
    expect(results.every((r) => r.status === "ok" || r.status === "blocked")).toBe(true);
  });
});

describe("Uncertain outcomes and recovery", () => {
  it("records an unknown outcome on timeout and never repeats a non-repeatable action automatically", async () => {
    const { u, ctx } = await setup();
    mode.send = "timeout";
    const input = { to: "slow@example.com", body: "b" };
    const id = await requestApproval(ctx, sendTool.name, input);
    await approve(u, id, sendTool.name, input);
    const r = await run(ctx, sendTool.name, input);
    expect(r).toMatchObject({ status: "error", error: expect.stringContaining("UNKNOWN") });
    expect(await status(id)).toBe("failed");
    expect((await queryOne<{ status: string }>("SELECT status FROM tool_executions WHERE approval_id=$1 AND status<>'awaiting_approval' ORDER BY created_at DESC LIMIT 1", [id]))!.status).toBe("unknown");
    mode.send = "ok";
    const before = effects.send;
    const again = await requestApproval(ctx, sendTool.name, input); // a person must decide again
    expect(again).not.toBe(id);
    expect(effects.send).toBe(before);
  });

  it("releases the approval for a retry when the provider definitely rejected the call", async () => {
    const { u, ctx } = await setup();
    mode.send = "user_error";
    const input = { to: "bad@example.com", body: "b" };
    const id = await requestApproval(ctx, sendTool.name, input);
    await approve(u, id, sendTool.name, input);
    expect(await run(ctx, sendTool.name, input)).toMatchObject({ status: "error" });
    expect(await status(id)).toBe("approved");
    mode.send = "ok";
    expect(await run(ctx, sendTool.name, input)).toMatchObject({ status: "ok" });
    expect(await status(id)).toBe("executed");
  });

  it("treats a provider 5xx as uncertain", async () => {
    const { u, ctx } = await setup();
    mode.send = "server_error";
    const input = { to: "flaky@example.com", body: "b" };
    const id = await requestApproval(ctx, sendTool.name, input);
    await approve(u, id, sendTool.name, input);
    expect(await run(ctx, sendTool.name, input)).toMatchObject({ status: "error", error: expect.stringContaining("UNKNOWN") });
    expect(await status(id)).toBe("failed");
  });

  it("after a worker crash: asks a person again for a non-repeatable action, and safely retries a deduplicated one", async () => {
    const a = await setup();
    mode.send = "ok";
    const input = { to: "crash@example.com", body: "b" };
    const id = await requestApproval(a.ctx, sendTool.name, input);
    await approve(a.u, id, sendTool.name, input);
    // Simulate: claimed, external call in flight, process died.
    await query("UPDATE approvals SET status='executing', claimed_at = now() - interval '1 hour' WHERE id=$1", [id]);
    await query("INSERT INTO tool_executions(workspace_id, task_id, step_id, tool_name, risk_level, input, status, approval_id) VALUES ($1,$2,$3,$4,4,$5,'running',$6)",
      [a.u.workspaceId, a.ctx.taskId, a.ctx.stepId, sendTool.name, input, id]);
    const sendsBefore = effects.send;
    const next = await requestApproval(a.ctx, sendTool.name, input);
    expect(next).not.toBe(id);
    expect(await status(id)).toBe("failed");
    expect((await queryOne<{ summary: string }>("SELECT summary FROM approvals WHERE id=$1", [next]))!.summary).toMatch(/outcome is unknown/);
    expect(effects.send).toBe(sendsBefore);

    const b = await setup();
    const sInput = { title: "Kick-off meeting" };
    const sid = await requestApproval(b.ctx, safeTool.name, sInput);
    await approve(b.u, sid, safeTool.name, sInput);
    await query("UPDATE approvals SET status='executing', claimed_at = now() - interval '1 hour' WHERE id=$1", [sid]);
    const keysBefore = effects.keys.length;
    expect(await run(b.ctx, safeTool.name, sInput)).toMatchObject({ status: "ok" });
    expect(await status(sid)).toBe("executed");
    const key = effects.keys[keysBefore];
    expect(key).toMatch(/^[0-9a-f]{64}$/); // retried with the stable idempotency key the provider deduplicates on
  });

  it("does not run an action another worker is executing right now", async () => {
    const { u, ctx } = await setup();
    const input = { title: "Busy" };
    const id = await requestApproval(ctx, safeTool.name, input);
    await approve(u, id, safeTool.name, input);
    await query("UPDATE approvals SET status='executing', claimed_at = now() WHERE id=$1", [id]);
    const before = effects.safe;
    expect(await run(ctx, safeTool.name, input)).toMatchObject({ status: "blocked" });
    expect(effects.safe).toBe(before);
  });
});
