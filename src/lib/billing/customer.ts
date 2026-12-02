/**
 * The customer's side of billing: what a workspace's owners and admins see on the Billing page, and the requests they
 * send to the platform team (plan, plan change, top-up, cancellation) while no payment provider is connected.
 *
 * - The billing account is the customer's: the organization for a workspace that belongs to one, otherwise the
 *   workspace itself (the same rule as the admin panel and customer_accounts).
 * - Who may see and request: for an organization, its owners and admins; for a standalone workspace, its owner and
 *   admins. Members and viewers never see billing.
 * - Customers see prices and credits only: never tokens, AI call counts, provider costs or margins.
 */
import { query, queryOne, transaction } from "../db";
import { AppError, badRequest, conflict, notFound } from "../errors";
import { audit } from "../audit";
import { platformAudit } from "../platform/audit";
import type { Role } from "../auth/session";
import { creditsByDay, creditsByWorkspace, creditsUsed } from "../usage";
import { getBillingSettings, WALLET_TYPES, type WalletType } from "./settings";
import { balancesOf, ensureBillingAccount, findBillingAccount, grantCredits, lockAccount, type Balances, type CustomerRef } from "./wallets";
import { cancelSubscription, changePlan, liveSubscription, resumeSubscription, subscribe, type Subscription } from "./subscriptions";

// ───────────────────────── Who is the customer, who may manage billing ─────────────────────────

export interface BillingScope { customer: CustomerRef; name: string; workspaceIds: string[] }

/** The billing customer of a workspace, with every workspace its usage counts for. */
export async function billingScopeOf(workspaceId: string): Promise<BillingScope> {
  const ws = await queryOne<{ id: string; name: string; organization_id: string | null; org_name: string | null }>(
    `SELECT w.id, w.name, w.organization_id, o.name AS org_name FROM workspaces w LEFT JOIN organizations o ON o.id = w.organization_id WHERE w.id=$1`, [workspaceId]);
  if (!ws) throw notFound("Workspace not found");
  if (ws.organization_id) {
    const ids = (await query<{ id: string }>("SELECT id FROM workspaces WHERE organization_id=$1", [ws.organization_id])).map((r) => r.id);
    return { customer: { kind: "organization", id: ws.organization_id }, name: ws.org_name ?? "", workspaceIds: ids };
  }
  return { customer: { kind: "workspace", id: ws.id }, name: ws.name, workspaceIds: [ws.id] };
}

/** Organization billing: its owners and admins. Standalone workspace: its owner and admins. */
export async function canManageBilling(userId: string, workspaceId: string, workspaceRole: Role): Promise<boolean> {
  const ws = await queryOne<{ organization_id: string | null }>("SELECT organization_id FROM workspaces WHERE id=$1", [workspaceId]);
  if (!ws) return false;
  if (!ws.organization_id) return workspaceRole === "owner" || workspaceRole === "admin";
  const m = await queryOne<{ role: string }>("SELECT role FROM organization_members WHERE organization_id=$1 AND user_id=$2", [ws.organization_id, userId]);
  return m?.role === "owner" || m?.role === "admin";
}

export async function assertCanManageBilling(userId: string, workspaceId: string, workspaceRole: Role): Promise<void> {
  if (!(await canManageBilling(userId, workspaceId, workspaceRole))) {
    throw new AppError(403, "billing_forbidden", "Only owners and admins of the account can see and manage billing.");
  }
}

// ───────────────────────── The Billing page ─────────────────────────

export interface PublicPlan {
  id: string; key: string; name: string; nameAr: string; description: string; interval: "month" | "year"; priceSar: number;
  creditsPerCycle: number; trialDays: number; trialCredits: number;
}
export interface PublicPackage { id: string; key: string; name: string; nameAr: string; credits: number; priceSar: number; validityDays: number | null }
/** `detail` says where credits came from (rendered in the customer's language), never internal notes. */
export interface CustomerLedgerEntry { id: string; at: Date; type: string; walletType: WalletType; credits: number; balanceAfter: number;
  detail: { source: "trial" | "subscription" | "upgrade" | "topup"; cycle: number | null; packageName: string | null; packageNameAr: string | null } | null }
export interface BillingRequest {
  id: string; kind: "subscribe" | "change_plan" | "topup" | "cancel" | "resume"; status: "pending" | "completed" | "declined" | "withdrawn";
  planName: string | null; planNameAr: string | null; packageName: string | null; packageNameAr: string | null; withTrial: boolean; note: string | null; requester: string; createdAt: Date;
  decidedAt: Date | null; decisionNote: string | null;
}

