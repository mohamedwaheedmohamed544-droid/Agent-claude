/**
 * Customer side of billing: who may see it, what the Billing page shows (prices, credits and tokens — never provider
 * costs or margins), requests from customers and completing / declining them in the admin panel, and token usage.
 * Real PostgreSQL.
 */
import { describe, expect, it } from "vitest";
import { randomUUID } from "node:crypto";
import { query } from "@/lib/db";
import { createPlan, createPackage } from "@/lib/billing/catalog";
import { billingScopeOf, canManageBilling, createRequest, customerBillingView, decideRequest, listRequestsForAdmin, withdrawRequest } from "@/lib/billing/customer";
import { balancesOf, consumeCredits, ensureBillingAccount } from "@/lib/billing/wallets";
import { liveSubscription, subscribe } from "@/lib/billing/subscriptions";
import { tokenTotals, tokensByCategory } from "@/lib/usage";
import { addOrgMember, createOrganization, createOrgWorkspace } from "@/lib/organizations";
import { verifyPlatformAudit } from "@/lib/platform/audit";
import { addMember, makeUser } from "./helpers";

const ADMIN = { actorLabel: "admin-panel", reason: "test" };
const key = (p: string) => `${p}-${randomUUID().slice(0, 8)}`;
const plan = (over: Partial<Parameters<typeof createPlan>[0]> = {}) =>
  createPlan({ key: key("plan"), name: "Pro", nameAr: "احترافي", interval: "month", priceSar: 350, creditsPerCycle: 10_000, status: "active", ...ADMIN, ...over });

async function usage(workspaceId: string, purpose: string, input: number, output: number, costUsd = 1.23) {
  await query("INSERT INTO usage_records(workspace_id, model, purpose, prompt_tokens, completion_tokens, cost_usd) VALUES ($1,'m',$2,$3,$4,$5)", [workspaceId, purpose, input, output, costUsd]);
}

describe("Who may manage billing", () => {
  it("is the owner and admins of a standalone workspace, never members or viewers", async () => {
    const owner = await makeUser("Owner");
    const member = await makeUser("Member");
    await addMember(owner.workspaceId, member.userId, "member");
    expect(await canManageBilling(owner.userId, owner.workspaceId, "owner")).toBe(true);
    expect(await canManageBilling(member.userId, owner.workspaceId, "admin")).toBe(true);
    expect(await canManageBilling(member.userId, owner.workspaceId, "member")).toBe(false);
    expect(await canManageBilling(member.userId, owner.workspaceId, "viewer")).toBe(false);
  });

  it("is the organization's owners and admins for its workspaces (one shared account)", async () => {
    const owner = await makeUser("Org Owner");
    const orgId = (await createOrganization(owner.userId, `Acme ${randomUUID().slice(0, 4)}`)).id;
    const ws1 = await createOrgWorkspace(orgId, owner.userId, "Sales");
    const ws2 = await createOrgWorkspace(orgId, owner.userId, "Ops");
    const wsAdmin = await makeUser("WS admin");
    await addMember(ws1, wsAdmin.userId, "admin");
    const orgMember = await makeUser("Org member");
    await addOrgMember(orgId, owner.userId, orgMember.email, "member");
    expect(await canManageBilling(owner.userId, ws1, "admin")).toBe(true);
    expect(await canManageBilling(wsAdmin.userId, ws1, "admin")).toBe(false); // a workspace admin is not an account admin
    expect(await canManageBilling(orgMember.userId, ws1, "member")).toBe(false);
    const scope = await billingScopeOf(ws2);
    expect(scope.customer).toEqual({ kind: "organization", id: orgId });
    expect(scope.workspaceIds.sort()).toEqual([ws1, ws2].sort());
  });
});

