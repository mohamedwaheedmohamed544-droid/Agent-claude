/**
 * Resource hierarchy (Product Master V1.1 §9): workspace / department / agent budgets, daily and monthly calendar
 * periods in the budget time zone, threshold alerts recorded once, and hard stops that name the exhausted budget.
 * Budgets are token limits; usage is seeded into usage_records (input + output tokens).
 */
import { describe, expect, it } from "vitest";
import { chat } from "@/lib/ai/llm";
import { budgetStatus } from "@/lib/budgets";
import { query, queryOne } from "@/lib/db";
import { getWorkspaceSettings, WorkspaceSettingsSchema } from "@/lib/settings";
import { listAgentRecords } from "@/lib/agents/registry";
import { makeUser } from "./helpers";

async function setSettings(workspaceId: string, patch: Record<string, unknown>) {
  await query("UPDATE workspaces SET settings = COALESCE(settings,'{}'::jsonb) || $2::jsonb WHERE id=$1", [workspaceId, JSON.stringify(patch)]);
}
/** Records `tokens` used (split between input and output tokens). */
async function spend(workspaceId: string, tokens: number, agentSlug: string | null = null, at = "now()") {
  const input = Math.floor(tokens / 2);
  await query(`INSERT INTO usage_records(workspace_id, agent_slug, model, purpose, prompt_tokens, completion_tokens, created_at) VALUES ($1,$2,'seed','test',$3,$4, ${at})`,
    [workspaceId, agentSlug, input, tokens - input]);
}
const call = (workspaceId: string, agentSlug: string | null = null) =>
  chat({ system: "s", messages: [{ role: "user", content: "hello" }], ctx: { workspaceId, agentSlug, purpose: "test" } });
const budgets = (b: Record<string, unknown>) => ({ budgets: { monthlyTokenLimit: 0, alertAtPct: 80, timezone: "Asia/Riyadh", departments: {}, agents: {}, ...b } });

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
    expect(WorkspaceSettingsSchema.parse({}).budgets).toEqual({ monthlyTokenLimit: 0, alertAtPct: 80, timezone: "Asia/Riyadh", departments: {}, agents: {} });
    expect(WorkspaceSettingsSchema.safeParse(budgets({ timezone: "Mars/Olympus" })).success).toBe(false);
    expect(WorkspaceSettingsSchema.safeParse(budgets({ alertAtPct: 100 })).success).toBe(false);
    expect(WorkspaceSettingsSchema.safeParse(budgets({ agents: { x: { dailyTokens: -1 } } })).success).toBe(false);
  });

  it("alerts once at the threshold, then stops at the workspace monthly limit", async () => {
    const u = await makeUser();
    await setSettings(u.workspaceId, budgets({ monthlyTokenLimit: 10_000 }));
    await spend(u.workspaceId, 8_500);
    await call(u.workspaceId);
    await call(u.workspaceId);
    const alerts = await query<{ threshold: number; period: string }>("SELECT threshold, period FROM budget_alerts WHERE workspace_id=$1", [u.workspaceId]);
    expect(alerts).toEqual([{ threshold: 80, period: "month" }]);
    expect((await query("SELECT 1 FROM audit_logs WHERE workspace_id=$1 AND action='budget.alert'", [u.workspaceId])).length).toBe(1);

    await spend(u.workspaceId, 2_000);
    await expect(call(u.workspaceId)).rejects.toMatchObject({ status: 402, code: "budget_exceeded", message: expect.stringMatching(/monthly token budget of 10,000 tokens for this workspace/) });
    expect(await queryOne("SELECT 1 FROM budget_alerts WHERE workspace_id=$1 AND threshold=100", [u.workspaceId])).not.toBeNull();
    expect(await queryOne("SELECT 1 FROM audit_logs WHERE workspace_id=$1 AND action='budget.exhausted'", [u.workspaceId])).not.toBeNull();
  });

  it("counts the daily limit per calendar day in the budget time zone, not a rolling 24 hours", async () => {
    const u = await makeUser();
    await setSettings(u.workspaceId, { dailyTokenLimit: 5_000, ...budgets({ timezone: "Asia/Riyadh" }) });
    // One minute before midnight Riyadh time today = yesterday's budget.
    await spend(u.workspaceId, 6_000, null, "(date_trunc('day', now() AT TIME ZONE 'Asia/Riyadh') AT TIME ZONE 'Asia/Riyadh') - interval '1 minute'");
    await expect(call(u.workspaceId)).resolves.toBeTruthy();
    await spend(u.workspaceId, 5_000);
    await expect(call(u.workspaceId)).rejects.toMatchObject({ code: "budget_exceeded", message: expect.stringMatching(/daily token budget of 5,000 tokens/) });
  });

  it("applies a department budget to every agent in the department, and only to them", async () => {
    const u = await makeUser();
    const { dept, a, b, outsider } = await teamOf(u.workspaceId);
    await setSettings(u.workspaceId, budgets({ departments: { [dept]: { dailyTokens: 3_000 } } }));
    await spend(u.workspaceId, 3_000, a);
    await expect(call(u.workspaceId, b)).rejects.toMatchObject({ code: "budget_exceeded", message: expect.stringContaining("department") });
    await expect(call(u.workspaceId, outsider)).resolves.toBeTruthy();
    await expect(call(u.workspaceId, null)).resolves.toBeTruthy(); // orchestration calls count only toward the workspace
  });

  it("applies an agent budget to that agent only, on top of department and workspace budgets", async () => {
    const u = await makeUser();
    const { a, b } = await teamOf(u.workspaceId);
    await setSettings(u.workspaceId, budgets({ agents: { [a]: { monthlyTokens: 1_000 } } }));
    await spend(u.workspaceId, 1_200, a);
    await expect(call(u.workspaceId, a)).rejects.toMatchObject({ code: "budget_exceeded", message: expect.stringContaining("agent") });
    await expect(call(u.workspaceId, b)).resolves.toBeTruthy();
  });

  it("reports every budget with spend and state for the settings screen", async () => {
    const u = await makeUser();
    const { dept, a } = await teamOf(u.workspaceId);
    await setSettings(u.workspaceId, { dailyTokenLimit: 100_000, ...budgets({ monthlyTokenLimit: 10_000, departments: { [dept]: { monthlyTokens: 4_000 } }, agents: { [a]: { dailyTokens: 2_000 } } }) });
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
    await setSettings(u.workspaceId, budgets({ monthlyTokenLimit: 5_000 }));
    await spend(other.workspaceId, 50_000);
    await expect(call(u.workspaceId)).resolves.toBeTruthy();
  });
});
