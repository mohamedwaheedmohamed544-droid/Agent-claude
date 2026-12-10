import { describe, expect, it, beforeAll } from "vitest";
import { randomUUID } from "node:crypto";
import { query, queryOne } from "@/lib/db";
import { ensureSystemAgents } from "@/lib/agents/store";
import { syncToolRegistry } from "@/lib/tools/registry";
import { handleChatMessage } from "@/lib/orchestrator/chat";
import { runTask } from "@/lib/orchestrator/engine";
import { getBillingSettings } from "@/lib/billing/settings";
import { creditsFor } from "@/lib/billing/pricing";
import type { Checkpoint } from "@/lib/agents/runner";
import { makeUser, fundWorkspace, recordCreditUse, taskState } from "./helpers";

beforeAll(async () => {
  await ensureSystemAgents(true);
  await syncToolRegistry(true);
});

/**
 * P0 regression: a step whose current attempt already incurred real, provider-paid cost (an earlier successful
 * round of the same multi-round attempt) must not have that cost silently discarded when the attempt then
 * concludes with a terminal, non-recoverable, non-quality failure (here: enforceTaskBudget tripping on the next
 * call) — see runner.ts's chargeStepAttempt and engine.ts's flushAbandonedAttemptCharge.
 */
describe("P0: abandoned-attempt billing shortfall", () => {
  it("charges a failed step's already-incurred cost instead of leaving it uncollectible", async () => {
    const u = await makeUser();
    await fundWorkspace(u.workspaceId); // chargeAttempt must have balance to charge in full, not clamp to a shortfall

    const r = await handleChatMessage({ workspaceId: u.workspaceId, userId: u.userId, locale: "en", text: "Analyse our KPI data trends" });
    const taskId = r.taskId!;
    const step = await queryOne<{ id: string }>("SELECT id FROM task_steps WHERE task_id=$1 ORDER BY position LIMIT 1", [taskId]);
    expect(step).not.toBeNull();

    // Seed the task's ledger right at the 500-credit safety threshold, so the step's *next* call attempt is blocked
    // by enforceTaskBudget before it ever reaches isMockMode()'s substitution — deterministic, no network involved.
    await recordCreditUse(u.workspaceId, 500, { taskId });

    // Simulate an attempt that already made real progress (a prior successful round of this same attempt) by
    // seeding attemptPriceSar directly, bypassing the first round so the very next call hits the budget trip above.
    const attemptId = randomUUID();
    const seededPriceSar = 10;
    const checkpoint: Checkpoint = {
      v: 2, system: "test", messages: [], pendingResults: [], rounds: 1, sources: [], artifacts: [], toolCalls: [],
      tier: "standard", attemptId, attemptPriceSar: seededPriceSar, attemptCostUsd: 0, attemptTokens: 0,
    };
    await query("UPDATE task_steps SET checkpoint=$2, max_attempts=1 WHERE id=$1", [step!.id, checkpoint]);

    expect(await runTask(taskId)).toBe("failed");
    const s = await taskState(taskId);
    expect(s.steps[0].status).toBe("failed");

    const billingSettings = await getBillingSettings();
    const expectedCredits = creditsFor(seededPriceSar, billingSettings);
    const ledger = await queryOne<{ amount: string }>(
      "SELECT amount FROM credit_ledger_entries WHERE ref_type='task_step_attempt' AND ref_id=$1",
      [`${step!.id}:${attemptId}`],
    );
    expect(ledger).not.toBeNull();
    expect(-Number(ledger!.amount)).toBe(expectedCredits);
  });

  it("is a safe no-op when the same attempt's charge is flushed twice (idempotency)", async () => {
    const u = await makeUser();
    await fundWorkspace(u.workspaceId);
    const r = await handleChatMessage({ workspaceId: u.workspaceId, userId: u.userId, locale: "en", text: "Analyse our KPI data trends" });
    const taskId = r.taskId!;
    const step = await queryOne<{ id: string }>("SELECT id FROM task_steps WHERE task_id=$1 ORDER BY position LIMIT 1", [taskId]);
    await recordCreditUse(u.workspaceId, 500, { taskId });

    const attemptId = randomUUID();
    const checkpoint: Checkpoint = {
      v: 2, system: "test", messages: [], pendingResults: [], rounds: 1, sources: [], artifacts: [], toolCalls: [],
      tier: "standard", attemptId, attemptPriceSar: 10, attemptCostUsd: 0, attemptTokens: 0,
    };
    await query("UPDATE task_steps SET checkpoint=$2, max_attempts=1 WHERE id=$1", [step!.id, checkpoint]);
    expect(await runTask(taskId)).toBe("failed");

    const { chargeStepAttempt } = await import("@/lib/agents/runner");
    // A second flush of the same already-terminal attempt (e.g. a retried flush after a crash) must not double-charge.
    await chargeStepAttempt({ workspaceId: u.workspaceId, agentSlug: "analytics", taskId, stepId: step!.id }, checkpoint);

    const rows = await query<{ amount: string }>(
      "SELECT amount FROM credit_ledger_entries WHERE ref_type='task_step_attempt' AND ref_id=$1",
      [`${step!.id}:${attemptId}`],
    );
    expect(rows.length).toBe(1);
  });
});