export interface CustomerBillingView {
  customer: { kind: "organization" | "workspace"; name: string; workspaces: number };
  subscription: (Omit<Subscription, "accountId"> & { plan: PublicPlan | null; periodCredits: { granted: number; remaining: number } }) | null;
  balances: Balances;
  expiring: Array<{ walletType: WalletType; credits: number; expiresAt: Date }>;
  /** Credits used in the usage window (the current billing cycle, or the last 30 days without a plan). */
  usage: { since: Date; until: Date | null; used: number; previous: number; daily: Array<{ day: string; credits: number }>;
    byWorkspace: Array<{ id: string; name: string; credits: number }>; avgPerDay: number; daysOfCreditLeft: number | null };
  plans: PublicPlan[];
  packages: PublicPackage[];
  ledger: CustomerLedgerEntry[];
  requests: BillingRequest[];
  validity: { purchased: number | null; promotional: number | null; enterprise: number | null };
}

const toPlan = (r: { id: string; key: string; name: string; name_ar: string; description: string; billing_interval: "month" | "year"; price_sar: string; credits_per_cycle: string; trial_days: number; trial_credits: string }): PublicPlan => ({
  id: r.id, key: r.key, name: r.name, nameAr: r.name_ar, description: r.description, interval: r.billing_interval, priceSar: Number(r.price_sar),
  creditsPerCycle: Number(r.credits_per_cycle), trialDays: r.trial_days, trialCredits: Number(r.trial_credits),
});

const PLAN_COLS = "id, key, name, name_ar, description, billing_interval, price_sar, credits_per_cycle, trial_days, trial_credits";

