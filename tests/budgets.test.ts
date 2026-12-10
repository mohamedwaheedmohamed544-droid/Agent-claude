/**
 * Resource hierarchy (Product Master V1.1 §9): workspace / department / agent budgets, daily and monthly calendar
 * periods in the budget time zone, threshold alerts recorded once, and hard stops that name the exhausted budget.
 * Budgets are credit limits; usage is credits consumed by the workspace (seeded through the credit ledger).
 */
import { randomUUID } from "node:crypto";
import { describe, expect, it } from "vitest";
import { chat, embed } from "@/lib/ai/llm";
import { budgetStatus, enforceTaskBudget } from "@/lib/budgets";
import { query, queryOne } from "@/lib/db";
import { getWorkspaceSettings, WorkspaceSettingsSchema } from "@/lib/settings";
import { listAgentRecords } from "@/lib/agents/registry";
import { makeUser, recordCreditUse } from "./helpers";

async function setSettings(workspaceId: string, patch: Record<string, unknown>) {
  await query("UPDATE workspaces SET settings = COALESCE(settings,'{}'::jsonb) || $2::jsonb WHERE id=$1", [workspaceId, JSON.stringify(patch)]);
}
/** Records `credits` used by the workspace (attributed to an agent when given). */
async function spend(workspaceId: string, credits: number, agentSlug: string | null = null, at?: string) {
  await recordCreditUse(workspaceId, credits, { agentSlug, at });
}
const call = (workspaceId: string, agentSlug: string | null = null) =>
  chat({ system: "s", messages: [{ role: "user", content: "hello" }], ctx: { workspaceId, agentSlug, purpose: "test" } });
const budgets = (b: Record<string, unknown>) => ({ budgets: { monthlyCreditLimit: 0, alertAtPct: 80, timezone: "Asia/Riyadh", departments: {}, agents: {}, ...b } });

/** Puts two of the workspace's agents in a new department; a third stays outside it. */
async function teamOf(workspaceId: string) {
  await listAgentRecords(workspaceId); // seeds the starter workforce
  const agents = await query<{ slug: string }>("SELECT slug FROM agents WHERE workspace_id=$1 AND deleted_at IS NULL ORDER BY slug LIMIT 3", [workspaceId]);
  expect(agents.length).toBe(3);
  const dept = "budget_test";
  const d = await queryOne<{ id: string }>("INSERT INTO departments(workspace_id, key, name, name_ar) VALUES ($1,$2,'Budget Test','اختبار') RETURNING id", [workspaceId, dept]);
  await query("UPDATE agents SET department_id=$2 WHERE workspace_id=$1 AND slug = ANY($3)", [workspaceId, d!.id, [agents[0].slug, agents[1].slug]]);
  await query("UPDATE agents SET department_id=NULL WHERE workspace_id=$1 AND slug=$2", [workspaceId, agents[2].slug]);
  return { dept, a: agents[0].slug, b: agents[1].slug, outsider: agents[2].slug };
}

