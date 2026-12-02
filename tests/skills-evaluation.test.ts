/**
 * NSIP phase 7 — Skills Intelligence and Evaluation: run quality, per-step usage, customer feedback as evidence,
 * aggregated performance and compatibility (no content), performance-based recommendations with minimum samples,
 * improvement drafts that stay drafts, and model evaluation of test runs against the skill's criteria.
 */
import { beforeAll, describe, expect, it } from "vitest";
import { query, queryOne } from "@/lib/db";
import { ensureWorkspaceSeeded, syncCatalog } from "@/lib/agents/registry";
import { handleChatMessage } from "@/lib/orchestrator/chat";
import { runTask } from "@/lib/orchestrator/engine";
import { submitFeedback } from "@/lib/learning";
import { runSkill } from "@/lib/skills/store";
import { activateVersion, createSkill, getSkillMeta, listVersionHistory, setSkillAvailability, type Actor } from "@/lib/skills/library";
import { analyzePerformance, draftImprovement, judgeVersion, runQuality, skillCompatibility, skillPerformance, ANALYSIS } from "@/lib/skills/evaluation";
import { listRecommendations, decideRecommendation } from "@/lib/skills/factory/gaps";
import { updateSkillSettings } from "@/lib/skills/settings";
import { makeUser } from "./helpers";

const owner: Actor = { label: "admin-panel", reason: "Phase 7 evaluation test" };
const uid = () => Math.random().toString(36).slice(2, 8);
const contract = {
  inputs: [{ key: "text", label: "Text", type: "string", required: true }],
  outputs: [{ key: "summary", label: "Summary", type: "string", required: true }, { key: "points", label: "Points", type: "string_list", required: true, minItems: 1 }],
  procedure: "Summarise the text and list its key points.", requiredTools: [], requiredClearance: "internal",
  tests: [{ name: "basic", input: { text: "Quarterly revenue grew." } }],
};
async function execSkill(over: Record<string, unknown> = {}) {
  const key = `ev_${uid()}`;
  await createSkill({ scope: null, key, contract, content: {
    name: `Evaluated ${key}`, nameAr: `مهارة ${key}`, summary: `Summarises business text ${key} into a sentence and key points.`,
    keywords: [`kw${key}`], domainKey: "productivity_admin", instructions: "Summarise the text clearly.",
    evaluationCriteria: ["The summary is one sentence", "Every key point is supported by the text"], ...over } }, owner);
  await setSkillAvailability({ scope: null, key, availability: "all" }, owner);
  await activateVersion({ scope: null, key, version: 1 }, owner);
  return key;
}

let ws: { workspaceId: string; userId: string };
beforeAll(async () => {
  await syncCatalog();
  ws = await makeUser("Evaluation");
  await ensureWorkspaceSeeded(ws.workspaceId);
  await updateSkillSettings({ billingWorkspaceId: ws.workspaceId, confirmPlatformWorkspace: true }, owner);
});

describe("run quality", () => {
  it("scores outcomes, and ignores runs that say nothing about the skill", async () => {
    expect([runQuality("succeeded", 1, null), runQuality("succeeded", 2, null), runQuality("invalid", 2, "invalid_output"), runQuality("failed", 1, "invalid_model_output")]).toEqual([1, 0.7, 0.3, 0]);
    expect([runQuality("invalid", 1, "invalid_input"), runQuality("failed", 1, "timeout"), runQuality("failed", 1, "ai_credit_exhausted"), runQuality("blocked", 1, "not_permitted")]).toEqual([null, null, null, null]);
    const key = await execSkill();
    const ok = await runSkill({ workspaceId: ws.workspaceId, key, input: { text: "fine" }, userId: ws.userId, agentSlug: "writing" });
    const retried = await runSkill({ workspaceId: ws.workspaceId, key, input: { text: "[invalid-once]" }, userId: ws.userId, agentSlug: "writing" });
    const bad = await runSkill({ workspaceId: ws.workspaceId, key, input: { text: "[invalid-always]" }, userId: ws.userId, agentSlug: "writing" });
    const badInput = await runSkill({ workspaceId: ws.workspaceId, key, input: {}, userId: ws.userId, agentSlug: "writing" });
    const q = async (id: string) => (await queryOne<{ q: number | null }>("SELECT quality_score AS q FROM skill_runs WHERE id=$1", [id]))!.q;
    expect([await q(ok.runId), await q(retried.runId), await q(bad.runId), await q(badInput.runId)]).toEqual([1, 0.7, expect.closeTo(0.3, 5), null]);
  });
});

