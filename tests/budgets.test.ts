/**
 * Resource hierarchy (Product Master V1.1 §9): workspace / department / agent budgets, daily and monthly calendar
 * periods in the budget time zone, threshold alerts recorded once, and hard stops that name the exhausted budget.
 * Budgets are credit limits; usage is credits consumed by the workspace (seeded through the credit ledger).
 */
import { randomUUID } from "node:crypto";
import { describe, expect, it } from "vitest";
import { chat } from "@/lib/ai/llm";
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
 * Per-task credit ceiling (enforceTaskBudget): a hard safety-net backstop against one runaway task, independent of
 * whether an admin has ever configured a workspace/department/agent budget (those default to 0 = unlimited; this
 * does not), so it protects a workspace from day one.
 */
describe("Per-task credit ceiling (safety-net backstop)", () => {
  const callForTask = (workspaceId: string, taskId: string) =>
    chat({ system: "s", messages: [{ role: "user", content: "hello" }], ctx: { workspaceId, taskId, purpose: "test" } });

  it("defaults to a 500-credit safety limit even when no budget has ever been configured", async () => {
    const u = await makeUser();
    const taskId = randomUUID();
    await recordCreditUse(u.workspaceId, 499, { taskId });
    await expect(callForTask(u.workspaceId, taskId)).resolves.toBeTruthy();
    await recordCreditUse(u.workspaceId, 1, { taskId });
    await expect(callForTask(u.workspaceId, taskId)).rejects.toMatchObject({
      status: 402, code: "task_budget_exceeded", message: expect.stringMatching(/500-credit safety limit/),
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

  it("is a no-op for calls outside of a task", async () => {
    const u = await makeUser();
    const settings = await getWorkspaceSettings(u.workspaceId);
    await recordCreditUse(u.workspaceId, 10_000, { taskId: null });
    await expect(enforceTaskBudget(u.workspaceId, settings, null)).resolves.toBeUndefined();
    await expect(enforceTaskBudget(u.workspaceId, settings, undefined)).resolves.toBeUndefined();
  });

  it("audits the stop against the task, so it shows up in the task's own history", async () => {
    const u = await makeUser();
    const taskId = randomUUID();
    await recordCreditUse(u.workspaceId, 500, { taskId });
    await expect(callForTask(u.workspaceId, taskId)).rejects.toMatchObject({ code: "task_budget_exceeded" });
    expect(await queryOne("SELECT 1 FROM audit_logs WHERE workspace_id=$1 AND action='budget.task_exhausted' AND target_id=$2", [u.workspaceId, taskId])).not.toBeNull();
  });
});
