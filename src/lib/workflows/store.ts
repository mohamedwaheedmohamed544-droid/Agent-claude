/**
 * Workflow Studio persistence and execution. A workflow is a versioned DAG of agent, meeting and human
 * review steps. Running one turns the published version into a task plan for the existing durable engine,
 * so leases, parallel waves, conditions, retries, approvals, emergency stop and audit all apply, and the task
 * records exactly which workflow version produced it.
 */
import { z } from "zod";
import { query, queryOne, transaction } from "../db";
import { AppError, badRequest, conflict, forbidden, notFound } from "../errors";
import { audit } from "../audit";
import { ROLE_RANK, type Role } from "../auth/session";
import { getWorkspaceSettings } from "../settings";
import { canonicalJson } from "../security/crypto";
import { wrapUntrusted } from "../security/untrusted";
import { ensureWorkspaceSeeded, listAgentRecords } from "../agents/registry";
import { createTaskFromPlan, kickTask } from "../orchestrator/engine";
import type { Plan } from "../orchestrator/planner";
import { INPUT_REF, WorkflowDefinitionSchema, fillInputs, type WorkflowDefinition, type WorkflowRecord } from "./schema";
import { WORKFLOW_TEMPLATES, resolveTemplate } from "./templates";
import { CAPABILITY_BY_KEY } from "../capabilities/registry";

const isAdmin = (r: Role) => ROLE_RANK[r] >= ROLE_RANK.admin;
const isMember = (r: Role) => ROLE_RANK[r] >= ROLE_RANK.member;

const SELECT = `SELECT w.id, w.name, w.description, w.status, w.template_key AS "templateKey", w.current_version AS version, v.definition,
    w.created_at AS "createdAt", w.updated_at AS "updatedAt",
    (SELECT count(*)::int FROM tasks t WHERE t.workflow_id=w.id) AS runs,
    (SELECT max(t.created_at) FROM tasks t WHERE t.workflow_id=w.id) AS "lastRunAt"
  FROM workflows w JOIN workflow_versions v ON v.workflow_id=w.id AND v.version=w.current_version`;

export interface DefinitionIssue { path: string; message: string }

/** Structural + workspace validation. Returns the normalised definition or the list of problems. */
export async function validateDefinition(workspaceId: string, raw: unknown): Promise<{ definition: WorkflowDefinition | null; issues: DefinitionIssue[] }> {
  const parsed = WorkflowDefinitionSchema.safeParse(raw);
  if (!parsed.success) return { definition: null, issues: parsed.error.issues.map((i) => ({ path: i.path.join("."), message: i.message })) };
  const def = parsed.data;
  const issues: DefinitionIssue[] = [];
  await ensureWorkspaceSeeded(workspaceId);
  const agents = await listAgentRecords(workspaceId, { lifecycle: "active" });
  const specialists = new Map(agents.filter((a) => !a.isOrchestrator).map((a) => [a.slug, a]));
  const inputKeys = new Set<string>();
  def.inputs.forEach((inp, i) => { if (inputKeys.has(inp.key)) issues.push({ path: `inputs.${i}.key`, message: `Duplicate input "${inp.key}"` }); inputKeys.add(inp.key); });
  const keys = new Set<string>();
  def.steps.forEach((s, i) => {
    const p = `steps.${i}`;
    if (keys.has(s.key)) issues.push({ path: `${p}.key`, message: `Duplicate step "${s.key}"` });
    keys.add(s.key);
    if (s.kind === "agent") {
      if (!s.agent || !specialists.has(s.agent)) issues.push({ path: `${p}.agent`, message: s.agent ? `Agent "${s.agent}" is not an active specialist` : "Choose an agent" });
      if (!s.instruction) issues.push({ path: `${p}.instruction`, message: "Tell the agent what to do" });
    } else if (s.kind === "meeting") {
      const ps = [...new Set(s.participants)];
      if (ps.length < 2 || ps.length > 4) issues.push({ path: `${p}.participants`, message: "A meeting needs 2–4 participants" });
      for (const x of ps) if (!specialists.get(x)?.relationships.canJoinMeetings) issues.push({ path: `${p}.participants`, message: `"${x}" cannot join meetings` });
      if (!s.instruction) issues.push({ path: `${p}.instruction`, message: "Give the meeting an objective" });
    } else if (s.kind === "review" && !s.depends_on.length) {
      issues.push({ path: `${p}.depends_on`, message: "A review step must come after the work it reviews" });
    }
    for (const m of `${s.title} ${s.instruction} ${s.expected_output}`.matchAll(INPUT_REF)) {
      if (!inputKeys.has(m[1])) issues.push({ path: `${p}.instruction`, message: `Unknown input "{{input.${m[1]}}}"` });
    }
  });
  def.steps.forEach((s, i) => s.depends_on.forEach((d) => {
    if (d === s.key) issues.push({ path: `steps.${i}.depends_on`, message: "A step cannot depend on itself" });
    else if (!keys.has(d)) issues.push({ path: `steps.${i}.depends_on`, message: `Unknown step "${d}"` });
  }));
  if (def.steps.every((s) => s.kind === "review")) issues.push({ path: "steps", message: "Add at least one agent or meeting step" });
  // Cycle detection (Kahn).
  const indeg = new Map(def.steps.map((s) => [s.key, s.depends_on.filter((d) => keys.has(d) && d !== s.key).length]));
  const q = def.steps.filter((s) => indeg.get(s.key) === 0).map((s) => s.key);
  let seen = 0;
  while (q.length) {
    const k = q.shift()!; seen++;
    for (const s of def.steps) if (s.depends_on.includes(k)) { indeg.set(s.key, indeg.get(s.key)! - 1); if (indeg.get(s.key) === 0) q.push(s.key); }
  }
  if (seen !== def.steps.length) issues.push({ path: "steps", message: "The steps contain a loop (circular dependencies)" });
  return issues.length ? { definition: null, issues } : { definition: def, issues: [] };
}