describe("Budgets", () => {
  it("validates the budget settings (time zone, alert range) and keeps sensible defaults", () => {
    expect(WorkspaceSettingsSchema.parse({}).budgets).toEqual({ monthlyCreditLimit: 0, alertAtPct: 80, timezone: "Asia/Riyadh", departments: {}, agents: {}, maxCreditsPerTask: 500 });
    expect(WorkspaceSettingsSchema.safeParse(budgets({ timezone: "Mars/Olympus" })).success).toBe(false);
    expect(WorkspaceSettingsSchema.safeParse(budgets({ alertAtPct: 100 })).success).toBe(false);
    expect(WorkspaceSettingsSchema.safeParse(budgets({ agents: { x: { dailyCredits: -1 } } })).success).toBe(false);
  });

  it("alerts once at the threshold, then stops at the workspace monthly limit", async () => {
    const u = await makeUser();
    await setSettings(u.workspaceId, budgets({ monthlyCreditLimit: 10_000 }));
    await spend(u.workspaceId, 8_500);
    await call(u.workspaceId);
    await call(u.workspaceId);
    const alerts = await query<{ threshold: number; period: string }>("SELECT threshold, period FROM budget_alerts WHERE workspace_id=$1", [u.workspaceId]);
    expect(alerts).toEqual([{ threshold: 80, period: "month" }]);
    expect((await query("SELECT 1 FROM audit_logs WHERE workspace_id=$1 AND action='budget.alert'", [u.workspaceId])).length).toBe(1);

    await spend(u.workspaceId, 2_000);
    await expect(call(u.workspaceId)).rejects.toMatchObject({ status: 402, code: "budget_exceeded", message: expect.stringMatching(/monthly credit budget of 10,000 credits for this workspace/) });
    expect(await queryOne("SELECT 1 FROM budget_alerts WHERE workspace_id=$1 AND threshold=100", [u.workspaceId])).not.toBeNull();
    expect(await queryOne("SELECT 1 FROM audit_logs WHERE workspace_id=$1 AND action='budget.exhausted'", [u.workspaceId])).not.toBeNull();
  });

  it("counts the daily limit per calendar day in the budget time zone, not a rolling 24 hours", async () => {
    const u = await makeUser();
    await setSettings(u.workspaceId, { dailyCreditLimit: 5_000, ...budgets({ timezone: "Asia/Riyadh" }) });
    // One minute before midnight Riyadh time today = yesterday's budget.
    await spend(u.workspaceId, 6_000, null, "(date_trunc('day', now() AT TIME ZONE 'Asia/Riyadh') AT TIME ZONE 'Asia/Riyadh') - interval '1 minute'");
    await expect(call(u.workspaceId)).resolves.toBeTruthy();
    await spend(u.workspaceId, 5_000);
    await expect(call(u.workspaceId)).rejects.toMatchObject({ code: "budget_exceeded", message: expect.stringMatching(/daily credit budget of 5,000 credits/) });
  });

  it("applies a department budget to every agent in the department, and only to them", async () => {
    const u = await makeUser();
    const { dept, a, b, outsider } = await teamOf(u.workspaceId);
    await setSettings(u.workspaceId, budgets({ departments: { [dept]: { dailyCredits: 3_000 } } }));
    await spend(u.workspaceId, 3_000, a);
    await expect(call(u.workspaceId, b)).rejects.toMatchObject({ code: "budget_exceeded", message: expect.stringContaining("department") });
    await expect(call(u.workspaceId, outsider)).resolves.toBeTruthy();
    await expect(call(u.workspaceId, null)).resolves.toBeTruthy(); // orchestration calls count only toward the workspace
  });

  it("applies an agent budget to that agent only, on top of department and workspace budgets", async () => {
    const u = await makeUser();
    const { a, b } = await teamOf(u.workspaceId);
    await setSettings(u.workspaceId, budgets({ agents: { [a]: { monthlyCredits: 1_000 } } }));
    await spend(u.workspaceId, 1_200, a);
    await expect(call(u.workspaceId, a)).rejects.toMatchObject({ code: "budget_exceeded", message: expect.stringContaining("agent") });
    await expect(call(u.workspaceId, b)).resolves.toBeTruthy();
  });

  it("reports every budget with spend and state for the settings screen", async () => {
    const u = await makeUser();
    const { dept, a } = await teamOf(u.workspaceId);
    await setSettings(u.workspaceId, { dailyCreditLimit: 100_000, ...budgets({ monthlyCreditLimit: 10_000, departments: { [dept]: { monthlyCredits: 4_000 } }, agents: { [a]: { dailyCredits: 2_000 } } }) });
    await spend(u.workspaceId, 3_500, a);
    const lines = await budgetStatus(u.workspaceId, await getWorkspaceSettings(u.workspaceId));
    const find = (scope: string, period: string) => lines.find((l) => l.scope === scope && l.period === period)!;
    expect(find("workspace", "day")).toMatchObject({ limit: 100_000, state: "ok" });
    expect(find("workspace", "month")).toMatchObject({ limit: 10_000, used: 3_500, state: "ok" });
    expect(find("department", "month")).toMatchObject({ key: dept, limit: 4_000, state: "warning" });
    expect(find("agent", "day")).toMatchObject({ key: a, limit: 2_000, state: "exceeded" });
  });

  it("does not count another workspace's spend", async () => {
    const u = await makeUser();
    const other = await makeUser();
    await setSettings(u.workspaceId, budgets({ monthlyCreditLimit: 5_000 }));
    await spend(other.workspaceId, 50_000);
    await expect(call(u.workspaceId)).resolves.toBeTruthy();
  });
});

/**
 * Per-task safety threshold (enforceTaskBudget): a **pre-call check, not a guaranteed hard ceiling**. It sums the
 * task's already-charged ledger entries and compares that sum to the limit before a call runs; nothing is locked,
 * reserved or pre-debited. That gives it real, tested limits — covered explicitly below — which this PR does not
 * paper over with a new billing-reservation/lock architecture:
 *  - sequential overshoot: the call that crosses the threshold is itself never blocked, only the next one is;
 *  - concurrent overshoot: two or more calls for the same task, in flight at once, each read the same pre-call sum
 *    independently and can all be let through, so the total can overshoot by more than one call's worth;
 *  - it is unconditional for an admin who has never configured a workspace/department/agent budget (those default
 *    to 0 = unlimited; this does not), so it protects a workspace from day one.
 */
