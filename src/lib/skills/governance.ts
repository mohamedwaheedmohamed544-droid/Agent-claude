/**
 * Nexus Skills Intelligence Platform: Skills Governance (docs/NSIP_ARCHITECTURE.md §9).
 *
 * Every version moves through DRAFT → VALIDATION → TESTING → REVIEW → APPROVED → ACTIVE (→ superseded / DEPRECATED),
 * or is REJECTED. Validation re-checks the definition and re-screens all content; testing runs every test case of an
 * executable contract (billed to the platform workspace for the global library). A person approves; activation then
 * makes the version the one agents use. Every transition is written to the append-only `skill_reviews` table and the
 * hash-chained platform audit log (global library) or the workspace audit log (workspace skills).
 *
 * The admin-panel API calls only these functions; `library.activateVersion` stays the low-level primitive.
 */
import { query, queryOne } from "../db";
import { AppError, badRequest, conflict, notFound } from "../errors";
import { audit } from "../audit";
import { platformAudit } from "../platform/audit";
import { activateVersion, getSkillMeta, getSkillVersion, validateVersion, type Actor, type Scope } from "./library";
import { screenSkill, type ScreeningReport } from "./factory/screening";
import { runSkill } from "./store";
import type { VersionStage } from "./library-schema";

export type GovernanceAction = "submit" | "approve" | "reject" | "activate" | "rollback" | "deprecate" | "restore";

async function record(scope: Scope, key: string, version: number, from: string, to: string, decision: string, actor: Actor, report: Record<string, unknown> = {}) {
  await query(
    `INSERT INTO skill_reviews(workspace_id, skill_key, version, from_stage, to_stage, decision, reason, report, actor) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9)`,
    [scope, key, version, from, to, decision, actor.reason ?? null, report, actor.label]);
  const meta = { version, from, to, decision };
  if (scope === null) {
    await platformAudit({ actorUserId: actor.userId ?? null, actorLabel: actor.label, action: `platform.skills.${decision}`, targetType: "skill", targetId: key, reason: actor.reason ?? null, metadata: meta, ip: actor.ip ?? null });
  } else {
    await audit({ workspaceId: scope, userId: actor.userId ?? null, actorType: "user", actor: actor.label, action: `skill.${decision}`, targetType: "skill", targetId: key, metadata: meta, ip: actor.ip });
  }
}

async function setStage(scope: Scope, key: string, version: number, stage: VersionStage, validation?: Record<string, unknown>) {
  await query(
    `UPDATE skill_versions SET stage=$4, status=CASE WHEN $4='active' THEN 'published' WHEN $4 IN ('superseded','deprecated') THEN 'superseded' ELSE 'draft' END,
            validation = CASE WHEN $5::jsonb IS NULL THEN validation ELSE validation || $5::jsonb END
      WHERE workspace_id IS NOT DISTINCT FROM $1 AND skill_key=$2 AND version=$3`, [scope, key, version, stage, validation ? JSON.stringify(validation) : null]);
  // A skill without an active version shows the stage of the version moving through the pipeline.
  await query(`UPDATE skills SET lifecycle=$3, updated_at=now() WHERE workspace_id IS NOT DISTINCT FROM $1 AND key=$2 AND active_version IS NULL AND lifecycle <> 'deprecated'`,
    [scope, key, stage === "rejected" || stage === "superseded" ? "draft" : stage === "deprecated" ? "draft" : stage]);
}

function requireReason(actor: Actor) {
  if (!actor.reason || actor.reason.trim().length < 3) throw badRequest("A reason is required");
}

async function stageOf(scope: Scope, key: string, version: number): Promise<VersionStage> {
  const r = await queryOne<{ stage: VersionStage }>("SELECT stage FROM skill_versions WHERE workspace_id IS NOT DISTINCT FROM $1 AND skill_key=$2 AND version=$3", [scope, key, version]);
  if (!r) throw notFound(`Skill "${key}" has no version ${version}`);
  return r.stage;
}

