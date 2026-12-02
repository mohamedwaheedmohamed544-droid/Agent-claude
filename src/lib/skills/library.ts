/**
 * Nexus Skills Intelligence Platform: the Skills Library (docs/NSIP_ARCHITECTURE.md §4).
 *
 * - Domains form an owner-managed hierarchy (domain → category → subcategory).
 * - A skill's versions hold its full content and are immutable once they leave `draft`. The `skills` row is a
 *   projection of the active version (plus kill switch and lifecycle), which is what agents and discovery read.
 * - Scope: `null` = the global library (platform owner); a workspace id = that workspace's own skills.
 * - Every change is audited: platform audit (hash-chained, reason required) for the global library, the workspace
 *   audit log for workspace skills.
 *
 * Built-in skills are defined in code (catalog) and synced on deploy; they cannot be edited through the library.
 * This module does not decide who may call it: callers (admin-panel routes) authorise first.
 */
import type { PoolClient } from "pg";
import { query, queryOne, transaction, type Queryable } from "../db";
import { AppError, badRequest, conflict, forbidden, notFound } from "../errors";
import { audit } from "../audit";
import { platformAudit } from "../platform/audit";
import { canonicalJson, sha256 } from "../security/crypto";
import { getTool } from "../tools/registry";
import { checkDefinition } from "./store";
import { screenSkill, screenText, type ScreeningReport } from "./factory/screening";
import type { SkillDefinition } from "./schema";
import {
  MAX_RESOURCE_BYTES, RESOURCE_KINDS, RESOURCE_PATH_RE, SKILL_KEY_RE, DOMAIN_KEY_RE, SkillContentSchema,
  type DomainNode, type ResourceKind, type SkillContent, type SkillContentInput, type SkillMeta, type SkillSource, type SkillVersionDetail, type VersionStage,
} from "./library-schema";

export type Scope = string | null;
export interface Actor { label: string; userId?: string | null; reason?: string; ip?: string }

const MAX_DOMAIN_DEPTH = 4;
const ZERO = "00000000-0000-0000-0000-000000000000";

// ───────────────────────── audit ─────────────────────────

async function record(scope: Scope, actor: Actor, verb: string, target: { type: string; id: string }, metadata: Record<string, unknown>, c?: Queryable) {
  if (scope === null) {
    if (!actor.reason || actor.reason.trim().length < 3) throw badRequest("A reason is required for changes to the global skills library");
    await platformAudit({ actorUserId: actor.userId ?? null, actorLabel: actor.label, action: `platform.skills.${verb}`, targetType: target.type, targetId: target.id, reason: actor.reason, metadata, ip: actor.ip ?? null }, c);
  } else {
    await audit({ workspaceId: scope, userId: actor.userId ?? null, actorType: "user", actor: actor.label, action: `skill.${verb}`, targetType: target.type, targetId: target.id, metadata: { ...metadata, reason: actor.reason }, ip: actor.ip }, c);
  }
}

async function invalidate(scope: Scope) {
  const { invalidateRuntime } = await import("../agents/runtime");
  invalidateRuntime(scope ?? undefined);
}

// ───────────────────────── domains ─────────────────────────

type DomainRow = { id: string; parent_id: string | null; key: string; name: string; name_ar: string; description: string; sort: number; enabled: boolean; builtin: boolean };

async function domainRows(c?: Queryable): Promise<DomainRow[]> {
  return query<DomainRow>("SELECT id, parent_id, key, name, name_ar, description, sort, enabled, builtin FROM skill_domains ORDER BY sort, name", [], c);
}

/** The full tree with the number of skills placed directly in each node (global + the given workspace's). */
export async function listDomains(scope: Scope = null): Promise<DomainNode[]> {
  const rows = await domainRows();
  const counts = new Map((await query<{ domain_id: string; n: number }>(
    "SELECT domain_id, count(*)::int AS n FROM skills WHERE domain_id IS NOT NULL AND (workspace_id IS NULL OR workspace_id=$1) GROUP BY domain_id", [scope ?? ZERO],
  )).map((r) => [r.domain_id, r.n]));
  const byId = new Map(rows.map((r) => [r.id, r]));
  const nodes = new Map<string, DomainNode>(rows.map((r) => [r.id, {
    id: r.id, key: r.key, parentKey: r.parent_id ? byId.get(r.parent_id)?.key ?? null : null, name: r.name, nameAr: r.name_ar, description: r.description,
    sort: r.sort, enabled: r.enabled, builtin: r.builtin, skillCount: counts.get(r.id) ?? 0, children: [],
  }]));
  const roots: DomainNode[] = [];
  for (const r of rows) (r.parent_id ? nodes.get(r.parent_id)!.children : roots).push(nodes.get(r.id)!);
  return roots;
}

/** Keys of a domain and all of its descendants (for "filter by domain"). */
export async function domainSubtree(key: string, c?: Queryable): Promise<string[]> {
  const rows = await query<{ key: string }>(
    `WITH RECURSIVE t AS (SELECT id, key FROM skill_domains WHERE key=$1 UNION ALL SELECT d.id, d.key FROM skill_domains d JOIN t ON d.parent_id=t.id)
     SELECT key FROM t`, [key], c);
  if (!rows.length) throw notFound(`Domain "${key}" not found`);
  return rows.map((r) => r.key);
}

function depthOf(rows: DomainRow[], id: string | null): number {
  let d = 0;
  for (let cur = id; cur; cur = rows.find((r) => r.id === cur)?.parent_id ?? null) d++;
  return d;
}

