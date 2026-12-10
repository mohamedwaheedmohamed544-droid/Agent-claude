import { integrationAllowed } from "./policy";
import { DEFAULT_CLEARANCE } from "../security/classification";
import { assertAccountActive } from "../platform/accounts";
import { ZodError } from "zod";
import { query, queryOne, transaction } from "../db";
import { audit } from "../audit";
import { getWorkspaceSettings } from "../settings";
import { canonicalJson, redactSecrets, sha256 } from "../security/crypto";
import { getTool, globallyEnabledTools } from "./registry";
import { ToolUserError, type ToolContext, type ToolDefinition } from "./types";

export class ApprovalRequiredError extends Error {
  constructor(public approvalId: string, public toolName: string) {
    super(`Approval required for ${toolName}`);
  }
}
export class EmergencyStopError extends Error {
  constructor() { super("Emergency stop is active"); }
}

export type ToolOutcome =
  | { status: "ok"; output: unknown; executionId: string }
  | { status: "error"; error: string; executionId?: string }
  | { status: "blocked"; error: string }
  | { status: "rejected"; error: string };

export function approvalHash(toolName: string, input: unknown): string {
  return sha256(canonicalJson({ tool: toolName, params: input }));
}

/** Policy decision for a tool given workspace settings. Exported for tests. */
export function requiresApproval(riskLevel: number, autoApproveLevel3: boolean): boolean {
  if (riskLevel >= 4) return true;
  if (riskLevel === 3) return !autoApproveLevel3;
  return false;
}

function withTimeout<T>(p: Promise<T>, ms: number, name: string): Promise<T> {
  let t: NodeJS.Timeout;
  return Promise.race([
    p.finally(() => clearTimeout(t)),
    new Promise<T>((_, rej) => { t = setTimeout(() => rej(new Error(`Tool ${name} timed out after ${ms}ms`)), ms); }),
  ]);
}

async function integrationConnected(workspaceId: string, providers: string): Promise<boolean> {
  const list = providers.split("|");
  const row = await queryOne("SELECT 1 FROM integrations WHERE workspace_id=$1 AND provider = ANY($2) AND status='connected'", [workspaceId, list]);
  return Boolean(row);
}

/**
 * The single choke point for every tool call by every agent. Enforces, in order:
 * tool exists → agent allow-list → emergency stop → global/workspace enablement →
 * input validation → integration connected → approval policy (bound to exact params) →
 * idempotency → execution with timeout → logging & audit.
 */
export interface AgentToolPolicy {
  /** Require approval for level-3 actions even if the workspace auto-approves them. */
  alwaysApproveModify?: boolean;
  /** Re-checked on every call (defence in depth; the runtime factory already filters tools). */
  maxRiskLevel?: number;
  restrictedCategories?: string[];
  memoryAccess?: "own" | "shared";
  dataClearance?: "internal" | "confidential" | "restricted";
  /** The step's current, live classification (Checkpoint.classification) — see ToolContext.classification. */
  classification?: string | null;
  /** Integrations the agent may use; null/absent = any connected integration. */
  integrations?: string[] | null;
}

