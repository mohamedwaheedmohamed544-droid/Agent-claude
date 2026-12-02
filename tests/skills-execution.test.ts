/**
 * NSIP phase 4 — Skill Execution Engine: telemetry, controlled retry with tier escalation, timeouts, failures,
 * dependency resolution (transitive, cycle-safe, minimum versions, permissions), multi-skill plans (sequential,
 * parallel, output→input mapping, skip on failure, validation, per-step authorisation), cancellation, loop limits,
 * concurrency, and the use_skill tool through the real executor. Real database, real runtime, deterministic test model.
 */
import { afterEach, beforeAll, describe, expect, it } from "vitest";
import { query, queryOne } from "@/lib/db";
import { ensureWorkspaceSeeded, syncCatalog } from "@/lib/agents/registry";
import { getAgentRuntime } from "@/lib/agents/runtime";
import { getAgent } from "@/lib/agents/store";
import { syncToolRegistry } from "@/lib/tools/registry";
import { executeTool } from "@/lib/tools/executor";
import { handleChatMessage } from "@/lib/orchestrator/chat";
import { runSkill, skillMetrics, SKILL_LIMITS } from "@/lib/skills/store";
import { resolveDependencies, runSkillPlan, validatePlan, planRuns, PLAN_LIMITS } from "@/lib/skills/execution";
import { activateVersion, createSkill, saveVersion, setSkillAvailability, type Actor } from "@/lib/skills/library";
import { makeUser } from "./helpers";

const owner: Actor = { label: "admin-panel", reason: "Phase 4 execution test" };
const uid = () => Math.random().toString(36).slice(2, 8);

const contract = (over: Record<string, unknown> = {}) => ({
  inputs: [{ key: "text", label: "Text", type: "string", required: true }],
  outputs: [{ key: "summary", label: "Summary", type: "string", required: true }, { key: "points", label: "Points", type: "string_list", required: true, minItems: 1 }],
  procedure: "Summarise the text in one sentence and list its key points.",
  requiredTools: [], requiredClearance: "internal", tests: [{ name: "basic", input: { text: "x" } }], ...over,
});

/** Creates and activates a global executable skill. */
async function execSkill(opts: { deps?: Array<{ key: string; required?: boolean; minVersion?: number }>; requiredTools?: string[]; activate?: boolean } = {}) {
  const key = `ex_${uid()}`;
  await createSkill({ scope: null, key, contract: contract({ requiredTools: opts.requiredTools ?? [] }), content: {
    name: `Exec ${key}`, nameAr: "مهارة تنفيذية", summary: "Summarises text into a sentence and key points for testing.", domainKey: "productivity_admin",
    instructions: "Summarise the text.", requiredTools: opts.requiredTools ?? [], dependencies: opts.deps ?? [] } }, owner);
  await setSkillAvailability({ scope: null, key, availability: "all" }, owner); // new global skills start restricted
  if (opts.activate !== false) await activateVersion({ scope: null, key, version: 1, acknowledgeFindings: true }, owner);
  return key;
}

let ws: { workspaceId: string; userId: string };
const agentSlug = "writing";

beforeAll(async () => {
  await syncCatalog();
  await syncToolRegistry(true);
  ws = await makeUser("Execution");
  await ensureWorkspaceSeeded(ws.workspaceId);
});

afterEach(() => { delete process.env.NEXUS_MOCK_DELAY_MS; });

