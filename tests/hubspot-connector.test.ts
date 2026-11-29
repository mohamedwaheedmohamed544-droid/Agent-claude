/**
 * API-key connector framework with the HubSpot CRM connector, against a local fake of the HubSpot API:
 * token verification and encrypted storage, CRM tools, classification and clearance, approval gating,
 * rejected-token handling, per-agent integration access and connection health checks.
 * The fake verifies request shape and our handling; it is not evidence that a real HubSpot account works.
 */
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import http from "node:http";
import type { AddressInfo } from "node:net";
import { query, queryOne } from "@/lib/db";
import { connectApiKey, ApiKeyConnectError } from "@/lib/integrations/apikey";
import { checkIntegrationHealth } from "@/lib/integrations/health";
import { listIntegrationCatalog } from "@/lib/integrations/catalog";
import { executeTool } from "@/lib/tools/executor";
import { getTool } from "@/lib/tools/registry";
import { integrationAllowed } from "@/lib/tools/policy";
import { makeUser } from "./helpers";

// Obviously fake token (fits the format check; not shaped like a real HubSpot key).
const GOOD = `fake-test-token-${"x".repeat(24)}`;
const captured: Array<{ method: string; path: string; auth: string | undefined; body: unknown }> = [];
let rejectAll = false;
const replies: Array<{ status: number; body: unknown }> = [];
let server: http.Server;
let savedBase: string | undefined;

