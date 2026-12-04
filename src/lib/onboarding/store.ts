/**
 * Onboarding persistence and workforce generation (Blueprint §5.5–5.6).
 *
 * Flow: save answers per step → generate proposal (versioned) → customer edits (hash changes) →
 * approve with the hash the customer reviewed → generate the workforce through the normal agent
 * registry (so validation, versioning, permissions, audit and the live office all apply).
 * Nothing external is activated: integrations are only listed for the customer to connect.
 */
import { query, queryOne, transaction } from "../db";
import { AppError, badRequest, conflict, forbidden, notFound } from "../errors";
import { audit } from "../audit";
import { emitEvent, refreshPresence } from "../office/events";
import { AVATAR_BY_KEY } from "../office/avatars";
import { BUILTIN_TEMPLATES, SEED_DEPARTMENTS, defaultConfig } from "../agents/catalog";
import { createHash } from "node:crypto";
import { withWorkforceLock } from "../agents/workforce-lock";
import { createAgent, ensureWorkspaceSeeded, getAgentRecord, listAgentRecords, listDepartments, setLifecycle, stripRecord, updateAgent, updateDepartment, validateAgentConfig } from "../agents/registry";
import type { AgentDefinitionInput } from "../agents/types";
import { getWorkspaceSettings } from "../settings";
import { ROLE_RANK, type Role } from "../auth/session";
import { QuickAnswersSchema, expandQuick, type Answers, type QuickAnswers } from "./schema";
import { ENGINE_VERSION, applyEdit, blueprintHash, buildOperatingProfile, generateBlueprint, BlueprintEditError } from "./engine";
import type { BlueprintEdit, BlueprintRecord, BlueprintStatus, GenerationReport, OnboardingState, WorkforceBlueprint } from "./types";

type Row = {
  id: string; version: number; status: BlueprintStatus; engine: string; blueprint: WorkforceBlueprint; blueprint_hash: string;
  edits: BlueprintRecord["edits"]; revision_note: string | null; decision_note: string | null; generation_report: GenerationReport | null;
  created_at: string; decided_at: string | null; applied_at: string | null;
};
const COLS = "id, version, status, engine, blueprint, blueprint_hash, edits, revision_note, decision_note, generation_report, created_at, decided_at, applied_at";
const toRecord = (r: Row): BlueprintRecord => ({
  id: r.id, version: r.version, status: r.status, engine: r.engine, blueprint: r.blueprint, hash: r.blueprint_hash, edits: r.edits,
  revisionNote: r.revision_note, decisionNote: r.decision_note, report: r.generation_report, createdAt: r.created_at, decidedAt: r.decided_at, appliedAt: r.applied_at,
});

const hasRole = (role: Role, min: Role) => ROLE_RANK[role] >= ROLE_RANK[min];

function requireManager(role: Role) {
  if (!hasRole(role, "admin")) throw forbidden("Only workspace owners and admins can set up the workforce");
}

async function setStatus(workspaceId: string, status: OnboardingState["status"]) {
  await query("UPDATE workspaces SET onboarding_status=$2, updated_at=now() WHERE id=$1", [workspaceId, status]);
}

async function loadAnswers(workspaceId: string): Promise<{ answers: Record<string, unknown>; profile: unknown } | null> {
  const r = await queryOne<{ answers: Record<string, unknown>; profile: unknown }>("SELECT answers, profile FROM company_profiles WHERE workspace_id=$1", [workspaceId]);
  return r ? { answers: r.answers, profile: r.profile } : null;
}

/** The stored quick sign-up answers, expanded into the engine model (null when missing or incomplete). */
function validateAll(raw: Record<string, unknown> | undefined): { answers: Answers | null; quick: QuickAnswers | null; invalidStep: string | null } {
  const q = QuickAnswersSchema.safeParse(raw ?? {});
  return q.success ? { answers: expandQuick(q.data), quick: q.data, invalidStep: null } : { answers: null, quick: null, invalidStep: "company" };
}