function throwIssues(issues: DefinitionIssue[]): never {
  throw new AppError(400, "invalid_workflow", issues.map((i) => `${i.path}: ${i.message}`).join("; "), issues);
}

export async function listWorkflows(workspaceId: string, includeArchived = false): Promise<WorkflowRecord[]> {
  return query<WorkflowRecord>(`${SELECT} WHERE w.workspace_id=$1 ${includeArchived ? "" : "AND w.status<>'archived'"} ORDER BY w.updated_at DESC`, [workspaceId]);
}

export async function getWorkflow(workspaceId: string, id: string): Promise<WorkflowRecord> {
  const r = await queryOne<WorkflowRecord>(`${SELECT} WHERE w.workspace_id=$1 AND w.id=$2`, [workspaceId, id]);
  if (!r) throw notFound("Workflow not found");
  return r;
}

const Meta = z.object({ name: z.string().trim().min(2).max(120), description: z.string().trim().max(1000).default("") });

export async function createWorkflow(p: { workspaceId: string; userId: string; role: Role; body: unknown; ip?: string }): Promise<{ workflow: WorkflowRecord; unresolved: string[] }> {
  if (!isAdmin(p.role)) throw forbidden("Only owners and admins can design workflows");
  const b = z.object({ templateKey: z.string().max(60).optional(), name: z.string().optional(), description: z.string().optional(), definition: z.unknown().optional() }).parse(p.body);
  let definition: WorkflowDefinition;
  let unresolved: string[] = [];
  let meta: z.infer<typeof Meta>;
  if (b.templateKey) {
    const t = WORKFLOW_TEMPLATES.find((x) => x.key === b.templateKey);
    if (!t) throw badRequest("Unknown template");
    await ensureWorkspaceSeeded(p.workspaceId);
    ({ definition, unresolved } = resolveTemplate(t, await listAgentRecords(p.workspaceId, { lifecycle: "active" })));
    const lang = (await queryOne<{ locale: string }>("SELECT locale FROM users WHERE id=$1", [p.userId]))?.locale === "ar" ? "ar" : "en";
    meta = Meta.parse({ name: b.name ?? t.name[lang], description: b.description ?? t.description[lang] });
  } else {
    meta = Meta.parse({ name: b.name, description: b.description });
    if (b.definition === undefined) {
      // Blank workflow: one step with the first active specialist, ready to edit.
      await ensureWorkspaceSeeded(p.workspaceId);
      const first = (await listAgentRecords(p.workspaceId, { lifecycle: "active" })).find((a) => !a.isOrchestrator);
      if (!first) throw badRequest("Activate at least one specialist agent first");
      b.definition = { steps: [{ key: "step_1", kind: "agent", agent: first.slug, title: "First step", instruction: "Describe what the agent should do" }] };
    }
    const v = await validateDefinition(p.workspaceId, b.definition);
    if (!v.definition) throwIssues(v.issues);
    definition = v.definition;
  }
  const id = await transaction(async (c) => {
    const w = await queryOne<{ id: string }>("INSERT INTO workflows(workspace_id, name, description, template_key, created_by) VALUES ($1,$2,$3,$4,$5) RETURNING id",
      [p.workspaceId, meta.name, meta.description, b.templateKey ?? null, p.userId], c);
    await query("INSERT INTO workflow_versions(workflow_id, version, definition, change_note, created_by) VALUES ($1,1,$2,$3,$4)", [w!.id, definition, b.templateKey ? `From template ${b.templateKey}` : "Created", p.userId], c);
    return w!.id;
  });
  await audit({ workspaceId: p.workspaceId, userId: p.userId, actorType: "user", action: "workflow.created", targetType: "workflow", targetId: id, metadata: { template: b.templateKey ?? null, steps: definition.steps.length }, ip: p.ip });
  return { workflow: await getWorkflow(p.workspaceId, id), unresolved };
}

