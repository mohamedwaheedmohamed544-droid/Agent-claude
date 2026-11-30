/**
 * Observability: every API response carries a correlation id that is stored with the request log and shown in 500
 * responses (without the error's content); reliability metrics count unknown outcomes, recoveries and provider use.
 */
import { beforeAll, describe, expect, it } from "vitest";
import { syncToolRegistry } from "@/lib/tools/registry";
import { NextRequest } from "next/server";
import { publicRoute } from "@/lib/api";
import { query, queryOne } from "@/lib/db";
import { reliabilityMetrics } from "@/lib/observability";
import { makeUser } from "./helpers";

const waitForLog = async (rid: string) => {
  for (let i = 0; i < 50; i++) {
    const row = await queryOne<{ status: number }>("SELECT status FROM api_request_logs WHERE request_id=$1", [rid]);
    if (row) return row;
    await new Promise((r) => setTimeout(r, 20));
  }
  return null;
};

beforeAll(async () => { await syncToolRegistry(); });

describe("Request correlation ids", () => {
  it("returns an id on every response, stores it with the log, and hides internal error details", async () => {
    const handler = publicRoute(async () => { throw new Error("db password=hunter2-secret-value failed"); });
    const res = await handler(new NextRequest("http://localhost/api/test-observability"), { params: Promise.resolve({}) });
    expect(res.status).toBe(500);
    const rid = res.headers.get("x-request-id")!;
    expect(rid).toMatch(/^[0-9a-f-]{36}$/);
    const body = await res.json();
    expect(body.error.requestId).toBe(rid);
    expect(JSON.stringify(body)).not.toContain("hunter2");
    expect(await waitForLog(rid)).toMatchObject({ status: 500 });

    const ok = publicRoute(async () => ({ ok: true }));
    const r2 = await ok(new NextRequest("http://localhost/api/test-observability", { headers: { "x-request-id": "upstream-trace-12345" } }), { params: Promise.resolve({}) });
    expect(r2.headers.get("x-request-id")).toBe("upstream-trace-12345");
    const r3 = await ok(new NextRequest("http://localhost/api/test-observability", { headers: { "x-request-id": "bad id; with spaces" } }), { params: Promise.resolve({}) });
    expect(r3.headers.get("x-request-id")).toMatch(/^[0-9a-f-]{36}$/);
  });
});

describe("Reliability metrics", () => {
  it("counts approvals, unknown outcomes, recoveries and provider usage for one workspace only", async () => {
    const u = await makeUser();
    const other = await makeUser();
    const t = await queryOne<{ id: string }>("INSERT INTO tasks(workspace_id, created_by, title, objective, status, mode) VALUES ($1,$2,'t','o','running','single') RETURNING id", [u.workspaceId, u.userId]);
    await query(`INSERT INTO approvals(workspace_id, task_id, tool_name, risk_level, agent_slug, summary, params, params_hash, created_at)
      VALUES ($1,$2,'send_email',4,'operations','s','{}','h', now() - interval '30 minutes')`, [u.workspaceId, t!.id]);
    await query("INSERT INTO tool_executions(workspace_id, task_id, tool_name, risk_level, input, status) VALUES ($1,$2,'send_email',4,'{}','unknown'),($1,$2,'web_search',1,'{}','succeeded')", [u.workspaceId, t!.id]);
    await query("INSERT INTO audit_logs(workspace_id, actor_type, action, target_type, target_id) VALUES ($1,'system','task.recovered','task',$2)", [u.workspaceId, t!.id]);
    await query(`INSERT INTO usage_records(workspace_id, model, purpose, prompt_tokens, completion_tokens, cost_usd, latency_ms, success, provider, fallback_from)
      VALUES ($1,'m','t',100,20,0.01,800,true,'openai',NULL),($1,'m','t',0,0,0,30000,false,'anthropic',NULL),($1,'m','t',50,10,0.005,400,true,'google','anthropic/m')`, [u.workspaceId]);
    await query("INSERT INTO tool_executions(workspace_id, tool_name, risk_level, input, status) VALUES ($1,'send_email',4,'{}','unknown')", [other.workspaceId]);

    const m = await reliabilityMetrics(u.workspaceId);
    expect(m.approvals.pending).toBe(1);
    expect(m.approvals.oldestPendingMinutes).toBeGreaterThanOrEqual(29);
    expect(m.executions).toMatchObject({ unknownOutcome: 1, succeeded: 1 });
    expect(m.workerRecoveries).toBe(1);
    const byProvider = Object.fromEntries(m.providers.map((p) => [p.provider, p]));
    expect(byProvider.anthropic).toMatchObject({ calls: 1, failures: 1 });
    expect(byProvider.google).toMatchObject({ calls: 1, fallbacks: 1, promptTokens: 50 });
    expect(byProvider.openai.p50LatencyMs).toBe(800);
  });
});