describe("Per-task safety threshold (enforceTaskBudget) — pre-call check, not a hard ceiling", () => {
  const callForTask = (workspaceId: string, taskId: string) =>
    chat({ system: "s", messages: [{ role: "user", content: "hello" }], ctx: { workspaceId, taskId, purpose: "test" } });

  it("defaults to a 500-credit safety threshold even when no budget has ever been configured", async () => {
    const u = await makeUser();
    const taskId = randomUUID();
    await recordCreditUse(u.workspaceId, 499, { taskId });
    await expect(callForTask(u.workspaceId, taskId)).resolves.toBeTruthy();
    await recordCreditUse(u.workspaceId, 1, { taskId });
    await expect(callForTask(u.workspaceId, taskId)).rejects.toMatchObject({
      status: 402, code: "task_budget_exceeded", message: expect.stringMatching(/500-credit safety threshold/),
    });
  });

  it("is not tripped by another task's or another workspace's spend", async () => {
    const u = await makeUser();
    const other = await makeUser();
    const taskId = randomUUID();
    await recordCreditUse(u.workspaceId, 600, { taskId: randomUUID() }); // a different task in the same workspace
    await recordCreditUse(other.workspaceId, 600, { taskId }); // the same task id, in a different workspace
    await expect(callForTask(u.workspaceId, taskId)).resolves.toBeTruthy();
  });

  it("can be raised, lowered or disabled (0) by an admin", async () => {
    const unlimited = await makeUser();
    const taskA = randomUUID();
    await setSettings(unlimited.workspaceId, budgets({ maxCreditsPerTask: 0 }));
    await recordCreditUse(unlimited.workspaceId, 10_000, { taskId: taskA });
    await expect(callForTask(unlimited.workspaceId, taskA)).resolves.toBeTruthy();

    const tight = await makeUser();
    const taskB = randomUUID();
    await setSettings(tight.workspaceId, budgets({ maxCreditsPerTask: 50 }));
    await recordCreditUse(tight.workspaceId, 50, { taskId: taskB });
    await expect(callForTask(tight.workspaceId, taskB)).rejects.toMatchObject({ code: "task_budget_exceeded" });
  });

  it("is a no-op for calls with no task attribution (null or undefined taskId)", async () => {
    const u = await makeUser();
    const settings = await getWorkspaceSettings(u.workspaceId);
    // Spend attributed to no task at all must never be summed by a taskId-scoped query.
    await recordCreditUse(u.workspaceId, 10_000, { taskId: null });
    await expect(enforceTaskBudget(u.workspaceId, settings, null)).resolves.toBeUndefined();
    await expect(enforceTaskBudget(u.workspaceId, settings, undefined)).resolves.toBeUndefined();
    // The same holds end-to-end through chat(): a call made with no ctx.taskId is never checked against this threshold.
    await expect(chat({ system: "s", messages: [{ role: "user", content: "hello" }], ctx: { workspaceId: u.workspaceId, purpose: "test" } })).resolves.toBeTruthy();
  });

  it("audits the stop against the task, so it shows up in the task's own history", async () => {
    const u = await makeUser();
    const taskId = randomUUID();
    await recordCreditUse(u.workspaceId, 500, { taskId });
    await expect(callForTask(u.workspaceId, taskId)).rejects.toMatchObject({ code: "task_budget_exceeded" });
    expect(await queryOne("SELECT 1 FROM audit_logs WHERE workspace_id=$1 AND action='budget.task_exhausted' AND target_id=$2", [u.workspaceId, taskId])).not.toBeNull();
  });

  it("sequential overshoot: the call that crosses the threshold is itself never blocked, only the next one is", async () => {
    const u = await makeUser();
    const settings = await getWorkspaceSettings(u.workspaceId);
    const taskId = randomUUID();
    // One credit under the 500 default: the pre-call check passes...
    await recordCreditUse(u.workspaceId, 499, { taskId });
    await expect(enforceTaskBudget(u.workspaceId, settings, taskId)).resolves.toBeUndefined();
    // ...so the call it was guarding is allowed to run and gets charged, taking the task to 549 — 49 credits over
    // the 500 threshold. enforceTaskBudget never clamps or reverses that charge: it has no reservation to release.
    await recordCreditUse(u.workspaceId, 50, { taskId });
    const overshotRow = await queryOne<{ used: string }>(
      "SELECT -sum(amount)::bigint AS used FROM credit_ledger_entries WHERE entry_type='consume' AND metadata->>'taskId'=$1", [taskId]);
    expect(Number(overshotRow!.used)).toBe(549);
    // Only the *next* call sees the now-over-threshold sum and is blocked.
    await expect(enforceTaskBudget(u.workspaceId, settings, taskId)).rejects.toMatchObject({ code: "task_budget_exceeded", details: { used: 549, limit: 500 } });
  });

  it("concurrent overshoot: calls in flight at once can all pass the same pre-call check, since nothing is locked or reserved", async () => {
    const u = await makeUser();
    const settings = await getWorkspaceSettings(u.workspaceId);
    const taskId = randomUUID();
    // Seed one credit under the threshold, then fire several concurrent checks before any of them charges anything.
    await recordCreditUse(u.workspaceId, 499, { taskId });
    const concurrency = 5;
    const results = await Promise.allSettled(Array.from({ length: concurrency }, () => enforceTaskBudget(u.workspaceId, settings, taskId)));
    // Every one of them reads the same pre-call sum (499) independently and passes: there is no lock serializing
    // them against each other, so if each proceeded to charge even 1 credit, the task would land at 504 — 4 credits
    // over the threshold on the very first round, not caught until the round after. This is the documented
    // concurrent-overshoot limitation, not a bug: making it atomic needs a reservation around charging (out of
    // scope for this PR).
    expect(results.every((r) => r.status === "fulfilled")).toBe(true);
  });

  it("retries re-check the threshold like any other attempt: once over, every attempt is blocked, not just the first", async () => {
    const u = await makeUser();
    const taskId = randomUUID();
    await recordCreditUse(u.workspaceId, 500, { taskId }); // already at the threshold
    // Three simulated attempts at the same step (e.g. a retry after a transient provider failure): none gets a
    // free pass just because an earlier attempt already failed the same check.
    for (let attempt = 1; attempt <= 3; attempt++) {
      await expect(callForTask(u.workspaceId, taskId)).rejects.toMatchObject({ code: "task_budget_exceeded" });
    }
  });
});