/** Saves a new immutable version (and/or renames). Published workflows stay published with the new version. */
export async function updateWorkflow(p: { workspaceId: string; userId: string; role: Role; id: string; body: unknown; ip?: string }): Promise<WorkflowRecord> {
  if (!isAdmin(p.role)) throw forbidden("Only owners and admins can design workflows");
  const cur = await getWorkflow(p.workspaceId, p.id);
  if (cur.status === "archived") throw conflict("Restore the workflow before editing it");
  const b = z.object({ name: z.string().optional(), description: z.string().optional(), definition: z.unknown().optional(), changeNote: z.string().max(300).optional() }).parse(p.body);
  const meta = Meta.parse({ name: b.name ?? cur.name, description: b.description ?? cur.description });
  let version = cur.version;
  if (b.definition !== undefined) {
    const v = await validateDefinition(p.workspaceId, b.definition);
    if (!v.definition) throwIssues(v.issues);
    if (canonicalJson(v.definition) !== canonicalJson(cur.definition)) { // jsonb reorders keys: compare canonically
      version = cur.version + 1;
      await query("INSERT INTO workflow_versions(workflow_id, version, definition, change_note, created_by) VALUES ($1,$2,$3,$4,$5)", [p.id, version, v.definition, b.changeNote ?? null, p.userId]);
    }
  }
  await query("UPDATE workflows SET name=$3, description=$4, current_version=$5, updated_at=now() WHERE workspace_id=$1 AND id=$2", [p.workspaceId, p.id, meta.name, meta.description, version]);
  await audit({ workspaceId: p.workspaceId, userId: p.userId, actorType: "user", action: "workflow.updated", targetType: "workflow", targetId: p.id, metadata: { version }, ip: p.ip });
  return getWorkflow(p.workspaceId, p.id);
}

export async function setWorkflowStatus(p: { workspaceId: string; userId: string; role: Role; id: string; status: "draft" | "published" | "archived"; ip?: string }): Promise<WorkflowRecord> {
  if (!isAdmin(p.role)) throw forbidden("Only owners and admins can publish or archive workflows");
  const cur = await getWorkflow(p.workspaceId, p.id);
  if (p.status === "published") {
    // Agents may have changed since the version was saved: re-validate before publishing.
    const v = await validateDefinition(p.workspaceId, cur.definition);
    if (!v.definition) throwIssues(v.issues);
  }
  await query("UPDATE workflows SET status=$3, updated_at=now() WHERE workspace_id=$1 AND id=$2", [p.workspaceId, p.id, p.status]);
  if (p.status === "archived") await query("UPDATE scheduled_tasks SET enabled=false, last_error='Paused: the workflow was archived.' WHERE workspace_id=$1 AND workflow_id=$2", [p.workspaceId, p.id]);
  await audit({ workspaceId: p.workspaceId, userId: p.userId, actorType: "user", action: `workflow.${p.status}`, targetType: "workflow", targetId: p.id, ip: p.ip });
  return getWorkflow(p.workspaceId, p.id);
}

/**
 * Runs the current version. Published workflows can be run by any member; drafts only by admins (test runs).
 * The run is a normal task created by `userId`, so that person (or an admin) decides its approvals and reviews.
 */
