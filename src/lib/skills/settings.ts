/**
 * Platform-wide skills settings (one row, managed in the admin panel): the workspace billed for generation and library
 * tests, the discovery switch and its thresholds. Cached per instance for 15 seconds (like the platform AI policy).
 * NEXUS_SKILL_DISCOVERY=off remains a hard override that switches discovery off regardless of this setting.
 */
import { query, queryOne } from "../db";
import { AppError, badRequest } from "../errors";
import { platformAudit } from "../platform/audit";

export interface SkillSettings {
  billingWorkspaceId: string | null;
  discoveryEnabled: boolean;
  autoSelect: number;
  suggest: number;
  maxIndex: number;
  /** Most skill content (tokens) one agent step may load with load_skill. */
  contextBudgetTokens: number;
  updatedBy: string | null;
  updatedAt: string | null;
}

const DEFAULTS: SkillSettings = { billingWorkspaceId: null, discoveryEnabled: true, autoSelect: 0.55, suggest: 0.35, maxIndex: 6, contextBudgetTokens: 6000, updatedBy: null, updatedAt: null };
let cached: { at: number; v: SkillSettings } | null = null;

export async function getSkillSettings(): Promise<SkillSettings> {
  if (cached && Date.now() - cached.at < 15_000) return cached.v;
  const r = await queryOne<SkillSettings>(
    `SELECT billing_workspace_id AS "billingWorkspaceId", discovery_enabled AS "discoveryEnabled", auto_select AS "autoSelect", suggest,
            max_index AS "maxIndex", context_budget_tokens AS "contextBudgetTokens", updated_by AS "updatedBy", updated_at AS "updatedAt" FROM platform_skill_settings WHERE id=1`).catch(() => null);
  const v = r ? { ...r, autoSelect: Number(r.autoSelect), suggest: Number(r.suggest) } : DEFAULTS;
  cached = { at: Date.now(), v };
  return v;
}

export function clearSkillSettingsCache() { cached = null; }

export async function updateSkillSettings(patch: Partial<Pick<SkillSettings, "billingWorkspaceId" | "discoveryEnabled" | "autoSelect" | "suggest" | "maxIndex" | "contextBudgetTokens">> & {
  /** G-1: confirms the chosen billing workspace belongs to the platform owner (marks it platform-internal). */
  confirmPlatformWorkspace?: boolean;
}, actor: { label: string; reason?: string; ip?: string }): Promise<SkillSettings> {
  const { confirmPlatformWorkspace, ...fields } = patch;
  patch = fields;
  if (!actor.reason || actor.reason.trim().length < 3) throw badRequest("A reason is required");
  const cur = await getSkillSettings();
  const next = { ...cur, ...patch };
  if (next.suggest > next.autoSelect) throw badRequest("The search threshold cannot be higher than the auto-offer threshold");
  if (patch.billingWorkspaceId) {
    const ws = await queryOne<{ internal: boolean }>("SELECT is_platform_internal AS internal FROM workspaces WHERE id=$1", [patch.billingWorkspaceId]);
    if (!ws) throw new AppError(404, "not_found", "Workspace not found");
    // Platform costs may only be billed to a workspace the owner confirmed as the platform's own — never a customer's.
    if (!ws.internal) {
      if (!confirmPlatformWorkspace) throw new AppError(400, "not_platform_workspace", "Confirm that this workspace belongs to the platform owner; platform costs are never billed to a customer workspace");
      await query("UPDATE workspaces SET is_platform_internal=true WHERE id=$1", [patch.billingWorkspaceId]);
      await platformAudit({ actorLabel: actor.label, action: "platform.skills.platform_workspace_confirmed", targetType: "workspace", targetId: patch.billingWorkspaceId, reason: actor.reason, ip: actor.ip ?? null });
    }
  }
  await query(
    `UPDATE platform_skill_settings SET billing_workspace_id=$1, discovery_enabled=$2, auto_select=$3, suggest=$4, max_index=$5, context_budget_tokens=$7, updated_by=$6, updated_at=now() WHERE id=1`,
    [next.billingWorkspaceId, next.discoveryEnabled, next.autoSelect, next.suggest, next.maxIndex, actor.label, next.contextBudgetTokens]).catch((e) => {
      if (/check constraint/i.test(String(e?.message))) throw badRequest("A threshold is outside its allowed range");
      throw e;
    });
  await platformAudit({ actorLabel: actor.label, action: "platform.skills.settings_updated", targetType: "skill_settings", targetId: "1", reason: actor.reason, metadata: { patch }, ip: actor.ip ?? null });
  clearSkillSettingsCache();
  return getSkillSettings();
}

/** The workspace billed for global-library generation and tests: the setting, else NEXUS_PLATFORM_WORKSPACE_ID. */
export async function billingWorkspace(): Promise<string> {
  const setting = (await getSkillSettings()).billingWorkspaceId;
  const id = setting ?? process.env.NEXUS_PLATFORM_WORKSPACE_ID ?? null;
  // The admin-panel choice must be a confirmed platform workspace; the environment variable is set by the owner directly.
  const ok = id ? await queryOne<{ internal: boolean }>("SELECT is_platform_internal AS internal FROM workspaces WHERE id=$1", [id]) : null;
  if (!id || !ok || (setting && !ok.internal)) {
    throw new AppError(503, "platform_workspace_missing", "Choose the workspace that pays for skill generation and tests (Admin panel → Skills → Configuration)");
  }
  return id;
}