export async function getOnboardingState(workspaceId: string, role: Role): Promise<OnboardingState> {
  const ws = await queryOne<{ onboarding_status: OnboardingState["status"] }>("SELECT onboarding_status FROM workspaces WHERE id=$1", [workspaceId]);
  const stored = await loadAnswers(workspaceId);
  const latest = await queryOne<Row>(`SELECT ${COLS} FROM workforce_blueprints WHERE workspace_id=$1 ORDER BY version DESC LIMIT 1`, [workspaceId]);
  const history = await query<{ id: string; version: number; status: BlueprintStatus; createdAt: string }>(
    `SELECT id, version, status, created_at AS "createdAt" FROM workforce_blueprints WHERE workspace_id=$1 ORDER BY version DESC LIMIT 20`, [workspaceId]);
  const v = validateAll(stored?.answers ?? {});
  return {
    status: ws?.onboarding_status ?? "not_started",
    answers: v.quick ?? stored?.answers ?? {},
    currentStep: v.quick ? "done" : "company",
    profile: (stored?.profile as OnboardingState["profile"]) ?? null,
    complete: Boolean(v.answers),
    blueprint: latest ? toRecord(latest) : null,
    history,
    canManage: hasRole(role, "admin"),
  };
}

/**
 * Saves the quick sign-up answers (company + what the team should handle + email provider) and immediately
 * prepares a workforce proposal for review. Used by sign-up and by the onboarding page.
 */
export async function saveQuickAnswers(p: { workspaceId: string; userId: string; role: Role; data: unknown; ip?: string }): Promise<BlueprintRecord> {
  requireManager(p.role);
  const quick = QuickAnswersSchema.parse(p.data);
  const profile = buildOperatingProfile(expandQuick(quick));
  await query(
    `INSERT INTO company_profiles(workspace_id, answers, profile, current_step, updated_by, completed_at) VALUES ($1,$2,$3,'done',$4, now())
     ON CONFLICT (workspace_id) DO UPDATE SET answers=$2, profile=$3, current_step='done', updated_by=$4, updated_at=now(), completed_at=now()`,
    [p.workspaceId, quick, profile, p.userId],
  );
  await query("UPDATE workspaces SET name=$2 WHERE id=$1 AND onboarding_status IN ('not_started','in_progress','skipped')", [p.workspaceId, quick.companyName]);
  await audit({ workspaceId: p.workspaceId, userId: p.userId, actorType: "user", action: "onboarding.answers_saved", targetType: "onboarding", ip: p.ip });
  return createProposal({ workspaceId: p.workspaceId, userId: p.userId, role: p.role, ip: p.ip });
}

export async function skipOnboarding(workspaceId: string, userId: string, role: Role): Promise<void> {
  requireManager(role);
  await query("UPDATE workspaces SET onboarding_status='skipped' WHERE id=$1 AND onboarding_status IN ('not_started','in_progress')", [workspaceId]);
  await audit({ workspaceId, userId, actorType: "user", action: "onboarding.skipped", targetType: "onboarding" });
}

export async function createProposal(p: { workspaceId: string; userId: string; role: Role; revisionNote?: string | null; ip?: string }): Promise<BlueprintRecord> {
  requireManager(p.role);
  const stored = await loadAnswers(p.workspaceId);
  const v = validateAll(stored?.answers ?? {});
  if (!v.answers) throw new AppError(400, "onboarding_incomplete", "Please tell us about your company first", { step: v.invalidStep });
  const bp = generateBlueprint(v.answers);
  const profile = buildOperatingProfile(v.answers);
  const row = await transaction(async (c) => {
    await c.query("SELECT pg_advisory_xact_lock(hashtext($1))", [`blueprint:${p.workspaceId}`]);
    if (await queryOne("SELECT 1 FROM workforce_blueprints WHERE workspace_id=$1 AND status IN ('approved','applying')", [p.workspaceId], c)) {
      throw conflict("A workforce is being generated right now. Try again in a moment.");
    }
    await query("UPDATE workforce_blueprints SET status='superseded', updated_at=now() WHERE workspace_id=$1 AND status IN ('proposed','failed')", [p.workspaceId], c);
    const n = (await queryOne<{ n: number }>("SELECT COALESCE(MAX(version),0)+1 AS n FROM workforce_blueprints WHERE workspace_id=$1", [p.workspaceId], c))!.n;
    return queryOne<Row>(
      `INSERT INTO workforce_blueprints(workspace_id, version, engine, profile, blueprint, blueprint_hash, revision_note, created_by)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8) RETURNING ${COLS}`,
      [p.workspaceId, n, ENGINE_VERSION, profile, bp, blueprintHash(bp), p.revisionNote?.trim().slice(0, 2000) || null, p.userId], c,
    );
  });
  await query("UPDATE workspaces SET onboarding_status='proposed' WHERE id=$1 AND onboarding_status <> 'active'", [p.workspaceId]);
  await audit({ workspaceId: p.workspaceId, userId: p.userId, actorType: "user", action: "blueprint.proposed", targetType: "blueprint", targetId: row!.id,
    metadata: { version: row!.version, agents: bp.agents.length, departments: bp.departments.length, revision: Boolean(p.revisionNote),
      // QA-24: flags (never copies) a custom requirement awaiting review, so the team can follow up.
      customRequirementForReview: Boolean(v.answers.business.otherChallenges) }, ip: p.ip });
  return toRecord(row!);
}