/** Runs every test case of a version's executable contract. Global-library tests are billed to the platform workspace. */
export async function runVersionTests(scope: Scope, key: string, version: number, actor: Actor) {
  const v = await getSkillVersion(scope, key, version);
  if (!v.contract) return { executable: false, passed: true, results: [] as Array<{ name: string; status: string; issues: unknown[] }> };
  if (!v.contract.tests.length) return { executable: true, passed: false, results: [], error: "The executable contract has no test cases" };
  const { billingWorkspace } = await import("./settings");
  const ws = scope ?? (await billingWorkspace());
  const results = [];
  for (const tc of v.contract.tests) {
    const r = await runSkill({ workspaceId: ws, key, input: tc.input, userId: actor.userId ?? null, test: { version, name: tc.name } });
    results.push({ name: tc.name, status: r.status, issues: r.issues, costUsd: r.usage.costUsd });
  }
  return { executable: true, passed: results.every((r) => r.status === "succeeded"), results };
}

/**
 * DRAFT → VALIDATION → TESTING → REVIEW. Validation and tests run immediately; on failure the version returns to
 * DRAFT with the report, so the author can fix it.
 */
export async function submitForReview(scope: Scope, key: string, version: number, actor: Actor) {
  requireReason(actor);
  const stage = await stageOf(scope, key, version);
  if (stage !== "draft") throw conflict(`Version ${version} is ${stage}; only drafts can be submitted`);
  const v = await getSkillVersion(scope, key, version);
  await record(scope, key, version, "draft", "validation", "submitted", actor);
  await setStage(scope, key, version, "validation");

  const check = await validateVersion(scope, key, { content: v.content, contract: v.contract ?? undefined });
  const resources = await Promise.all(v.resources.filter((r) => r.mediaType.startsWith("text/") || r.mediaType === "application/json").map(async (r) => {
    const { getResource } = await import("./library");
    const full = await getResource(scope, key, version, r.path);
    return { path: r.path, text: full.text, sizeBytes: r.sizeBytes };
  }));
  const screening: ScreeningReport = screenSkill({ content: v.content, procedure: v.contract?.procedure ?? null, resources });
  if (!check.report.ok || screening.verdict === "reject") {
    await setStage(scope, key, version, "draft", { ...check.report, screening });
    await record(scope, key, version, "validation", "draft", "failed", actor, { schema: check.report, screening });
    return { stage: "draft" as const, passed: false, validation: check.report, screening };
  }
  await setStage(scope, key, version, "testing", { ...check.report, screening });
  await record(scope, key, version, "validation", "testing", "passed", actor, { screening: { verdict: screening.verdict, findings: screening.findings.length } });

  const tests = await runVersionTests(scope, key, version, actor);
  if (!tests.passed) {
    await setStage(scope, key, version, "draft", { tests });
    await record(scope, key, version, "testing", "draft", "failed", actor, { tests });
    return { stage: "draft" as const, passed: false, validation: check.report, screening, tests };
  }
  await setStage(scope, key, version, "review", { tests });
  await record(scope, key, version, "testing", "review", "passed", actor, { tests: { executable: tests.executable, cases: tests.results.length } });
  return { stage: "review" as const, passed: true, validation: check.report, screening, tests };
}

/** REVIEW → APPROVED. Screening findings that need a human must be acknowledged here. */
export async function approve(scope: Scope, key: string, version: number, actor: Actor, opts: { acknowledgeFindings?: boolean } = {}) {
  requireReason(actor);
  const stage = await stageOf(scope, key, version);
  if (stage !== "review") throw conflict(`Version ${version} is ${stage}; only versions in review can be approved`);
  const s = await queryOne<{ s: ScreeningReport | null }>("SELECT validation->'screening' AS s FROM skill_versions WHERE workspace_id IS NOT DISTINCT FROM $1 AND skill_key=$2 AND version=$3", [scope, key, version]);
  if (s?.s?.verdict === "review" && !opts.acknowledgeFindings) {
    throw new AppError(409, "screening_review_required", `Acknowledge the ${s.s.findings.length} screening finding(s) before approving`);
  }
  await setStage(scope, key, version, "approved", { approval: { by: actor.label, at: new Date().toISOString(), acknowledgedFindings: Boolean(opts.acknowledgeFindings) } });
  await record(scope, key, version, "review", "approved", "approved", actor, { acknowledgedFindings: Boolean(opts.acknowledgeFindings) });
  return { stage: "approved" as const };
}

