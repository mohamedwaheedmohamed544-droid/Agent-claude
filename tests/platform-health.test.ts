/**
 * Platform health (Super Admin blueprint, Phase 1 step 6): platform-wide queue, activity and errors; configuration
 * presence without values; encryption only when allowed. Real PostgreSQL, mock AI.
 */
import { describe, expect, it, vi } from "vitest";
import { randomUUID } from "node:crypto";
import { query } from "@/lib/db";
import { configurationPresence, platformHealth } from "@/lib/platform/health";
import { makeUser } from "./helpers";

describe("Configuration presence", () => {
  it("reports booleans only, never values", () => {
    const secret = `sk-test-${randomUUID()}`;
    const cfg = configurationPresence({ ANTHROPIC_API_KEY: secret, OPENAI_API_KEY: "" });
    expect(cfg.ANTHROPIC_API_KEY).toBe(true);
    expect(cfg.OPENAI_API_KEY).toBe(false);
    expect(Object.values(cfg).every((v) => typeof v === "boolean")).toBe(true);
    expect(JSON.stringify(cfg)).not.toContain(secret);
  });
});

describe("Platform health", () => {
  it("counts the queue, stalled tasks and their customers across all workspaces", async () => {
    const before = (await platformHealth({ includeEncryption: false })).queue!;
    const a = await makeUser("A");
    const b = await makeUser("B");
    const ins = (ws: string, uid: string, status: string, stalled = false) => query(
      `INSERT INTO tasks(workspace_id, created_by, title, objective, status, updated_at) VALUES ($1,$2,'t','t',$3, ${stalled ? "now() - interval '10 minutes'" : "now()"})`, [ws, uid, status]);
    await ins(a.workspaceId, a.userId, "running");
    await ins(a.workspaceId, a.userId, "running", true);
    await ins(b.workspaceId, b.userId, "planned", true);
    await ins(b.workspaceId, b.userId, "waiting_approval");
    const q = (await platformHealth({ includeEncryption: false })).queue!;
    expect(q.running - before.running).toBe(2);
    expect(q.planned - before.planned).toBe(1);
    expect(q.waitingApproval - before.waitingApproval).toBe(1);
    expect(q.stalled - before.stalled).toBe(2);
    expect(q.stalledWorkspaces - before.stalledWorkspaces).toBe(2);
  });

  it("groups server errors of the last 24 hours with the number of customers affected", async () => {
    const route = `/api/test-${randomUUID().slice(0, 8)}`;
    const a = await makeUser("A");
    const b = await makeUser("B");
    await query(`INSERT INTO api_request_logs(workspace_id, method, route, status, duration_ms, created_at) VALUES
      ($1,'GET',$3,500,5,now()), ($2,'GET',$3,500,5,now()), ($2,'GET',$3,500,5,now()), ($1,'GET',$3,500,5,now() - interval '2 days'), ($1,'GET',$3,404,5,now())`,
      [a.workspaceId, b.workspaceId, route]);
    const row = (await platformHealth({ includeEncryption: false })).serverErrors24h.find((e) => e.route === route);
    expect(row).toEqual({ route, status: 500, n: 3, workspaces: 2 });
  });

  it("includes encryption status only when allowed, and never a secret value", async () => {
    const secret = `sk-ant-${randomUUID()}`;
    vi.stubEnv("ANTHROPIC_API_KEY", secret);
    try {
      const without = await platformHealth({ includeEncryption: false });
      expect(without.encryption).toBeNull();
      const withKeys = await platformHealth({ includeEncryption: true });
      expect(withKeys.encryption).toMatchObject({ configured: true });
      expect(withKeys.configuration.ANTHROPIC_API_KEY).toBe(true);
      const json = JSON.stringify(withKeys);
      expect(json).not.toContain(secret);
      expect(json).not.toContain(process.env.NEXUS_ENCRYPTION_KEY!);
      expect(json).not.toMatch(/postgres:\/\//);
      expect(withKeys.database).toMatchObject({ ok: true, migrations: expect.any(Number) });
      expect(withKeys.ai.providers.every((p) => !("approved" in p))).toBe(true); // platform view: no workspace policy
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it("reports 24-hour activity", async () => {
    const before = (await platformHealth({ includeEncryption: false })).activity24h!;
    const a = await makeUser("A");
    await query("INSERT INTO usage_records(workspace_id, model, purpose, prompt_tokens, completion_tokens, cost_usd, success) VALUES ($1,'m','step',1,1,0.5,true), ($1,'m','step',1,1,0.25,false)", [a.workspaceId]);
    const after = (await platformHealth({ includeEncryption: false })).activity24h!;
    expect(after.aiCalls - before.aiCalls).toBe(2);
    expect(after.aiFailures - before.aiFailures).toBe(1);
    expect(after.costUsd - before.costUsd).toBeCloseTo(0.75);
  });
});
