/**
 * Learning, stage 1 (Product Master V1.1 §8.1 Workspace Learning, §8.2 consent, §8.3 Stage 1–2).
 *
 * - Feedback: a person rates a task result or an agent's step (good / needs work) and may add a correction.
 * - Workspace learning: a correction becomes a lesson in that agent's private memory. It is applied only after
 *   approval (proposed → active in Memory), unless an admin chooses to apply it immediately. Lessons inherit the
 *   step's data classification, so agents only see them within their clearance.
 * - Agent quality: success rate, ratings and correction rate per agent; insights flag recurring problems
 *   (pattern detection) for a person to act on — nothing changes agent settings automatically.
 * - Central learning consent: an explicit, scoped, withdrawable decision by the workspace owner, recorded with
 *   history. Off by default. No data leaves the workspace: there is no central pipeline yet.
 */
import { query, queryOne } from "./db";
import { AppError, badRequest, forbidden, notFound } from "./errors";
import { audit } from "./audit";
import { addMemory } from "./memory/store";
import { applyFeedbackToObservations } from "./optimizer/policy";
import { isLevel } from "./security/classification";
import { ROLE_RANK, type Role } from "./auth/session";

export interface FeedbackInput {
  taskId: string;
  stepId?: string | null;
  rating: 1 | -1;
  comment?: string | null;
  correction?: string | null;
  /** Apply the correction to the agent immediately (admins only); otherwise it waits for approval in Memory. */
  applyNow?: boolean;
}

/** Records (or updates) one person's feedback on a task result or step; a correction proposes an agent lesson. */
export async function submitFeedback(workspaceId: string, userId: string, role: Role, f: FeedbackInput) {
  const task = await queryOne<{ id: string; title: string; status: string }>("SELECT id, title, status FROM tasks WHERE id=$1 AND workspace_id=$2", [f.taskId, workspaceId]);
  if (!task) throw notFound("Task not found");
  let step: { id: string; agent_slug: string; title: string; classification: string | null } | null = null;
  if (f.stepId) {
    step = await queryOne(`SELECT id, agent_slug, title, output_meta->>'classification' AS classification FROM task_steps WHERE id=$1 AND task_id=$2 AND workspace_id=$3`,
      [f.stepId, f.taskId, workspaceId]);
    if (!step) throw notFound("Step not found");
  }
  if (!["completed", "failed", "cancelled"].includes(task.status) && !step) throw badRequest("Feedback on the result is possible once the task has finished.");
  if (f.applyNow && ROLE_RANK[role] < ROLE_RANK.admin) throw forbidden("Only admins can apply a lesson immediately");
  const correction = f.correction?.trim() || null;
  const agentSlug = step?.agent_slug ?? "orchestrator";

  const row = await queryOne<{ id: string; memory_id: string | null }>(
    `INSERT INTO output_feedback(workspace_id, task_id, step_id, agent_slug, rating, comment, correction, created_by)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8)
     ON CONFLICT (task_id, COALESCE(step_id, '00000000-0000-0000-0000-000000000000'::uuid), created_by)
     DO UPDATE SET rating=EXCLUDED.rating, comment=EXCLUDED.comment, correction=EXCLUDED.correction, updated_at=now()
     RETURNING id, memory_id`,
    [workspaceId, f.taskId, step?.id ?? null, agentSlug, f.rating, f.comment?.trim() || null, correction, userId]);

  // The rating also teaches the runtime optimizer: "needs work" counts as a failure of the tier that produced it.
  if (step) await applyFeedbackToObservations(workspaceId, step.id, f.rating);
  // …and becomes quality evidence for the skills that step (or every step of the task) loaded or ran.
  const { applyFeedbackToSkills } = await import("./skills/evaluation");
  await applyFeedbackToSkills(workspaceId, f.taskId, step?.id ?? null, f.rating).catch(() => 0);
  let lesson: { id: string; status: string } | null = null;
  if (correction && !row!.memory_id && agentSlug !== "orchestrator") {
    const m = await addMemory({
      workspaceId, scope: "agent", agentSlug, kind: "workflow", source: "user", createdBy: userId,
      status: f.applyNow ? "active" : "proposed",
      content: `Lesson from feedback on "${step?.title ?? task.title}": ${correction}`,
      classification: isLevel(step?.classification) ? step!.classification : "internal",
      importance: 0.8,
    });
    await query("UPDATE output_feedback SET memory_id=$2 WHERE id=$1", [row!.id, m.id]);
    lesson = { id: m.id, status: m.status };
  }
  await audit({ workspaceId, userId, actorType: "user", action: "feedback.submitted", targetType: step ? "task_step" : "task", targetId: step?.id ?? f.taskId,
    metadata: { rating: f.rating, agent: agentSlug, correction: Boolean(correction), lesson: lesson?.status ?? null } });
  return { id: row!.id, lesson };
}

