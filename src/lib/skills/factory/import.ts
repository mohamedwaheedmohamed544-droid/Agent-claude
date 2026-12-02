/**
 * Skills Factory: import (docs/NSIP_ARCHITECTURE.md §7A). Shared by file/package import, URL acquisition and AI
 * generation: validate → screen → detect duplicates → create a DRAFT (never active) → record the attempt.
 */
import { query, queryOne } from "../../db";
import { AppError } from "../../errors";
import { audit } from "../../audit";
import { platformAudit } from "../../platform/audit";
import { sha256 } from "../../security/crypto";
import { createSkill, putResource, saveVersion, validateVersion, versionHash, type Actor, type Scope } from "../library";
import type { SkillContent, SkillSource } from "../library-schema";
import type { SkillDefinition } from "../schema";
import { parseSkillJson, parseSkillMarkdown, parseSkillPackage, splitSkillBundle, type ParsedSkill } from "./parse";
import { screenSkill, type Finding, type ScreeningReport } from "./screening";

export interface DuplicateCandidate { key: string; scope: "global" | "workspace"; kind: "identical" | "same_key" | "similar"; similarity: number }
export interface IntakeReport {
  schema: { ok: boolean; issues: Array<{ field: string; message: string }> };
  screening: ScreeningReport | null;
  duplicates: DuplicateCandidate[];
  notes: Finding[];
}
export interface IntakeResult { status: "drafted" | "rejected" | "duplicate"; key: string; version: number | null; report: IntakeReport }

const ZERO = "00000000-0000-0000-0000-000000000000";

function termSet(text: string): Set<string> {
  return new Set((text.toLowerCase().match(/[\p{L}\p{N}]{4,}/gu) ?? []));
}
function jaccard(a: Set<string>, b: Set<string>): number {
  if (!a.size || !b.size) return 0;
  let n = 0;
  for (const x of a) if (b.has(x)) n++;
  return n / (a.size + b.size - n);
}

/** Exact, same-key and near duplicates among the skills visible in the scope. */
export async function findDuplicates(scope: Scope, key: string, content: SkillContent, hash: string, excludeKey?: string): Promise<DuplicateCandidate[]> {
  const out: DuplicateCandidate[] = [];
  const visible = "(s.workspace_id IS NULL OR s.workspace_id = $1)";
  const identical = await query<{ key: string; ws: string | null }>(
    `SELECT DISTINCT v.skill_key AS key, v.workspace_id AS ws FROM skill_versions v JOIN skills s ON s.key=v.skill_key AND s.workspace_id IS NOT DISTINCT FROM v.workspace_id
      WHERE ${visible} AND v.content_hash=$2`, [scope ?? ZERO, hash]);
  for (const r of identical) if (r.key !== excludeKey) out.push({ key: r.key, scope: r.ws ? "workspace" : "global", kind: "identical", similarity: 1 });
  const same = await queryOne<{ ws: string | null }>(`SELECT s.workspace_id AS ws FROM skills s WHERE ${visible} AND s.key=$2 LIMIT 1`, [scope ?? ZERO, key]);
  if (same && key !== excludeKey && !out.some((d) => d.key === key)) out.push({ key, scope: same.ws ? "workspace" : "global", kind: "same_key", similarity: 1 });
  // Near duplicates: the same normalised name, or names that overlap AND descriptions that overlap strongly.
  // (Overlap of descriptions alone is not enough: skills written from a common template share most of their wording.)
  const mine = termSet(`${content.summary} ${content.keywords.join(" ")}`);
  const myName = termSet(content.name);
  const norm = (s: string) => s.toLowerCase().replace(/[^\p{L}\p{N}]+/gu, " ").trim();
  const rows = await query<{ key: string; ws: string | null; name: string; name_ar: string; summary: string; keywords: string[] }>(
    `SELECT s.key, s.workspace_id AS ws, s.name, s.name_ar, s.summary, s.keywords FROM skills s WHERE ${visible} AND s.lifecycle <> 'deprecated'`, [scope ?? ZERO]);
  for (const r of rows) {
    if (r.key === excludeKey || out.some((d) => d.key === r.key)) continue;
    const sameName = norm(r.name) === norm(content.name) || (content.nameAr !== content.name && norm(r.name_ar) === norm(content.nameAr));
    const nameOverlap = jaccard(myName, termSet(r.name));
    const bodyOverlap = jaccard(mine, termSet(`${r.summary} ${r.keywords.join(" ")}`));
    const sim = sameName ? 0.95 : nameOverlap >= 0.5 && bodyOverlap >= 0.5 ? (nameOverlap + bodyOverlap) / 2 : 0;
    if (sim >= 0.5) out.push({ key: r.key, scope: r.ws ? "workspace" : "global", kind: "similar", similarity: Math.round(sim * 100) / 100 });
  }
  return out.sort((a, b) => b.similarity - a.similarity).slice(0, 10);
}