async function getProposed(workspaceId: string, id: string): Promise<Row> {
  const r = await queryOne<Row>(`SELECT ${COLS} FROM workforce_blueprints WHERE id=$1 AND workspace_id=$2`, [id, workspaceId]);
  if (!r) throw notFound("Blueprint not found");
  return r;
}

export async function editBlueprint(p: { workspaceId: string; userId: string; role: Role; id: string; edit: BlueprintEdit; baseHash: string; ip?: string }): Promise<BlueprintRecord> {
  requireManager(p.role);
  const r = await getProposed(p.workspaceId, p.id);
  if (r.status !== "proposed") throw conflict(`This proposal is ${r.status} and can no longer be edited`);
  if (r.blueprint_hash !== p.baseHash) throw new AppError(409, "blueprint_changed", "The proposal changed since you loaded it. Reload and try again.");
  const stored = await loadAnswers(p.workspaceId);
  const v = validateAll(stored?.answers ?? {});
  if (!v.answers) throw new AppError(400, "onboarding_incomplete", "Your answers changed and are incomplete; regenerate the proposal");
  let next: WorkforceBlueprint;
  try { next = applyEdit(r.blueprint, p.edit, v.answers); } catch (e) {
    if (e instanceof BlueprintEditError) throw badRequest(e.message);
    throw e;
  }
  const edits = [...r.edits, { at: new Date().toISOString(), by: p.userId, edit: p.edit }];
  const updated = await queryOne<Row>(
    `UPDATE workforce_blueprints SET blueprint=$3, blueprint_hash=$4, edits=$5, updated_at=now()
      WHERE id=$1 AND workspace_id=$2 AND status='proposed' AND blueprint_hash=$6 RETURNING ${COLS}`,
    [p.id, p.workspaceId, next, blueprintHash(next), JSON.stringify(edits), p.baseHash],
  );
  if (!updated) throw new AppError(409, "blueprint_changed", "The proposal changed concurrently. Reload and try again.");
  await audit({ workspaceId: p.workspaceId, userId: p.userId, actorType: "user", action: "blueprint.edited", targetType: "blueprint", targetId: p.id, metadata: { edit: p.edit }, ip: p.ip });
  return toRecord(updated);
}

export async function rejectBlueprint(p: { workspaceId: string; userId: string; role: Role; id: string; note?: string | null; ip?: string }): Promise<BlueprintRecord> {
  requireManager(p.role);
  const r = await queryOne<Row>(
    `UPDATE workforce_blueprints SET status='rejected', decided_by=$3, decided_at=now(), decision_note=$4, updated_at=now()
      WHERE id=$1 AND workspace_id=$2 AND status='proposed' RETURNING ${COLS}`, [p.id, p.workspaceId, p.userId, p.note?.trim().slice(0, 2000) || null]);
  if (!r) throw conflict("Only a pending proposal can be rejected");
  await query("UPDATE workspaces SET onboarding_status='in_progress' WHERE id=$1 AND onboarding_status='proposed'", [p.workspaceId]);
  await audit({ workspaceId: p.workspaceId, userId: p.userId, actorType: "user", action: "blueprint.rejected", targetType: "blueprint", targetId: p.id, metadata: { note: p.note ?? null }, ip: p.ip });
  return toRecord(r);
}

// ───────────────────────── Approval + generation ─────────────────────────

/**
 * Approves the exact proposal the customer reviewed (bound by hash) and generates the workforce.
 * Safe to retry: a failed generation can be approved again and continues where it stopped.
 */
/**
 * Approval runs entirely under the workspace workforce lock (workforce-lock.ts): re-validating the reviewed change set,
 * claiming the proposal and applying it are serialized with every customer edit to agents and departments.
 */
export async function approveAndGenerate(p: { workspaceId: string; userId: string; role: Role; id: string; hash: string; impactHash?: string; ip?: string }): Promise<BlueprintRecord> {
  return withWorkforceLock(p.workspaceId, () => approveAndGenerateLocked(p));
}

