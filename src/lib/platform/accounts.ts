/**
 * Customer account states (Super Admin blueprint, Phase 1 step 8).
 *
 * - trial / active: everything works (trial shows its end date).
 * - past_due: everything works; customers see a warning.
 * - suspended / cancelled: customers can still sign in, read and export their data, request deletion and stop work,
 *   but nothing new starts: writes are refused, running tasks pause, no task, schedule, webhook, tool call or AI call
 *   runs. Nothing is deleted. Reactivating restores everything; paused tasks are resumed by the customer.
 *
 * A workspace's state is its organization's state, or its own when it belongs to no organization. No row = active.
 * Reads go through a 10-second per-workspace cache (cleared on this instance when a state changes).
 */
import { query, queryOne, transaction } from "../db";
import { AppError, badRequest, notFound } from "../errors";
import { audit } from "../audit";
import { platformAudit } from "./audit";

export const ACCOUNT_STATUSES = ["trial", "active", "past_due", "suspended", "cancelled"] as const;
export type AccountStatus = (typeof ACCOUNT_STATUSES)[number];
const BLOCKING: readonly AccountStatus[] = ["suspended", "cancelled"];
export const isBlocking = (s: AccountStatus) => BLOCKING.includes(s);

export interface WorkspaceAccount { status: AccountStatus; reason: string | null; trialEndsAt: Date | null }

const TTL_MS = 10_000;
const cache = new Map<string, { at: number; value: WorkspaceAccount }>();
export function resetAccountStatusCache() { cache.clear(); }

export async function workspaceAccount(workspaceId: string): Promise<WorkspaceAccount> {
  const hit = cache.get(workspaceId);
  if (hit && Date.now() - hit.at < TTL_MS) return hit.value;
  const r = await queryOne<{ status: AccountStatus | null; reason: string | null; trial_ends_at: Date | null }>(
    `SELECT a.status, a.reason, a.trial_ends_at FROM workspaces w
       LEFT JOIN customer_accounts a ON (a.kind = 'organization' AND a.customer_id = w.organization_id)
                                     OR (a.kind = 'workspace' AND a.customer_id = w.id AND w.organization_id IS NULL)
      WHERE w.id = $1`, [workspaceId]);
  const value: WorkspaceAccount = { status: r?.status ?? "active", reason: r?.reason ?? null, trialEndsAt: r?.trial_ends_at ?? null };
  cache.set(workspaceId, { at: Date.now(), value });
  return value;
}

/** What the customer's app needs to show a banner (no reason text: that is for platform staff). */
export async function accountForSession(workspaceId: string): Promise<{ status: AccountStatus; trialEndsAt: string | null }> {
  const a = await workspaceAccount(workspaceId);
  return { status: a.status, trialEndsAt: a.trialEndsAt ? a.trialEndsAt.toISOString() : null };
}

export async function isAccountBlocked(workspaceId: string): Promise<boolean> {
  return isBlocking((await workspaceAccount(workspaceId)).status);
}

/** Throws 403 account_suspended while the workspace's account is suspended or cancelled. */
export async function assertAccountActive(workspaceId: string): Promise<void> {
  const a = await workspaceAccount(workspaceId);
  if (isBlocking(a.status)) {
    throw new AppError(403, "account_suspended", a.status === "cancelled"
      ? "This account is cancelled. You can still view and export your data; contact support to reactivate it."
      : "This account is suspended. You can still view and export your data; contact support to restore it.", { status: a.status });
  }
}

/** Workspaces a customer covers: an organization's workspaces, or the single unattached workspace. */
async function customerWorkspaces(kind: "organization" | "workspace", id: string): Promise<string[] | null> {
  if (kind === "organization") {
    if (!(await queryOne("SELECT 1 FROM organizations WHERE id=$1", [id]))) return null;
    return (await query<{ id: string }>("SELECT id FROM workspaces WHERE organization_id=$1", [id])).map((r) => r.id);
  }
  return (await queryOne("SELECT 1 FROM workspaces WHERE id=$1 AND organization_id IS NULL", [id])) ? [id] : null;
}

/**
 * Changes a customer's account state (permission checked by the caller). Suspending or cancelling also asks every
 * planned or running task of the customer to pause. Recorded in the platform audit log (with the reason) and in each
 * workspace's own activity log, in one transaction.
 */
export async function setCustomerAccountStatus(a: {
  kind: "organization" | "workspace"; id: string; status: AccountStatus; reason: string; trialEndsAt?: Date | null;
  /** Customer-account user who acted (null for the admin panel or the command line), and the label recorded in the audit log. */
  actorUserId?: string | null; actorLabel?: string; ip?: string | null;
}): Promise<{ status: AccountStatus; pausedTasks: number }> {
  if (!(ACCOUNT_STATUSES as readonly string[]).includes(a.status)) throw badRequest("Unknown account status");
  if (a.status === "trial" && !a.trialEndsAt) throw badRequest("A trial needs an end date");
  const workspaces = await customerWorkspaces(a.kind, a.id);
  if (!workspaces) throw notFound("Customer not found");
  const result = await transaction(async (c) => {
    const before = await queryOne<{ status: AccountStatus }>("SELECT status FROM customer_accounts WHERE kind=$1 AND customer_id=$2 FOR UPDATE", [a.kind, a.id], c);
    const from = before?.status ?? "active";
    await query(
      `INSERT INTO customer_accounts(kind, customer_id, status, reason, trial_ends_at, updated_by, updated_at) VALUES ($1,$2,$3,$4,$5,$6, now())
       ON CONFLICT (kind, customer_id) DO UPDATE SET status=EXCLUDED.status, reason=EXCLUDED.reason, trial_ends_at=EXCLUDED.trial_ends_at,
         updated_by=EXCLUDED.updated_by, updated_at=now()`,
      [a.kind, a.id, a.status, a.reason, a.status === "trial" ? a.trialEndsAt : null, a.actorUserId ?? null], c);
    let pausedTasks = 0;
    if (isBlocking(a.status) && workspaces.length) {
      pausedTasks = (await query("UPDATE tasks SET pause_requested=true, updated_at=now() WHERE workspace_id = ANY($1::uuid[]) AND status IN ('planned','running') RETURNING 1",
        [workspaces], c)).length;
    }
    await platformAudit({ actorUserId: a.actorUserId ?? null, actorLabel: a.actorLabel, action: "platform.account.status_changed", targetType: a.kind, targetId: a.id, customerRef: a.id,
      reason: a.reason, ip: a.ip, metadata: { from, to: a.status, trialEndsAt: a.trialEndsAt ?? null, pausedTasks } }, c);
    for (const ws of workspaces) {
      await audit({ workspaceId: ws, actorType: "system", action: "account.status_changed", targetType: "workspace", targetId: ws, metadata: { from, to: a.status } }, c);
    }
    return { status: a.status, pausedTasks };
  });
  for (const ws of workspaces) cache.delete(ws);
  return result;
}