export async function customerBillingView(scope: BillingScope): Promise<CustomerBillingView> {
  const accountId = await findBillingAccount(scope.customer);
  const settings = await getBillingSettings();
  const plans = (await query<Parameters<typeof toPlan>[0]>(`SELECT ${PLAN_COLS} FROM billing_plans WHERE status='active' ORDER BY sort, price_sar`)).map(toPlan);
  const packages = (await query<{ id: string; key: string; name: string; name_ar: string; credits: string; price_sar: string; validity_days: number | null }>(
    "SELECT id, key, name, name_ar, credits, price_sar, validity_days FROM topup_packages WHERE status='active' ORDER BY sort, credits")).map((p) => ({
    id: p.id, key: p.key, name: p.name, nameAr: p.name_ar, credits: Number(p.credits), priceSar: Number(p.price_sar),
    validityDays: p.validity_days ?? settings.validityDays.purchased,
  }));

  const sub = accountId ? await liveSubscription(accountId) : null;
  let subscription: CustomerBillingView["subscription"] = null;
  if (sub) {
    const planRow = await queryOne<Parameters<typeof toPlan>[0]>(`SELECT ${PLAN_COLS} FROM billing_plans WHERE id=$1`, [sub.planId]);
    const period = await queryOne<{ granted: string | null; remaining: string | null }>(
      `SELECT sum(granted)::bigint AS granted, sum(remaining) FILTER (WHERE expires_at IS NULL OR expires_at > now())::bigint AS remaining
         FROM credit_lots WHERE source_ref=$1 AND wallet_type='subscription' AND created_at >= $2`, [sub.id, sub.currentPeriodStart]);
    const { accountId: _a, ...rest } = sub;
    void _a;
    subscription = { ...rest, plan: planRow ? toPlan(planRow) : null, periodCredits: { granted: Number(period?.granted ?? 0), remaining: Number(period?.remaining ?? 0) } };
  }

  // Usage window: the current billing period when subscribed, else the last 30 days.
  const since = sub ? sub.currentPeriodStart : new Date(Date.now() - 30 * 86_400_000);
  const spanMs = sub ? sub.currentPeriodEnd.getTime() - sub.currentPeriodStart.getTime() : 30 * 86_400_000;
  const [used, previous, daily, perWs, names] = await Promise.all([
    creditsUsed(scope.workspaceIds, since),
    creditsUsed(scope.workspaceIds, new Date(since.getTime() - spanMs), since),
    creditsByDay(scope.workspaceIds, since),
    creditsByWorkspace(scope.workspaceIds, since),
    query<{ id: string; name: string }>("SELECT id, name FROM workspaces WHERE id = ANY($1::uuid[]) ORDER BY created_at", [scope.workspaceIds]),
  ]);
  const elapsedDays = Math.max(1, (Date.now() - since.getTime()) / 86_400_000);
  const avgPerDay = used / elapsedDays;

  const expiring = accountId ? (await query<{ wallet_type: WalletType; credits: string; expires_at: Date }>(
    `SELECT wallet_type, sum(remaining)::bigint AS credits, expires_at FROM credit_lots
      WHERE account_id=$1 AND remaining > 0 AND expires_at > now() AND expires_at < now() + interval '45 days'
      GROUP BY wallet_type, expires_at ORDER BY expires_at LIMIT 6`, [accountId])).map((r) => ({ walletType: r.wallet_type, credits: Number(r.credits), expiresAt: r.expires_at })) : [];

  const ledger = accountId ? (await query<{ id: string; created_at: Date; entry_type: string; wallet_type: WalletType; amount: string; balance_after: string; ref_type: string | null;
    cycle_kind: string | null; cycle_seq: number | null; pkg_name: string | null; pkg_name_ar: string | null }>(
    `SELECT e.id, e.created_at, e.entry_type, e.wallet_type, e.amount, e.balance_after, e.ref_type,
            e.metadata->>'kind' AS cycle_kind, (e.metadata->>'seq')::int AS cycle_seq, k.name AS pkg_name, k.name_ar AS pkg_name_ar
       FROM credit_ledger_entries e
       LEFT JOIN topup_packages k ON e.ref_type = 'topup_package' AND k.id::text = e.ref_id
      WHERE e.account_id=$1 ORDER BY e.id DESC LIMIT 40`, [accountId])).map((e) => ({
    id: String(e.id), at: e.created_at, type: e.entry_type, walletType: e.wallet_type, credits: Number(e.amount), balanceAfter: Number(e.balance_after),
    // Where the credits came from; manual notes written by the platform team stay internal.
    detail: e.ref_type === "subscription_cycle" && e.entry_type === "grant"
      ? { source: (e.cycle_kind === "trial" ? "trial" : e.cycle_kind === "upgrade" ? "upgrade" : "subscription") as "trial" | "subscription" | "upgrade", cycle: e.cycle_seq, packageName: null, packageNameAr: null }
      : e.ref_type === "topup_package" ? { source: "topup" as const, cycle: null, packageName: e.pkg_name, packageNameAr: e.pkg_name_ar } : null,
  })) : [];

  const balances = accountId ? await balancesOf(accountId) : null;
  return {
    customer: { kind: scope.customer.kind, name: scope.name, workspaces: scope.workspaceIds.length },
    subscription,
    balances: balances ?? { total: 0, byWallet: Object.fromEntries(WALLET_TYPES.map((t) => [t, 0])) as Record<WalletType, number>, nextExpiry: null },
    expiring,
    usage: {
      since, until: sub ? sub.currentPeriodEnd : null, used, previous, daily, avgPerDay: Math.round(avgPerDay),
      byWorkspace: scope.customer.kind === "organization" ? names.map((w) => ({ id: w.id, name: w.name, credits: perWs.get(w.id) ?? 0 })) : [],
      // At the current pace, how long the spendable balance lasts (null when nothing is being used).
      daysOfCreditLeft: avgPerDay >= 1 && balances ? Math.floor(balances.total / avgPerDay) : null,
    },
    plans, packages, ledger,
    requests: accountId ? await listRequests({ accountId, limit: 10 }) : [],
    validity: settings.validityDays,
  };
}

// ───────────────────────── Requests ─────────────────────────

export type RequestKind = BillingRequest["kind"];

interface RequestRow {
  id: string; account_id: string; kind: RequestKind; status: BillingRequest["status"]; plan_name: string | null; plan_name_ar: string | null; package_name: string | null; package_name_ar: string | null; with_trial: boolean;
  note: string | null; requester: string; created_at: Date; decided_at: Date | null; decision_note: string | null;
}

const SELECT_REQ = `SELECT r.*, p.name AS plan_name, p.name_ar AS plan_name_ar, k.name AS package_name, k.name_ar AS package_name_ar FROM billing_requests r
  LEFT JOIN billing_plans p ON p.id = r.plan_id LEFT JOIN topup_packages k ON k.id = r.package_id`;

const toRequest = (r: RequestRow): BillingRequest => ({
  id: r.id, kind: r.kind, status: r.status, planName: r.plan_name, planNameAr: r.plan_name_ar || null, packageName: r.package_name, packageNameAr: r.package_name_ar || null,
  withTrial: r.with_trial, note: r.note,
  requester: r.requester, createdAt: r.created_at, decidedAt: r.decided_at, decisionNote: r.decision_note,
});

export async function listRequests(p: { accountId: string; limit?: number }): Promise<BillingRequest[]> {
  return (await query<RequestRow>(`${SELECT_REQ} WHERE r.account_id=$1 ORDER BY r.created_at DESC LIMIT $2`, [p.accountId, p.limit ?? 20])).map(toRequest);
}