export async function createDomain(input: { key: string; name: string; nameAr: string; description?: string; parentKey?: string | null; sort?: number }, actor: Actor) {
  if (!DOMAIN_KEY_RE.test(input.key)) throw badRequest("Domain key: lowercase letters, digits and _ (2–60 characters)");
  if (!input.name?.trim() || !input.nameAr?.trim()) throw badRequest("Name and Arabic name are required");
  return transaction(async (c) => {
    const rows = await domainRows(c);
    if (rows.some((r) => r.key === input.key)) throw conflict(`Domain "${input.key}" already exists`);
    const parent = input.parentKey ? rows.find((r) => r.key === input.parentKey) : null;
    if (input.parentKey && !parent) throw notFound(`Parent domain "${input.parentKey}" not found`);
    if (depthOf(rows, parent?.id ?? null) + 1 > MAX_DOMAIN_DEPTH) throw badRequest(`Domains can be nested at most ${MAX_DOMAIN_DEPTH} levels deep`);
    const r = await queryOne<{ id: string }>(
      "INSERT INTO skill_domains(parent_id, key, name, name_ar, description, sort) VALUES ($1,$2,$3,$4,$5,$6) RETURNING id",
      [parent?.id ?? null, input.key, input.name.trim().slice(0, 120), input.nameAr.trim().slice(0, 120), (input.description ?? "").slice(0, 1000), input.sort ?? 100], c);
    await record(null, actor, "domain_created", { type: "skill_domain", id: input.key }, { parent: input.parentKey ?? null }, c);
    return r!.id;
  });
}

export async function updateDomain(key: string, patch: { name?: string; nameAr?: string; description?: string; sort?: number; enabled?: boolean; parentKey?: string | null }, actor: Actor) {
  await transaction(async (c) => {
    await c.query("SELECT pg_advisory_xact_lock(hashtext('nexus:skill-domains'))");
    const rows = await domainRows(c);
    const row = rows.find((r) => r.key === key);
    if (!row) throw notFound(`Domain "${key}" not found`);
    let parentId = row.parent_id;
    if (patch.parentKey !== undefined) {
      const parent = patch.parentKey ? rows.find((r) => r.key === patch.parentKey) : null;
      if (patch.parentKey && !parent) throw notFound(`Parent domain "${patch.parentKey}" not found`);
      // No cycles: the new parent may not be the node itself or one of its descendants.
      for (let cur = parent?.id ?? null; cur; cur = rows.find((r) => r.id === cur)?.parent_id ?? null) {
        if (cur === row.id) throw badRequest("A domain cannot be moved under itself or one of its own subcategories");
      }
      parentId = parent?.id ?? null;
      const subtreeHeight = (id: string): number => 1 + Math.max(0, ...rows.filter((r) => r.parent_id === id).map((r) => subtreeHeight(r.id)));
      if (depthOf(rows, parentId) + subtreeHeight(row.id) > MAX_DOMAIN_DEPTH) throw badRequest(`Domains can be nested at most ${MAX_DOMAIN_DEPTH} levels deep`);
    }
    await query(
      `UPDATE skill_domains SET name=COALESCE($2,name), name_ar=COALESCE($3,name_ar), description=COALESCE($4,description), sort=COALESCE($5,sort),
              enabled=COALESCE($6,enabled), parent_id=$7, updated_at=now() WHERE id=$1`,
      [row.id, patch.name?.trim().slice(0, 120) || null, patch.nameAr?.trim().slice(0, 120) || null, patch.description?.slice(0, 1000) ?? null, patch.sort ?? null, patch.enabled ?? null, parentId], c);
    await record(null, actor, "domain_updated", { type: "skill_domain", id: key }, { patch }, c);
  });
}

/** Removes an empty, owner-created domain. Built-in domains can only be disabled. */
export async function deleteDomain(key: string, actor: Actor) {
  await transaction(async (c) => {
    const row = await queryOne<DomainRow>("SELECT id, parent_id, key, name, name_ar, description, sort, enabled, builtin FROM skill_domains WHERE key=$1", [key], c);
    if (!row) throw notFound(`Domain "${key}" not found`);
    if (row.builtin) throw conflict("Built-in domains cannot be deleted; disable them instead");
    const used = await queryOne<{ children: number; skills: number }>(
      "SELECT (SELECT count(*)::int FROM skill_domains WHERE parent_id=$1) AS children, (SELECT count(*)::int FROM skills WHERE domain_id=$1) AS skills", [row.id], c);
    if (used!.children || used!.skills) throw conflict(`Domain "${key}" still has ${used!.children} subcategories and ${used!.skills} skills`);
    await query("DELETE FROM skill_domains WHERE id=$1", [row.id], c);
    await record(null, actor, "domain_deleted", { type: "skill_domain", id: key }, {}, c);
  });
}

// ───────────────────────── validation & hashing ─────────────────────────

export interface ValidationReport { ok: boolean; issues: Array<{ field: string; message: string }> }

/** Structural + platform validation of a version: schema, known tools, domain, dependencies, executable contract. */
export async function validateVersion(scope: Scope, key: string, raw: { content: unknown; contract?: unknown }, c?: Queryable): Promise<{ content: SkillContent | null; contract: SkillDefinition | null; report: ValidationReport }> {
  const issues: ValidationReport["issues"] = [];
  const parsed = SkillContentSchema.safeParse(raw.content);
  if (!parsed.success) {
    return { content: null, contract: null, report: { ok: false, issues: parsed.error.issues.map((i) => ({ field: `content.${i.path.join(".")}`, message: i.message })) } };
  }
  const content = parsed.data;
  for (const t of content.requiredTools) {
    const tool = getTool(t);
    if (!tool || tool.internal) issues.push({ field: "content.requiredTools", message: `Unknown tool "${t}"` });
  }
  if (content.domainKey && !(await queryOne("SELECT 1 FROM skill_domains WHERE key=$1", [content.domainKey], c))) {
    issues.push({ field: "content.domainKey", message: `Unknown domain "${content.domainKey}"` });
  }
  for (const d of content.dependencies) {
    if (d.key === key) { issues.push({ field: "content.dependencies", message: "A skill cannot depend on itself" }); continue; }
    const dep = await queryOne<{ active_version: number | null }>(
      "SELECT active_version FROM skills WHERE key=$1 AND (workspace_id IS NULL OR workspace_id=$2) ORDER BY (workspace_id IS NULL) LIMIT 1", [d.key, scope ?? ZERO], c);
    if (!dep) issues.push({ field: "content.dependencies", message: `Unknown skill "${d.key}"` });
    else if (d.minVersion && (dep.active_version ?? 0) < d.minVersion) issues.push({ field: "content.dependencies", message: `"${d.key}" has no active version ≥ ${d.minVersion}` });
  }
  let contract: SkillDefinition | null = null;
  if (raw.contract) {
    const chk = checkDefinition(raw.contract);
    if (!chk.definition) chk.issues.forEach((i) => issues.push({ field: `contract.${i.field}`, message: i.message }));
    else {
      contract = chk.definition;
      for (const t of contract.requiredTools) if (!content.requiredTools.includes(t)) issues.push({ field: "contract.requiredTools", message: `Tool "${t}" must also be listed in content.requiredTools` });
    }
  }
  return { content, contract, report: { ok: issues.length === 0, issues } };
}