async function approveAndGenerateLocked(p: { workspaceId: string; userId: string; role: Role; id: string; hash: string; impactHash?: string; ip?: string }): Promise<BlueprintRecord> {
  requireManager(p.role);
  let approvedRemovals: Array<{ id: string; key: string; name: string }> = [];
  if (p.impactHash !== undefined) {
    // QA-21: the workforce or its departments changed since the change set was reviewed → review again.
    const r = await getProposed(p.workspaceId, p.id);
    if (r.status === "proposed" || r.status === "failed") {
      const now = await previewImpact(p.workspaceId, r.blueprint);
      if (now.impactHash !== p.impactHash) throw new AppError(409, "workforce_changed", "Your agents or departments changed since you reviewed this proposal. Please review the changes again.");
      approvedRemovals = now.removeDepartments;
    }
  }
  const claimed = await queryOne<Row>(
    `UPDATE workforce_blueprints SET status='applying', decided_by=$3, decided_at=COALESCE(decided_at, now()), updated_at=now()
      WHERE id=$1 AND workspace_id=$2 AND status IN ('proposed','failed') AND blueprint_hash=$4 RETURNING ${COLS}`,
    [p.id, p.workspaceId, p.userId, p.hash],
  );
  if (!claimed) {
    const r = await getProposed(p.workspaceId, p.id);
    if (r.blueprint_hash !== p.hash) throw new AppError(409, "blueprint_changed", "The proposal changed since you reviewed it. Please review it again.");
    throw conflict(`This proposal is already ${r.status}`);
  }
  await audit({ workspaceId: p.workspaceId, userId: p.userId, actorType: "user", action: "blueprint.approved", targetType: "blueprint", targetId: p.id, metadata: { version: claimed.version, hash: p.hash }, ip: p.ip });

  const report: GenerationReport = claimed.generation_report ?? {
    departmentsCreated: [], departmentsReused: [], departmentsRemoved: [], agents: [], deactivated: [], integrationsToConnect: [],
    settings: claimed.blueprint.settings, validation: [],
  };
  if (!report.approvedRemovals?.length) report.approvedRemovals = approvedRemovals; // a retry keeps what was approved
  delete report.error;
  const save = () => query("UPDATE workforce_blueprints SET generation_report=$2, updated_at=now() WHERE id=$1", [p.id, report]);
  try {
    await generateWorkforce(p.workspaceId, p.userId, claimed.blueprint, report, save, p.ip);
  } catch (e) {
    report.error = e instanceof Error ? e.message.slice(0, 500) : String(e).slice(0, 500);
    await query("UPDATE workforce_blueprints SET status='failed', generation_report=$2, updated_at=now() WHERE id=$1", [p.id, report]);
    await audit({ workspaceId: p.workspaceId, userId: p.userId, actorType: "system", action: "blueprint.generation_failed", targetType: "blueprint", targetId: p.id, metadata: { error: report.error } });
    throw new AppError(500, "generation_failed", `Workforce generation stopped: ${report.error}. Nothing was lost — approve again to continue.`);
  }
  const done = await transaction(async (c) => {
    await query("UPDATE workforce_blueprints SET status='superseded', updated_at=now() WHERE workspace_id=$1 AND status='applied' AND id<>$2", [p.workspaceId, p.id], c);
    return queryOne<Row>(`UPDATE workforce_blueprints SET status='applied', applied_at=now(), generation_report=$2, updated_at=now() WHERE id=$1 RETURNING ${COLS}`, [p.id, report], c);
  });
  await setStatus(p.workspaceId, "active");
  await audit({ workspaceId: p.workspaceId, userId: p.userId, actorType: "user", action: "workforce.generated", targetType: "blueprint", targetId: p.id,
    metadata: { agents: report.agents.length, deactivated: report.deactivated.length, departmentsCreated: report.departmentsCreated }, ip: p.ip });
  await emitEvent({ workspaceId: p.workspaceId, agent: "orchestrator", type: "office_layout_changed", summary: "Workforce generated from the approved blueprint", payload: { blueprint: p.id } });
  await refreshPresence(p.workspaceId).catch(() => {});
  return toRecord(done!);
}

const STARTER_SLUGS = new Set(["research", "business_development", "documents", "writing", "analytics", "operations", "marketing"]);

/**
 * UP-4 / QA-22: an agent is "customized" when any version after its first was not written by the system. The
 * authoritative signal is the server-written `provenance.source` on each version (never client-settable). Versions
 * written before provenance existed are treated conservatively as customized (preserved, never overwritten).
 */
export async function customizedSlugs(workspaceId: string): Promise<Set<string>> {
  const rows = await query<{ slug: string }>(
    `SELECT DISTINCT a.slug FROM agents a JOIN agent_versions v ON v.agent_id = a.id
      WHERE a.workspace_id=$1 AND a.deleted_at IS NULL AND v.version > 1
        AND COALESCE(v.config->'provenance'->>'source', 'unknown') NOT IN ('blueprint', 'seed', 'starter')`, [workspaceId]);
  return new Set(rows.map((r) => r.slug));
}