/**
 * A customer's request. Checked against the current subscription so the platform team only receives requests that can
 * be carried out; one open request of each kind at a time.
 */
export async function createRequest(p: {
  scope: BillingScope; workspaceId: string; userId: string; requester: string; ip?: string | null;
  kind: RequestKind; planId?: string | null; packageId?: string | null; withTrial?: boolean; note?: string | null;
}): Promise<BillingRequest> {
  const id = await transaction(async (c) => {
    const accountId = await ensureBillingAccount(p.scope.customer, c);
    await lockAccount(c, accountId);
    const sub = await liveSubscription(accountId, c);
    if (p.kind === "subscribe" || p.kind === "change_plan") {
      if (!p.planId) throw badRequest("Choose a plan.");
      const plan = await queryOne<{ status: string; trial_days: number }>("SELECT status, trial_days FROM billing_plans WHERE id=$1", [p.planId], c);
      if (!plan || plan.status !== "active") throw badRequest("This plan is not available.");
      if (p.kind === "subscribe" && sub) throw conflict("You already have a subscription. Ask for a plan change instead.");
      if (p.kind === "change_plan" && !sub) throw conflict("You have no subscription yet. Choose a plan to subscribe.");
      if (p.kind === "change_plan" && sub?.planId === p.planId) throw badRequest("You are already on this plan.");
      if (p.withTrial && !plan.trial_days) throw badRequest("This plan has no trial.");
    } else if (p.kind === "topup") {
      if (!p.packageId) throw badRequest("Choose a package.");
      const pkg = await queryOne<{ status: string }>("SELECT status FROM topup_packages WHERE id=$1", [p.packageId], c);
      if (!pkg || pkg.status !== "active") throw badRequest("This package is not available.");
    } else if (p.kind === "cancel") {
      if (!sub) throw conflict("You have no subscription to cancel.");
      if (sub.cancelAtPeriodEnd) throw conflict("Your subscription already ends at the end of this period.");
    } else if (p.kind === "resume") {
      if (!sub?.cancelAtPeriodEnd) throw conflict("No cancellation is scheduled.");
    }
    if (await queryOne("SELECT 1 FROM billing_requests WHERE account_id=$1 AND kind=$2 AND status='pending'", [accountId, p.kind], c)) {
      throw conflict("You already have an open request of this kind. Withdraw it first to send a new one.");
    }
    const row = await queryOne<{ id: string }>(
      `INSERT INTO billing_requests(account_id, kind, plan_id, package_id, with_trial, note, requested_by, requester, workspace_id)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9) RETURNING id`,
      [accountId, p.kind, p.kind === "subscribe" || p.kind === "change_plan" ? p.planId : null, p.kind === "topup" ? p.packageId : null,
        p.kind === "subscribe" && Boolean(p.withTrial), p.note?.trim() || null, p.userId, p.requester.slice(0, 254), p.workspaceId], c);
    await audit({ workspaceId: p.workspaceId, userId: p.userId, actorType: "user", action: "billing.request_created", targetType: "billing_request", targetId: row!.id,
      metadata: { kind: p.kind }, ip: p.ip ?? null }, c);
    return row!.id;
  });
  return toRequest((await queryOne<RequestRow>(`${SELECT_REQ} WHERE r.id=$1`, [id]))!);
}

/** The customer withdraws their own open request. */
export async function withdrawRequest(p: { scope: BillingScope; requestId: string; workspaceId: string; userId: string; ip?: string | null }): Promise<void> {
  const accountId = await findBillingAccount(p.scope.customer);
  const r = accountId ? await queryOne<{ id: string }>(
    "UPDATE billing_requests SET status='withdrawn', decided_at=now() WHERE id=$1 AND account_id=$2 AND status='pending' RETURNING id", [p.requestId, accountId]) : null;
  if (!r) throw notFound("No open request found.");
  await audit({ workspaceId: p.workspaceId, userId: p.userId, actorType: "user", action: "billing.request_withdrawn", targetType: "billing_request", targetId: p.requestId, ip: p.ip ?? null });
}

// ───────────────────────── Admin side ─────────────────────────

export interface AdminBillingRequest extends BillingRequest {
  customer: { kind: "organization" | "workspace"; id: string; name: string | null };
  planId: string | null; packageId: string | null; result: Record<string, unknown> | null;
}