/** Integrity hash of a version: content + executable contract + every resource's hash. */
export function versionHash(content: SkillContent, contract: SkillDefinition | null, resources: Array<{ path: string; sha256: string }>): string {
  return sha256(canonicalJson({ content, contract, resources: [...resources].sort((a, b) => a.path.localeCompare(b.path)) }));
}

// ───────────────────────── reading (L1 / L2 / L3) ─────────────────────────

type MetaRow = SkillMeta & { domainId: string | null };

const META_SELECT = `
  SELECT s.id, s.key, s.workspace_id AS "workspaceId", s.name, s.name_ar AS "nameAr", s.summary, s.keywords, d.key AS "domainKey", s.domain_id AS "domainId",
         s.lifecycle, s.enabled, s.availability, s.executable, s.active_version AS "activeVersion",
         COALESCE((SELECT max(v.version) FROM skill_versions v WHERE v.workspace_id IS NOT DISTINCT FROM s.workspace_id AND v.skill_key=s.key), 0) AS "latestVersion",
         s.classification, s.required_clearance AS "requiredClearance", s.required_tools AS "requiredTools", s.depends_on AS "dependsOn", s.source,
         (s.workspace_id IS NULL AND s.source->>'kind' IS DISTINCT FROM 'authored' AND s.source->>'kind' IS DISTINCT FROM 'imported'
           AND s.source->>'kind' IS DISTINCT FROM 'generated' AND s.source->>'kind' IS DISTINCT FROM 'external') AS builtin,
         s.created_at AS "createdAt", s.updated_at AS "updatedAt"
    FROM skills s LEFT JOIN skill_domains d ON d.id = s.domain_id`;

async function withDomainPaths(rows: MetaRow[], c?: Queryable): Promise<SkillMeta[]> {
  if (!rows.length) return [];
  const all = await domainRows(c);
  const byId = new Map(all.map((r) => [r.id, r]));
  return rows.map(({ domainId, ...m }) => {
    const path: string[] = [];
    for (let cur = domainId; cur; cur = byId.get(cur)?.parent_id ?? null) path.unshift(byId.get(cur)!.key);
    return { ...m, domainPath: path };
  });
}

/** L1: metadata of one skill visible in the scope (workspace skills shadow global ones with the same key). */
export async function getSkillMeta(scope: Scope, key: string, c?: Queryable): Promise<SkillMeta> {
  const row = await queryOne<MetaRow>(
    `${META_SELECT} WHERE s.key=$1 AND (s.workspace_id IS NULL OR s.workspace_id=$2) ORDER BY (s.workspace_id IS NULL) LIMIT 1`, [key, scope ?? ZERO], c);
  if (!row) throw notFound(`Skill "${key}" not found`);
  return (await withDomainPaths([row], c))[0];
}

export interface LibraryQuery {
  /** null = global library; a workspace id = that workspace's skills plus the global ones; "all" = everything (owner overview). */
  scope: Scope | "all";
  q?: string; domainKey?: string; lifecycle?: string; enabled?: boolean; executable?: boolean;
  sort?: "name" | "updated" | "created" | "key"; order?: "asc" | "desc"; page?: number; pageSize?: number;
}

/** Search, filter, sort and paginate the library (admin listings; agents use discovery instead). */
export async function listLibrary(o: LibraryQuery): Promise<{ items: SkillMeta[]; total: number; page: number; pageSize: number }> {
  const where: string[] = [];
  const args: unknown[] = [];
  const arg = (v: unknown) => { args.push(v); return `$${args.length}`; };
  if (o.scope === null) where.push("s.workspace_id IS NULL");
  else if (o.scope !== "all") where.push(`(s.workspace_id IS NULL OR s.workspace_id=${arg(o.scope)})`);
  if (o.q?.trim()) {
    const q = o.q.trim().slice(0, 200);
    where.push(`(s.tsv @@ websearch_to_tsquery('simple', ${arg(q)}) OR s.key ILIKE ${arg(`%${q.replace(/[\\%_]/g, "\\$&")}%`)} OR s.name ILIKE $${args.length} OR s.name_ar ILIKE $${args.length})`);
  }
  if (o.domainKey) where.push(`d.key = ANY(${arg(await domainSubtree(o.domainKey))})`);
  if (o.lifecycle) where.push(`s.lifecycle = ${arg(o.lifecycle)}`);
  if (o.enabled !== undefined) where.push(`s.enabled = ${arg(o.enabled)}`);
  if (o.executable !== undefined) where.push(`s.executable = ${arg(o.executable)}`);
  const w = where.length ? `WHERE ${where.join(" AND ")}` : "";
  const sortCol = { name: "s.name", updated: "s.updated_at", created: "s.created_at", key: "s.key" }[o.sort ?? "name"];
  const dir = o.order === "desc" ? "DESC" : "ASC";
  const pageSize = Math.min(100, Math.max(1, o.pageSize ?? 25));
  const page = Math.max(1, o.page ?? 1);
  const total = (await queryOne<{ n: number }>(`SELECT count(*)::int AS n FROM skills s LEFT JOIN skill_domains d ON d.id=s.domain_id ${w}`, args))!.n;
  const rows = await query<MetaRow>(`${META_SELECT} ${w} ORDER BY ${sortCol} ${dir}, s.key, s.workspace_id NULLS FIRST LIMIT ${pageSize} OFFSET ${(page - 1) * pageSize}`, args);
  return { items: await withDomainPaths(rows), total, page, pageSize };
}

