/**
 * Workspace data lifecycle (Product Master V1.1 §5 "Data export and deletion", §10 "Data Retention Policies").
 *
 * Export: a streamed NDJSON file with every workspace table (allow-listed per table, secrets excluded), file
 * contents base64-encoded, and members' names/emails/roles (never password hashes). Every workspace-scoped table
 * must be classified in EXPORTED or NOT_EXPORTED — a test fails when a new table is added without a decision.
 *
 * Deletion: the owner schedules it (confirming the workspace name); a grace period follows during which agent work
 * is stopped and the owner can cancel. The cron tick then deletes the workspace (all workspace tables cascade) plus
 * its request logs, and keeps one audit record with no workspace content.
 *
 * Retention: optional ages after which conversations, finished tasks and audit entries are purged by the cron tick.
 */
import { query, queryOne, transaction } from "./db";
import { AppError, badRequest, forbidden } from "./errors";
import { audit } from "./audit";
import { createWorkspace } from "./auth/session";
import type { WorkspaceSettings } from "./settings";

export const DELETION_GRACE_DAYS = 7;
export const EXPORT_FORMAT = "nexus-workspace-export/1";

/** Tables exported, with columns to leave out (secrets, derived vectors) and binary columns to base64-encode. */
export const EXPORTED: Record<string, { omit?: string[]; base64?: string[] }> = {
  agent_activity_events: {}, agent_messages: {}, agent_relationships: {}, agent_runtime_sessions: {}, agent_templates: {},
  agents: {}, approvals: {}, audit_logs: {}, budget_alerts: {}, company_profiles: {}, conversations: {}, departments: {},
  generated_artifacts: { base64: ["content_bytes"] },
  integrations: { omit: ["encrypted_tokens"] },
  learning_consents: {}, output_feedback: {}, optimizer_observations: {}, optimizer_events: {},
  knowledge_bases: {},
  knowledge_files: { base64: ["content"] },
  meeting_messages: {}, meetings: {},
  memory_items: { omit: ["embedding"] },
  messages: {}, model_eval_results: {}, model_eval_runs: {}, office_settings: {}, office_workstations: {}, office_zones: {},
  scheduled_tasks: {}, skill_gap_signals: {}, skill_generations: {}, skill_imports: {}, skill_evaluations: {}, skill_resources: { base64: ["content"] }, skill_reviews: {}, skill_step_usage: {}, skill_runs: {}, skill_versions: {}, skills: { omit: ["embedding", "tsv"] }, task_steps: {}, tasks: {}, tool_executions: {},
  usage_records: {}, work_items: {},
  workflow_triggers: { omit: ["secret_hash"] },
  workflows: {}, workforce_blueprints: {},
  workspace_invitations: { omit: ["token_hash"] },
};

/** Workspace-scoped tables deliberately not exported, and why. */
export const NOT_EXPORTED: Record<string, string> = {
  assistant_grants: "private OAuth authorization records and token hashes",
  assistant_drafts: "request deduplication keys only (draft content is exported with tasks)",
  api_request_logs: "operational request logs (kept 30 days)",
  billing_requests: "billing records of the account (shared by an organization's workspaces), kept as financial history and shown on the Billing page",
  oauth_states: "short-lived OAuth handshake secrets",
  document_chunks: "derived from knowledge_files (re-created by processing)",
  embeddings: "derived vectors (re-created by processing)",
  agent_presence: "transient live state of the virtual office",
  llm_cache: "derived, expiring cache of internal model decisions",
  skill_access_rules: "platform governance rules set by the platform owner (not workspace data)",
  workspace_members: "exported separately as `members` (name, email, role)",
};

async function columnsOf(table: string): Promise<string[]> {
  const rows = await query<{ column_name: string }>(
    "SELECT column_name FROM information_schema.columns WHERE table_schema='public' AND table_name=$1 ORDER BY ordinal_position", [table]);
  return rows.map((r) => r.column_name);
}

const ident = (s: string) => `"${s.replace(/"/g, '""')}"`;