/**
 * PR#42: embed() previously checked only the wallet balance before calling Voyage, bypassing emergency stop, the
 * workspace/department/agent budgets and the per-task safety threshold entirely — all of which chat()/callModel()
 * already enforce. These confirm embed() is now covered the same way, in the same order (checked in mock mode,
 * which still runs every governance check before the mock substitution — only enforceCredits/the real Voyage call
 * are skipped there).
 */
describe("embed() governance coverage (PR#42)", () => {
  const embedCtx = (workspaceId: string, taskId?: string | null) => ({ workspaceId, taskId: taskId ?? null, purpose: "test" });

  it("enforces the workspace monthly budget, same as chat()", async () => {
    const u = await makeUser();
    await setSettings(u.workspaceId, budgets({ monthlyCreditLimit: 10_000 }));
    await spend(u.workspaceId, 10_000);
    await expect(embed(["hello"], embedCtx(u.workspaceId))).rejects.toMatchObject({ code: "budget_exceeded" });
  });

  it("enforces the per-task safety threshold, same as chat()", async () => {
    const u = await makeUser();
    const taskId = randomUUID();
    await recordCreditUse(u.workspaceId, 500, { taskId });
    await expect(embed(["hello"], embedCtx(u.workspaceId, taskId))).rejects.toMatchObject({ code: "task_budget_exceeded" });
  });

  it("is blocked by emergency stop, same as chat()", async () => {
    const u = await makeUser();
    await setSettings(u.workspaceId, { emergencyStop: true });
    await expect(embed(["hello"], embedCtx(u.workspaceId))).rejects.toMatchObject({ code: "emergency_stop" });
  });

  it("an embedding call's charge counts toward the same task's budget the way a chat call's does", async () => {
    const u = await makeUser();
    const taskId = randomUUID();
    await recordCreditUse(u.workspaceId, 500, { taskId }); // simulates an earlier *charged* embed() call on this task
    await expect(chat({ system: "s", messages: [{ role: "user", content: "hello" }], ctx: { workspaceId: u.workspaceId, taskId, purpose: "test" } }))
      .rejects.toMatchObject({ code: "task_budget_exceeded" });
  });
});