/** Any pre-active stage → REJECTED (final for that version; the author opens a new draft). */
export async function reject(scope: Scope, key: string, version: number, actor: Actor) {
  requireReason(actor);
  const stage = await stageOf(scope, key, version);
  if (!["draft", "review", "approved"].includes(stage)) throw conflict(`Version ${version} is ${stage} and cannot be rejected`);
  await setStage(scope, key, version, "rejected");
  await record(scope, key, version, stage, "rejected", "rejected", actor);
  return { stage: "rejected" as const };
}

/** APPROVED → ACTIVE: agents start using this version; the previous active version is superseded. */
export async function activate(scope: Scope, key: string, version: number, actor: Actor) {
  requireReason(actor);
  const stage = await stageOf(scope, key, version);
  if (stage !== "approved") throw conflict(`Version ${version} is ${stage}; only approved versions can be activated`);
  const before = (await getSkillMeta(scope, key)).activeVersion;
  await activateVersion({ scope, key, version, acknowledgeFindings: true }, { ...actor });
  await record(scope, key, version, "approved", "active", "activated", actor, { previous: before });
  return { stage: "active" as const, previous: before };
}

/**
 * Rollback: makes an earlier, previously active version active again. Executable versions must still have passing
 * tests on record for that version (they are re-run when they are not).
 */
export async function rollback(scope: Scope, key: string, version: number, actor: Actor) {
  requireReason(actor);
  const stage = await stageOf(scope, key, version);
  if (stage !== "superseded") throw conflict(`Version ${version} is ${stage}; only a previously active version can be restored`);
  const tests = await runVersionTests(scope, key, version, actor);
  if (!tests.passed) throw new AppError(409, "tests_failed", `Version ${version} no longer passes its tests; it cannot be restored`);
  const before = (await getSkillMeta(scope, key)).activeVersion;
  await activateVersion({ scope, key, version, acknowledgeFindings: true }, actor);
  await record(scope, key, version, "superseded", "active", "rolled_back", actor, { previous: before });
  return { stage: "active" as const, previous: before };
}

/** ACTIVE skill → DEPRECATED: no longer offered to or usable by agents; history kept; can be restored. */
export async function deprecate(scope: Scope, key: string, actor: Actor) {
  requireReason(actor);
  const m = await getSkillMeta(scope, key);
  if (m.builtin) throw conflict("Built-in skills are managed by the platform release; disable them instead");
  if (m.lifecycle === "deprecated") return { lifecycle: "deprecated" as const };
  await query("UPDATE skills SET lifecycle='deprecated', updated_at=now() WHERE workspace_id IS NOT DISTINCT FROM $1 AND key=$2", [scope, key]);
  await query("UPDATE skill_versions SET stage='deprecated' WHERE workspace_id IS NOT DISTINCT FROM $1 AND skill_key=$2 AND stage='active'", [scope, key]);
  await record(scope, key, m.activeVersion ?? 0, m.lifecycle, "deprecated", "deprecated", actor);
  const { invalidateRuntime } = await import("../agents/runtime");
  invalidateRuntime(scope ?? undefined);
  return { lifecycle: "deprecated" as const };
}

/** DEPRECATED → ACTIVE (the same version agents used before). */
export async function restore(scope: Scope, key: string, actor: Actor) {
  requireReason(actor);
  const m = await getSkillMeta(scope, key);
  if (m.lifecycle !== "deprecated" || !m.activeVersion) throw conflict("Only a deprecated skill with an active version can be restored");
  await query("UPDATE skill_versions SET stage='active' WHERE workspace_id IS NOT DISTINCT FROM $1 AND skill_key=$2 AND version=$3", [scope, key, m.activeVersion]);
  await query("UPDATE skills SET lifecycle='active', updated_at=now() WHERE workspace_id IS NOT DISTINCT FROM $1 AND key=$2", [scope, key]);
  await record(scope, key, m.activeVersion, "deprecated", "active", "restored", actor);
  const { invalidateRuntime } = await import("../agents/runtime");
  invalidateRuntime(scope ?? undefined);
  return { lifecycle: "active" as const };
}

