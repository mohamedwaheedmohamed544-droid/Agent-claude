/**
 * Webhook triggers for workflows. An external system (CRM, website form, Zapier/Make/n8n…) POSTs to a secret
 * URL and the published workflow runs with the posted values as inputs. The secret is shown once and stored
 * only as a hash; values from outside are passed to agents as untrusted data, never as instructions; runs
 * execute as the person who created the trigger, with their current role checked on every call.
 */
import { randomBytes, timingSafeEqual } from "node:crypto";
import { query, queryOne } from "../db";
import { AppError, forbidden, notFound } from "../errors";
import { audit } from "../audit";
import { ROLE_RANK, type Role } from "../auth/session";
import { redactSecrets, sha256 } from "../security/crypto";
import { getWorkflow, runWorkflow } from "./store";

export interface TriggerRecord {
  id: string; name: string; kind: "webhook"; enabled: boolean; fireCount: number; lastFiredAt: string | null; lastTaskId: string | null;
  lastError: string | null; createdAt: string; createdByName: string | null;
}
const COLS = `t.id, t.name, t.kind, t.enabled, t.fire_count AS "fireCount", t.last_fired_at AS "lastFiredAt", t.last_task_id AS "lastTaskId",
  t.last_error AS "lastError", t.created_at AS "createdAt", u.name AS "createdByName"`;

export async function listTriggers(workspaceId: string, workflowId: string): Promise<TriggerRecord[]> {
  await getWorkflow(workspaceId, workflowId);
  return query<TriggerRecord>(`SELECT ${COLS} FROM workflow_triggers t LEFT JOIN users u ON u.id=t.created_by
    WHERE t.workspace_id=$1 AND t.workflow_id=$2 AND t.revoked_at IS NULL ORDER BY t.created_at DESC`, [workspaceId, workflowId]);
}

export async function createTrigger(p: { workspaceId: string; userId: string; role: Role; workflowId: string; name: string; origin: string; ip?: string }) {
  if (ROLE_RANK[p.role] < ROLE_RANK.admin) throw forbidden("Only owners and admins can create triggers");
  await getWorkflow(p.workspaceId, p.workflowId);
  const secret = `nxh_${randomBytes(24).toString("base64url")}`;
  const row = await queryOne<{ id: string }>(
    "INSERT INTO workflow_triggers(workspace_id, workflow_id, name, secret_hash, created_by) VALUES ($1,$2,$3,$4,$5) RETURNING id",
    [p.workspaceId, p.workflowId, p.name.trim().slice(0, 80) || "Webhook", sha256(secret), p.userId]);
  await audit({ workspaceId: p.workspaceId, userId: p.userId, actorType: "user", action: "workflow.trigger_created", targetType: "workflow", targetId: p.workflowId, metadata: { triggerId: row!.id }, ip: p.ip });
  return { trigger: (await listTriggers(p.workspaceId, p.workflowId)).find((t) => t.id === row!.id)!, secret, url: `${p.origin}/api/hooks/workflows/${row!.id}` };
}

export async function revokeTrigger(p: { workspaceId: string; userId: string; role: Role; workflowId: string; triggerId: string; ip?: string }) {
  if (ROLE_RANK[p.role] < ROLE_RANK.admin) throw forbidden("Only owners and admins can revoke triggers");
  const r = await queryOne("UPDATE workflow_triggers SET revoked_at=now(), enabled=false WHERE workspace_id=$1 AND workflow_id=$2 AND id=$3 AND revoked_at IS NULL RETURNING id",
    [p.workspaceId, p.workflowId, p.triggerId]);
  if (!r) throw notFound("Trigger not found");
  await audit({ workspaceId: p.workspaceId, userId: p.userId, actorType: "user", action: "workflow.trigger_revoked", targetType: "workflow", targetId: p.workflowId, metadata: { triggerId: p.triggerId }, ip: p.ip });
}

/** Called by the public hook endpoint. Wrong id, wrong secret and revoked triggers all look the same (401). */
export async function fireTrigger(p: { triggerId: string; secret: string | null; body: unknown; ip?: string }): Promise<{ taskId: string }> {
  const unauthorized = () => new AppError(401, "unauthorized", "Invalid trigger or secret");
  if (!/^[0-9a-f-]{36}$/i.test(p.triggerId) || !p.secret) throw unauthorized();
  const t = await queryOne<{ id: string; workspace_id: string; workflow_id: string; secret_hash: string; created_by: string; enabled: boolean }>(
    "SELECT id, workspace_id, workflow_id, secret_hash, created_by, enabled FROM workflow_triggers WHERE id=$1 AND revoked_at IS NULL", [p.triggerId]);
  const got = Buffer.from(sha256(p.secret));
  if (!t || !t.enabled || got.length !== Buffer.from(t.secret_hash).length || !timingSafeEqual(got, Buffer.from(t.secret_hash))) throw unauthorized();
  const member = await queryOne<{ role: Role }>("SELECT role FROM workspace_members WHERE workspace_id=$1 AND user_id=$2", [t.workspace_id, t.created_by]);
  const wf = await getWorkflow(t.workspace_id, t.workflow_id);
  const fail = async (status: number, code: string, message: string): Promise<never> => {
    await query("UPDATE workflow_triggers SET last_error=$2, last_fired_at=now() WHERE id=$1", [t.id, message]);
    throw new AppError(status, code, message);
  };
  if (!member || ROLE_RANK[member.role] < ROLE_RANK.member) await fail(403, "forbidden", "The trigger's owner no longer has permission to run workflows");
  if (wf.status !== "published") await fail(409, "not_published", "The workflow is not published");
  // Accept {"inputs": {...}} or a flat object; only the workflow's declared inputs are used, as text.
  const raw = (p.body && typeof p.body === "object" && "inputs" in (p.body as object) ? (p.body as { inputs: unknown }).inputs : p.body) as Record<string, unknown> | null;
  const inputs: Record<string, string> = {};
  for (const inp of wf.definition.inputs) {
    const v = raw?.[inp.key];
    if (v !== undefined && v !== null) inputs[inp.key] = (typeof v === "string" ? v : JSON.stringify(v)).slice(0, 500);
  }
  try {
    const r = await runWorkflow({ workspaceId: t.workspace_id, userId: t.created_by, role: member!.role, id: t.workflow_id, inputs, trigger: "webhook", untrustedInputs: true, ip: p.ip });
    await query("UPDATE workflow_triggers SET fire_count=fire_count+1, last_fired_at=now(), last_task_id=$2, last_error=NULL WHERE id=$1", [t.id, r.taskId]);
    await audit({ workspaceId: t.workspace_id, actorType: "system", action: "workflow.trigger_fired", targetType: "workflow", targetId: t.workflow_id, metadata: { triggerId: t.id, taskId: r.taskId }, ip: p.ip });
    return r;
  } catch (e) {
    const msg = redactSecrets(e instanceof Error ? e.message : String(e)).slice(0, 300);
    await query("UPDATE workflow_triggers SET last_error=$2, last_fired_at=now() WHERE id=$1", [t.id, msg]);
    throw e;
  }
}
