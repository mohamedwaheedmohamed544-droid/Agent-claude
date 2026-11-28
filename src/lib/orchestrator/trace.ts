/**
 * Operational traceability (Blueprint §7.3, §2.7): one chronological record of how a task was carried out —
 * who delegated what to whom and why, what data (and at which classification) moved between agents, which
 * permission checks passed or blocked, which questions people answered, which reviews and approvals were
 * decided, and which meeting decisions were taken. Built only from stored records; nothing is inferred.
 */
import { query, queryOne } from "../db";
import { notFound } from "../errors";

export interface TraceEntry {
  at: string;
  type: "delegation" | "handoff" | "result" | "blocked" | "question" | "answer" | "review" | "approval" | "decision" | "step";
  actor: string | null;
  target: string | null;
  title: string;
  detail: string | null;
  classification: string | null;
  status: string | null;
  permission: { allowed: boolean; clearance: string; level: string; reason?: string } | null;
}

export async function taskTrace(workspaceId: string, taskId: string): Promise<{ workflow: { id: string; name: string; version: number } | null; entries: TraceEntry[] }> {
  const task = await queryOne<{ workflow_id: string | null; workflow_version: number | null; name: string | null }>(
    "SELECT t.workflow_id, t.workflow_version, w.name FROM tasks t LEFT JOIN workflows w ON w.id=t.workflow_id WHERE t.id=$1 AND t.workspace_id=$2", [taskId, workspaceId]);
  if (!task) throw notFound("Task not found");
  const entries: TraceEntry[] = [];

  const msgs = await query<{ created_at: string; from_agent: string; to_agent: string; kind: string; content: string; purpose: string | null; expected_output: string | null;
    data_classification: string; permission: TraceEntry["permission"]; status: string }>(
    `SELECT created_at, from_agent, to_agent, kind, content, purpose, expected_output, data_classification, permission, status
       FROM agent_messages WHERE workspace_id=$1 AND task_id=$2 AND meeting_id IS NULL ORDER BY created_at`, [workspaceId, taskId]);
  for (const m of msgs) {
    entries.push({
      at: m.created_at, type: m.status === "blocked" ? "blocked" : (m.kind as TraceEntry["type"]), actor: m.from_agent, target: m.to_agent,
      title: m.purpose ?? m.kind, detail: m.status === "blocked" ? m.permission?.reason ?? null : [m.expected_output && `Expected: ${m.expected_output}`, m.content.slice(0, 600)].filter(Boolean).join("\n"),
      classification: m.data_classification, status: m.status, permission: m.permission,
    });
  }

  const approvals = await query<{ created_at: string; decided_at: string | null; tool_name: string; agent_slug: string | null; summary: string; status: string;
    decision_note: string | null; decider: string | null; params: Record<string, unknown> }>(
    `SELECT a.created_at, a.decided_at, a.tool_name, a.agent_slug, a.summary, a.status, a.decision_note, u.name AS decider, a.params
       FROM approvals a LEFT JOIN users u ON u.id=a.decided_by WHERE a.workspace_id=$1 AND a.task_id=$2 ORDER BY a.created_at`, [workspaceId, taskId]);
  for (const a of approvals) {
    const kind: TraceEntry["type"] = a.tool_name === "ask_human" ? "question" : a.tool_name === "human_review" ? "review" : "approval";
    entries.push({ at: a.created_at, type: kind, actor: a.agent_slug, target: "person", title: a.summary, detail: null, classification: null, status: "requested", permission: null });
    if (a.decided_at && a.status !== "superseded") {
      const answered = kind === "question" && a.status !== "rejected";
      entries.push({
        at: a.decided_at, type: answered ? "answer" : kind, actor: a.decider ?? "person", target: a.agent_slug,
        title: answered ? `Answered: ${String(a.params.question ?? "")}` : `${a.status === "rejected" ? "Rejected" : "Approved"}: ${a.summary}`,
        detail: a.decision_note, classification: null, status: a.status === "executed" ? "approved" : a.status, permission: null,
      });
    }
  }

  const meetings = await query<{ completed_at: string | null; started_at: string; title: string; decisions: Array<string | { text?: string }>; action_items: Array<string | { text?: string; owner?: string }> }>(
    "SELECT completed_at, started_at, objective AS title, decisions, action_items FROM meetings WHERE workspace_id=$1 AND task_id=$2 ORDER BY started_at", [workspaceId, taskId]);
  for (const m of meetings) {
    const text = (x: string | { text?: string; owner?: string }) => (typeof x === "string" ? x : `${x.text ?? ""}${"owner" in x && x.owner ? ` (${x.owner})` : ""}`);
    if (m.decisions?.length || m.action_items?.length) {
      entries.push({ at: m.completed_at ?? m.started_at, type: "decision", actor: "orchestrator", target: null, title: `Meeting decisions: ${m.title}`,
        detail: [...(m.decisions ?? []).map((d) => `• ${text(d)}`), ...(m.action_items ?? []).map((a) => `→ ${text(a)}`)].join("\n"), classification: null, status: null, permission: null });
    }
  }

  const steps = await query<{ completed_at: string | null; status: string; title: string; agent_slug: string; kind: string; output_meta: { classification?: string } | null; error: { message?: string } | null }>(
    "SELECT completed_at, status, title, agent_slug, kind, output_meta, error FROM task_steps WHERE task_id=$1 AND completed_at IS NOT NULL ORDER BY completed_at", [taskId]);
  for (const s of steps) {
    entries.push({ at: s.completed_at!, type: "step", actor: s.kind === "agent" ? s.agent_slug : s.kind, target: null, title: s.title,
      detail: s.status === "failed" ? s.error?.message ?? null : null, classification: s.output_meta?.classification ?? null, status: s.status, permission: null });
  }

  entries.sort((a, b) => new Date(a.at).getTime() - new Date(b.at).getTime());
  return { workflow: task.workflow_id ? { id: task.workflow_id, name: task.name ?? "", version: task.workflow_version ?? 1 } : null, entries };
}