async function recordIntake(scope: Scope, actor: Actor, row: {
  sourceType: "file" | "package" | "url"; sourceRef: string; sourceId?: string | null; sha: string; license: string | null; status: IntakeResult["status"]; key: string; version: number | null; report: IntakeReport;
}): Promise<void> {
  await query(
    `INSERT INTO skill_imports(workspace_id, source_type, source_ref, source_id, sha256, license, status, skill_key, version, report, created_by)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11)`,
    [scope, row.sourceType, row.sourceRef.slice(0, 500), row.sourceId ?? null, row.sha, row.license, row.status, row.key, row.version, row.report, actor.label]);
  const meta = { status: row.status, key: row.key, version: row.version, source: row.sourceRef.slice(0, 200), verdict: row.report.screening?.verdict ?? null };
  if (scope === null) await platformAudit({ actorUserId: actor.userId ?? null, actorLabel: actor.label, action: "platform.skills.imported", targetType: "skill", targetId: row.key, reason: actor.reason ?? "import", metadata: meta, ip: actor.ip ?? null });
  else await audit({ workspaceId: scope, userId: actor.userId ?? null, actorType: "user", actor: actor.label, action: "skill.imported", targetType: "skill", targetId: row.key, metadata: meta, ip: actor.ip });
}

export interface IntakeOptions {
  scope: Scope;
  /** Save as a new draft version of this existing skill instead of creating a new skill. */
  asNewVersionOf?: string;
  /** Create the draft even though similar skills exist (identical content is never re-imported). */
  allowSimilar?: boolean;
  domainKey?: string;
  key?: string;
}

/** Runs a parsed skill through validation, screening and duplicate detection, and creates a draft when it passes. */
export async function intake(parsed: ParsedSkill, o: IntakeOptions & { source: SkillSource; sourceType: "file" | "package" | "url"; sourceRef: string; sourceId?: string | null; sha: string; recordImport?: boolean }, actor: Actor): Promise<IntakeResult> {
  const key = o.asNewVersionOf ?? o.key ?? parsed.key;
  const raw = { ...parsed.content, ...(o.domainKey ? { domainKey: o.domainKey } : {}) };
  const v = await validateVersion(o.scope, key, { content: raw, contract: parsed.contract ?? undefined });
  const report: IntakeReport = { schema: v.report, screening: null, duplicates: [], notes: parsed.notes };
  const done = async (status: IntakeResult["status"], version: number | null): Promise<IntakeResult> => {
    if (o.recordImport !== false) await recordIntake(o.scope, actor, { sourceType: o.sourceType, sourceRef: o.sourceRef, sourceId: o.sourceId, sha: o.sha, license: parsed.license, status, key, version, report });
    return { status, key, version, report };
  };
  if (!v.content || !v.report.ok) return done("rejected", null);
  report.screening = screenSkill({
    content: v.content, procedure: (v.contract as SkillDefinition | null)?.procedure ?? null,
    resources: parsed.resources.map((r) => ({ path: r.path, text: r.text ?? null, sizeBytes: r.sizeBytes })),
  });
  if (report.screening.verdict === "reject") return done("rejected", null);
  const hash = versionHash(v.content, v.contract, parsed.resources.map((r) => ({ path: r.path, sha256: sha256(r.text !== undefined ? Buffer.from(r.text, "utf8") : Buffer.from(r.base64 ?? "", "base64")) })));
  report.duplicates = await findDuplicates(o.scope, key, v.content, hash, o.asNewVersionOf);
  if (report.duplicates.some((d) => d.kind === "identical")) return done("duplicate", null);
  if (!o.asNewVersionOf && report.duplicates.some((d) => d.kind === "same_key" || (d.kind === "similar" && !o.allowSimilar))) return done("duplicate", null);

  const changeNote = `${o.source.kind === "generated" ? "Generated" : "Imported"} from ${o.sourceRef.slice(0, 120)}`;
  const created = o.asNewVersionOf
    ? await saveVersion({ scope: o.scope, key, content: raw, contract: parsed.contract ?? undefined, changeNote, screening: report.screening }, actor)
    : await createSkill({ scope: o.scope, key, content: raw, contract: parsed.contract ?? undefined, source: o.source, changeNote, screening: report.screening }, actor);
  for (const r of parsed.resources) {
    await putResource({ scope: o.scope, key, version: created.version, path: r.path, kind: r.kind, mediaType: r.mediaType, text: r.text, base64: r.text === undefined ? r.base64 : undefined }, actor);
  }
  return done("drafted", created.version);
}