/** Yields the export as NDJSON lines: meta, members, then rows table by table (paged), then an end marker. */
export async function* exportWorkspace(workspaceId: string, requestedBy: string): AsyncGenerator<string> {
  const ws = await queryOne<{ id: string; name: string; created_at: Date; settings: unknown; organization_id: string | null }>(
    "SELECT id, name, created_at, settings, organization_id FROM workspaces WHERE id=$1", [workspaceId]);
  if (!ws) throw new AppError(404, "not_found", "Workspace not found");
  yield JSON.stringify({ type: "meta", format: EXPORT_FORMAT, exportedAt: new Date().toISOString(), workspace: ws, excludedTables: NOT_EXPORTED,
    note: "Secrets (integration tokens, trigger secrets, invitation tokens, passwords) are never exported. Binary columns are base64." }) + "\n";
  const members = await query(
    `SELECT u.id, u.name, u.email, m.role, m.created_at AS "joinedAt" FROM workspace_members m JOIN users u ON u.id=m.user_id WHERE m.workspace_id=$1`, [workspaceId]);
  for (const m of members) yield JSON.stringify({ type: "row", table: "members", data: m }) + "\n";

  const counts: Record<string, number> = { members: members.length };
  for (const [table, rule] of Object.entries(EXPORTED)) {
    const cols = (await columnsOf(table)).filter((c) => !rule.omit?.includes(c));
    if (!cols.length) continue;
    const select = cols.map((c) => (rule.base64?.includes(c) ? `encode(${ident(c)}, 'base64') AS ${ident(`${c}_base64`)}` : ident(c))).join(", ");
    counts[table] = 0;
    for (let offset = 0; ; offset += 200) {
      const rows = await query(`SELECT ${select} FROM ${ident(table)} WHERE workspace_id=$1 ORDER BY ctid LIMIT 200 OFFSET $2`, [workspaceId, offset]);
      for (const r of rows) yield JSON.stringify({ type: "row", table, data: r }) + "\n";
      counts[table] += rows.length;
      if (rows.length < 200) break;
    }
  }
  yield JSON.stringify({ type: "end", counts }) + "\n";
  await audit({ workspaceId, userId: requestedBy, actorType: "user", action: "workspace.exported", targetType: "workspace", targetId: workspaceId, metadata: { counts } });
}

// ───────────────────────── Deletion ─────────────────────────

export async function deletionStatus(workspaceId: string) {
  const r = await queryOne<{ deletion_scheduled_for: Date | null; requested_by: string | null }>(
    `SELECT w.deletion_scheduled_for, u.name AS requested_by FROM workspaces w LEFT JOIN users u ON u.id=w.deletion_requested_by WHERE w.id=$1`, [workspaceId]);
  return r?.deletion_scheduled_for ? { scheduledFor: r.deletion_scheduled_for, requestedBy: r.requested_by } : null;
}

async function requireDirectOwner(workspaceId: string, userId: string) {
  const m = await queryOne<{ role: string }>("SELECT role FROM workspace_members WHERE workspace_id=$1 AND user_id=$2", [workspaceId, userId]);
  if (m?.role !== "owner") throw forbidden("Only the workspace owner can delete the workspace");
}

/**
 * Schedules deletion after the grace period. Requires the direct owner (organization admins cannot delete a
 * workspace) and the exact workspace name. Stops all agent work immediately (emergency stop) until cancelled.
 */
export async function scheduleDeletion(workspaceId: string, userId: string, confirmName: string, ip?: string | null) {
  await requireDirectOwner(workspaceId, userId);
  const ws = await queryOne<{ name: string; deletion_scheduled_for: Date | null; settings: { emergencyStop?: boolean } | null }>(
    "SELECT name, deletion_scheduled_for, settings FROM workspaces WHERE id=$1", [workspaceId]);
  if (!ws) throw new AppError(404, "not_found", "Workspace not found");
  if (confirmName.trim() !== ws.name.trim()) throw badRequest("The name you typed does not match the workspace name.");
  if (ws.deletion_scheduled_for) return { scheduledFor: ws.deletion_scheduled_for };
  const r = await queryOne<{ deletion_scheduled_for: Date }>(
    `UPDATE workspaces SET deletion_scheduled_for = now() + make_interval(days => $3), deletion_requested_by=$2,
            deletion_prior_emergency_stop = COALESCE((settings->>'emergencyStop')::boolean, false),
            settings = jsonb_set(COALESCE(settings,'{}'::jsonb), '{emergencyStop}', 'true'::jsonb), updated_at=now()
      WHERE id=$1 RETURNING deletion_scheduled_for`, [workspaceId, userId, DELETION_GRACE_DAYS]);
  await query("UPDATE tasks SET pause_requested=true, updated_at=now() WHERE workspace_id=$1 AND status IN ('planned','running','waiting_approval')", [workspaceId]);
  await query("UPDATE tasks SET status='paused' WHERE workspace_id=$1 AND status='waiting_approval'", [workspaceId]);
  await audit({ workspaceId, userId, actorType: "user", action: "workspace.deletion_scheduled", targetType: "workspace", targetId: workspaceId,
    metadata: { scheduledFor: r!.deletion_scheduled_for, graceDays: DELETION_GRACE_DAYS }, ip });
  return { scheduledFor: r!.deletion_scheduled_for };
}