describe("single runs: telemetry, retry, timeout, failure", () => {
  it("records tokens, model, tier and attempts for every run", async () => {
    const key = await execSkill();
    const r = await runSkill({ workspaceId: ws.workspaceId, key, input: { text: "Quarterly revenue grew 12%." }, userId: ws.userId, agentSlug, tier: "standard" }); // pinned: tier learning may otherwise explore
    expect(r).toMatchObject({ status: "succeeded", attempts: 1, tier: "standard", errorKind: null });
    expect(r.usage.inputTokens).toBeGreaterThan(0);
    expect(r.usage.outputTokens).toBeGreaterThan(0);
    expect(r.model).toBeTruthy();
    const row = await queryOne<{ input_tokens: number; output_tokens: number; model: string; tier: string; attempts: number }>(
      "SELECT input_tokens, output_tokens, model, tier, attempts FROM skill_runs WHERE id=$1", [r.runId]);
    expect(row).toMatchObject({ input_tokens: r.usage.inputTokens, output_tokens: r.usage.outputTokens, model: r.model, tier: "standard", attempts: 1 });
    // The same call is attributed to the skill in the platform's usage records.
    expect(await queryOne("SELECT 1 FROM usage_records WHERE workspace_id=$1 AND purpose=$2", [ws.workspaceId, `skill:${key}`])).not.toBeNull();
  });

  it("an output that breaks the contract is retried once, one tier higher, with the validation issues", async () => {
    const key = await execSkill();
    const r = await runSkill({ workspaceId: ws.workspaceId, key, input: { text: "[invalid-once] fix me" }, userId: ws.userId, agentSlug, tier: "standard" }); // escalation from standard
    expect(r).toMatchObject({ status: "succeeded", attempts: 2, tier: "advanced" });
    const always = await runSkill({ workspaceId: ws.workspaceId, key, input: { text: "[invalid-always]" }, userId: ws.userId, agentSlug });
    expect(always).toMatchObject({ status: "invalid", attempts: 2, errorKind: "invalid_output" });
    expect(always.issues.map((i) => i.field)).toEqual(["output.summary", "output.points"]);
    const calls = await queryOne<{ n: number }>("SELECT count(*)::int AS n FROM usage_records WHERE workspace_id=$1 AND purpose=$2", [ws.workspaceId, `skill:${key}`]);
    expect(calls!.n).toBe(4); // 2 attempts each, never more
  });

  it("times out without waiting for the provider, and provider failures are not retried by the skill engine", async () => {
    const key = await execSkill();
    process.env.NEXUS_MOCK_DELAY_MS = "400";
    const slow = await runSkill({ workspaceId: ws.workspaceId, key, input: { text: "slow" }, userId: ws.userId, agentSlug, timeoutMs: 50 });
    expect(slow).toMatchObject({ status: "failed", errorKind: "timeout", attempts: 1 });
    delete process.env.NEXUS_MOCK_DELAY_MS;
    const broken = await runSkill({ workspaceId: ws.workspaceId, key, input: { text: "[fail-skill]" }, userId: ws.userId, agentSlug });
    expect(broken).toMatchObject({ status: "failed", attempts: 1 });
    expect(broken.errorKind).toBeTruthy();
  });

  it("concurrent runs of the same skill are independent and all recorded", async () => {
    const key = await execSkill();
    const runs = await Promise.all(Array.from({ length: 6 }, (_, i) => runSkill({ workspaceId: ws.workspaceId, key, input: { text: `item ${i}` }, userId: ws.userId, agentSlug })));
    expect(runs.every((r) => r.status === "succeeded")).toBe(true);
    expect(new Set(runs.map((r) => r.runId)).size).toBe(6);
    const m = await skillMetrics(ws.workspaceId, key);
    expect(m).toMatchObject({ runs: 6, succeeded: 6, successRate: 100, retries: 0 });
    expect(JSON.stringify(m)).not.toMatch(/token|usd|cost/i); // usage figures are not shown to customers
  });
});

describe("dependency resolution", () => {
  it("blocks a run whose required prerequisite is missing, inactive or not permitted, and names it", async () => {
    const prereq = await execSkill({ activate: false });
    const dependent = await execSkill({ deps: [{ key: prereq }] });
    const blocked = await runSkill({ workspaceId: ws.workspaceId, key: dependent, input: { text: "x" }, userId: ws.userId, agentSlug });
    expect(blocked).toMatchObject({ status: "blocked", errorKind: "missing_dependency" });
    expect(blocked.issues[0].message).toContain(`Missing dependency "${prereq}"`);
    await activateVersion({ scope: null, key: prereq, version: 1, acknowledgeFindings: true }, owner);
    expect((await runSkill({ workspaceId: ws.workspaceId, key: dependent, input: { text: "x" }, userId: ws.userId, agentSlug })).status).toBe("succeeded");

    // A prerequisite the agent is not equipped for blocks the dependent skill too (no chaining around permissions).
    const locked = await execSkill({ requiredTools: ["http_post_webhook"] });
    const viaLocked = await execSkill({ deps: [{ key: locked }] });
    const r = await runSkill({ workspaceId: ws.workspaceId, key: viaLocked, input: { text: "x" }, userId: ws.userId, agentSlug });
    expect(r.status).toBe("blocked");
    expect(r.issues[0].message).toContain("http_post_webhook");
  });

  it("resolves transitively, honours optional prerequisites and minimum versions, and survives cycles", async () => {
    const agent = await getAgent(ws.workspaceId, agentSlug);
    const a = { ...agent!, skills: agent!.config.skills };
    const c = await execSkill({ activate: false });
    const b = await execSkill({ deps: [{ key: c }] });
    const top = await execSkill({ deps: [{ key: b }] });
    expect((await resolveDependencies(ws.workspaceId, a, top)).missing.map((m) => m.key)).toEqual([c]);

    const opt = await execSkill({ activate: false });
    const withOptional = await execSkill({ deps: [{ key: opt, required: false }] });
    expect(await resolveDependencies(ws.workspaceId, a, withOptional)).toEqual({ resolved: [], missing: [], optionalUnavailable: [opt] });
    expect((await runSkill({ workspaceId: ws.workspaceId, key: withOptional, input: { text: "x" }, userId: ws.userId, agentSlug })).status).toBe("succeeded");

    // Cycle: x → y → x (created via a later version) resolves once, without looping.
    const x = await execSkill();
    const y = await execSkill({ deps: [{ key: x }] });
    await saveVersion({ scope: null, key: x, contract: contract(), content: { name: `Exec ${x}`, nameAr: "مهارة", summary: "Summarises text into a sentence and key points for testing.",
      domainKey: "productivity_admin", instructions: "Summarise the text.", dependencies: [{ key: y }] } }, owner);
    await activateVersion({ scope: null, key: x, version: 2, acknowledgeFindings: true }, owner);
    const res = await resolveDependencies(ws.workspaceId, a, x);
    expect(res.missing).toEqual([]);
    expect(res.resolved.map((r) => r.key)).toEqual([y]);
  });
});