/** Imports a skill file: SKILL.md (text), skill.json (text) or a .zip package (bytes). The result is always a draft. */
export async function importSkill(p: IntakeOptions & { filename: string; data: Buffer; source?: { kind: "imported" | "external"; origin?: string; license?: string; ref?: string; sourceId?: string | null } }, actor: Actor): Promise<IntakeResult> {
  const name = p.filename.toLowerCase();
  let parsed: ParsedSkill;
  let sourceType: "file" | "package";
  if (name.endsWith(".zip")) { parsed = await parseSkillPackage(p.data); sourceType = "package"; }
  else if (name.endsWith(".json")) { parsed = parseSkillJson(p.data.toString("utf8")); sourceType = "file"; }
  else if (name.endsWith(".md") || name.endsWith(".markdown")) { parsed = parseSkillMarkdown(p.data.toString("utf8"), p.filename.replace(/\.[^.]+$/, "")); sourceType = "file"; }
  else throw new AppError(400, "unsupported_skill_format", "Import a SKILL.md, a skill.json or a .zip package");
  if (p.source?.license && !parsed.license) parsed.license = p.source.license;
  const src: SkillSource = { kind: p.source?.kind ?? "imported", author: actor.label, origin: p.source?.origin ?? p.filename, license: parsed.license ?? undefined, ref: p.source?.ref };
  return intake(parsed, { ...p, source: src, sourceType: p.source?.kind === "external" ? "url" : sourceType, sourceRef: p.source?.origin ?? p.filename, sourceId: p.source?.sourceId, sha: sha256(p.data) }, actor);
}

export async function listImports(scope: Scope | "all", limit = 50) {
  return query(
    `SELECT id, workspace_id AS "workspaceId", source_type AS "sourceType", source_ref AS "sourceRef", license, status, skill_key AS "skillKey", version,
            report->'screening'->>'verdict' AS verdict, jsonb_array_length(coalesce(report->'duplicates','[]'::jsonb)) AS duplicates, report->'screening'->'findings' AS findings, created_by AS "createdBy", created_at AS "createdAt"
       FROM skill_imports WHERE ($1::text = 'all' OR workspace_id IS NOT DISTINCT FROM $2::uuid) ORDER BY created_at DESC LIMIT $3`,
    [scope === "all" ? "all" : "one", scope === "all" ? null : scope, Math.min(200, limit)]);
}

export interface BundleItem {
  folder: string; status: IntakeResult["status"] | "failed"; key: string | null; version: number | null;
  /** Screening and validation findings that need a reviewer (counts only), or the reason the skill was not imported. */
  findings: number; reason: string | null;
}
export interface BundleResult { total: number; drafted: number; rejected: number; duplicate: number; failed: number; items: BundleItem[] }

/**
 * Bulk import: a bundle .zip with one folder per skill. Each skill goes through the normal import path (validation,
 * security screening, duplicate detection) and becomes a DRAFT; one bad skill never stops the others. `license`
 * applies only to skills that carry none (e.g. the owner's confirmation that the organisation holds the rights).
 */
export async function importSkillBundle(p: { scope: Scope; filename: string; data: Buffer; allowSimilar?: boolean; license?: string | null }, actor: Actor): Promise<BundleResult> {
  const skills = await splitSkillBundle(p.data);
  const items: BundleItem[] = [];
  for (const s of skills) {
    try {
      const r = await importSkill({ scope: p.scope, filename: `${s.folder}.zip`, data: s.zip, allowSimilar: p.allowSimilar,
        source: { kind: "imported", origin: `${p.filename.slice(0, 80)}/${s.folder}`, license: p.license ?? undefined } }, actor);
      const blocking = [...(r.report.screening?.findings ?? []), ...r.report.schema.issues];
      const why = r.status === "rejected"
        ? [...(r.report.screening?.findings ?? []).filter((f) => f.severity === "block").map((f) => f.code), ...r.report.schema.issues.map((i) => `${i.field}: ${i.message}`)].join("; ").slice(0, 300) || "invalid"
        : r.status === "duplicate" ? (r.report.duplicates ?? []).map((d) => `${d.kind}:${d.key}`).slice(0, 3).join(", ") : null;
      items.push({ folder: s.folder, status: r.status, key: r.key, version: r.version, findings: blocking.length, reason: why });
    } catch (e) {
      items.push({ folder: s.folder, status: "failed", key: null, version: null, findings: 0, reason: e instanceof AppError ? e.message.slice(0, 200) : "Import failed" });
    }
  }
  const count = (st: BundleItem["status"]) => items.filter((i) => i.status === st).length;
  return { total: items.length, drafted: count("drafted"), rejected: count("rejected"), duplicate: count("duplicate"), failed: count("failed"), items };
}