export async function reviewHistory(scope: Scope, key: string) {
  return query<{ id: string; version: number; fromStage: string; toStage: string; decision: string; reason: string | null; report: unknown; actor: string; createdAt: string }>(
    `SELECT r.id::text AS id, r.version, r.from_stage AS "fromStage", r.to_stage AS "toStage", r.decision, r.reason, r.report, r.actor, r.created_at AS "createdAt"
       FROM skill_reviews r WHERE r.workspace_id IS NOT DISTINCT FROM $1 AND r.skill_key=$2 ORDER BY r.id DESC LIMIT 200`, [scope, key]);
}

// ───────────────────────── access rules ─────────────────────────

export async function listRules(key?: string) {
  return query<{ id: string; skillKey: string; workspaceId: string | null; targetKind: string; targetKey: string | null; effect: string; createdBy: string; createdAt: string }>(
    `SELECT id, skill_key AS "skillKey", workspace_id AS "workspaceId", target_kind AS "targetKind", target_key AS "targetKey", effect, created_by AS "createdBy", created_at AS "createdAt"
       FROM skill_access_rules WHERE ($1::text IS NULL OR skill_key=$1) ORDER BY skill_key, created_at`, [key ?? null]);
}

export async function addRule(p: { skillKey: string; workspaceId?: string | null; targetKind: "workspace" | "agent" | "department"; targetKey?: string | null; effect: "allow" | "deny" | "require" }, actor: Actor) {
  requireReason(actor);
  await getSkillMeta(null, p.skillKey).catch(async () => { throw notFound(`Global skill "${p.skillKey}" not found`); });
  if ((p.targetKind === "workspace") !== !p.targetKey) throw badRequest(p.targetKind === "workspace" ? "Workspace rules take no target key" : "Give the agent slug or department key");
  if (p.workspaceId && !(await queryOne("SELECT 1 FROM workspaces WHERE id=$1", [p.workspaceId]))) throw notFound("Workspace not found");
  const r = await queryOne<{ id: string }>(
    `INSERT INTO skill_access_rules(skill_key, workspace_id, target_kind, target_key, effect, created_by) VALUES ($1,$2,$3,$4,$5,$6)
     ON CONFLICT DO NOTHING RETURNING id`, [p.skillKey, p.workspaceId ?? null, p.targetKind, p.targetKey ?? null, p.effect, actor.label]);
  if (!r) throw conflict("That rule already exists");
  await platformAudit({ actorLabel: actor.label, action: "platform.skills.rule_added", targetType: "skill", targetId: p.skillKey, reason: actor.reason, metadata: { ...p, id: r.id }, ip: actor.ip ?? null });
  const { invalidateRuntime } = await import("../agents/runtime");
  invalidateRuntime(p.workspaceId ?? undefined);
  return r.id;
}

export async function removeRule(id: string, actor: Actor) {
  requireReason(actor);
  const r = await queryOne<{ skill_key: string; workspace_id: string | null }>("DELETE FROM skill_access_rules WHERE id=$1 RETURNING skill_key, workspace_id", [id]);
  if (!r) throw notFound("Rule not found");
  await platformAudit({ actorLabel: actor.label, action: "platform.skills.rule_removed", targetType: "skill", targetId: r.skill_key, reason: actor.reason, metadata: { id }, ip: actor.ip ?? null });
  const { invalidateRuntime } = await import("../agents/runtime");
  invalidateRuntime(r.workspace_id ?? undefined);
}

// ───────────────────────── bulk release ─────────────────────────