describe("multi-skill plans", () => {
  it("validates structure: ids, references, cycles, depth, size and mapped inputs", () => {
    expect(validatePlan([])).toEqual(["A plan needs at least one step"]);
    expect(validatePlan([{ id: "a", skill: "s", after: ["b"] }, { id: "b", skill: "s", after: ["a"] }])[0]).toContain("cycle");
    expect(validatePlan([{ id: "a", skill: "s", after: ["zz"] }])[0]).toContain('unknown step "zz"');
    expect(validatePlan([{ id: "a", skill: "s" }, { id: "b", skill: "s", inputFrom: { text: "a.summary" } }])[0]).toContain('must be listed in its "after"');
    const chain = ["a", "b", "c", "d"].map((id, i, all) => ({ id, skill: "s", after: i ? [all[i - 1]] : [] }));
    expect(validatePlan(chain)[0]).toContain("longest chain of dependent steps is 4");
    expect(validatePlan(Array.from({ length: PLAN_LIMITS.maxSteps + 1 }, (_, i) => ({ id: `s${i}`, skill: "s" })))[0]).toContain("at most 6 steps");
  });

  it("runs sequential steps with output→input mapping, and independent steps in parallel", async () => {
    const k1 = await execSkill(), k2 = await execSkill(), k3 = await execSkill();
    const r = await runSkillPlan({ workspaceId: ws.workspaceId, agentSlug, userId: ws.userId, steps: [
      { id: "first", skill: k1, input: { text: "Board approved the Jeddah expansion." } },
      { id: "second", skill: k2, after: ["first"], inputFrom: { text: "first.summary" } },
      { id: "third", skill: k3, after: ["first"], input: { text: "independent of second" } },
    ] });
    expect(r.status).toBe("completed");
    expect(r.steps.map((s) => [s.id, s.status])).toEqual([["first", "succeeded"], ["second", "succeeded"], ["third", "succeeded"]]);
    const second = await queryOne<{ input: { text: string } }>("SELECT input FROM skill_runs WHERE plan_id=$1 AND plan_step='second'", [r.planId]);
    expect(second!.input.text).toBe(r.steps[0].output!.summary);
    expect(r.usage.inputTokens).toBeGreaterThan(0);
    expect((await planRuns(ws.workspaceId, r.planId)).map((x) => x.planStep).sort()).toEqual(["first", "second", "third"]);

    process.env.NEXUS_MOCK_DELAY_MS = "300";
    const t0 = Date.now();
    const par = await runSkillPlan({ workspaceId: ws.workspaceId, agentSlug, userId: ws.userId, steps: [
      { id: "a", skill: k1, input: { text: "a" } }, { id: "b", skill: k2, input: { text: "b" } }, { id: "c", skill: k3, input: { text: "c" } },
    ] });
    const elapsed = Date.now() - t0;
    expect(par.status).toBe("completed");
    expect(elapsed).toBeLessThan(800); // three 300 ms calls ran together, not one after another (≥ 900 ms)
  });

  it("skips dependents of a failed step, authorises every step, and reports a partial result", async () => {
    const ok = await execSkill(), next = await execSkill();
    const locked = await execSkill({ requiredTools: ["http_post_webhook"] });
    const r = await runSkillPlan({ workspaceId: ws.workspaceId, agentSlug, userId: ws.userId, steps: [
      { id: "good", skill: ok, input: { text: "fine" } },
      { id: "bad", skill: ok, input: { text: "[invalid-always]" } },
      { id: "after_bad", skill: next, after: ["bad"], inputFrom: { text: "bad.summary" } },
      { id: "forbidden", skill: locked, input: { text: "x" } },
      { id: "after_forbidden", skill: next, after: ["forbidden"] },
    ] });
    expect(r.status).toBe("partial");
    expect(Object.fromEntries(r.steps.map((s) => [s.id, s.status]))).toEqual({
      good: "succeeded", bad: "invalid", after_bad: "skipped", forbidden: "blocked", after_forbidden: "skipped",
    });
    const rows = await query<{ plan_step: string; status: string; error_kind: string | null }>("SELECT plan_step, status, error_kind FROM skill_runs WHERE plan_id=$1", [r.planId]);
    expect(rows.find((x) => x.plan_step === "after_bad")).toMatchObject({ status: "skipped", error_kind: "dependency_failed" });
    expect(rows.find((x) => x.plan_step === "forbidden")).toMatchObject({ status: "blocked", error_kind: "not_permitted" });
  });

  it("a cancelled task stops the plan before it starts new steps", async () => {
    const k = await execSkill();
    const chat = await handleChatMessage({ workspaceId: ws.workspaceId, userId: ws.userId, locale: "en", text: "Draft a short email to the supplier" });
    await query("UPDATE tasks SET cancel_requested=true WHERE id=$1", [chat.taskId]);
    const r = await runSkillPlan({ workspaceId: ws.workspaceId, agentSlug, userId: ws.userId, taskId: chat.taskId, steps: [
      { id: "a", skill: k, input: { text: "a" } }, { id: "b", skill: k, after: ["a"], inputFrom: { text: "a.summary" } },
    ] });
    expect(r.status).toBe("cancelled");
    expect(r.steps.map((s) => s.status)).toEqual(["cancelled", "cancelled"]);
  });
});