type VersionRow = { id: string; version: number; stage: VersionStage; content: SkillContent | null; definition: SkillDefinition | null; content_hash: string | null; change_note: string | null; created_at: string; published_at: string | null };

async function versionRow(meta: SkillMeta, version: number, c?: Queryable): Promise<VersionRow | null> {
  return queryOne<VersionRow>(
    `SELECT id, version, stage, content, definition, content_hash, change_note, created_at, published_at FROM skill_versions
      WHERE workspace_id IS NOT DISTINCT FROM $1 AND skill_key=$2 AND version=$3`, [meta.workspaceId, meta.key, version], c);
}

async function resourceList(versionId: string, c?: Queryable) {
  return query<{ path: string; kind: ResourceKind; mediaType: string; sizeBytes: number; sha256: string }>(
    `SELECT path, kind, media_type AS "mediaType", size_bytes AS "sizeBytes", sha256 FROM skill_resources WHERE version_id=$1 ORDER BY path`, [versionId], c);
}

/** L2: a version's complete definition (default: the active version, else the latest). */
export async function getSkillVersion(scope: Scope, key: string, version?: number, c?: Queryable): Promise<SkillVersionDetail> {
  const meta = await getSkillMeta(scope, key, c);
  const v = version ?? meta.activeVersion ?? (meta.latestVersion || null);
  // Legacy workspace skills that were never versioned: the skill row itself is the (implicit) version 0.
  if (v === null || v === 0) {
    if (version) throw notFound(`Skill "${key}" has no version ${version}`);
    const content = await legacyContent(meta, c);
    return { id: meta.id, key, version: 0, stage: meta.lifecycle === "active" ? "active" : "draft", content, contract: null, contentHash: versionHash(content, null, []),
      changeNote: null, createdAt: meta.createdAt, publishedAt: null, resources: [] };
  }
  // Token intelligence: released versions never change, so their definition is cached (keyed by id AND content hash,
  // so a built-in updated by a release is never served stale). Drafts are always read fresh.
  const head = await queryOne<{ id: string; stage: VersionStage; content_hash: string | null }>(
    "SELECT id, stage, content_hash FROM skill_versions WHERE workspace_id IS NOT DISTINCT FROM $1 AND skill_key=$2 AND version=$3", [meta.workspaceId, meta.key, v], c);
  if (!head) throw notFound(`Skill "${key}" has no version ${v}`);
  const cacheKey = head.content_hash ? `${head.id}:${head.content_hash}` : null;
  const hit = cacheKey && head.stage !== "draft" ? definitionCache.get(cacheKey) : undefined;
  if (hit) { cacheStats.hits++; return { ...hit, stage: head.stage }; }
  cacheStats.misses++;
  const row = await versionRow(meta, v, c);
  if (!row) throw notFound(`Skill "${key}" has no version ${v}`);
  const content = row.content ?? await legacyContent(meta, c);
  const resources = await resourceList(row.id, c);
  const detail: SkillVersionDetail = {
    id: row.id, key, version: row.version, stage: row.stage, content, contract: row.definition, contentHash: row.content_hash ?? versionHash(content, row.definition, resources),
    changeNote: row.change_note, createdAt: row.created_at, publishedAt: row.published_at, resources,
  };
  if (cacheKey && row.stage !== "draft" && row.content) {
    if (definitionCache.size >= 300) definitionCache.delete(definitionCache.keys().next().value!);
    definitionCache.set(cacheKey, detail);
  }
  return detail;
}

const definitionCache = new Map<string, SkillVersionDetail>();
export const cacheStats = { hits: 0, misses: 0 };
export function clearDefinitionCache() { definitionCache.clear(); cacheStats.hits = 0; cacheStats.misses = 0; }

async function legacyContent(meta: SkillMeta, c?: Queryable): Promise<SkillContent> {
  const r = (await queryOne<{ description: string; instructions: string }>(
    "SELECT description, instructions FROM skills WHERE id=$1", [meta.id], c))!;
  return contentFromRow({ ...meta, description: r.description, instructions: r.instructions, domainKey: meta.domainKey, keywords: meta.keywords });
}

/** L3: one supporting resource, integrity-checked. */
export async function getResource(scope: Scope, key: string, version: number, path: string): Promise<{ path: string; kind: ResourceKind; mediaType: string; text: string | null; bytes: Buffer | null; sha256: string }> {
  const meta = await getSkillMeta(scope, key);
  const row = await versionRow(meta, version);
  if (!row) throw notFound("Skill version not found");
  const r = await queryOne<{ path: string; kind: ResourceKind; media_type: string; text_content: string | null; content: Buffer | null; sha256: string }>(
    "SELECT path, kind, media_type, text_content, content, sha256 FROM skill_resources WHERE version_id=$1 AND path=$2", [row.id, path]);
  if (!r) throw notFound(`Resource "${path}" not found`);
  const actual = sha256(r.text_content !== null ? Buffer.from(r.text_content, "utf8") : r.content!);
  if (actual !== r.sha256) throw new AppError(500, "skill_integrity_error", `Resource "${path}" of "${key}" v${version} failed its integrity check`);
  return { path: r.path, kind: r.kind, mediaType: r.media_type, text: r.text_content, bytes: r.content, sha256: r.sha256 };
}

export async function listVersionHistory(scope: Scope, key: string) {
  const meta = await getSkillMeta(scope, key);
  return query<{ version: number; stage: VersionStage; contentHash: string | null; changeNote: string | null; executable: boolean; createdAt: string; publishedAt: string | null; resources: number }>(
    `SELECT v.version, v.stage, v.content_hash AS "contentHash", v.change_note AS "changeNote", (v.definition IS NOT NULL) AS executable,
            v.created_at AS "createdAt", v.published_at AS "publishedAt", (SELECT count(*)::int FROM skill_resources r WHERE r.version_id=v.id) AS resources
       FROM skill_versions v WHERE v.workspace_id IS NOT DISTINCT FROM $1 AND v.skill_key=$2 ORDER BY v.version DESC`, [meta.workspaceId, key]);
}