describe("usage and feedback evidence", () => {
  it("records what each step was offered and loaded, and customer ratings become skill evidence", async () => {
    const r = await handleChatMessage({ workspaceId: ws.workspaceId, userId: ws.userId, locale: "en", text: "Extract the mandatory requirements from the RFP contract clause [load-skill]" });
    expect(await runTask(r.taskId!)).toBe("completed");
    const usage = await query<{ skill_key: string; offered: boolean; loaded: boolean; step_succeeded: boolean; feedback: number | null }>(
      "SELECT skill_key, offered, loaded, step_succeeded, feedback FROM skill_step_usage WHERE task_id=$1 ORDER BY skill_key", [r.taskId]);
    expect(usage.length).toBeGreaterThan(0);
    const loaded = usage.filter((u) => u.loaded);
    expect(loaded).toHaveLength(1);
    expect(loaded[0]).toMatchObject({ offered: true, step_succeeded: true, feedback: null });

    await submitFeedback(ws.workspaceId, ws.userId, "owner", { taskId: r.taskId!, rating: -1 });
    const after = await queryOne<{ feedback: number }>("SELECT feedback FROM skill_step_usage WHERE task_id=$1 AND loaded", [r.taskId]);
    expect(after!.feedback).toBe(-1);
    // Offered-but-unused skills are not blamed.
    expect((await query("SELECT 1 FROM skill_step_usage WHERE task_id=$1 AND NOT loaded AND NOT ran AND feedback IS NOT NULL", [r.taskId])).length).toBe(0);
    const ev = await queryOne<{ score: number; evaluator: string }>("SELECT score, evaluator FROM skill_evaluations WHERE skill_key=$1 AND evaluator='user' ORDER BY created_at DESC LIMIT 1", [loaded[0].skill_key]);
    expect(ev).toEqual({ score: 0, evaluator: "user" });
    // Changing the rating updates the evidence instead of adding to it.
    await submitFeedback(ws.workspaceId, ws.userId, "owner", { taskId: r.taskId!, rating: 1 });
    const evs = await query<{ score: number }>("SELECT score FROM skill_evaluations WHERE skill_key=$1 AND evaluator='user' AND step_id=(SELECT step_id FROM skill_step_usage WHERE task_id=$2 AND loaded)", [loaded[0].skill_key, r.taskId]);
    expect(evs).toEqual([{ score: 1 }]);
  });
});

describe("performance and compatibility (aggregates only)", () => {
  it("summarises success, quality, retries, cost, agents, models and failing fields — never content", async () => {
    const key = await execSkill();
    for (let i = 0; i < 3; i++) await runSkill({ workspaceId: ws.workspaceId, key, input: { text: `CONFIDENTIAL-${i} fine` }, userId: ws.userId, agentSlug: "writing" });
    await runSkill({ workspaceId: ws.workspaceId, key, input: { text: "CONFIDENTIAL [invalid-always]" }, userId: ws.userId, agentSlug: "research" });
    const [p] = await skillPerformance(30, key);
    expect(p).toMatchObject({ key, runs: 4, succeeded: 3, successRate: 75, retries: 1 });
    expect(p.quality).toBeCloseTo((1 + 1 + 1 + 0.3) / 4, 2);
    const c = await skillCompatibility(key, 30);
    expect(c.byAgent.map((a) => a.agent).sort()).toEqual(["research", "writing"]);
    expect(c.byAgent.find((a) => a.agent === "research")!.successRate).toBe(0);
    expect(c.byModel[0].runs).toBe(4);
    expect(c.issueFields.map((f) => f.field)).toEqual(expect.arrayContaining(["output.summary"]));
    expect(JSON.stringify({ p, c })).not.toContain("CONFIDENTIAL");
  });
});