describe("Billing page", () => {
  it("shows plan, credits and token usage for the whole account, and no provider cost or margin", async () => {
    const u = await makeUser();
    const p = await plan({ creditsPerCycle: 5_000 });
    await createPackage({ key: key("pkg"), name: "Boost", credits: 2_000, priceSar: 20, status: "active", ...ADMIN });
    const sub = await subscribe({ customer: { kind: "workspace", id: u.workspaceId }, planId: p.id, ...ADMIN });
    await consumeCredits({ accountId: sub.accountId, amount: 1_200, refType: "test", refId: "1", idempotencyKey: randomUUID() });
    await usage(u.workspaceId, "agent_step", 9_000, 1_000);
    await usage(u.workspaceId, "planning", 1_500, 500);
    await usage(u.workspaceId, "web_search", 300, 200);

    const view = await customerBillingView(await billingScopeOf(u.workspaceId));
    expect(view.subscription).toMatchObject({ planId: p.id, status: "active", periodCredits: { granted: 5_000, remaining: 3_800 } });
    expect(view.balances.total).toBe(3_800);
    expect(view.usage.totals).toEqual({ inputTokens: 10_800, outputTokens: 1_700, totalTokens: 12_500, calls: 3 });
    expect(view.usage.byCategory).toEqual([
      { category: "agent_work", tokens: 10_000, calls: 1 }, { category: "coordination", tokens: 2_000, calls: 1 }, { category: "research", tokens: 500, calls: 1 }]);
    expect(view.plans.some((x) => x.id === p.id)).toBe(true);
    expect(view.packages.some((x) => x.name === "Boost")).toBe(true);
    expect(view.ledger.map((e) => e.type)).toEqual(["consume", "grant"]);
    // Customers never see provider prices, margins or internal admin notes.
    const json = JSON.stringify(view);
    expect(json).not.toMatch(/usd|cost|margin|economics|revenuePerCredit/i);
  });
});