export async function executeTool(
  name: string, rawArgs: unknown, ctx: ToolContext, allowedTools: string[], policy: AgentToolPolicy = {},
): Promise<ToolOutcome> {
  const tool = getTool(name);
  if (!tool) return { status: "blocked", error: `Unknown tool "${name}"` };
  const denial = tool.internal ? "internal_tool" : !allowedTools.includes(name) ? "not_allowed_for_agent"
    : policy.maxRiskLevel !== undefined && tool.riskLevel > policy.maxRiskLevel ? "above_agent_risk_ceiling"
    : policy.restrictedCategories?.includes(tool.category) && !tool.alwaysAsk ? "restricted_category"
    : !integrationAllowed(tool.integration, policy.integrations) ? "integration_not_allowed_for_agent" : null;
  if (denial) {
    await audit({ workspaceId: ctx.workspaceId, actorType: "agent", actor: ctx.agentSlug, action: "tool.blocked", targetType: "tool", targetId: name, metadata: { reason: denial, taskId: ctx.taskId } });
    return { status: "blocked", error: `Tool "${name}" is not permitted for this agent (${denial.replace(/_/g, " ")})` };
  }
  const settings = await getWorkspaceSettings(ctx.workspaceId);
  if (settings.emergencyStop) throw new EmergencyStopError();
  await assertAccountActive(ctx.workspaceId);
  if (settings.disabledTools.includes(name) || !(await globallyEnabledTools()).has(name)) {
    return { status: "blocked", error: `Tool "${name}" is disabled in this workspace` };
  }

  let input: unknown;
  try {
    input = tool.input.parse(rawArgs);
  } catch (e) {
    const msg = e instanceof ZodError ? e.issues.map((i) => `${i.path.join(".") || "input"}: ${i.message}`).join("; ") : "invalid input";
    return { status: "error", error: `Invalid arguments: ${msg}` };
  }

  if (tool.integration && !(await integrationConnected(ctx.workspaceId, tool.integration))) {
    return { status: "blocked", error: `The ${tool.integration.replace("|", " or ")} integration is not connected. Ask the user to connect it under Integrations; do not attempt the action another way.` };
  }

  const hash = approvalHash(name, input);
  const idempotencyKey = tool.riskLevel >= 3 || tool.alwaysAsk ? sha256(`${ctx.workspaceId}|${ctx.taskId}|${ctx.stepId}|${hash}`) : undefined;
  let approvalId: string | null = null;

  if (tool.alwaysAsk || requiresApproval(tool.riskLevel, settings.autoApproveLevel3 && !policy.alwaysApproveModify)) {
    if (!ctx.stepId || !ctx.taskId) return { status: "blocked", error: "Actions requiring approval can only run inside a task" };
    const decision = await claimOrRequestApproval(tool, name, input, hash, ctx);
    if (decision.kind === "rejected" && tool.alwaysAsk) {
      return { status: "rejected", error: "The person declined to answer. Continue with what you know, state your assumptions clearly, and do not ask the same question again." };
    }
    if (decision.kind === "rejected") {
      return { status: "rejected", error: "The user REJECTED this exact action. Do not retry it or achieve the same effect another way. Report that it was not performed." };
    }
    if (decision.kind === "in_progress") {
      return { status: "blocked", error: "This approved action is already being executed. Wait for its result; do not request it again." };
    }
    if (decision.kind === "pending" || decision.kind === "created") {
      if (decision.kind === "created") {
        await query(
          `INSERT INTO tool_executions(workspace_id, task_id, step_id, tool_name, agent_slug, risk_level, input, status, approval_id)
           VALUES ($1,$2,$3,$4,$5,$6,$7,'awaiting_approval',$8)`,
          [ctx.workspaceId, ctx.taskId, ctx.stepId, name, ctx.agentSlug, tool.riskLevel, input, decision.id],
        );
        await audit({ workspaceId: ctx.workspaceId, actorType: "agent", actor: ctx.agentSlug, action: "approval.requested", targetType: "approval", targetId: decision.id, metadata: { tool: name, riskLevel: tool.riskLevel, taskId: ctx.taskId, previousOutcomeUnknown: decision.previousUnknown ?? false } });
      }
      throw new ApprovalRequiredError(decision.id, name);
    }
    approvalId = decision.id;
    if (decision.kind === "already") {
      const prior = await queryOne<{ id: string; output: unknown }>(
        "SELECT id, output FROM tool_executions WHERE idempotency_key=$1 AND status='succeeded' LIMIT 1", [idempotencyKey],
      );
      if (prior) return { status: "ok", output: prior.output, executionId: prior.id };
      return { status: "error", error: "This approved action was already attempted. Request a new approval if it must be retried." };
    }
  }

  // Idempotency: never repeat a succeeded side effect.
  if (idempotencyKey) {
    const prior = await queryOne<{ id: string; output: unknown }>(
      "SELECT id, output FROM tool_executions WHERE idempotency_key=$1 AND status='succeeded' LIMIT 1", [idempotencyKey],
    );
    if (prior) {
      if (approvalId) await query("UPDATE approvals SET status='executed', executed_at=COALESCE(executed_at, now()) WHERE id=$1 AND status='executing'", [approvalId]);
      return { status: "ok", output: prior.output, executionId: prior.id };
    }
  }

  const exec = await queryOne<{ id: string }>(
    `INSERT INTO tool_executions(workspace_id, task_id, step_id, tool_name, agent_slug, risk_level, input, status, approval_id, idempotency_key)
     VALUES ($1,$2,$3,$4,$5,$6,$7,'running',$8,$9) RETURNING id`,
    [ctx.workspaceId, ctx.taskId, ctx.stepId, name, ctx.agentSlug, tool.riskLevel, input, approvalId, idempotencyKey ?? null],
  );
  const started = Date.now();
  try {
    const output = await withTimeout(tool.handler(input, { ...ctx, idempotencyKey, memoryAccess: policy.memoryAccess ?? "own", dataClearance: policy.dataClearance ?? DEFAULT_CLEARANCE, classification: policy.classification ?? null, approvalId }), tool.timeoutMs ?? 45_000, name);
    const safeOutput = JSON.parse(redactSecrets(JSON.stringify(output ?? null)));
    await query("UPDATE tool_executions SET status='succeeded', output=$2, duration_ms=$3 WHERE id=$1", [exec!.id, safeOutput, Date.now() - started]);
    // Only now is the approved action complete.
    if (approvalId) await query("UPDATE approvals SET status='executed', executed_at=now() WHERE id=$1 AND status='executing'", [approvalId]);
    if (tool.riskLevel >= 3) {
      await audit({ workspaceId: ctx.workspaceId, userId: ctx.userId, actorType: "agent", actor: ctx.agentSlug, action: "tool.executed", targetType: "tool", targetId: name, metadata: { riskLevel: tool.riskLevel, approvalId, taskId: ctx.taskId, executionId: exec!.id } });
    }
    return { status: "ok", output: safeOutput, executionId: exec!.id };
  } catch (e) {
    const msg = redactSecrets(e instanceof Error ? e.message : String(e)).slice(0, 1000);
    // Definite failure: the tool reported an error before any external effect (validation, 4xx, not connected…).
    // Uncertain: timeout or transport failure — the provider may have performed the action.
    const uncertain = isOutcomeUncertain(e);
    if (uncertain && !tool.repeatSafe && tool.riskLevel >= 3) {
      await query("UPDATE tool_executions SET status='unknown', error=$2, duration_ms=$3 WHERE id=$1", [exec!.id, msg, Date.now() - started]);
      if (approvalId) await query("UPDATE approvals SET status='failed', decision_note=COALESCE(decision_note,'') || $2 WHERE id=$1 AND status='executing'", [approvalId, " [outcome unknown: " + msg.slice(0, 200) + "]"]);
      await audit({ workspaceId: ctx.workspaceId, actorType: "agent", actor: ctx.agentSlug, action: "tool.outcome_unknown", targetType: "tool", targetId: name, metadata: { error: msg, taskId: ctx.taskId, approvalId, executionId: exec!.id } });
      return { status: "error", executionId: exec!.id,
        error: `The outcome of this action is UNKNOWN (${msg.slice(0, 200)}). It may or may not have happened. Do not retry it. Tell the user to check ${tool.name === "send_email" ? "the sent mail folder" : "the destination system"} before asking for it again.` };
    }
    await query("UPDATE tool_executions SET status='failed', error=$2, duration_ms=$3 WHERE id=$1", [exec!.id, msg, Date.now() - started]);
    if (approvalId) {
      // Nothing happened (or repeating is safe): release the approval so the same exact action can be retried
      // without re-prompting — but never past its expiry.
      await query("UPDATE approvals SET status='approved', claimed_at=NULL WHERE id=$1 AND status='executing' AND expires_at > now()", [approvalId]);
      await query("UPDATE approvals SET status='expired' WHERE id=$1 AND status='executing'", [approvalId]);
    }
    if (tool.riskLevel >= 3) {
      await audit({ workspaceId: ctx.workspaceId, actorType: "agent", actor: ctx.agentSlug, action: "tool.failed", targetType: "tool", targetId: name, metadata: { error: msg, taskId: ctx.taskId } });
    }
    return { status: "error", error: e instanceof ToolUserError ? msg : `Tool failed: ${msg}`, executionId: exec!.id };
  }
}