export async function taskFeedback(workspaceId: string, taskId: string, userId: string) {
  return query<{ stepId: string | null; rating: number; comment: string | null; correction: string | null; lessonStatus: string | null }>(
    `SELECT f.step_id AS "stepId", f.rating, f.comment, f.correction, m.status AS "lessonStatus"
       FROM output_feedback f LEFT JOIN memory_items m ON m.id=f.memory_id
      WHERE f.workspace_id=$1 AND f.task_id=$2 AND f.created_by=$3`, [workspaceId, taskId, userId]);
}

export interface AgentQuality {
  agent: string; name: string | null; steps: number; completed: number; failed: number; successRate: number | null;
  ratings: number; positive: number; positiveRate: number | null; corrections: number; correctionRate: number | null;
  lessonsActive: number; lessonsPending: number;
}

/** Quality per agent over `days`: execution outcomes, ratings, corrections and lessons. */
export async function agentQuality(workspaceId: string, days = 30): Promise<AgentQuality[]> {
  const rows = await query<AgentQuality>(
    `WITH s AS (
       SELECT agent_slug, count(*)::int AS steps, count(*) FILTER (WHERE status='completed')::int AS completed, count(*) FILTER (WHERE status='failed')::int AS failed
         FROM task_steps WHERE workspace_id=$1 AND created_at > now() - make_interval(days => $2) GROUP BY agent_slug),
     f AS (
       SELECT agent_slug, count(*)::int AS ratings, count(*) FILTER (WHERE rating=1)::int AS positive, count(*) FILTER (WHERE correction IS NOT NULL)::int AS corrections
         FROM output_feedback WHERE workspace_id=$1 AND created_at > now() - make_interval(days => $2) GROUP BY agent_slug),
     l AS (
       SELECT agent_slug, count(*) FILTER (WHERE status='active')::int AS active, count(*) FILTER (WHERE status='proposed')::int AS pending
         FROM memory_items WHERE workspace_id=$1 AND scope='agent' AND kind='workflow' AND source='user' GROUP BY agent_slug)
     SELECT COALESCE(s.agent_slug, f.agent_slug) AS agent, a.name,
            COALESCE(s.steps,0) AS steps, COALESCE(s.completed,0) AS completed, COALESCE(s.failed,0) AS failed,
            CASE WHEN COALESCE(s.completed,0)+COALESCE(s.failed,0) > 0 THEN s.completed::float / (s.completed + s.failed) END AS "successRate",
            COALESCE(f.ratings,0) AS ratings, COALESCE(f.positive,0) AS positive,
            CASE WHEN COALESCE(f.ratings,0) > 0 THEN f.positive::float / f.ratings END AS "positiveRate",
            COALESCE(f.corrections,0) AS corrections,
            CASE WHEN COALESCE(f.ratings,0) > 0 THEN f.corrections::float / f.ratings END AS "correctionRate",
            COALESCE(l.active,0) AS "lessonsActive", COALESCE(l.pending,0) AS "lessonsPending"
       FROM s FULL JOIN f ON f.agent_slug=s.agent_slug
       LEFT JOIN l ON l.agent_slug=COALESCE(s.agent_slug, f.agent_slug)
       LEFT JOIN agents a ON a.workspace_id=$1 AND a.slug=COALESCE(s.agent_slug, f.agent_slug) AND a.deleted_at IS NULL
      ORDER BY COALESCE(s.steps,0) DESC`, [workspaceId, days]);
  return rows;
}

export interface Insight { kind: "low_success" | "negative_feedback" | "pending_lessons" | "failing_tool"; subject: string; detail: Record<string, number | string> }