/** QA-20: departments a person changed (authoritative: server-written audit entries not tagged as blueprint). */
export async function customizedDepartments(workspaceId: string): Promise<Set<string>> {
  const rows = await query<{ key: string }>(
    `SELECT DISTINCT target_id AS key FROM audit_logs
      WHERE workspace_id=$1 AND action='department.updated' AND COALESCE(metadata->>'source', 'user') <> 'blueprint'`, [workspaceId]);
  return new Set(rows.map((r) => r.key));
}

/**
 * QA-23: system-created departments the new blueprint does not use and that nothing depends on: no agent rows at all
 * (including inactive, archived or deleted tombstones) and no occupied desks; never Executive, never customized.
 * The same predicate is evaluated again, atomically, inside the deleting transaction (removeDepartmentIfStillSafe).
 */
const REMOVABLE_SQL = `
  d.key <> 'executive'
  AND NOT EXISTS (SELECT 1 FROM agents a WHERE a.department_id = d.id)
  AND NOT EXISTS (SELECT 1 FROM office_workstations w WHERE w.department_id = d.id AND w.agent_id IS NOT NULL)
  -- customer-created or customer-changed departments are never removable (uncertain provenance is preserved)
  AND NOT EXISTS (SELECT 1 FROM audit_logs l WHERE l.workspace_id = d.workspace_id AND l.target_id = d.key
                    AND ((l.action = 'department.updated' AND COALESCE(l.metadata->>'source', 'user') <> 'blueprint')
                      OR (l.action = 'department.created' AND COALESCE(l.metadata->>'source', 'user') <> 'blueprint')))
  -- system-created: a seed department, or one an approved blueprint created
  AND (d.key = ANY($2::text[]) OR EXISTS (SELECT 1 FROM audit_logs l WHERE l.workspace_id = d.workspace_id AND l.target_id = d.key
                    AND l.action = 'department.created' AND l.metadata->>'source' = 'blueprint'))`;

async function removableDepartments(workspaceId: string, keepKeys: Set<string>): Promise<Array<{ id: string; key: string; name: string }>> {
  const rows = await query<{ id: string; key: string; name: string }>(
    `SELECT d.id, d.key, d.name FROM departments d WHERE d.workspace_id=$1 AND ${REMOVABLE_SQL} ORDER BY d.sort, d.key`,
    [workspaceId, SEED_DEPARTMENTS.map((d) => d.key)]);
  return rows.filter((d) => !keepKeys.has(d.key));
}

/** Deletes the exact reviewed department (same id and key) only if it is still removable; true only if deleted. */
export async function removeDepartmentIfStillSafe(workspaceId: string, d: { id: string; key: string }): Promise<boolean> {
  return transaction(async (c) => {
    const locked = await queryOne<{ id: string }>(
      `SELECT d.id FROM departments d WHERE d.workspace_id=$1 AND d.id=$3 AND d.key=$4 AND ${REMOVABLE_SQL} FOR UPDATE`,
      [workspaceId, SEED_DEPARTMENTS.map((x) => x.key), d.id, d.key], c);
    if (!locked) return false; // identity, provenance or dependencies changed: keep it
    await query("DELETE FROM office_workstations WHERE department_id=$1 AND agent_id IS NULL", [d.id], c);
    const del = await c.query("DELETE FROM departments WHERE id=$1 AND workspace_id=$2", [d.id, workspaceId]);
    return del.rowCount === 1;
  });
}

/** Active agents a new blueprint may deactivate: starter agents and agents generated by earlier blueprints. */
async function replaceableAgents(workspaceId: string, keep: Set<string>): Promise<Array<{ slug: string; name: string }>> {
  const customized = await customizedSlugs(workspaceId);
  const earlier = new Set((await query<{ slug: string }>(
    `SELECT DISTINCT a->>'slug' AS slug FROM workforce_blueprints b, jsonb_array_elements(COALESCE(b.generation_report->'agents','[]'::jsonb)) a
      WHERE b.workspace_id=$1 AND b.status IN ('applied','superseded')`, [workspaceId])).map((r) => r.slug));
  return (await listAgentRecords(workspaceId, { lifecycle: "active" }))
    .filter((a) => !a.isOrchestrator && !keep.has(a.slug) && !customized.has(a.slug) && (STARTER_SLUGS.has(a.slug) || earlier.has(a.slug)))
    .map((a) => ({ slug: a.slug, name: a.nameAr }));
}