/**
 * Whether a failed call may still have taken effect. Errors the tool raised deliberately (validation, not connected,
 * provider 4xx incl. 429) mean nothing happened. Timeouts, transport failures and provider 5xx/408 are uncertain:
 * the request may have been processed before the failure.
 */
export function isOutcomeUncertain(e: unknown): boolean {
  if (!(e instanceof ToolUserError)) return true;
  const status = (e as { status?: unknown }).status;
  return typeof status === "number" && (status >= 500 || status === 408);
}

/** How long a claimed execution may run before it is considered abandoned by a crashed worker. */
export function staleClaimMs(tool: ToolDefinition): number {
  return (tool.timeoutMs ?? 45_000) + 120_000;
}

type ApprovalDecision =
  | { kind: "execute"; id: string } | { kind: "already"; id: string } | { kind: "rejected"; id: string }
  | { kind: "pending"; id: string } | { kind: "in_progress"; id: string } | { kind: "created"; id: string; previousUnknown?: boolean };

/**
 * The approval state machine for one action (step + exact parameters). Runs in one transaction under a per-step
 * advisory lock, so concurrent calls for the same step are serialized; unique indexes back this up.
 *
 *  approved (not expired)          → claim it (executing) and execute
 *  approved but expired            → expired; a new approval is requested
 *  executing, recently claimed     → another worker is executing it: do nothing
 *  executing, claim abandoned      → repeat-safe tools: reclaim and execute again with the same idempotency key;
 *                                    otherwise: failed (outcome unknown) and a new approval is requested that says so
 *  executed / rejected / pending   → reuse that decision
 *  anything else                   → supersede older pending approvals for the step and request a new one
 */
