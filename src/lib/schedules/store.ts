/**
 * Recurring scheduled tasks. A schedule stores a plain-language instruction; when it is due it is sent
 * to the orchestrator exactly like a chat message from its creator, so planning, permissions, approvals,
 * emergency stop, budgets and audit all apply. Runs are claimed atomically so a schedule never fires twice.
 *
 * The scheduler is driven by the cron tick and, opportunistically, by the app's periodic approvals poll
 * (so schedules fire within ~20 s while anyone has Nexus open, even on Vercel Hobby's daily cron).
 */
import { getMembership } from "../auth/session";
import { isAccountBlocked } from "../platform/accounts";
import { z } from "zod";
import { query, queryOne, transaction } from "../db";
import { badRequest, forbidden, notFound } from "../errors";
import { audit } from "../audit";
import { ROLE_RANK, type Role } from "../auth/session";
import { publicError } from "../public-errors";
import { redactSecrets } from "../security/crypto";

export const FREQUENCIES = ["daily", "weekdays", "weekly", "monthly"] as const;
export type Frequency = (typeof FREQUENCIES)[number];

export interface ScheduleRecord {
  id: string; title: string; prompt: string; frequency: Frequency; weekday: number | null; dayOfMonth: number | null;
  timeOfDay: string; timezone: string; enabled: boolean; nextRunAt: string; lastRunAt: string | null; lastTaskId: string | null;
  lastError: string | null; runCount: number; source: string | null; createdBy: string; createdByName: string | null; createdAt: string;
  workflowId: string | null; workflowInputs: Record<string, string>;
}

const COLS = `s.id, s.title, s.prompt, s.frequency, s.weekday, s.day_of_month AS "dayOfMonth", s.time_of_day AS "timeOfDay", s.timezone, s.enabled,
  s.next_run_at AS "nextRunAt", s.last_run_at AS "lastRunAt", s.last_task_id AS "lastTaskId", s.last_error AS "lastError", s.run_count AS "runCount",
  s.source, s.created_by AS "createdBy", u.name AS "createdByName", s.created_at AS "createdAt", s.workflow_id AS "workflowId", s.workflow_inputs AS "workflowInputs"`;

function validTimezone(tz: string): boolean {
  try { new Intl.DateTimeFormat("en", { timeZone: tz }); return true; } catch { return false; }
}

export const ScheduleInput = z.object({
  title: z.string().trim().min(2).max(120),
  prompt: z.string().trim().max(4000).default(""),
  /** Run a saved workflow (with fixed inputs) instead of a free-text instruction. */
  workflowId: z.string().uuid().nullish(),
  workflowInputs: z.record(z.string(), z.string().max(500)).default({}),
  frequency: z.enum(FREQUENCIES),
  weekday: z.number().int().min(0).max(6).nullish(),
  dayOfMonth: z.number().int().min(1).max(28).nullish(),
  timeOfDay: z.string().regex(/^([01]\d|2[0-3]):[0-5]\d$/, "Use HH:MM (24-hour)"),
  timezone: z.string().max(64).refine(validTimezone, "Unknown timezone").default("Asia/Riyadh"),
  source: z.string().max(60).nullish(),
}).superRefine((v, ctx) => {
  if (!v.workflowId && v.prompt.length < 5) ctx.addIssue({ code: "custom", path: ["prompt"], message: "Describe what the team should do" });
  if (v.frequency === "weekly" && (v.weekday === null || v.weekday === undefined)) ctx.addIssue({ code: "custom", path: ["weekday"], message: "Choose a day of the week" });
  if (v.frequency === "monthly" && !v.dayOfMonth) ctx.addIssue({ code: "custom", path: ["dayOfMonth"], message: "Choose a day of the month (1–28)" });
});
export type ScheduleInputT = z.infer<typeof ScheduleInput>;

// ───────────────────────── Time (no dependencies; any IANA zone) ─────────────────────────