/** Pattern detection (stage 2): recurring problems for a person to review. Thresholds are deliberately simple. */
export async function learningInsights(workspaceId: string, quality?: AgentQuality[]): Promise<Insight[]> {
  const q = quality ?? await agentQuality(workspaceId);
  const out: Insight[] = [];
  for (const a of q) {
    if (a.successRate !== null && a.completed + a.failed >= 5 && a.successRate < 0.7) out.push({ kind: "low_success", subject: a.agent, detail: { successRate: Math.round(a.successRate * 100), runs: a.completed + a.failed } });
    if (a.ratings - a.positive >= 3) out.push({ kind: "negative_feedback", subject: a.agent, detail: { negative: a.ratings - a.positive, ratings: a.ratings } });
    if (a.lessonsPending > 0) out.push({ kind: "pending_lessons", subject: a.agent, detail: { pending: a.lessonsPending } });
  }
  const tools = await query<{ tool_name: string; failures: number }>(
    `SELECT tool_name, count(*)::int AS failures FROM tool_executions WHERE workspace_id=$1 AND status='failed' AND created_at > now() - interval '7 days'
      GROUP BY tool_name HAVING count(*) >= 3 ORDER BY failures DESC LIMIT 5`, [workspaceId]);
  for (const t of tools) out.push({ kind: "failing_tool", subject: t.tool_name, detail: { failures: t.failures } });
  return out;
}

// ───────────────────────── Central learning consent ─────────────────────────

/**
 * capability_gaps: keywords of requests no specialised skill matched may feed the platform's skill-gap recommendations
 * (terms shared by several requests only; never excerpts). Offered in Settings → Data with the owner-approved wording.
 */
export const CENTRAL_SCOPES = ["quality_signals", "deidentified_patterns", "capability_gaps"] as const;
export type CentralScope = (typeof CENTRAL_SCOPES)[number];

export async function consentState(workspaceId: string) {
  const last = await queryOne<{ action: "granted" | "withdrawn"; scopes: string[]; decided_by: string | null; name: string | null; created_at: Date }>(
    `SELECT c.action, c.scopes, c.decided_by, u.name, c.created_at FROM learning_consents c LEFT JOIN users u ON u.id=c.decided_by
      WHERE c.workspace_id=$1 ORDER BY c.created_at DESC LIMIT 1`, [workspaceId]);
  const history = await query<{ action: string; scopes: string[]; by: string | null; at: Date }>(
    `SELECT c.action, c.scopes, u.name AS by, c.created_at AS at FROM learning_consents c LEFT JOIN users u ON u.id=c.decided_by
      WHERE c.workspace_id=$1 ORDER BY c.created_at DESC LIMIT 20`, [workspaceId]);
  return {
    enabled: last?.action === "granted", scopes: last?.action === "granted" ? last.scopes : [],
    decidedBy: last?.name ?? null, decidedAt: last?.created_at ?? null, history,
    // Only capability-gap keywords are used centrally (skills gap analysis); the other scopes are recorded only.
    transmitting: last?.action === "granted" && last.scopes.includes("capability_gaps"),
  };
}

/** Owner-only: grant (with explicit scopes) or withdraw consent. Every decision is kept as history and audited. */
export async function setConsent(workspaceId: string, userId: string, role: Role, enabled: boolean, scopes: CentralScope[], ip?: string | null) {
  if (role !== "owner") throw forbidden("Only the workspace owner can decide on central learning");
  if (enabled && !scopes.length) throw badRequest("Choose at least one kind of data to contribute, or leave central learning off.");
  const current = await consentState(workspaceId);
  if (current.enabled === enabled && JSON.stringify([...current.scopes].sort()) === JSON.stringify([...scopes].sort())) return current;
  if (!enabled && !current.enabled) throw new AppError(409, "not_granted", "Central learning is already off.");
  await query("INSERT INTO learning_consents(workspace_id, action, scopes, decided_by) VALUES ($1,$2,$3,$4)", [workspaceId, enabled ? "granted" : "withdrawn", enabled ? scopes : [], userId]);
  await audit({ workspaceId, userId, actorType: "user", action: enabled ? "learning.consent_granted" : "learning.consent_withdrawn", targetType: "workspace", targetId: workspaceId, metadata: { scopes: enabled ? scopes : [] }, ip });
  return consentState(workspaceId);
}