export async function listRequestsForAdmin(opts: { status?: BillingRequest["status"] | "all"; limit?: number; id?: string } = {}): Promise<AdminBillingRequest[]> {
  const rows = await query<RequestRow & { kind_c: "organization" | "workspace"; customer_id: string; customer_name: string | null; plan_id: string | null; package_id: string | null; result: Record<string, unknown> | null }>(
    `SELECT r.*, p.name AS plan_name, p.name_ar AS plan_name_ar, k.name AS package_name, k.name_ar AS package_name_ar, a.kind AS kind_c, a.customer_id,
            COALESCE(o.name, w.name) AS customer_name
       FROM billing_requests r JOIN billing_accounts a ON a.id = r.account_id
       LEFT JOIN billing_plans p ON p.id = r.plan_id LEFT JOIN topup_packages k ON k.id = r.package_id
       LEFT JOIN organizations o ON a.kind='organization' AND o.id = a.customer_id
       LEFT JOIN workspaces w ON a.kind='workspace' AND w.id = a.customer_id
      WHERE ($1::text = 'all' OR r.status = $1) AND ($3::uuid IS NULL OR r.id = $3) ORDER BY r.status = 'pending' DESC, r.created_at DESC LIMIT $2`,
    [opts.status ?? "pending", Math.min(Math.max(opts.limit ?? 100, 1), 200), opts.id ?? null]);
  return rows.map((r) => ({ ...toRequest(r), customer: { kind: r.kind_c, id: r.customer_id, name: r.customer_name }, planId: r.plan_id, packageId: r.package_id, result: r.result }));
}

/**
 * Completes a request by applying it with the normal billing operations (audited with the admin's reason), or declines
 * it. A request that can no longer be applied (e.g. the plan was archived) fails and stays open.
 */
export async function decideRequest(p: { requestId: string; decision: "complete" | "decline"; reason: string; actorLabel: string; ip?: string | null; reference?: string | null }): Promise<AdminBillingRequest> {
  if (p.reason.trim().length < 3) throw badRequest("A reason is required.");
  const r = await queryOne<{ id: string; kind: RequestKind; status: string; plan_id: string | null; package_id: string | null; with_trial: boolean; account_id: string; kind_c: "organization" | "workspace"; customer_id: string }>(
    `SELECT r.id, r.kind, r.status, r.plan_id, r.package_id, r.with_trial, r.account_id, a.kind AS kind_c, a.customer_id
       FROM billing_requests r JOIN billing_accounts a ON a.id = r.account_id WHERE r.id=$1`, [p.requestId]);
  if (!r) throw notFound("Request not found");
  if (r.status !== "pending") throw conflict("This request has already been handled.");
  const customer: CustomerRef = { kind: r.kind_c, id: r.customer_id };
  let result: Record<string, unknown> = {};
  if (p.decision === "complete") {
    const actor = { customer, reason: p.reason, actorLabel: p.actorLabel, ip: p.ip ?? null };
    if (r.kind === "subscribe") result = { subscriptionId: (await subscribe({ ...actor, planId: r.plan_id!, withTrial: r.with_trial })).id };
    else if (r.kind === "change_plan") { const c = await changePlan({ ...actor, planId: r.plan_id! }); result = { applied: c.applied, extraCredits: c.extraCredits, proratedSar: c.proratedSar }; }
    else if (r.kind === "topup") { const g = await grantCredits({ ...actor, packageId: r.package_id!, reference: p.reference ?? `request ${r.id}`, idempotencyKey: `request:${r.id}` }); result = { credits: g.credits, lotId: g.lotId }; }
    else if (r.kind === "cancel") { const c = await cancelSubscription({ ...actor, atPeriodEnd: true }); result = { cancelAtPeriodEnd: true, periodEnd: c.subscription?.currentPeriodEnd ?? null }; }
    else if (r.kind === "resume") { await resumeSubscription(actor); result = { resumed: true }; }
  }
  const updated = await queryOne<{ id: string }>(
    `UPDATE billing_requests SET status=$2, decided_at=now(), decision_note=$3, result=$4 WHERE id=$1 AND status='pending' RETURNING id`,
    [r.id, p.decision === "complete" ? "completed" : "declined", p.reason.trim(), result]);
  if (!updated) throw conflict("This request has already been handled.");
  await platformAudit({ actorLabel: p.actorLabel, action: p.decision === "complete" ? "billing.request.completed" : "billing.request.declined",
    targetType: customer.kind, targetId: customer.id, customerRef: customer.id, reason: p.reason, ip: p.ip ?? null, metadata: { requestId: r.id, kind: r.kind, result } });
  return (await listRequestsForAdmin({ status: "all", id: r.id }))[0];
}

/** Pending requests (for the admin panel badge). */
export async function pendingRequestCount(): Promise<number> {
  return (await queryOne<{ n: number }>("SELECT count(*)::int AS n FROM billing_requests WHERE status='pending'"))!.n;
}