function partsIn(date: Date, tz: string) {
  const f = new Intl.DateTimeFormat("en-US", { timeZone: tz, hourCycle: "h23", year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", second: "2-digit", weekday: "short" });
  const p = Object.fromEntries(f.formatToParts(date).map((x) => [x.type, x.value]));
  return { y: +p.year, m: +p.month, d: +p.day, h: +p.hour, min: +p.minute, s: +p.second, wd: ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"].indexOf(p.weekday) };
}
function offsetMs(date: Date, tz: string): number {
  const p = partsIn(date, tz);
  return Date.UTC(p.y, p.m - 1, p.d, p.h, p.min, p.s) - Math.floor(date.getTime() / 1000) * 1000;
}
/** Converts a wall-clock time in `tz` to a UTC instant (handles DST by re-checking the offset). */
export function zonedToUtc(y: number, m: number, d: number, h: number, min: number, tz: string): Date {
  const guess = Date.UTC(y, m - 1, d, h, min);
  let t = guess - offsetMs(new Date(guess), tz);
  t = guess - offsetMs(new Date(t), tz);
  return new Date(t);
}

/** The first run strictly after `after`. Workdays follow the Gulf week (Sunday–Thursday). */
export function nextRunAt(s: { frequency: Frequency; weekday?: number | null; dayOfMonth?: number | null; timeOfDay: string; timezone: string }, after: Date = new Date()): Date {
  const [hh, mm] = s.timeOfDay.split(":").map(Number);
  const today = partsIn(after, s.timezone);
  for (let i = 0; i < 400; i++) {
    const day = new Date(Date.UTC(today.y, today.m - 1, today.d + i));
    const y = day.getUTCFullYear(), m = day.getUTCMonth() + 1, d = day.getUTCDate(), wd = day.getUTCDay();
    const match = s.frequency === "daily" || (s.frequency === "weekdays" && wd <= 4) || (s.frequency === "weekly" && wd === s.weekday) || (s.frequency === "monthly" && d === s.dayOfMonth);
    if (!match) continue;
    const at = zonedToUtc(y, m, d, hh, mm, s.timezone);
    if (at.getTime() > after.getTime()) return at;
  }
  throw new Error("Could not compute the next run");
}

// ───────────────────────── CRUD ─────────────────────────

const canWrite = (role: Role) => ROLE_RANK[role] >= ROLE_RANK.member;

export async function listSchedules(workspaceId: string): Promise<ScheduleRecord[]> {
  return query<ScheduleRecord>(`SELECT ${COLS} FROM scheduled_tasks s LEFT JOIN users u ON u.id=s.created_by WHERE s.workspace_id=$1 ORDER BY s.enabled DESC, s.next_run_at`, [workspaceId]);
}

async function getSchedule(workspaceId: string, id: string): Promise<ScheduleRecord> {
  const r = await queryOne<ScheduleRecord>(`SELECT ${COLS} FROM scheduled_tasks s LEFT JOIN users u ON u.id=s.created_by WHERE s.workspace_id=$1 AND s.id=$2`, [workspaceId, id]);
  if (!r) throw notFound("Schedule not found");
  return r;
}

export async function createSchedule(workspaceId: string, userId: string, role: Role, raw: unknown, ip?: string): Promise<ScheduleRecord> {
  if (!canWrite(role)) throw forbidden("Viewers cannot schedule tasks");
  const v = ScheduleInput.parse(raw);
  const count = await queryOne<{ n: number }>("SELECT count(*)::int AS n FROM scheduled_tasks WHERE workspace_id=$1", [workspaceId]);
  if (count!.n >= 50) throw badRequest("A workspace can have up to 50 schedules");
  if (v.workflowId && !(await queryOne("SELECT 1 FROM workflows WHERE workspace_id=$1 AND id=$2 AND status='published'", [workspaceId, v.workflowId]))) {
    throw badRequest("Only published workflows of this workspace can be scheduled");
  }
  const row = await queryOne<{ id: string }>(
    `INSERT INTO scheduled_tasks(workspace_id, created_by, title, prompt, frequency, weekday, day_of_month, time_of_day, timezone, next_run_at, source, workflow_id, workflow_inputs)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13) RETURNING id`,
    [workspaceId, userId, v.title, v.prompt || v.title, v.frequency, v.frequency === "weekly" ? v.weekday : null, v.frequency === "monthly" ? v.dayOfMonth : null, v.timeOfDay, v.timezone, nextRunAt(v), v.source ?? null,
      v.workflowId ?? null, v.workflowInputs],
  );
  await audit({ workspaceId, userId, actorType: "user", action: "schedule.created", targetType: "schedule", targetId: row!.id, metadata: { title: v.title, frequency: v.frequency, time: v.timeOfDay }, ip });
  return getSchedule(workspaceId, row!.id);
}

/** Only the creator or an admin may change a schedule (it runs with the creator's identity). */
async function assertCanManage(workspaceId: string, id: string, userId: string, role: Role) {
  const s = await getSchedule(workspaceId, id);
  if (s.createdBy !== userId && ROLE_RANK[role] < ROLE_RANK.admin) throw forbidden("Only the person who created this schedule or an admin can change it");
  return s;
}

export async function updateSchedule(workspaceId: string, id: string, userId: string, role: Role, raw: unknown, ip?: string): Promise<ScheduleRecord> {
  const cur = await assertCanManage(workspaceId, id, userId, role);
  const patch = z.object({ enabled: z.boolean().optional() }).passthrough().parse(raw);
  const timing = ScheduleInput.safeParse({ ...cur, ...patch });
  if (!timing.success) throw timing.error;
  const v = timing.data;
  const enabled = patch.enabled ?? cur.enabled;
  await query(
    `UPDATE scheduled_tasks SET title=$3, prompt=$4, frequency=$5, weekday=$6, day_of_month=$7, time_of_day=$8, timezone=$9, enabled=$10,
            next_run_at=$11, last_error = CASE WHEN $10 THEN NULL ELSE last_error END, updated_at=now() WHERE workspace_id=$1 AND id=$2`,
    [workspaceId, id, v.title, v.prompt, v.frequency, v.frequency === "weekly" ? v.weekday : null, v.frequency === "monthly" ? v.dayOfMonth : null, v.timeOfDay, v.timezone, enabled, nextRunAt(v)],
  );
  await audit({ workspaceId, userId, actorType: "user", action: "schedule.updated", targetType: "schedule", targetId: id, metadata: { enabled, frequency: v.frequency, time: v.timeOfDay }, ip });
  return getSchedule(workspaceId, id);
}

export async function deleteSchedule(workspaceId: string, id: string, userId: string, role: Role, ip?: string): Promise<void> {
  await assertCanManage(workspaceId, id, userId, role);
  await query("DELETE FROM scheduled_tasks WHERE workspace_id=$1 AND id=$2", [workspaceId, id]);
  await audit({ workspaceId, userId, actorType: "user", action: "schedule.deleted", targetType: "schedule", targetId: id, ip });
}

// ───────────────────────── Runner ─────────────────────────

type DueRow = { id: string; workspace_id: string; created_by: string; title: string; prompt: string; frequency: Frequency; weekday: number | null; day_of_month: number | null; time_of_day: string; timezone: string; workflow_id: string | null; workflow_inputs: Record<string, string> };
const DUE_COLS = "id, workspace_id, created_by, title, prompt, frequency, weekday, day_of_month, time_of_day, timezone, workflow_id, workflow_inputs";

/** Starts one run of a schedule as its creator. Returns the task id (null for a direct answer). */
async function startRun(s: DueRow, trigger: "schedule" | "manual"): Promise<string | null> {
  if (await isAccountBlocked(s.workspace_id)) {
    await query("UPDATE scheduled_tasks SET last_error=$2, updated_at=now() WHERE id=$1", [s.id, "Skipped: this account is suspended."]);
    return null;
  }
  const access = await getMembership(s.created_by, s.workspace_id);
  const locale = (await queryOne<{ locale: "en" | "ar" }>("SELECT locale FROM users WHERE id=$1", [s.created_by]))?.locale ?? "en";
  const member = access ? { role: access.role, locale } : null;
  if (!member || ROLE_RANK[member.role] < ROLE_RANK.member) {
    await query("UPDATE scheduled_tasks SET enabled=false, last_error=$2, updated_at=now() WHERE id=$1", [s.id, "Paused: the person who created this schedule no longer has permission to run tasks in this workspace."]);
    await audit({ workspaceId: s.workspace_id, actorType: "system", action: "schedule.paused", targetType: "schedule", targetId: s.id, metadata: { reason: "creator_not_permitted" } });
    return null;
  }
  try {
    let taskId: string | null;
    if (s.workflow_id) {
      const { runWorkflow } = await import("../workflows/store");
      taskId = (await runWorkflow({ workspaceId: s.workspace_id, userId: s.created_by, role: member.role, id: s.workflow_id, inputs: s.workflow_inputs, trigger: "schedule" })).taskId;
    } else {
      const { handleChatMessage } = await import("../orchestrator/chat");
      taskId = (await handleChatMessage({ workspaceId: s.workspace_id, userId: s.created_by, locale: member.locale ?? "en", text: s.prompt })).taskId;
    }
    await query("UPDATE scheduled_tasks SET last_task_id=$2, last_error=NULL, run_count=run_count+1, updated_at=now() WHERE id=$1", [s.id, taskId]);
    await audit({ workspaceId: s.workspace_id, userId: s.created_by, actorType: "system", action: "schedule.ran", targetType: "schedule", targetId: s.id, metadata: { trigger, taskId, workflowId: s.workflow_id } });
    return taskId;
  } catch (e) {
    const pub = publicError(e);
    await query("UPDATE scheduled_tasks SET last_error=$2, updated_at=now() WHERE id=$1", [s.id, pub.message]);
    await audit({ workspaceId: s.workspace_id, actorType: "system", action: "schedule.failed", targetType: "schedule", targetId: s.id, metadata: { trigger, error: pub.technical, code: pub.code } });
    return null;
  }
}

/**
 * Claims due schedules (FOR UPDATE SKIP LOCKED, next run moved forward before running) and starts them.
 * A schedule that missed several runs (e.g. the server was asleep) runs once, then continues on time.
 */
export async function runDueSchedules(limit = 5, workspaceId?: string): Promise<string[]> {
  const claimed = await transaction(async (c) => {
    const rows = (await c.query<DueRow>(
      `SELECT ${DUE_COLS} FROM scheduled_tasks
        WHERE enabled AND next_run_at <= now() ${workspaceId ? "AND workspace_id=$2" : ""}
        ORDER BY next_run_at LIMIT $1 FOR UPDATE SKIP LOCKED`, workspaceId ? [limit, workspaceId] : [limit])).rows;
    for (const r of rows) {
      const next = nextRunAt({ frequency: r.frequency, weekday: r.weekday, dayOfMonth: r.day_of_month, timeOfDay: r.time_of_day, timezone: r.timezone });
      await c.query("UPDATE scheduled_tasks SET next_run_at=$2, last_run_at=now(), updated_at=now() WHERE id=$1", [r.id, next]);
    }
    return rows;
  });
  const ids: string[] = [];
  for (const s of claimed) { await startRun(s, "schedule"); ids.push(s.id); }
  return ids;
}

/** "Run now" from the UI: does not change the regular timing. */
export async function runScheduleNow(workspaceId: string, id: string, userId: string, role: Role): Promise<{ taskId: string | null }> {
  await assertCanManage(workspaceId, id, userId, role);
  const s = await queryOne<DueRow>(`SELECT ${DUE_COLS} FROM scheduled_tasks WHERE workspace_id=$1 AND id=$2`, [workspaceId, id]);
  await query("UPDATE scheduled_tasks SET last_run_at=now() WHERE id=$1", [id]);
  return { taskId: await startRun(s!, "manual") };
}