describe("recommendations from performance", () => {
  it("proposes improvements only with enough evidence, respects dismissals, and is rate-limited", async () => {
    const weak = await execSkill();
    for (let i = 0; i < ANALYSIS.minRuns - 1; i++) await runSkill({ workspaceId: ws.workspaceId, key: weak, input: { text: "[invalid-always]" }, userId: ws.userId, agentSlug: "writing" });
    await analyzePerformance({ force: true });
    expect((await listRecommendations()).some((r) => r.skillKey === weak)).toBe(false); // 7 runs: not enough evidence
    await runSkill({ workspaceId: ws.workspaceId, key: weak, input: { text: "[invalid-always]" }, userId: ws.userId, agentSlug: "writing" });
    await analyzePerformance({ force: true });
    const rec = (await listRecommendations()).find((r) => r.skillKey === weak && r.kind === "improve")!;
    expect(rec.evidence).toMatchObject({ reason: "low_quality", runs: ANALYSIS.minRuns, successRate: 0 });
    expect(JSON.stringify(rec.evidence)).toContain("output.summary"); // failing field names only

    await decideRecommendation(rec.id, "dismissed", owner);
    await analyzePerformance({ force: true });
    expect((await listRecommendations()).filter((r) => r.skillKey === weak && r.kind === "improve")).toMatchObject([{ status: "dismissed" }]);
    expect((await analyzePerformance()).ran).toBe(false);
  });

  it("flags rarely chosen skills, overlapping skills and unused skills; never deprecates built-ins", async () => {
    const shy = await execSkill();
    for (let i = 0; i < ANALYSIS.minOffered; i++) {
      await query("INSERT INTO skill_step_usage(workspace_id, agent_slug, skill_key, offered, loaded, step_succeeded) VALUES ($1,'writing',$2,true,false,true)", [ws.workspaceId, shy]);
    }
    const tag = uid();
    const a = await execSkill({ name: `Supplier scorecard ${tag}`, summary: `Scores suppliers ${tag} on delivery quality price and risk.`, keywords: [`scorecard${tag}`, "suppliers"] });
    const b = await execSkill({ name: `Supplier scorecard ${tag} v2`, summary: `Scores suppliers ${tag} on delivery quality price and risk.`, keywords: [`scorecard${tag}`, "suppliers"] });
    const old = await execSkill();
    await query("UPDATE skills SET created_at = now() - interval '90 days' WHERE workspace_id IS NULL AND key=$1", [old]);
    await analyzePerformance({ force: true });
    const recs = await listRecommendations();
    expect(recs.find((r) => r.skillKey === shy)).toMatchObject({ kind: "reselect", evidence: { reason: "rarely_chosen", offered: ANALYSIS.minOffered, loaded: 0 } });
    expect(recs.find((r) => r.kind === "consolidate" && (r.evidence.skills as string[]).includes(a))?.evidence.skills).toEqual([a, b].sort());
    expect(recs.find((r) => r.skillKey === old)).toMatchObject({ kind: "deprecate" });
    expect(recs.some((r) => r.kind === "deprecate" && r.skillKey === "web_research")).toBe(false);
  });
});

describe("improvement drafts and evaluation", () => {
  it("an improvement becomes a new DRAFT version; agents keep the active one", async () => {
    const key = await execSkill();
    await query(`INSERT INTO skill_recommendations(kind, skill_key, signature, title, evidence) VALUES ('improve',$1,$2,'Improve it',$3)`,
      [key, `t-${key}`, { reason: "low_quality", successRate: 40, issueFields: [{ field: "output.points", n: 9 }] }]);
    const id = (await queryOne<{ id: string }>("SELECT id FROM skill_recommendations WHERE signature=$1", [`t-${key}`]))!.id;
    const d = await draftImprovement(id, owner);
    expect(d).toMatchObject({ key, version: 2, stage: "draft" });
    expect((await getSkillMeta(null, key)).activeVersion).toBe(1);
    expect((await listVersionHistory(null, key))[0]).toMatchObject({ version: 2, stage: "draft", changeNote: expect.stringContaining("Improvement draft") });
    expect((await queryOne<{ status: string }>("SELECT status FROM skill_recommendations WHERE id=$1", [id]))!.status).toBe("accepted");
    expect(await queryOne("SELECT 1 FROM usage_records WHERE workspace_id=$1 AND purpose='skill_improvement'", [ws.workspaceId])).not.toBeNull();

    await query(`INSERT INTO skill_recommendations(kind, signature, title, evidence) VALUES ('new',$1,'Gap',$2)`, [`t-new-${key}`, { terms: ["a", "b"] }]);
    const gapId = (await queryOne<{ id: string }>("SELECT id FROM skill_recommendations WHERE signature=$1", [`t-new-${key}`]))!.id;
    await expect(draftImprovement(gapId, owner)).rejects.toThrow(/Only improve and reselect/);
  });

  it("evaluates test outputs against the skill's criteria, billed to the platform workspace", async () => {
    const key = await execSkill();
    const r = await judgeVersion(key, 1, owner);
    expect(r).toMatchObject({ version: 1, testsPassed: true, results: [{ test: "basic", score: 0.85 }], average: 0.85 });
    expect(await queryOne("SELECT 1 FROM skill_evaluations WHERE skill_key=$1 AND evaluator='judge' AND workspace_id=$2", [key, ws.workspaceId])).not.toBeNull();
    const [p] = await skillPerformance(30, key);
    expect(p.judge).toEqual({ n: 1, avg: 0.85 });
    const noCriteria = await execSkill({ evaluationCriteria: [] });
    await expect(judgeVersion(noCriteria, 1, owner)).rejects.toMatchObject({ code: "no_criteria" });
  });
});