/** Cancels a scheduled deletion and restores the emergency-stop setting that was in place before. */
export async function cancelDeletion(workspaceId: string, userId: string, ip?: string | null) {
  await requireDirectOwner(workspaceId, userId);
  const r = await queryOne<{ id: string }>(
    `UPDATE workspaces SET settings = jsonb_set(COALESCE(settings,'{}'::jsonb), '{emergencyStop}', to_jsonb(COALESCE(deletion_prior_emergency_stop, false))),
            deletion_scheduled_for=NULL, deletion_requested_by=NULL, deletion_prior_emergency_stop=NULL, updated_at=now()
      WHERE id=$1 AND deletion_scheduled_for IS NOT NULL RETURNING id`, [workspaceId]);
  if (r) await audit({ workspaceId, userId, actorType: "user", action: "workspace.deletion_cancelled", targetType: "workspace", targetId: workspaceId, ip });
  return { cancelled: Boolean(r) };
}

/**
 * Deletes workspaces whose grace period has ended. Members left without any workspace get a new empty personal
 * workspace so their account keeps working. One audit record (no workspace content) is kept per deletion.
 */
export async function purgeDueWorkspaces(limit = 5): Promise<string[]> {
  const due = await query<{ id: string; deletion_requested_by: string | null }>(
    "SELECT id, deletion_requested_by FROM workspaces WHERE deletion_scheduled_for IS NOT NULL AND deletion_scheduled_for <= now() ORDER BY deletion_scheduled_for LIMIT $1", [limit]);
  const done: string[] = [];
  for (const ws of due) {
    await transaction(async (c) => {
      const members = await query<{ user_id: string }>("SELECT user_id FROM workspace_members WHERE workspace_id=$1", [ws.id], c);
      await query("DELETE FROM api_request_logs WHERE workspace_id=$1", [ws.id], c);
      await query("DELETE FROM workspaces WHERE id=$1 AND deletion_scheduled_for <= now()", [ws.id], c);
      for (const m of members) {
        const left = await queryOne<{ n: number }>("SELECT count(*)::int AS n FROM workspace_members WHERE user_id=$1", [m.user_id], c);
        if (!left!.n) await createWorkspace(m.user_id, "My workspace", c);
      }
      await audit({ workspaceId: null, userId: ws.deletion_requested_by, actorType: "system", action: "workspace.deleted", targetType: "workspace", targetId: ws.id,
        metadata: { members: members.length } }, c);
    });
    done.push(ws.id);
  }
  return done;
}

// ───────────────────────── Retention ─────────────────────────

/** Applies each workspace's retention settings (0 = keep forever). Running work and approvals in flight are never purged. */
export async function applyRetention(): Promise<Record<string, number>> {
  const rows = await query<{ id: string; settings: Partial<WorkspaceSettings> | null }>(
    "SELECT id, settings FROM workspaces WHERE deletion_scheduled_for IS NULL AND settings ? 'retention'");
  const totals = { conversations: 0, tasks: 0, audit: 0 };
  for (const w of rows) {
    const r = w.settings?.retention;
    if (!r) continue;
    if (r.conversationsDays) {
      const del = await query(`DELETE FROM conversations c WHERE c.workspace_id=$1 AND c.updated_at < now() - make_interval(days => $2)
        AND NOT EXISTS (SELECT 1 FROM tasks t WHERE t.conversation_id=c.id AND t.status NOT IN ('completed','failed','cancelled')) RETURNING 1`, [w.id, r.conversationsDays]);
      totals.conversations += del.length;
    }
    if (r.tasksDays) {
      const del = await query(`DELETE FROM tasks WHERE workspace_id=$1 AND status IN ('completed','failed','cancelled')
        AND COALESCE(completed_at, updated_at) < now() - make_interval(days => $2) RETURNING 1`, [w.id, r.tasksDays]);
      totals.tasks += del.length;
    }
    if (r.auditDays) {
      const del = await query("DELETE FROM audit_logs WHERE workspace_id=$1 AND created_at < now() - make_interval(days => $2) RETURNING 1", [w.id, r.auditDays]);
      totals.audit += del.length;
    }
  }
  return totals;
}