beforeAll(async () => {
  server = http.createServer((req, res) => {
    let raw = "";
    req.on("data", (c) => (raw += c));
    req.on("end", () => {
      captured.push({ method: req.method ?? "", path: req.url ?? "", auth: req.headers.authorization, body: raw ? JSON.parse(raw) : null });
      const send = (status: number, body: unknown) => { res.writeHead(status, { "content-type": "application/json" }); res.end(JSON.stringify(body)); };
      if (rejectAll || req.headers.authorization !== `Bearer ${GOOD}`) return send(401, { status: "error", message: "Authentication credentials not found.", category: "INVALID_AUTHENTICATION" });
      if (req.url === "/account-info/v3/details") return send(200, { portalId: 4242, uiDomain: "app.hubspot.com" });
      const next = replies.shift();
      if (next) return send(next.status, next.body);
      return send(200, { results: [] });
    });
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  savedBase = process.env.HUBSPOT_API_BASE;
  process.env.HUBSPOT_API_BASE = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});
afterAll(async () => {
  if (savedBase === undefined) delete process.env.HUBSPOT_API_BASE; else process.env.HUBSPOT_API_BASE = savedBase;
  await new Promise<void>((r) => server.close(() => r()));
});
beforeEach(() => { captured.length = 0; replies.length = 0; rejectAll = false; });

const ctx = (workspaceId: string, extra: Record<string, unknown> = {}) => ({ workspaceId, userId: null, taskId: null, stepId: null, agentSlug: "sales", conversationId: null, ...extra });
const HS_TOOLS = ["hubspot_search_contacts", "hubspot_search_deals", "hubspot_create_contact", "hubspot_update_contact"];

describe("API-key connector: HubSpot", () => {
  it("verifies the token before storing it, encrypts it at rest, and never exposes it", async () => {
    const u = await makeUser();
    await expect(connectApiKey(u.workspaceId, "hubspot", "fake-wrong-token-yyyyyyyyyyyyyyyy", u.userId)).rejects.toBeInstanceOf(ApiKeyConnectError);
    expect(await queryOne("SELECT 1 FROM integrations WHERE workspace_id=$1", [u.workspaceId])).toBeNull();
    await expect(connectApiKey(u.workspaceId, "hubspot", "short", u.userId)).rejects.toMatchObject({ code: "invalid_token" });

    const r = await connectApiKey(u.workspaceId, "hubspot", `  ${GOOD}  `, u.userId);
    expect(r.accountLabel).toBe("Portal 4242");
    const row = await queryOne<{ kind: string; status: string; encrypted_tokens: string; last_checked_at: Date | null }>(
      "SELECT kind, status, encrypted_tokens, last_checked_at FROM integrations WHERE workspace_id=$1 AND provider='hubspot'", [u.workspaceId]);
    expect(row).toMatchObject({ kind: "api_key", status: "connected" });
    expect(row!.encrypted_tokens).not.toContain(GOOD);
    expect(row!.last_checked_at).not.toBeNull();
    const catalog = await listIntegrationCatalog(u.workspaceId);
    const entry = catalog.find((c) => c.provider === "hubspot")!;
    expect(entry).toMatchObject({ kind: "api_key", status: "connected", accountLabel: "Portal 4242" });
    expect(JSON.stringify(catalog)).not.toContain(GOOD);
  });

  it("searches contacts with the stored token and labels CRM data Confidential and untrusted", async () => {
    const u = await makeUser();
    await connectApiKey(u.workspaceId, "hubspot", GOOD, u.userId);
    replies.push({ status: 200, body: { results: [{ id: "101", properties: { email: "sara@example.com", firstname: "Sara", lastname: "Ali", secret_field: "x" } }] } });
    const out = await executeTool("hubspot_search_contacts", { query: "sara" }, ctx(u.workspaceId), HS_TOOLS);
    expect(out.status).toBe("ok");
    const o = (out as { output: { classification: string; notice: string; results: Array<{ id: string; properties: Record<string, unknown> }> } }).output;
    expect(o.classification).toBe("confidential");
    expect(o.notice).toMatch(/untrusted/);
    expect(o.results[0]).toMatchObject({ id: "101", properties: { email: "sara@example.com", firstname: "Sara" } });
    expect(o.results[0].properties).not.toHaveProperty("secret_field");
    const call = captured.find((c) => c.path === "/crm/v3/objects/contacts/search")!;
    expect(call.auth).toBe(`Bearer ${GOOD}`);
    expect(call.body).toMatchObject({ query: "sara", limit: 10 });
  });

  it("gates CRM writes behind approval and de-duplicates by email", async () => {
    const u = await makeUser();
    await connectApiKey(u.workspaceId, "hubspot", GOOD, u.userId);
    const create = getTool("hubspot_create_contact")!;
    expect(create.riskLevel).toBe(3);
    expect(create.preview!({ email: "omar@example.com", firstname: "Omar" })).toMatchObject({ summary: expect.stringContaining("omar@example.com") });
    const gated = await executeTool("hubspot_create_contact", { email: "omar@example.com" }, ctx(u.workspaceId), HS_TOOLS);
    expect(gated).toMatchObject({ status: "blocked", error: expect.stringMatching(/approval/) });
    expect(captured.some((c) => c.path === "/crm/v3/objects/contacts" && c.method === "POST")).toBe(false);

    replies.push({ status: 409, body: { status: "error", message: "Contact already exists. Existing ID: 777", category: "CONFLICT" } });
    const r = await create.handler({ email: "omar@example.com" }, ctx(u.workspaceId));
    expect(r).toMatchObject({ id: "777", deduplicated: true, classification: "confidential" });
    await expect(getTool("hubspot_update_contact")!.input.parseAsync({ id: "abc", properties: { phone: "1" } })).rejects.toThrow();
    await expect(getTool("hubspot_update_contact")!.input.parseAsync({ id: "12", properties: {} })).rejects.toThrow();
  });

  it("marks the connection for reconnection when HubSpot rejects the stored token", async () => {
    const u = await makeUser();
    await connectApiKey(u.workspaceId, "hubspot", GOOD, u.userId);
    rejectAll = true;
    const first = await executeTool("hubspot_search_deals", { query: "renewal" }, ctx(u.workspaceId), HS_TOOLS);
    expect(first).toMatchObject({ status: "error", error: expect.stringMatching(/reconnect/i) });
    expect((await queryOne<{ status: string }>("SELECT status FROM integrations WHERE workspace_id=$1", [u.workspaceId]))!.status).toBe("error");
    captured.length = 0;
    rejectAll = false;
    const second = await executeTool("hubspot_search_deals", { query: "renewal" }, ctx(u.workspaceId), HS_TOOLS);
    expect(second.status).not.toBe("ok"); // not retried against HubSpot until an admin reconnects
    expect(captured.length).toBe(0);
  });

  it("blocks CRM access for agents cleared only for Internal data", async () => {
    const u = await makeUser();
    await connectApiKey(u.workspaceId, "hubspot", GOOD, u.userId);
    const out = await executeTool("hubspot_search_contacts", { query: "x" }, ctx(u.workspaceId), HS_TOOLS, { dataClearance: "internal" });
    expect(out).toMatchObject({ status: "error", error: expect.stringMatching(/Confidential/) });
    expect(captured.some((c) => c.path.includes("/search"))).toBe(false);
  });
});

describe("Per-agent integration access", () => {
  it("allows only listed integrations, including alternatives like google|microsoft", () => {
    expect(integrationAllowed(undefined, ["google"])).toBe(true);
    expect(integrationAllowed("hubspot", null)).toBe(true);
    expect(integrationAllowed("hubspot", ["google"])).toBe(false);
    expect(integrationAllowed("google|microsoft", ["microsoft"])).toBe(true);
    expect(integrationAllowed("google|microsoft", [])).toBe(false);
  });

  it("blocks a tool call when the agent may not use that integration, and audits it", async () => {
    const u = await makeUser();
    await connectApiKey(u.workspaceId, "hubspot", GOOD, u.userId);
    const out = await executeTool("hubspot_search_contacts", { query: "x" }, ctx(u.workspaceId), HS_TOOLS, { integrations: ["google"] });
    expect(out).toMatchObject({ status: "blocked", error: expect.stringContaining("integration not allowed for agent") });
    const a = await queryOne<{ metadata: { reason: string } }>("SELECT metadata FROM audit_logs WHERE workspace_id=$1 AND action='tool.blocked' ORDER BY created_at DESC LIMIT 1", [u.workspaceId]);
    expect(a!.metadata.reason).toBe("integration_not_allowed_for_agent");
  });

  it("removes disallowed integration tools when an agent is compiled", async () => {
    const { compileAgent } = await import("@/lib/agents/runtime");
    const config = {
      nameAr: "م", nameEn: "Sales", roleTitle: "Sales", roleTitleAr: "", description: "", descriptionAr: "", personality: "", color: "#000000", capabilities: [],
      responsibilities: { main: "", instructions: "", expertise: [], deliverables: [], methodology: "", successCriteria: [] },
      ai: { provider: "auto", model: null, tier: "standard", temperature: null, systemInstructions: "", memory: { useWorkspaceMemory: true, useAgentMemory: true, useKnowledgeBase: true, maxContextTokens: 90_000 } },
      tools: ["hubspot_search_contacts", "email_search"], skills: [],
      permissions: { maxRiskLevel: 3, alwaysApproveModify: true, restrictedCategories: [], memoryAccess: "own", integrations: ["google"] },
      relationships: { supervisor: null, delegatesTo: [], collaboratesWith: [] },
    } as unknown as Parameters<typeof compileAgent>[0];
    const c = compileAgent(config, []);
    expect(c.allowedTools).toContain("email_search");
    expect(c.allowedTools).not.toContain("hubspot_search_contacts");
    expect(c.blockedTools).toContainEqual({ name: "hubspot_search_contacts", reason: expect.stringContaining("hubspot") });
  });
});

describe("Connection health monitoring", () => {
  it("re-checks connections, records the check time, and flags a revoked token", async () => {
    const u = await makeUser();
    await connectApiKey(u.workspaceId, "hubspot", GOOD, u.userId);
    await query("UPDATE integrations SET last_checked_at=now() - interval '1 day' WHERE workspace_id=$1", [u.workspaceId]);
    const ok = await checkIntegrationHealth(5, u.workspaceId);
    expect(ok).toEqual([{ workspaceId: u.workspaceId, provider: "hubspot", ok: true }]);

    rejectAll = true;
    const bad = await checkIntegrationHealth(5, u.workspaceId);
    expect(bad[0].ok).toBe(false);
    const row = await queryOne<{ status: string; last_error: string; last_checked_at: Date }>("SELECT status, last_error, last_checked_at FROM integrations WHERE workspace_id=$1", [u.workspaceId]);
    expect(row!.status).toBe("error");
    expect(row!.last_error).toMatch(/rejected/);
    expect(Date.now() - row!.last_checked_at.getTime()).toBeLessThan(60_000);

    rejectAll = false; // the token works again (e.g. a transient revocation was undone): a successful check restores the connection
    await checkIntegrationHealth(5, u.workspaceId);
    expect((await queryOne<{ status: string }>("SELECT status FROM integrations WHERE workspace_id=$1", [u.workspaceId]))!.status).toBe("connected");
  });
});