describe("loop prevention and the use_skill tool", () => {
  it("a task step may start at most the configured number of skill runs", async () => {
    const k = await execSkill();
    const chat = await handleChatMessage({ workspaceId: ws.workspaceId, userId: ws.userId, locale: "en", text: "Draft a short email to the landlord" });
    const step = (await queryOne<{ id: string }>("SELECT id FROM task_steps WHERE task_id=$1", [chat.taskId]))!;
    for (let i = 0; i < SKILL_LIMITS.maxRunsPerStep; i++) {
      expect((await runSkill({ workspaceId: ws.workspaceId, key: k, input: { text: `${i}` }, userId: ws.userId, agentSlug, taskId: chat.taskId, stepId: step.id })).status).toBe("succeeded");
    }
    const over = await runSkill({ workspaceId: ws.workspaceId, key: k, input: { text: "one more" }, userId: ws.userId, agentSlug, taskId: chat.taskId, stepId: step.id });
    expect(over).toMatchObject({ status: "blocked", errorKind: "run_limit" });
  });

  it("agents run single skills and plans through the real tool executor", async () => {
    const k1 = await execSkill(), k2 = await execSkill();
    const rt = (await getAgentRuntime(ws.workspaceId, agentSlug))!;
    const ctx = { workspaceId: ws.workspaceId, userId: ws.userId, taskId: null, stepId: null, agentSlug, conversationId: null };
    const single = await executeTool("use_skill", { skill: k1, input: { text: "hello" } }, ctx, rt.allowedTools);
    expect(single).toMatchObject({ status: "ok", output: { status: "succeeded", version: 1 } });
    const plan = await executeTool("use_skill", { plan: [{ id: "one", skill: k1, input: { text: "x" } }, { id: "two", skill: k2, after: ["one"], inputFrom: { text: "one.summary" } }] }, ctx, rt.allowedTools);
    expect(plan).toMatchObject({ status: "ok", output: { status: "completed" } });
    const bad = await executeTool("use_skill", { plan: [{ id: "a", skill: k1, after: ["a"] }] }, ctx, rt.allowedTools);
    expect(bad.status).not.toBe("ok");
    const both = await executeTool("use_skill", { skill: k1, input: { text: "x" }, plan: [{ id: "a", skill: k1 }] }, ctx, rt.allowedTools);
    expect(both.status).not.toBe("ok");
  });
});