/** Field-level differences between two versions (content, contract and resources). */
export async function compareVersions(scope: Scope, key: string, a: number, b: number) {
  const [va, vb] = [await getSkillVersion(scope, key, a), await getSkillVersion(scope, key, b)];
  const changes: Array<{ field: string; before: unknown; after: unknown }> = [];
  const fields = new Set([...Object.keys(va.content), ...Object.keys(vb.content)]);
  for (const f of [...fields].sort()) {
    const x = (va.content as Record<string, unknown>)[f], y = (vb.content as Record<string, unknown>)[f];
    if (canonicalJson(x) !== canonicalJson(y)) changes.push({ field: `content.${f}`, before: x ?? null, after: y ?? null });
  }
  if (canonicalJson(va.contract) !== canonicalJson(vb.contract)) changes.push({ field: "contract", before: va.contract, after: vb.contract });
  const ra = new Map(va.resources.map((r) => [r.path, r.sha256])), rb = new Map(vb.resources.map((r) => [r.path, r.sha256]));
  for (const p of new Set([...ra.keys(), ...rb.keys()])) if (ra.get(p) !== rb.get(p)) changes.push({ field: `resources.${p}`, before: ra.get(p) ?? null, after: rb.get(p) ?? null });
  return { key, from: a, to: b, changes };
}

// ───────────────────────── writing ─────────────────────────

async function lockSkill(c: PoolClient, scope: Scope, key: string) {
  await c.query("SELECT pg_advisory_xact_lock(hashtext($1))", [`skill:${scope ?? "global"}:${key}`]);
}

function assertValid(report: ValidationReport) {
  if (!report.ok) throw new AppError(400, "invalid_skill", report.issues.map((i) => `${i.field}: ${i.message}`).join("; "), report.issues);
}

/** Creates a skill as a draft (version 1). Agents cannot see it until a version is activated. */
export async function createSkill(p: { scope: Scope; key: string; content: SkillContentInput; contract?: unknown; source?: SkillSource; changeNote?: string; screening?: ScreeningReport }, actor: Actor): Promise<SkillVersionDetail> {
  if (!SKILL_KEY_RE.test(p.key)) throw badRequest("Skill key: lowercase letters, digits and _ (2–60 characters, starting with a letter)");
  const source: SkillSource = p.source ?? { kind: "authored", author: actor.label };
  if (source.kind === "builtin") throw forbidden("Built-in skills are defined by the platform release");
  return transaction(async (c) => {
    await lockSkill(c, p.scope, p.key);
    const clash = await queryOne<{ workspace_id: string | null }>(
      p.scope === null ? "SELECT workspace_id FROM skills WHERE key=$1 LIMIT 1" : "SELECT workspace_id FROM skills WHERE key=$1 AND (workspace_id IS NULL OR workspace_id=$2) LIMIT 1",
      p.scope === null ? [p.key] : [p.key, p.scope], c);
    if (clash) throw conflict(clash.workspace_id === null ? `A global skill "${p.key}" already exists` : `The key "${p.key}" is already used by a workspace skill`);
    const v = await validateVersion(p.scope, p.key, { content: p.content, contract: p.contract }, c);
    assertValid(v.report);
    const content = v.content!;
    const domainId = content.domainKey ? (await queryOne<{ id: string }>("SELECT id FROM skill_domains WHERE key=$1", [content.domainKey], c))!.id : null;
    await query(
      `INSERT INTO skills(workspace_id, key, name, name_ar, description, category, instructions, required_tools, depends_on, created_by,
                          domain_id, summary, keywords, i18n, lifecycle, classification, source, availability)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,'draft',$15,$16,$17)`,
      [p.scope, p.key, content.name, content.nameAr, content.description || content.summary, (content.domainKey ?? "general").slice(0, 40), content.instructions,
        content.requiredTools, content.dependencies.filter((d) => d.required).map((d) => d.key), actor.userId ?? null,
        domainId, content.summary, content.keywords, content.i18n, content.classification, source, p.scope === null ? "restricted" : "all"], c);
    await query(
      `INSERT INTO skill_versions(workspace_id, skill_key, version, status, stage, definition, content, content_hash, change_note, validation, created_by)
       VALUES ($1,$2,1,'draft','draft',$3,$4,$5,$6,$7,$8)`,
      [p.scope, p.key, v.contract, content, versionHash(content, v.contract, []), p.changeNote ?? "Created", { ...v.report, screening: strictest(p.screening, screenSkill({ content: v.content!, procedure: v.contract?.procedure ?? null })) }, actor.userId ?? null], c);
    await record(p.scope, actor, "created", { type: "skill", id: p.key }, { version: 1, source: source.kind }, c);
    return getSkillVersion(p.scope, p.key, 1, c);
  });
}

/**
 * Saves new content for a skill. Edits the latest version in place while it is still a draft; otherwise opens a new
 * draft version. Released versions are never modified. Agents keep using the active version until another is activated.
 */