async function claimOrRequestApproval(tool: ToolDefinition, name: string, input: unknown, hash: string, ctx: ToolContext): Promise<ApprovalDecision> {
  return transaction(async (c) => {
    await query("SELECT pg_advisory_xact_lock(hashtext('approval-step:' || $1))", [ctx.stepId], c);
    const existing = await queryOne<{ id: string; status: string; expired: boolean; claim_age_ms: number | null }>(
      `SELECT id, status, expires_at <= now() AS expired, (EXTRACT(EPOCH FROM (now() - claimed_at)) * 1000)::bigint AS claim_age_ms
         FROM approvals WHERE step_id=$1 AND params_hash=$2 AND status IN ('pending','approved','executing','rejected','executed')
        ORDER BY created_at DESC LIMIT 1 FOR UPDATE`,
      [ctx.stepId, hash], c,
    );
    let previousUnknown = false;
    if (existing?.status === "approved") {
      if (!existing.expired) {
        await query("UPDATE approvals SET status='executing', claimed_at=now(), attempts=attempts+1 WHERE id=$1", [existing.id], c);
        return { kind: "execute", id: existing.id };
      }
      await query("UPDATE approvals SET status='expired' WHERE id=$1", [existing.id], c);
    } else if (existing?.status === "executing") {
      if ((existing.claim_age_ms ?? 0) < staleClaimMs(tool)) return { kind: "in_progress", id: existing.id };
      // The worker that claimed it died mid-call.
      if (tool.repeatSafe) {
        await query("UPDATE tool_executions SET status='failed', error='abandoned by a stopped worker; retried with the same idempotency key' WHERE approval_id=$1 AND status='running'", [existing.id], c);
        await query("UPDATE approvals SET claimed_at=now(), attempts=attempts+1 WHERE id=$1", [existing.id], c);
        return { kind: "execute", id: existing.id };
      }
      await query("UPDATE tool_executions SET status='unknown', error='worker stopped during the external call; outcome unknown' WHERE approval_id=$1 AND status='running'", [existing.id], c);
      await query("UPDATE approvals SET status='failed', decision_note=COALESCE(decision_note,'') || ' [outcome unknown: worker stopped during the call]' WHERE id=$1", [existing.id], c);
      previousUnknown = true;
    } else if (existing?.status === "executed") return { kind: "already", id: existing.id };
    else if (existing?.status === "rejected") return { kind: "rejected", id: existing.id };
    else if (existing?.status === "pending") {
      if (!existing.expired) return { kind: "pending", id: existing.id };
      await query("UPDATE approvals SET status='expired' WHERE id=$1", [existing.id], c);
    }
    // New parameters, or the previous decision can no longer be used → earlier pending approvals for this step are superseded.
    await query("UPDATE approvals SET status='superseded', decided_at=now() WHERE step_id=$1 AND status='pending'", [ctx.stepId], c);
    const pv = tool.preview?.(input as never) ?? { summary: `${tool.name} with ${canonicalJson(input).slice(0, 300)}` };
    const summary = (previousUnknown ? "⚠ A previous attempt may already have happened (its outcome is unknown) — verify before approving. " : "") + pv.summary;
    const created = await queryOne<{ id: string }>(
      `INSERT INTO approvals(workspace_id, task_id, step_id, tool_name, risk_level, agent_slug, summary, destination, params, params_hash)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10) RETURNING id`,
      [ctx.workspaceId, ctx.taskId, ctx.stepId, name, tool.riskLevel, ctx.agentSlug, redactSecrets(summary).slice(0, 1000), pv.destination ?? null, input, hash], c,
    );
    return { kind: "created", id: created!.id, previousUnknown };
  });
}
