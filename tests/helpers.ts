import { randomUUID } from "node:crypto";
import { query, queryOne } from "@/lib/db";
import { hashPassword } from "@/lib/auth/password";
import { createWorkspace } from "@/lib/auth/session";

export async function makeUser(name = "Test User") {
  const email = `${randomUUID()}@test.local`;
  const u = await queryOne<{ id: string }>(
    "INSERT INTO users(email, name, password_hash) VALUES ($1,$2,$3) RETURNING id",
    [email, name, await hashPassword("password12345")],
  );
  const workspaceId = await createWorkspace(u!.id, `${name}'s workspace`);
  return { userId: u!.id, email, workspaceId };
}

/**
 * Funds a test workspace's wallet (plain makeUser() leaves a fresh workspace at zero balance, same as production
 * before the signup trial grant runs): without this, any real, non-mock model call a test makes would be blocked by
 * enforceCredits before the behaviour under test ever ran. Billing tests that assert exact balances call makeUser()
 * directly instead, so their accounts stay untouched.
 */
export async function fundWorkspace(workspaceId: string, credits = 1_000_000) {
  const { billingScopeOf } = await import("@/lib/billing/customer");
  const { grantCredits } = await import("@/lib/billing/wallets");
  const scope = await billingScopeOf(workspaceId);
  await grantCredits({ customer: scope.customer, walletType: "promotional", amount: credits, expiresAt: null, reason: "test funding", actorLabel: "test" });
}

export async function addMember(workspaceId: string, userId: string, role: string) {
  await query("INSERT INTO workspace_members(workspace_id, user_id, role) VALUES ($1,$2,$3)", [workspaceId, userId, role]);
}

export async function taskState(taskId: string) {
  const task = await queryOne<{ status: string; result: string | null; summary: string | null; error: unknown }>(
    "SELECT status, result, summary, error FROM tasks WHERE id=$1", [taskId],
  );
  const steps = await query<{ step_key: string; agent_slug: string; status: string; output: string | null; attempts: number }>(
    "SELECT step_key, agent_slug, status, output, attempts FROM task_steps WHERE task_id=$1 ORDER BY position", [taskId],
  );
  return { task: task!, steps };
}

/**
 * Records `credits` used by a workspace (optionally by an agent / task), the way metered execution will: a grant covering
 * it, then a consume entry attributed to the workspace. `at` (SQL expression) backdates the usage; the ledger is
 * append-only, so its trigger is switched off for that one update (test database only).
 */
export async function recordCreditUse(workspaceId: string, credits: number, opts: { agentSlug?: string | null; taskId?: string | null; at?: string } = {}) {
  const { billingScopeOf } = await import("@/lib/billing/customer");
  const { consumeCredits, ensureBillingAccount, grantCredits } = await import("@/lib/billing/wallets");
  const scope = await billingScopeOf(workspaceId);
  const accountId = await ensureBillingAccount(scope.customer);
  await grantCredits({ customer: scope.customer, walletType: "promotional", amount: credits, expiresAt: null, reason: "test grant", actorLabel: "test" });
  const r = await consumeCredits({ accountId, amount: credits, refType: "test", refId: randomUUID(), idempotencyKey: randomUUID(),
    usage: { workspaceId, agentSlug: opts.agentSlug ?? null, taskId: opts.taskId ?? null } });
  if (opts.at) {
    await query("ALTER TABLE credit_ledger_entries DISABLE TRIGGER credit_ledger_append_only");
    try { await query(`UPDATE credit_ledger_entries SET created_at = ${opts.at} WHERE operation_id = $1`, [r.operationId]); }
    finally { await query("ALTER TABLE credit_ledger_entries ENABLE TRIGGER credit_ledger_append_only"); }
  }
  return r;
}