describe("Requests", () => {
  it("validates against the current subscription and allows one open request per kind", async () => {
    const u = await makeUser();
    const scope = await billingScopeOf(u.workspaceId);
    const p = await plan();
    const base = { scope, workspaceId: u.workspaceId, userId: u.userId, requester: u.email };
    await expect(createRequest({ ...base, kind: "change_plan", planId: p.id })).rejects.toThrow(/no subscription/);
    await expect(createRequest({ ...base, kind: "cancel" })).rejects.toThrow(/no subscription/);
    const r = await createRequest({ ...base, kind: "subscribe", planId: p.id, note: "PO 4411" });
    expect(r).toMatchObject({ kind: "subscribe", status: "pending", planName: "Pro", note: "PO 4411" });
    await expect(createRequest({ ...base, kind: "subscribe", planId: p.id })).rejects.toThrow(/open request/);
    const draft = await plan({ status: "draft" });
    await expect(createRequest({ ...base, kind: "topup", packageId: randomUUID() })).rejects.toThrow(/not available/);
    await expect(createRequest({ ...base, kind: "subscribe", planId: draft.id })).rejects.toThrow(/not available|open request/);
    await withdrawRequest({ scope, requestId: r.id, workspaceId: u.workspaceId, userId: u.userId });
    await expect(withdrawRequest({ scope, requestId: r.id, workspaceId: u.workspaceId, userId: u.userId })).rejects.toThrow(/No open request/);
    // Another customer cannot withdraw it.
    const other = await makeUser();
    const r2 = await createRequest({ ...base, kind: "subscribe", planId: p.id });
    await expect(withdrawRequest({ scope: await billingScopeOf(other.workspaceId), requestId: r2.id, workspaceId: other.workspaceId, userId: other.userId })).rejects.toThrow(/No open request/);
  });

  it("completing applies the request with the normal billing operation, once, and is audited", async () => {
    const u = await makeUser();
    const scope = await billingScopeOf(u.workspaceId);
    const base = { scope, workspaceId: u.workspaceId, userId: u.userId, requester: u.email };
    const p = await plan({ trialDays: 7, trialCredits: 100 });
    const sub = await createRequest({ ...base, kind: "subscribe", planId: p.id, withTrial: true });
    expect((await listRequestsForAdmin()).some((x) => x.id === sub.id)).toBe(true);
    const done = await decideRequest({ requestId: sub.id, decision: "complete", reason: "Paid by transfer", actorLabel: "admin-panel" });
    expect(done.status).toBe("completed");
    const accountId = await ensureBillingAccount(scope.customer);
    expect(await liveSubscription(accountId)).toMatchObject({ planId: p.id, status: "trialing" });
    await expect(decideRequest({ requestId: sub.id, decision: "complete", reason: "again", actorLabel: "admin-panel" })).rejects.toThrow(/already been handled/);

    const pkg = await createPackage({ key: key("pkg"), name: "Boost", credits: 3_000, priceSar: 30, status: "active", ...ADMIN });
    const top = await createRequest({ ...base, kind: "topup", packageId: pkg.id });
    await decideRequest({ requestId: top.id, decision: "complete", reason: "Paid", reference: "TRX-9", actorLabel: "admin-panel" });
    expect((await balancesOf(accountId)).byWallet.purchased).toBe(3_000);

    const cancel = await createRequest({ ...base, kind: "cancel" });
    const declined = await decideRequest({ requestId: cancel.id, decision: "decline", reason: "Please contact your account manager", actorLabel: "admin-panel" });
    expect(declined).toMatchObject({ status: "declined", decisionNote: "Please contact your account manager" });
    expect((await liveSubscription(accountId))!.cancelAtPeriodEnd).toBe(false);

    const actions = (await query<{ action: string }>("SELECT action FROM platform_audit_log WHERE customer_ref=$1 ORDER BY id", [u.workspaceId])).map((r) => r.action);
    expect(actions).toEqual(expect.arrayContaining(["billing.subscription.created", "billing.request.completed", "billing.topup.recorded", "billing.request.declined"]));
    expect((await verifyPlatformAudit()).ok).toBe(true);
    const ws = (await query<{ action: string }>("SELECT action FROM audit_logs WHERE workspace_id=$1 AND action LIKE 'billing.%'", [u.workspaceId])).map((r) => r.action);
    expect(ws.filter((a) => a === "billing.request_created")).toHaveLength(3);
  });

  it("a plan change request applies an upgrade now", async () => {
    const u = await makeUser();
    const scope = await billingScopeOf(u.workspaceId);
    const small = await plan({ priceSar: 100, creditsPerCycle: 1_000 });
    const big = await plan({ priceSar: 300, creditsPerCycle: 3_000 });
    await subscribe({ customer: scope.customer, planId: small.id, ...ADMIN });
    const r = await createRequest({ scope, workspaceId: u.workspaceId, userId: u.userId, requester: u.email, kind: "change_plan", planId: big.id });
    await decideRequest({ requestId: r.id, decision: "complete", reason: "Approved", actorLabel: "admin-panel" });
    const accountId = await ensureBillingAccount(scope.customer);
    expect(await liveSubscription(accountId)).toMatchObject({ planId: big.id });
    expect((await balancesOf(accountId)).byWallet.subscription).toBe(3_000);
  });
});

describe("Token usage", () => {
  it("totals and categories cover every workspace of an organization", async () => {
    const owner = await makeUser("Org Owner");
    const orgId = (await createOrganization(owner.userId, `Usage ${randomUUID().slice(0, 4)}`)).id;
    const a = await createOrgWorkspace(orgId, owner.userId, "A");
    const b = await createOrgWorkspace(orgId, owner.userId, "B");
    await usage(a, "agent_step", 100, 50);
    await usage(b, "skill:summarize", 40, 10);
    await usage(b, "memory_embedding", 25, 0);
    await usage(b, "meeting_statement", 5, 5);
    const since = new Date(Date.now() - 60_000);
    expect(await tokenTotals([a, b], since)).toEqual({ inputTokens: 170, outputTokens: 65, totalTokens: 235, calls: 4 });
    expect(await tokensByCategory([a, b], since)).toEqual([
      { category: "agent_work", tokens: 150, calls: 1 }, { category: "skills", tokens: 50, calls: 1 },
      { category: "knowledge", tokens: 25, calls: 1 }, { category: "meetings", tokens: 10, calls: 1 }]);
  });
});