/** What approving this blueprint will change — shown to the customer before they confirm. */
export async function previewImpact(workspaceId: string, bp: WorkforceBlueprint) {
  await ensureWorkspaceSeeded(workspaceId);
  const reuse: Array<{ key: string; slug: string; name: string }> = [];
  const create: Array<{ key: string; name: string }> = [];
  const customized = await customizedSlugs(workspaceId);
  const keepCustomized: Array<{ slug: string; name: string }> = [];
  for (const ag of bp.agents) {
    const r = ag.reuse ? await getAgentRecord(workspaceId, ag.reuse) : null;
    if (r && customized.has(r.slug)) keepCustomized.push({ slug: r.slug, name: r.nameAr });
    else if (r) reuse.push({ key: ag.key, slug: r.slug, name: ag.nameAr });
    else create.push({ key: ag.key, name: ag.nameAr });
  }
  const deactivate = await replaceableAgents(workspaceId, new Set(reuse.map((r) => r.slug)));
  // Customized agents a replacement would otherwise have deactivated are kept too, and shown as kept.
  for (const a of await listAgentRecords(workspaceId, { lifecycle: "active" }))
    if (!a.isOrchestrator && customized.has(a.slug) && !keepCustomized.some((k) => k.slug === a.slug)) keepCustomized.push({ slug: a.slug, name: a.nameAr });
  const depts = new Set((await listDepartments(workspaceId)).map((d) => d.key));
  const removeDepartments = await removableDepartments(workspaceId, new Set(bp.departments.map((d) => d.key)));
  const change = { reconfigure: reuse, create, deactivate, keepCustomized, removeDepartments, newDepartments: bp.departments.filter((d) => !depts.has(d.key)).map((d) => d.key) };
  return { ...change, impactHash: await impactHash(workspaceId, bp, change) };
}

/**
 * QA-21: the exact reviewed change set AND the configuration revisions it was computed from (every agent's current
 * version and lifecycle, every department's name and colour, the blueprint hash). Approval must present this hash;
 * any relevant change in between makes it stale.
 */
async function impactHash(workspaceId: string, bp: WorkforceBlueprint, change: unknown): Promise<string> {
  const agents = await query<{ v: string }>(
    `SELECT a.slug || ':' || a.lifecycle || ':' || COALESCE(a.current_version_id::text,'') || ':' || (a.deleted_at IS NOT NULL)::text AS v
       FROM agents a WHERE a.workspace_id=$1 ORDER BY a.slug`, [workspaceId]);
  const depts = await query<{ v: string }>(
    `SELECT d.key || ':' || d.name || ':' || d.name_ar || ':' || COALESCE(d.color,'') AS v FROM departments d WHERE d.workspace_id=$1 ORDER BY d.key`, [workspaceId]);
  return createHash("sha256").update(JSON.stringify({ bp: blueprintHash(bp), change, agents: agents.map((r) => r.v), depts: depts.map((r) => r.v) })).digest("hex");
}

const ROLE_AVATAR: Record<string, string> = {
  collections_coordinator: "analyst_blazer_hijab", hr_coordinator: "manager_blazer_hijab", recruiter: "consultant_suit",
};

function agentConfig(bp: WorkforceBlueprint, key: string, base: AgentDefinitionInput, slugOf: Map<string, string>, withRelations: boolean): AgentDefinitionInput {
  const ag = bp.agents.find((x) => x.key === key)!;
  const lang = bp.company.language === "ar" ? "ar" : "en";
  const duties = ag.customDuties ? ag.customDuties.split(/\n+/).map((s) => s.trim()).filter(Boolean) : ag.duties.map((d) => d[lang]);
  const boundaries = ag.boundaries.map((b) => `- ${b.en}`).join("\n");
  const slug = (k: string) => (k === "orchestrator" ? "orchestrator" : slugOf.get(k));
  return {
    ...base,
    nameEn: ag.nameEn, nameAr: ag.nameAr, roleTitle: ag.title.en, roleTitleAr: ag.title.ar,
    description: ag.summary.en, descriptionAr: ag.summary.ar,
    responsibilities: { ...base.responsibilities, main: ag.customDuties ? duties.join("; ") : ag.summary.en, deliverables: duties.slice(0, 12) },
    ai: { ...base.ai, tier: ag.tier, systemInstructions: `Operating boundaries set during onboarding for ${bp.company.name}:\n${boundaries}`.slice(0, 4000) },
    tools: ag.tools,
    skills: ag.skills.map((s, i) => ({ key: s, mandatory: i === 0 })),
    permissions: { ...base.permissions, maxRiskLevel: ag.maxRiskLevel, alwaysApproveModify: ag.alwaysApproveModify },
    relationships: {
      ...base.relationships,
      supervisor: withRelations ? slug(ag.supervisorKey) ?? "orchestrator" : "orchestrator",
      delegatesTo: withRelations ? ag.delegatesTo.map(slug).filter((s): s is string => Boolean(s)) : [],
      collaboratesWith: withRelations ? ag.collaboratesWith.map(slug).filter((s): s is string => Boolean(s)) : [],
      canJoinMeetings: true, canInitiateCollaboration: true,
    },
    office: { ...base.office, departmentKey: ag.departmentKey, workstationId: null },
    // Recorded on the agent itself, so capability resolution never depends on blueprint history.
    workforce: { role: ag.roleKey, capabilities: [] },
  };
}