export async function saveVersion(p: { scope: Scope; key: string; content: SkillContentInput; contract?: unknown; changeNote?: string; screening?: ScreeningReport }, actor: Actor): Promise<SkillVersionDetail> {
  return transaction(async (c) => {
    await lockSkill(c, p.scope, p.key);
    const meta = await getSkillMeta(p.scope, p.key, c);
    if (meta.workspaceId !== p.scope) throw forbidden("This skill belongs to another scope");
    if (meta.builtin) throw forbidden("Built-in skills are defined by the platform release and cannot be edited here");
    const v = await validateVersion(p.scope, p.key, { content: p.content, contract: p.contract }, c);
    assertValid(v.report);
    const latest = await versionRow(meta, meta.latestVersion, c);
    let version: number;
    if (latest?.stage === "draft") {
      version = latest.version;
      const resources = await resourceList(latest.id, c);
      await query("UPDATE skill_versions SET content=$2, definition=$3, content_hash=$4, change_note=COALESCE($5,change_note), validation=$6, created_by=$7, created_at=now() WHERE id=$1",
        [latest.id, v.content, v.contract, versionHash(v.content!, v.contract, resources), p.changeNote ?? null, { ...v.report, screening: strictest(p.screening, screenSkill({ content: v.content!, procedure: v.contract?.procedure ?? null })) }, actor.userId ?? null], c);
    } else {
      version = meta.latestVersion + 1;
      await query(
        `INSERT INTO skill_versions(workspace_id, skill_key, version, status, stage, definition, content, content_hash, change_note, validation, created_by)
         VALUES ($1,$2,$3,'draft','draft',$4,$5,$6,$7,$8,$9)`,
        [p.scope, p.key, version, v.contract, v.content, versionHash(v.content!, v.contract, []), p.changeNote ?? null, { ...v.report, screening: strictest(p.screening, screenSkill({ content: v.content!, procedure: v.contract?.procedure ?? null })) }, actor.userId ?? null], c);
    }
    await record(p.scope, actor, "version_saved", { type: "skill", id: p.key }, { version }, c);
    return getSkillVersion(p.scope, p.key, version, c);
  });
}

/** Adds or replaces a supporting resource on a draft version. */
export async function putResource(p: { scope: Scope; key: string; version: number; path: string; kind: ResourceKind; mediaType: string; text?: string; base64?: string }, actor: Actor) {
  if (!RESOURCE_PATH_RE.test(p.path)) throw badRequest("Resource path: relative, letters/digits/._-/ only, no '..'");
  if (!RESOURCE_KINDS.includes(p.kind)) throw badRequest("Unknown resource kind");
  if ((p.text === undefined) === (p.base64 === undefined)) throw badRequest("Provide either text or base64 content");
  const bytes = p.text !== undefined ? Buffer.from(p.text, "utf8") : Buffer.from(p.base64!, "base64");
  if (bytes.length > MAX_RESOURCE_BYTES) throw new AppError(413, "resource_too_large", `Resources are limited to ${MAX_RESOURCE_BYTES / 1024 / 1024} MB`);
  if (!/^[a-z]+\/[a-z0-9.+-]+$/i.test(p.mediaType)) throw badRequest("Invalid media type");
  return transaction(async (c) => {
    await lockSkill(c, p.scope, p.key);
    const meta = await getSkillMeta(p.scope, p.key, c);
    if (meta.workspaceId !== p.scope) throw forbidden("This skill belongs to another scope");
    const row = await versionRow(meta, p.version, c);
    if (!row) throw notFound("Skill version not found");
    if (row.stage !== "draft") throw conflict(`Version ${p.version} is ${row.stage}; resources can only change on a draft`);
    const hash = sha256(bytes);
    await query(
      `INSERT INTO skill_resources(workspace_id, version_id, path, kind, media_type, text_content, content, sha256, size_bytes) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9)
       ON CONFLICT (version_id, path) DO UPDATE SET kind=EXCLUDED.kind, media_type=EXCLUDED.media_type, text_content=EXCLUDED.text_content,
         content=EXCLUDED.content, sha256=EXCLUDED.sha256, size_bytes=EXCLUDED.size_bytes, created_at=now()`,
      [p.scope, row.id, p.path, p.kind, p.mediaType, p.text ?? null, p.text !== undefined ? null : bytes, hash, bytes.length], c);
    await query("UPDATE skill_versions SET content_hash=$2 WHERE id=$1", [row.id, versionHash(row.content!, row.definition, await resourceList(row.id, c))], c);
    const prev = (await queryOne<{ s: ScreeningReport | null }>("SELECT validation->'screening' AS s FROM skill_versions WHERE id=$1", [row.id], c))?.s;
    const found = p.text !== undefined ? screenText(p.text, `resources.${p.path}`) : [];
    if (found.length) {
      const merged = strictest(prev, { verdict: found.some((f) => f.severity === "block") ? "reject" : "review", findings: found, screenedAt: new Date().toISOString() });
      await query("UPDATE skill_versions SET validation = validation || jsonb_build_object('screening', $2::jsonb) WHERE id=$1", [row.id, JSON.stringify(merged)], c);
    }
    await record(p.scope, actor, "resource_saved", { type: "skill", id: p.key }, { version: p.version, path: p.path, sha256: hash, bytes: bytes.length }, c);
    return { path: p.path, sha256: hash, sizeBytes: bytes.length };
  });
}

export async function removeResource(p: { scope: Scope; key: string; version: number; path: string }, actor: Actor) {
  await transaction(async (c) => {
    await lockSkill(c, p.scope, p.key);
    const meta = await getSkillMeta(p.scope, p.key, c);
    if (meta.workspaceId !== p.scope) throw forbidden("This skill belongs to another scope");
    const row = await versionRow(meta, p.version, c);
    if (!row) throw notFound("Skill version not found");
    if (row.stage !== "draft") throw conflict(`Version ${p.version} is ${row.stage}; resources can only change on a draft`);
    const del = await queryOne("DELETE FROM skill_resources WHERE version_id=$1 AND path=$2 RETURNING id", [row.id, p.path], c);
    if (!del) throw notFound(`Resource "${p.path}" not found`);
    await query("UPDATE skill_versions SET content_hash=$2 WHERE id=$1", [row.id, versionHash(row.content!, row.definition, await resourceList(row.id, c))], c);
    await record(p.scope, actor, "resource_removed", { type: "skill", id: p.key }, { version: p.version, path: p.path }, c);
  });
}

const CLEARANCE_RANK = { internal: 1, confidential: 2, restricted: 3 } as const;
/** The data clearance an agent needs to use a version: the stricter of the content's and the executable contract's. */
export function requiredClearance(content: SkillContent, contract: SkillDefinition | null): "internal" | "confidential" | "restricted" {
  const a = content.requiredClearance, b = contract?.requiredClearance ?? "internal";
  return CLEARANCE_RANK[a] >= CLEARANCE_RANK[b] ? a : b;
}