export const RELEASE_LIMIT = 50;
export interface ReleaseItem {
  key: string;
  /** activated = live for agents; held = stopped where a person must look (findings to acknowledge, failed checks); skipped = nothing to do. */
  status: "activated" | "held" | "skipped" | "failed";
  version: number | null; stage: string | null; reason: string | null; available: boolean | null;
}

/**
 * Bulk release of GLOBAL library skills: for each key, its newest pending version (draft, review or approved) goes
 * through the same steps as one-by-one release — submit (validation, screening, tests) → approve → activate — and,
 * if asked, the skill is made available to every equipped agent. Every transition is recorded per skill with the
 * owner's reason. A skill whose checks fail, or whose screening findings need a person and were not acknowledged,
 * is HELD with the reason; one skill never stops the others. Built-in skills are never touched.
 */
export async function releaseSkills(p: { keys: string[]; acknowledgeFindings?: boolean; makeAvailable?: boolean }, actor: Actor): Promise<{ items: ReleaseItem[]; activated: number; held: number; skipped: number; failed: number }> {
  requireReason(actor);
  const keys = [...new Set(p.keys)];
  if (!keys.length) throw badRequest("Choose at least one skill");
  if (keys.length > RELEASE_LIMIT) throw badRequest(`At most ${RELEASE_LIMIT} skills per request`);
  const { setSkillAvailability } = await import("./library");
  const items: ReleaseItem[] = [];
  for (const key of keys) {
    const item: ReleaseItem = { key, status: "failed", version: null, stage: null, reason: null, available: null };
    try {
      const meta = await getSkillMeta(null, key);
      if (meta.workspaceId) throw notFound(`Global skill "${key}" not found`);
      if (meta.builtin) { items.push({ ...item, status: "skipped", reason: "Built-in skills are released with the platform" }); continue; }
      const v = await queryOne<{ version: number; stage: VersionStage }>(
        `SELECT version, stage FROM skill_versions WHERE workspace_id IS NULL AND skill_key=$1 AND stage IN ('draft','validation','testing','review','approved')
          ORDER BY version DESC LIMIT 1`, [key]);
      if (v) {
        item.version = v.version;
        let stage: string = v.stage;
        if (stage === "draft") {
          const r = await submitForReview(null, key, v.version, actor);
          stage = r.stage;
          if (!r.passed) {
            const why = !r.validation.ok ? `validation: ${r.validation.issues.map((i) => i.message).join("; ")}`
              : r.screening.verdict === "reject" ? `screening: ${r.screening.findings.filter((f) => f.severity === "block").map((f) => f.code).join(", ")}`
              : "tests failed";
            items.push({ ...item, status: "held", stage, reason: why.slice(0, 300) });
            continue;
          }
        }
        if (stage === "validation" || stage === "testing") { items.push({ ...item, status: "held", stage, reason: "Checks are still running for this version" }); continue; }
        if (stage === "review") {
          try { await approve(null, key, v.version, actor, { acknowledgeFindings: p.acknowledgeFindings }); stage = "approved"; }
          catch (e) {
            if (e instanceof AppError && e.code === "screening_review_required") { items.push({ ...item, status: "held", stage, reason: e.message }); continue; }
            throw e;
          }
        }
        if (stage === "approved") { await activate(null, key, v.version, actor); stage = "active"; }
        item.stage = stage;
        item.status = "activated";
      } else {
        item.stage = meta.lifecycle;
        item.status = "skipped";
        item.reason = meta.lifecycle === "active" ? "Already active" : `Nothing to release (${meta.lifecycle})`;
      }
      if (p.makeAvailable && (item.status === "activated" || item.stage === "active")) {
        if ((await getSkillMeta(null, key)).availability !== "all") await setSkillAvailability({ scope: null, key, availability: "all" }, actor);
        item.available = true;
      }
      items.push(item);
    } catch (e) {
      items.push({ ...item, status: "failed", reason: e instanceof AppError ? e.message.slice(0, 300) : "Release failed" });
    }
  }
  const n = (s: ReleaseItem["status"]) => items.filter((i) => i.status === s).length;
  return { items, activated: n("activated"), held: n("held"), skipped: n("skipped"), failed: n("failed") };
}