function baseConfigFor(ag: WorkforceBlueprint["agents"][number]): AgentDefinitionInput {
  const tpl = ag.templateKey ? BUILTIN_TEMPLATES.find((t) => t.key === ag.templateKey) : undefined;
  if (tpl) return structuredClone(tpl.config);
  const cfg = defaultConfig({ nameAr: ag.nameAr, nameEn: ag.nameEn });
  const preset = AVATAR_BY_KEY.get(ROLE_AVATAR[ag.roleKey] ?? "neutral_blazer")!;
  return { ...cfg, office: { ...cfg.office, avatarPreset: preset.key, appearance: preset.appearance } };
}

async function generateWorkforce(workspaceId: string, userId: string, bp: WorkforceBlueprint, report: GenerationReport, save: () => Promise<unknown>, ip?: string) {
  await ensureWorkspaceSeeded(workspaceId);

  // 1. Departments (fixed keys; reuse existing ones, aligning names only when nobody customized them).
  const customizedDepts = await customizedDepartments(workspaceId);
  const existing = new Map((await listDepartments(workspaceId)).map((d) => [d.key, d]));
  for (const [i, d] of bp.departments.entries()) {
    if (existing.has(d.key)) {
      const cur = existing.get(d.key)!;
      // QA-20: never rename a department a person changed.
      if ((cur.name !== d.name.en || cur.nameAr !== d.name.ar) && !customizedDepts.has(d.key)) await updateDepartment(workspaceId, userId, d.key, { name: d.name.en, nameAr: d.name.ar }, { source: "blueprint" });
      if (!report.departmentsReused.includes(d.key)) report.departmentsReused.push(d.key);
    } else {
      await query(`INSERT INTO departments(workspace_id, key, name, name_ar, color, kind, sort) VALUES ($1,$2,$3,$4,$5,'department',$6) ON CONFLICT (workspace_id, key) DO NOTHING`,
        [workspaceId, d.key, d.name.en, d.name.ar, d.color, 10 + i]);
      await audit({ workspaceId, userId, actorType: "user", action: "department.created", targetType: "department", targetId: d.key, metadata: { source: "blueprint" } });
      await emitEvent({ workspaceId, agent: "orchestrator", type: "office_layout_changed", summary: `Department created: ${d.name.ar}`, payload: { department: d.key } });
      if (!report.departmentsCreated.includes(d.key)) report.departmentsCreated.push(d.key);
    }
  }
  await save();

  // 2. Agents — first pass without relationships (targets may not exist yet), leads first.
  const customizedNow = await customizedSlugs(workspaceId);
  const slugOf = new Map(report.agents.map((x) => [x.key, x.slug]));
  const ordered = [...bp.agents].sort((x, y) => Number(x.supervisorKey !== "orchestrator") - Number(y.supervisorKey !== "orchestrator"));
  for (const ag of ordered) {
    if (slugOf.has(ag.key)) continue;
    const reused = ag.reuse ? await getAgentRecord(workspaceId, ag.reuse) : null;
    if (reused && customizedNow.has(reused.slug)) {
      // UP-4: never overwrite a person's changes; the customized agent keeps serving this role as it is.
      report.agents.push({ key: ag.key, slug: reused.slug, action: "kept_customized", name: reused.nameAr });
      slugOf.set(ag.key, reused.slug);
    } else if (reused) {
      if (reused.lifecycle === "archived") await setLifecycle(workspaceId, userId, reused.slug, "restore", { ip });
      const cfg = agentConfig(bp, ag.key, stripRecord(reused), slugOf, false);
      await updateAgent(workspaceId, userId, reused.slug, cfg, `Reconfigured by approved workforce blueprint`, ip, "blueprint");
      if ((await getAgentRecord(workspaceId, reused.slug))!.lifecycle !== "active") await setLifecycle(workspaceId, userId, reused.slug, "activate", { ip });
      report.agents.push({ key: ag.key, slug: reused.slug, action: "reconfigured", name: ag.nameAr });
      slugOf.set(ag.key, reused.slug);
    } else {
      const cfg = agentConfig(bp, ag.key, baseConfigFor(ag), slugOf, false);
      const rec = await createAgent(workspaceId, userId, cfg, { lifecycle: "active", templateKey: ag.templateKey, ip, source: "blueprint" });
      report.agents.push({ key: ag.key, slug: rec.slug, action: "created", name: ag.nameAr });
      slugOf.set(ag.key, rec.slug);
    }
    await save();
  }

  // 3. Second pass: reporting lines and collaboration (all targets now exist).
  for (const ag of bp.agents) {
    const slug = slugOf.get(ag.key)!;
    const cur = (await getAgentRecord(workspaceId, slug))!;
    const cfg = agentConfig(bp, ag.key, stripRecord(cur), slugOf, true);
    const same = cfg.relationships.supervisor === cur.relationships.supervisor
      && JSON.stringify(cfg.relationships.delegatesTo) === JSON.stringify(cur.relationships.delegatesTo)
      && JSON.stringify(cfg.relationships.collaboratesWith) === JSON.stringify(cur.relationships.collaboratesWith);
    // QA-19: a customized agent keeps its own reporting lines and collaboration settings.
    if (!same && !customizedNow.has(slug)) await updateAgent(workspaceId, userId, slug, { relationships: cfg.relationships }, "Reporting lines from approved workforce blueprint", ip, "blueprint");
  }

  // 4. Starter agents and agents from an earlier blueprint that are not in the approved workforce are
  //    deactivated (reversible), never deleted. Agents the customer built themselves are left untouched.
  for (const a of await replaceableAgents(workspaceId, new Set(slugOf.values()))) {
    await setLifecycle(workspaceId, userId, a.slug, "deactivate", { ip });
    if (!report.deactivated.some((d) => d.slug === a.slug)) report.deactivated.push({ slug: a.slug, name: a.name });
  }
  await save();

  // QA-23: remove only departments that were in the approved change set (same id and key) AND are still removable
  // inside the deleting transaction. Report and audit only what was actually deleted.
  for (const d of report.approvedRemovals ?? []) {
    if (bp.departments.some((x) => x.key === d.key)) continue;
    if (!d.id || !(await removeDepartmentIfStillSafe(workspaceId, { id: d.id, key: d.key }))) continue;
    await audit({ workspaceId, userId, actorType: "user", action: "department.removed", targetType: "department", targetId: d.key, metadata: { source: "blueprint", id: d.id } });
    if (!report.departmentsRemoved.includes(d.key)) report.departmentsRemoved.push(d.key);
  }
  await save();

  // 5. Approval policy → workspace settings.
  const current = await getWorkspaceSettings(workspaceId);
  const nextSettings = { ...current, autoApproveLevel3: bp.settings.autoApproveLevel3, autoApproveAgentMemories: bp.settings.autoApproveAgentMemories };
  await query("UPDATE workspaces SET settings=$2, updated_at=now() WHERE id=$1", [workspaceId, nextSettings]);
  await audit({ workspaceId, userId, actorType: "user", action: "settings.updated", targetType: "workspace", targetId: workspaceId, metadata: { source: "blueprint", autoApproveLevel3: nextSettings.autoApproveLevel3, autoApproveAgentMemories: false } });
  report.settings = bp.settings;

  // 6. Integrations are prepared, never activated.
  report.integrationsToConnect = bp.integrations.filter((i) => i.status === "available" && i.decision === "accepted").map((i) => ({ key: i.key, name: i.name }));

  // 7. Configuration validation of the generated workforce.
  report.validation = [];
  for (const slug of slugOf.values()) {
    const a = (await getAgentRecord(workspaceId, slug))!;
    const { validation } = await validateAgentConfig(workspaceId, stripRecord(a), slug);
    if (validation.errors.length) throw new Error(`Generated agent ${slug} failed validation: ${validation.errors.map((e) => e.message).join("; ")}`);
    if (validation.warnings.length) report.validation.push({ slug, warnings: validation.warnings.map((w) => w.message) });
  }
  await save();
}

export function isOnboardingStatus(v: string): v is OnboardingState["status"] {
  return ["not_started", "in_progress", "proposed", "active", "skipped"].includes(v);
}