/** The stricter of two screening reports (findings merged); `null` counts as nothing found. */
export function strictest(a: ScreeningReport | null | undefined, b: ScreeningReport | null | undefined): ScreeningReport {
  const rank = { pass: 0, review: 1, reject: 2 } as const;
  const findings = [...(a?.findings ?? []), ...(b?.findings ?? [])].filter((f, i, all) => all.findIndex((x) => x.code === f.code && x.location === f.location && x.message === f.message) === i);
  const verdict = [a?.verdict ?? "pass", b?.verdict ?? "pass"].sort((x, y) => rank[y] - rank[x])[0];
  return { verdict, findings, screenedAt: new Date().toISOString() };
}

/** Owner control (S-1): 'all' = usable by every workspace's equipped agents; 'restricted' = only via assignment or rules. */
export async function setSkillAvailability(p: { scope: Scope; key: string; availability: "all" | "restricted" }, actor: Actor) {
  await transaction(async (c) => {
    const m = await getSkillMeta(p.scope, p.key, c);
    if (m.workspaceId !== p.scope) throw forbidden("This skill belongs to another scope");
    await query("UPDATE skills SET availability=$3, updated_at=now() WHERE workspace_id IS NOT DISTINCT FROM $1 AND key=$2", [m.workspaceId, m.key, p.availability], c);
    await record(p.scope, actor, p.availability === "all" ? "made_available" : "restricted", { type: "skill", id: p.key }, {}, c);
  });
  await invalidate(p.scope);
}

/** Copies a version's content into the `skills` row that agents and discovery read. */
async function project(c: Queryable, meta: SkillMeta, version: number, content: SkillContent, contract: SkillDefinition | null) {
  const domainId = content.domainKey ? (await queryOne<{ id: string }>("SELECT id FROM skill_domains WHERE key=$1", [content.domainKey], c))?.id ?? null : null;
  await query(
    `UPDATE skills SET name=$3, name_ar=$4, description=$5, summary=$6, keywords=$7, i18n=$8, domain_id=$9, instructions=$10, required_tools=$11,
            depends_on=$12, classification=$13, executable=$14, published_version=CASE WHEN $14 THEN $15::int ELSE published_version END,
            active_version=$15, required_clearance=$16, required_capabilities=$17, lifecycle='active', updated_at=now()
      WHERE workspace_id IS NOT DISTINCT FROM $1 AND key=$2`,
    [meta.workspaceId, meta.key, content.name, content.nameAr, content.description || content.summary, content.summary, content.keywords, content.i18n, domainId,
      content.instructions, content.requiredTools, content.dependencies.filter((d) => d.required).map((d) => d.key), content.classification, contract !== null, version,
      requiredClearance(content, contract), content.requiredCapabilities], c);
}

/**
 * Makes a version the one agents use (supersedes the current one). Used by the governance workflow once a version has
 * passed validation, tests and review, and for rollback to an earlier version. Integrity is verified first.
 */
export async function activateVersion(p: { scope: Scope; key: string; version: number; acknowledgeFindings?: boolean }, actor: Actor): Promise<SkillMeta> {
  const meta = await transaction(async (c) => {
    await lockSkill(c, p.scope, p.key);
    const m = await getSkillMeta(p.scope, p.key, c);
    if (m.workspaceId !== p.scope) throw forbidden("This skill belongs to another scope");
    if (m.builtin) throw forbidden("Built-in skills are activated by the platform release");
    const row = await versionRow(m, p.version, c);
    if (!row?.content) throw notFound("Skill version not found");
    if (row.stage === "rejected") throw conflict(`Version ${p.version} was rejected`);
    // Imported/generated content: screening findings block activation (reject) or must be acknowledged (review).
    const screening = (await queryOne<{ s: ScreeningReport | null }>("SELECT validation->'screening' AS s FROM skill_versions WHERE id=$1", [row.id], c))?.s;
    if (screening?.verdict === "reject") throw conflict(`Version ${p.version} failed security screening and cannot be activated`);
    if (screening?.verdict === "review" && !p.acknowledgeFindings) {
      throw new AppError(409, "screening_review_required", `Version ${p.version} has ${screening.findings.length} screening finding(s) to review: ${screening.findings.map((f) => f.message).join("; ").slice(0, 400)}`);
    }
    if (m.activeVersion === p.version && m.lifecycle === "active") return m;
    const resources = await resourceList(row.id, c);
    if (row.content_hash && row.content_hash !== versionHash(row.content, row.definition, resources)) {
      throw new AppError(500, "skill_integrity_error", `Version ${p.version} of "${p.key}" failed its integrity check`);
    }
    await query(`UPDATE skill_versions SET stage='superseded', status='superseded' WHERE workspace_id IS NOT DISTINCT FROM $1 AND skill_key=$2 AND stage='active'`, [m.workspaceId, m.key], c);
    await query(`UPDATE skill_versions SET stage='active', status='published', published_at=COALESCE(published_at, now()) WHERE id=$1`, [row.id], c);
    await project(c, m, p.version, row.content, row.definition);
    const rollback = m.activeVersion !== null && p.version < m.activeVersion;
    await record(p.scope, actor, rollback ? "rolled_back" : "activated", { type: "skill", id: p.key }, { version: p.version, previous: m.activeVersion }, c);
    return m;
  });
  await invalidate(p.scope);
  return getSkillMeta(p.scope, meta.key);
}

/** Kill switch: a disabled skill is invisible to agents and discovery; its history is kept. */
export async function setSkillEnabled(p: { scope: Scope; key: string; enabled: boolean }, actor: Actor) {
  await transaction(async (c) => {
    const m = await getSkillMeta(p.scope, p.key, c);
    if (m.workspaceId !== p.scope) throw forbidden("This skill belongs to another scope");
    await query("UPDATE skills SET enabled=$3, updated_at=now() WHERE workspace_id IS NOT DISTINCT FROM $1 AND key=$2", [m.workspaceId, m.key, p.enabled], c);
    await record(p.scope, actor, p.enabled ? "enabled" : "disabled", { type: "skill", id: p.key }, {}, c);
  });
  await invalidate(p.scope);
}