export async function runWorkflow(p: {
  workspaceId: string; userId: string; role: Role; id: string; inputs: unknown; trigger?: "manual" | "schedule" | "webhook"; ip?: string;
  /** Values from an external system: passed to agents as untrusted data, never as instructions. */
  untrustedInputs?: boolean;
}): Promise<{ taskId: string }> {
  if (!isMember(p.role)) throw forbidden("Viewers cannot run workflows");
  const wf = await getWorkflow(p.workspaceId, p.id);
  if (wf.status === "archived") throw conflict("This workflow is archived");
  if (wf.status === "draft" && !isAdmin(p.role)) throw forbidden("Only admins can test-run a draft workflow");
  if ((await getWorkspaceSettings(p.workspaceId)).emergencyStop) throw new AppError(423, "emergency_stop", "Emergency stop is active");
  const v = await validateDefinition(p.workspaceId, wf.definition);
  if (!v.definition) throwIssues(v.issues);
  const raw = z.record(z.string(), z.string().max(500)).default({}).parse(p.inputs ?? {});
  const values: Record<string, string> = {};
  for (const inp of v.definition.inputs) {
    const val = (raw[inp.key] ?? "").trim();
    if (inp.required && !val) throw badRequest(`"${inp.label}" is required`);
    values[inp.key] = val && p.untrustedInputs ? wrapUntrusted(`input:${inp.key}`, val) : val;
  }
  const plan: Plan = {
    mode: v.definition.steps.length > 1 ? "multi" : "single",
    title: `${wf.name}${Object.values(raw).filter(Boolean).length ? ` — ${v.definition.inputs.map((i) => (raw[i.key] ?? "").trim()).filter(Boolean).join(", ")}` : ""}`.slice(0, 200),
    reply: null,
    steps: v.definition.steps.map((s) => ({
      key: s.key, kind: s.kind, agent: s.kind === "agent" ? s.agent! : "orchestrator", participants: s.kind === "meeting" ? s.participants : [],
      title: fillInputs(s.title, values), instruction: fillInputs(s.instruction, values) || s.title, expected_output: fillInputs(s.expected_output, values),
      depends_on: s.depends_on, condition: s.condition ?? null, max_attempts: s.kind === "review" ? 1 : s.max_attempts,
    })),
  };
  const objective = [wf.description || wf.name, ...v.definition.inputs.filter((i) => values[i.key]).map((i) => `${i.label}: ${values[i.key]}`)].join("\n");
  const taskId = await createTaskFromPlan({ workspaceId: p.workspaceId, userId: p.userId, conversationId: null, objective, plan, workflow: { id: wf.id, version: wf.version } });
  await audit({ workspaceId: p.workspaceId, userId: p.userId, actorType: "user", action: "workflow.run", targetType: "workflow", targetId: wf.id, metadata: { taskId, version: wf.version, trigger: p.trigger ?? "manual" }, ip: p.ip });
  kickTask(taskId);
  return { taskId };
}

export async function listRuns(workspaceId: string, workflowId: string) {
  await getWorkflow(workspaceId, workflowId);
  return query<{ id: string; title: string; status: string; version: number; createdAt: string; completedAt: string | null; createdByName: string | null }>(
    `SELECT t.id, t.title, t.status, t.workflow_version AS version, t.created_at AS "createdAt", t.completed_at AS "completedAt", u.name AS "createdByName"
       FROM tasks t LEFT JOIN users u ON u.id=t.created_by WHERE t.workspace_id=$1 AND t.workflow_id=$2 ORDER BY t.created_at DESC LIMIT 50`, [workspaceId, workflowId]);
}

/**
 * The template library, ordered for the workspace: templates serving a capability its active agents have come first;
 * the rest follow by general usefulness (the registry baseline), so no business-development template leads by
 * default; ties keep catalogue order. Every template is always listed; `relevant` only marks the order.
 */
export function listTemplates(activeCapabilities: readonly string[] = []) {
  const has = new Set(activeCapabilities);
  const general = (caps: readonly string[]) => Math.max(0, ...caps.map((c) => CAPABILITY_BY_KEY.get(c)?.meta.baseline ?? 0));
  const rows = WORKFLOW_TEMPLATES.map((t, i) => ({ t, i, relevant: t.capabilities.some((c) => has.has(c)), g: general(t.capabilities) }));
  rows.sort((a, b) => Number(b.relevant) - Number(a.relevant) || (a.relevant ? 0 : b.g - a.g) || a.i - b.i);
  return rows.map(({ t, relevant }) => ({ key: t.key, name: t.name, description: t.description, steps: t.steps.length, inputs: t.inputs, relevant }));
}