// ───────────────────────── built-ins & legacy compatibility ─────────────────────────

/** Library content for a skill row that predates the library (built-in catalog or legacy workspace edits). */
export function contentFromRow(r: { name: string; nameAr: string; description: string; instructions: string; requiredTools: string[]; dependsOn: string[]; domainKey: string | null; keywords?: string[] }): SkillContent {
  return SkillContentSchema.parse({
    name: r.name, nameAr: r.nameAr, summary: (r.description || r.name).padEnd(10, ".").slice(0, 300), description: r.description,
    keywords: r.keywords ?? [], domainKey: r.domainKey, instructions: r.instructions.padEnd(10, "."), requiredTools: r.requiredTools,
    dependencies: r.dependsOn.map((key) => ({ key, required: true })),
  });
}

/**
 * Brings the built-in skills (code catalog) into the library: places them in their domain, adds discovery keywords,
 * and keeps their single platform version (v1, active) in step with the release. Idempotent; writes only what changed.
 * Built-ins are versioned by the platform release (git), so v1 is updated in place on deploy.
 */
export async function syncBuiltinLibrary(): Promise<void> {
  const { BUILTIN_SKILLS } = await import("../agents/catalog");
  const { BUILTIN_EXECUTABLE } = await import("./builtin");
  const { BUILTIN_PLACEMENT } = await import("./taxonomy");
  const domains = new Map((await query<{ id: string; key: string }>("SELECT id, key FROM skill_domains")).map((d) => [d.key, d.id]));
  const rows = new Map((await query<{ key: string; content_hash: string | null; v1: boolean; summary: string; domain_id: string | null }>(
    `SELECT s.key, v.content_hash, (v.id IS NOT NULL) AS v1, s.summary, s.domain_id FROM skills s
       LEFT JOIN skill_versions v ON v.workspace_id IS NULL AND v.skill_key=s.key AND v.version=1 WHERE s.workspace_id IS NULL`)).map((r) => [r.key, r]));
  const entries = [
    ...BUILTIN_SKILLS.map((s) => ({ key: s.key, name: s.name, nameAr: s.nameAr, description: s.description, instructions: s.instructions, requiredTools: s.requiredTools, dependsOn: s.dependsOn, contract: null as SkillDefinition | null })),
    ...BUILTIN_EXECUTABLE.map((b) => ({ key: b.key, name: b.name, nameAr: b.nameAr, description: b.description, instructions: `Use the executable skill "${b.key}" via use_skill. ${b.definition.procedure}`, requiredTools: b.definition.requiredTools, dependsOn: [] as string[], contract: b.definition })),
  ];
  for (const e of entries) {
    const row = rows.get(e.key);
    if (!row) continue; // catalog sync inserts the row first
    const place = BUILTIN_PLACEMENT[e.key];
    const content = contentFromRow({ ...e, domainKey: place?.domain && domains.has(place.domain) ? place.domain : null, keywords: place?.keywords ?? [] });
    const hash = versionHash(content, e.contract, []);
    if (row.v1 && row.content_hash === hash) continue;
    await transaction(async (c) => {
      if (row.v1) {
        await query(`UPDATE skill_versions SET content=$2, content_hash=$3, stage='active', status='published', published_at=COALESCE(published_at, now()), definition=COALESCE($4, definition)
                      WHERE workspace_id IS NULL AND skill_key=$1 AND version=1`, [e.key, content, hash, e.contract], c);
      } else {
        await query(`INSERT INTO skill_versions(workspace_id, skill_key, version, status, stage, definition, content, content_hash, published_at, change_note)
                     VALUES (NULL,$1,1,'published','active',$2,$3,$4,now(),'Platform release')`, [e.key, e.contract, content, hash], c);
      }
      await query(`UPDATE skills SET summary=$2, keywords=$3, domain_id=$4, active_version=1, source='{"kind":"builtin"}'::jsonb, required_clearance=$5, updated_at=now()
                    WHERE workspace_id IS NULL AND key=$1`, [e.key, content.summary, content.keywords, content.domainKey ? domains.get(content.domainKey) : null, requiredClearance(content, e.contract)], c);
    });
  }
}

/**
 * Legacy path (workspace skills edited through the existing agent-management API, retired from customers in a later
 * phase): keeps the active library version in step with the edited row so version history and discovery stay correct.
 */
export async function syncLegacyWorkspaceSkill(workspaceId: string, key: string, c?: Queryable): Promise<void> {
  const r = await queryOne<{ name: string; nameAr: string; description: string; instructions: string; requiredTools: string[]; dependsOn: string[]; domainKey: string | null; keywords: string[]; active_version: number | null }>(
    `SELECT s.name, s.name_ar AS "nameAr", s.description, s.instructions, s.required_tools AS "requiredTools", s.depends_on AS "dependsOn", d.key AS "domainKey",
            s.keywords, s.active_version
       FROM skills s LEFT JOIN skill_domains d ON d.id=s.domain_id WHERE s.workspace_id=$1 AND s.key=$2`, [workspaceId, key], c);
  if (!r) return;
  const content = contentFromRow(r);
  await query("UPDATE skills SET summary=$3, updated_at=now() WHERE workspace_id=$1 AND key=$2", [workspaceId, key, content.summary], c);
  if (!r.active_version) return; // unversioned: the library reads the row directly (implicit version 0)
  const v = await queryOne<{ id: string; definition: SkillDefinition | null }>("SELECT id, definition FROM skill_versions WHERE workspace_id=$1 AND skill_key=$2 AND version=$3", [workspaceId, key, r.active_version], c);
  if (v) await query("UPDATE skill_versions SET content=$2, content_hash=$3 WHERE id=$1", [v.id, content, versionHash(content, v.definition, await resourceList(v.id, c))], c);
}
