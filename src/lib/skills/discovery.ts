/**
 * Nexus Skills Intelligence Platform: Skill Discovery Engine (docs/NSIP_ARCHITECTURE.md §5).
 *
 * Given what an agent is about to do, finds the few library skills worth offering it, without loading the library
 * into the agent's context and without a model call:
 *
 *   1. Candidates: active, enabled skills visible to the workspace (workspace skills shadow global ones), found by
 *      full-text search over L1 metadata (names, keywords, summary; English and Arabic) and, when embeddings are
 *      configured, by vector similarity (one query embedding per call).
 *   2. Permission filter: the agent must already hold every tool the skill needs and sufficient data clearance;
 *      skills in a disabled domain are not offered. Skills never grant anything.
 *   3. Confidence: a calibrated 0–1 score from lexical and semantic evidence. ≥ autoSelect → offered in the agent's
 *      skill index; ≥ suggest → returned to an explicit find_skills search; below → never shown (logged as a gap).
 *   4. Progressive loading: the index carries L1 only (~30 tokens per skill). Agents load L2 (full definition) and
 *      L3 (resources) on demand with load_skill.
 *
 * NEXUS_SKILL_DISCOVERY=off disables discovery platform-wide (agents then use only their assigned skills).
 */
import { query, queryOne, toVector } from "../db";
import { embed, isEmbeddingConfigured } from "../ai/llm";
import { estimateTokens } from "../ai/models";
import { DEFAULT_CLEARANCE, permits } from "../security/classification";
import { redactSecrets, sha256 } from "../security/crypto";

export const DISCOVERY = {
  /** Confidence at which a skill is offered automatically in the agent's skill index. */
  autoSelect: 0.55,
  /** Minimum confidence for an explicit find_skills search result. */
  suggest: 0.35,
  /** Maximum skills in an agent's index per step. */
  maxIndex: 6,
  /** Candidates fetched per retrieval method before filtering. */
  maxCandidates: 40,
};

export function discoveryEnabled(): boolean {
  return (process.env.NEXUS_SKILL_DISCOVERY ?? "on").toLowerCase() !== "off";
}

/** The platform switch AND the admin-panel setting (both must allow discovery). */
export async function discoveryActive(): Promise<boolean> {
  if (!discoveryEnabled()) return false;
  const { getSkillSettings } = await import("./settings");
  return (await getSkillSettings()).discoveryEnabled;
}

// ───────────────────────── access rules (owner governance) ─────────────────────────

type Rule = { skill_key: string; target_kind: "workspace" | "agent" | "department"; target_key: string | null; effect: "allow" | "deny" | "require" };

/** The owner's rules that apply in a workspace (rules for every workspace plus that workspace's own). */
export async function rulesFor(workspaceId: string): Promise<Rule[]> {
  return query<Rule>("SELECT skill_key, target_kind, target_key, effect FROM skill_access_rules WHERE workspace_id IS NULL OR workspace_id=$1", [workspaceId]);
}

function ruleMatches(r: Rule, agent: DiscoveringAgent): boolean {
  return r.target_kind === "workspace" || (r.target_kind === "agent" && r.target_key === agent.slug) || (r.target_kind === "department" && r.target_key === (agent.departmentKey ?? null));
}

export type AuthorizationSource = "assigned" | "require_rule" | "allow_rule" | "workspace_skill" | "available_to_all";

/**
 * AUTHORIZATION (separate from discovery and from the equipment check): may this agent use this skill at all?
 *   deny rule → never · assigned → yes · require/allow rule → yes · allow rules exist but none matches → no ·
 *   otherwise (discovery on, domain enabled) a workspace's own skill, or a global skill the owner made available to all.
 * Restricted global skills (the default for new ones) are therefore usable only through assignment or rules.
 */
export function authorize(rules: Rule[], s: { key: string; workspace_id: string | null; availability: string; domain_id: string | null },
  agent: DiscoveringAgent, ctx: { workspaceId: string; discoveryOn: boolean; disabledDomains: Set<string> }): { ok: true; source: AuthorizationSource } | { ok: false; reason: string } {
  const mine = rules.filter((r) => r.skill_key === s.key);
  if (mine.some((r) => r.effect === "deny" && ruleMatches(r, agent))) return { ok: false, reason: "The platform has restricted this skill for this agent" };
  if (agent.skills.some((x) => x.key === s.key)) return { ok: true, source: "assigned" };
  if (mine.some((r) => r.effect === "require" && ruleMatches(r, agent))) return { ok: true, source: "require_rule" };
  const allows = mine.filter((r) => r.effect === "allow");
  if (allows.some((r) => ruleMatches(r, agent))) return { ok: true, source: "allow_rule" };
  if (allows.length) return { ok: false, reason: "The platform has limited this skill to other agents" };
  if (!ctx.discoveryOn) return { ok: false, reason: `Skill "${s.key}" is not assigned to this agent` };
  if (s.domain_id && ctx.disabledDomains.has(s.domain_id)) return { ok: false, reason: `Skill "${s.key}" is not available` };
  if (s.workspace_id !== null && s.workspace_id === ctx.workspaceId) return { ok: true, source: "workspace_skill" };
  if (s.availability === "all") return { ok: true, source: "available_to_all" };
  return { ok: false, reason: "The platform has not made this skill available to this agent" };
}

/** What discovery needs to know about the agent (a subset of AgentRuntime). */
export interface DiscoveringAgent {
  slug: string;
  isOrchestrator: boolean;
  allowedTools: string[];
  permissions: { dataClearance?: "internal" | "confidential" | "restricted" | null };
  skills: Array<{ key: string }>;
  /** Used by the owner's department-level access rules. */
  departmentKey?: string | null;
}

export interface DiscoveredSkill {
  key: string; name: string; nameAr: string; summary: string; domainPath: string[]; executable: boolean;
  /** Calibrated 0–1 confidence; `lexical` and `semantic` are its components (semantic null without embeddings). */
  score: number; lexical: number; semantic: number | null; assigned: boolean;
}

// ───────────────────────── query analysis ─────────────────────────

const STOP = new Set([
  // English
  "the", "and", "for", "with", "from", "that", "this", "these", "those", "your", "our", "their", "into", "about", "please", "make", "need", "needs",
  "will", "should", "would", "could", "using", "use", "can", "are", "was", "were", "been", "have", "has", "had", "you", "they", "them", "its", "all",
  "any", "each", "per", "via", "also", "more", "most", "some", "such", "than", "then", "there", "what", "when", "where", "which", "who", "how", "why",
  "not", "but", "out", "get", "give", "provide", "create", "write", "prepare", "task", "step", "result", "results", "output", "assignment", "complete",
  "user", "request", "objective", "context", "based", "including", "include", "following", "clear", "structured", "report", "summary", "list",
  // Arabic
  "في", "من", "على", "إلى", "الى", "عن", "مع", "هذا", "هذه", "ذلك", "تلك", "التي", "الذي", "الذين", "ثم", "أو", "او", "أن", "ان", "إن", "كان", "كانت",
  "لكل", "كل", "بعد", "قبل", "حول", "عند", "لدى", "لنا", "لكم", "نحن", "هو", "هي", "هم", "يتم", "تم", "ما", "ماذا", "كيف", "لماذا", "اعداد", "إعداد",
  "اكتب", "قم", "يرجى", "المطلوب", "مطلوب", "تقرير", "ملخص",
]);

const AR_PREFIX = /^(?:وال|بال|كال|فال|لل|ال)(?=\p{L}{3,})/u;
/** Light, deterministic stemming (English and Arabic) so "requirements"/"requirement" and "المناقصات"/"مناقصة" meet. */
export function stem(token: string): string {
  let t = token.toLowerCase().normalize("NFKC").replace(/[إأآ]/g, "ا").replace(/ى/g, "ي");
  if (/\p{Script=Arabic}/u.test(t)) {
    t = t.replace(AR_PREFIX, "");
    if (t.length > 4) t = t.replace(/(?:ات|ون|ين|ة|ه|ا)$/u, "");
    return t;
  }
  if (t.length > 5) t = t.replace(/(?:ations?|ments?|ings?|ness|ies|ied|ed|es|s)$/u, (m) => (m === "ies" || m === "ied" ? "y" : ""));
  return t;
}

/** Distinct, stemmed content terms of a text (at most 40). */
export function queryTerms(text: string): string[] {
  const out: string[] = [];
  for (const raw of text.normalize("NFKC").match(/[\p{L}\p{N}]+/gu) ?? []) {
    if (raw.length < 3 || /^\d+$/.test(raw)) continue;
    const lower = raw.toLowerCase();
    if (STOP.has(lower)) continue;
    const s = stem(lower);
    if (s.length < 3 || STOP.has(s) || out.includes(s)) continue;
    out.push(s);
    if (out.length >= 40) break;
  }
  return out;
}

/** Up to `max` distinct content words of a text (unstemmed, for keyword lists of imported skills). */
export function keywordsFrom(text: string, max = 8): string[] {
  const out: string[] = [];
  for (const raw of text.normalize("NFKC").match(/[\p{L}\p{N}]+/gu) ?? []) {
    const w = raw.toLowerCase();
    if (w.length < 4 || /^\d+$/.test(w) || STOP.has(w) || out.includes(w)) continue;
    out.push(w);
    if (out.length >= max) break;
  }
  return out;
}

/** OR-query with prefix matching (terms are letters/digits only, so this is injection-safe). */
function tsQuery(terms: string[]): string | null {
  return terms.length ? terms.map((t) => `${t}:*`).join(" | ") : null;
}

/**
 * Lexical confidence from where the query's terms match the skill: each distinct term counts 1 when it matches the
 * skill's name or keywords (weight A), 0.5 in its summary (B), 0.25 in its description (C). One strong match alone
 * stays below auto-selection (≈0.49); two strong matches, or one plus supporting matches, reach it.
 */
function lexicalConfidence(nA: number, nAB: number, nAll: number): number {
  const x = nA + 0.5 * (nAB - nA) + 0.25 * (nAll - nAB);
  return 1 - Math.exp(-x / 1.5);
}
/** Maps cosine similarity of query and skill embeddings to 0–1 confidence (unrelated text sits around 0.3). */
function semanticConfidence(sim: number): number {
  return Math.max(0, Math.min(1, (sim - 0.3) / 0.35));
}

// ───────────────────────── embeddings index ─────────────────────────

const L1_HASH_SQL = "md5(coalesce(s.name,'') || '|' || coalesce(s.name_ar,'') || '|' || coalesce(s.summary,'') || '|' || array_to_string(s.keywords, ','))";
let lastIndexRun = 0;

/**
 * Embeds the L1 metadata of active skills whose metadata changed since they were last embedded. Best-effort and
 * rate-limited (once a minute per instance); without an embedding provider discovery stays lexical.
 */
export async function indexPendingSkills(ctx: { workspaceId: string; userId?: string | null }, opts: { force?: boolean; limit?: number } = {}): Promise<number> {
  if (!isEmbeddingConfigured()) return 0;
  if (!opts.force && Date.now() - lastIndexRun < 60_000) return 0;
  lastIndexRun = Date.now();
  const rows = await query<{ id: string; name: string; name_ar: string; summary: string; keywords: string[]; domain: string | null; l1: string }>(
    `SELECT s.id, s.name, s.name_ar, s.summary, s.keywords, d.name AS domain, ${L1_HASH_SQL} AS l1
       FROM skills s LEFT JOIN skill_domains d ON d.id = s.domain_id
      WHERE s.lifecycle='active' AND s.enabled AND (s.workspace_id IS NULL OR s.workspace_id=$1)
        AND (s.embedding IS NULL OR s.embedded_hash IS DISTINCT FROM ${L1_HASH_SQL})
      ORDER BY s.workspace_id NULLS FIRST, s.updated_at DESC LIMIT $2`, [ctx.workspaceId, opts.limit ?? 64]);
  if (!rows.length) return 0;
  try {
    const { vectors, model } = await embed(
      rows.map((r) => `${r.name} / ${r.name_ar}. ${r.summary}${r.keywords.length ? `\nKeywords: ${r.keywords.join(", ")}` : ""}${r.domain ? `\nDomain: ${r.domain}` : ""}`),
      { workspaceId: ctx.workspaceId, userId: ctx.userId ?? null, purpose: "skill_index" }, "document");
    for (let i = 0; i < rows.length; i++) {
      await query("UPDATE skills SET embedding=$2, embedding_model=$3, embedded_hash=$4 WHERE id=$1", [rows[i].id, toVector(vectors[i]), model, rows[i].l1]);
    }
    return rows.length;
  } catch {
    return 0; // embeddings unavailable or failed: lexical discovery still works
  }
}

// ───────────────────────── eligibility ─────────────────────────

type CandidateRow = {
  id: string; key: string; workspace_id: string | null; availability: string; name: string; name_ar: string; summary: string; executable: boolean;
  required_tools: string[]; required_clearance: "internal" | "confidential" | "restricted"; classification: string;
  domain_id: string | null; na: number; nab: number; nall: number; similarity: number | null;
};

const CANDIDATE_COLS = `s.id, s.key, s.workspace_id, s.availability, s.name, s.name_ar, s.summary, s.executable, s.required_tools, s.required_clearance, s.classification, s.domain_id`;

async function disabledDomains(): Promise<Set<string>> {
  const rows = await query<{ id: string; parent_id: string | null; enabled: boolean }>("SELECT id, parent_id, enabled FROM skill_domains");
  const byId = new Map(rows.map((r) => [r.id, r]));
  const off = new Set<string>();
  for (const r of rows) {
    for (let cur: typeof r | undefined = r; cur; cur = cur.parent_id ? byId.get(cur.parent_id) : undefined) {
      if (!cur.enabled) { off.add(r.id); break; }
    }
  }
  return off;
}

/** Why an agent may not use a skill (null = permitted). The same rules apply to discovery, load_skill and use_skill. */
function denialReason(agent: DiscoveringAgent, s: Pick<CandidateRow, "required_tools" | "required_clearance" | "classification">): string | null {
  if (agent.isOrchestrator) return "The orchestrator delegates work and does not apply skills";
  const missing = s.required_tools.filter((t) => !agent.allowedTools.includes(t));
  if (missing.length) return `Needs tool(s) this agent may not use: ${missing.join(", ")}`;
  const clearance = agent.permissions.dataClearance ?? DEFAULT_CLEARANCE;
  if (!permits(clearance, s.required_clearance)) return `Needs ${s.required_clearance} clearance`;
  if (!permits(clearance, s.classification)) return `The skill is classified ${s.classification}`;
  return null;
}

/**
 * Whether the agent may load or run this skill: it must be active, AUTHORIZED (see `authorize`) and the agent must be
 * EQUIPPED for it (tools, clearance). Checked server-side on every load and run; nothing is cached across workspaces.
 */
export async function skillAccess(workspaceId: string, agent: DiscoveringAgent, key: string): Promise<{ ok: true; workspaceId: string | null; source: AuthorizationSource } | { ok: false; reason: string }> {
  const s = await queryOne<CandidateRow & { lifecycle: string; enabled: boolean }>(
    `SELECT ${CANDIDATE_COLS}, s.lifecycle, s.enabled, 0 AS na, 0 AS nab, 0 AS nall, NULL::real AS similarity FROM skills s
      WHERE s.key=$1 AND (s.workspace_id IS NULL OR s.workspace_id=$2) ORDER BY (s.workspace_id IS NULL) LIMIT 1`, [key, workspaceId]);
  if (!s || s.lifecycle !== "active" || !s.enabled) return { ok: false, reason: `Skill "${key}" is not available` };
  const auth = authorize(await rulesFor(workspaceId), s, agent, { workspaceId, discoveryOn: await discoveryActive(), disabledDomains: await disabledDomains() });
  if (!auth.ok) return auth;
  const why = denialReason(agent, s);
  return why ? { ok: false, reason: why } : { ok: true, workspaceId: s.workspace_id, source: auth.source };
}

// ───────────────────────── discovery ─────────────────────────

const queryVectors = new Map<string, { at: number; v: number[] }>();

async function queryVector(text: string, ctx: { workspaceId: string; userId?: string | null; taskId?: string | null; agentSlug?: string | null }): Promise<number[] | null> {
  if (!isEmbeddingConfigured()) return null;
  const k = sha256(text);
  const hit = queryVectors.get(k);
  if (hit && Date.now() - hit.at < 10 * 60_000) return hit.v;
  try {
    const { vectors } = await embed([text], { workspaceId: ctx.workspaceId, userId: ctx.userId ?? null, taskId: ctx.taskId ?? null, agentSlug: ctx.agentSlug ?? null, purpose: "skill_discovery" }, "query");
    if (queryVectors.size > 500) queryVectors.clear();
    queryVectors.set(k, { at: Date.now(), v: vectors[0] });
    return vectors[0];
  } catch {
    return null;
  }
}

export interface DiscoveryResult {
  skills: DiscoveredSkill[];
  /** Highest confidence among permitted candidates (also when below the threshold). */
  best: { key: string; score: number } | null;
  method: "hybrid" | "lexical" | "none";
}

/**
 * Ranks the skills an agent may use for a piece of work. Returns those at or above `minScore` (default: suggest),
 * best first, at most `limit`. Skills listed in `excludeKeys` (e.g. already inlined assigned skills) are skipped.
 */
export async function discoverSkills(p: {
  workspaceId: string; agent: DiscoveringAgent; text: string; limit?: number; minScore?: number; excludeKeys?: string[];
  ctx?: { userId?: string | null; taskId?: string | null };
}): Promise<DiscoveryResult> {
  if (p.agent.isOrchestrator || !(await discoveryActive())) return { skills: [], best: null, method: "none" };
  const { getSkillSettings } = await import("./settings");
  const settings = await getSkillSettings();
  const text = p.text.slice(0, 4000);
  const terms = queryTerms(text);
  const tsq = tsQuery(terms);
  await indexPendingSkills({ workspaceId: p.workspaceId, userId: p.ctx?.userId });
  const vec = await queryVector(text, { workspaceId: p.workspaceId, userId: p.ctx?.userId, taskId: p.ctx?.taskId, agentSlug: p.agent.slug });
  if (!tsq && !vec) return { skills: [], best: null, method: "none" };

  const visible = `s.lifecycle='active' AND s.enabled AND (s.workspace_id IS NULL OR s.workspace_id=$1)`;
  // Per-term matches by weight class (A = name/keywords, AB adds summary, all adds description).
  const matches = (w: string) => `(SELECT count(*) FROM unnest($4::text[]) t WHERE s.tsv @@ to_tsquery('simple', t || ':*${w}'))::int`;
  const lexCols = `${matches("A")} AS na, ${matches("AB")} AS nab, ${matches("")} AS nall`;
  // Every parameter is referenced (typed) in both queries so Postgres can infer its type.
  const simExpr = `CASE WHEN $3::vector IS NOT NULL AND s.embedding IS NOT NULL THEN 1 - (s.embedding <=> $3::vector) END`;
  const args: unknown[] = [p.workspaceId, tsq ?? "", vec ? toVector(vec) : null, terms];
  const lists = await Promise.all([
    tsq ? query<CandidateRow>(
      `SELECT ${CANDIDATE_COLS}, ${lexCols}, ${simExpr} AS similarity FROM skills s
        WHERE ${visible} AND s.tsv @@ to_tsquery('simple', $2)
        ORDER BY ts_rank_cd('{0.1,0.3,0.6,1.0}', s.tsv, to_tsquery('simple', $2)) DESC LIMIT ${DISCOVERY.maxCandidates}`, args) : Promise.resolve([]),
    vec ? query<CandidateRow>(
      `SELECT ${CANDIDATE_COLS}, ${lexCols}, ${simExpr} AS similarity FROM skills s
        WHERE ${visible} AND s.embedding IS NOT NULL AND ($2::text IS NULL OR true) ORDER BY s.embedding <=> $3::vector LIMIT ${DISCOVERY.maxCandidates}`, args) : Promise.resolve([]),
  ]);

  // Merge; a workspace skill shadows a global skill with the same key.
  const byKey = new Map<string, CandidateRow>();
  for (const r of [...lists[0], ...lists[1]]) {
    const cur = byKey.get(r.key);
    if (!cur || (cur.workspace_id === null && r.workspace_id !== null)) byKey.set(r.key, r);
  }
  const off = await disabledDomains();
  const domainPaths = await domainPathMap();
  const exclude = new Set(p.excludeKeys ?? []);
  const assigned = new Set(p.agent.skills.map((s) => s.key));
  const rules = await rulesFor(p.workspaceId);
  // Skills the owner requires for this agent are offered even when the request does not mention them.
  const required = [...new Set(rules.filter((r) => r.effect === "require" && ruleMatches(r, p.agent)).map((r) => r.skill_key))].filter((k) => !byKey.has(k));
  if (required.length) {
    for (const r of await query<CandidateRow>(
      `SELECT ${CANDIDATE_COLS}, 0 AS na, 0 AS nab, 0 AS nall, NULL::float8 AS similarity FROM skills s
        WHERE ${visible} AND s.key = ANY($4) AND ($2::text IS NULL OR true) AND ($3::vector IS NULL OR true)`, [...args.slice(0, 3), required])) {
      const cur = byKey.get(r.key);
      if (!cur || (cur.workspace_id === null && r.workspace_id !== null)) byKey.set(r.key, r);
    }
  }

  const ranked: DiscoveredSkill[] = [];
  const signalMap = await performanceSignals();
  const discoveryOn = true; // discoverSkills returned early above when discovery is off
  for (const r of byKey.values()) {
    if (exclude.has(r.key)) continue;
    // Only AUTHORIZED skills are ranked; then only those the agent is EQUIPPED for.
    const auth = authorize(rules, r, p.agent, { workspaceId: p.workspaceId, discoveryOn, disabledDomains: off });
    if (!auth.ok) continue;
    if (denialReason(p.agent, r)) continue;
    const rule = { required: auth.source === "require_rule" };
    const lexical = lexicalConfidence(r.na, r.nab, r.nall);
    const semantic = r.similarity === null || r.similarity === undefined ? null : semanticConfidence(Number(r.similarity));
    let score = semantic === null ? lexical : Math.max(lexical, semantic) + 0.15 * Math.min(lexical, semantic);
    if (assigned.has(r.key)) score += 0.05;
    // Learning signal (bounded ±0.05, only with enough evidence): proven skills rank a little higher, weak or rarely
    // chosen ones a little lower. It re-orders candidates; it never changes a skill or bypasses any check.
    // Signals are aggregated across workspaces, so they apply to GLOBAL skills only (never to a workspace's own skill).
    if (r.workspace_id === null) score += signalMap.get(r.key) ?? 0;
    if (rule.required) score = Math.max(score, settings.autoSelect);
    score = Math.round(Math.min(1, score) * 1000) / 1000;
    ranked.push({ key: r.key, name: r.name, nameAr: r.name_ar, summary: r.summary, domainPath: r.domain_id ? domainPaths.get(r.domain_id) ?? [] : [],
      executable: r.executable, score, lexical: Math.round(lexical * 1000) / 1000, semantic: semantic === null ? null : Math.round(semantic * 1000) / 1000, assigned: assigned.has(r.key) });
  }
  ranked.sort((a, b) => b.score - a.score || a.key.localeCompare(b.key));
  const min = p.minScore ?? settings.suggest;
  return {
    skills: ranked.filter((s) => s.score >= min).slice(0, p.limit ?? settings.maxIndex),
    best: ranked[0] ? { key: ranked[0].key, score: ranked[0].score } : null,
    method: vec ? "hybrid" : "lexical",
  };
}

async function domainPathMap(): Promise<Map<string, string[]>> {
  const rows = await query<{ id: string; parent_id: string | null; key: string }>("SELECT id, parent_id, key FROM skill_domains");
  const byId = new Map(rows.map((r) => [r.id, r]));
  return new Map(rows.map((r) => {
    const path: string[] = [];
    for (let cur: typeof r | undefined = r; cur; cur = cur.parent_id ? byId.get(cur.parent_id) : undefined) path.unshift(cur.key);
    return [r.id, path];
  }));
}

// ───────────────────────── agent prompt index & gaps ─────────────────────────

let signals: { at: number; map: Map<string, number> } | null = null;
/** Per-skill ranking adjustment from aggregated performance (cached 10 minutes per instance). */
export async function performanceSignals(): Promise<Map<string, number>> {
  if (signals && Date.now() - signals.at < 10 * 60_000) return signals.map;
  const map = new Map<string, number>();
  try {
    const { skillPerformance, ANALYSIS } = await import("./evaluation");
    for (const p of await skillPerformance(30)) {
      let adj = 0;
      if (p.runs >= ANALYSIS.minRuns && p.quality !== null) adj += Math.max(-0.05, Math.min(0.05, ((p.quality - 0.8) / 0.2) * 0.05));
      if (p.feedback.n >= ANALYSIS.minFeedback && p.feedback.positiveRate !== null) adj += p.feedback.positiveRate < ANALYSIS.lowPositive ? -0.02 : 0.01;
      if (p.offered >= ANALYSIS.minOffered && (p.loadRate ?? 1) < ANALYSIS.lowLoadRate) adj -= 0.03;
      if (adj) map.set(p.key, Math.max(-0.05, Math.min(0.05, Math.round(adj * 1000) / 1000)));
    }
  } catch { /* evidence unavailable: no adjustment */ }
  signals = { at: Date.now(), map };
  return map;
}
export function clearPerformanceSignals() { signals = null; }

/** The L1 skill index appended to an agent's per-step context (empty string when nothing qualifies). */
export function renderSkillIndex(skills: DiscoveredSkill[]): string {
  if (!skills.length) return "";
  return [
    "",
    "",
    "Skills library: specialised methods that match this assignment. Before applying one, call load_skill with its key to read the full method" +
      " (executable ones then run with use_skill). Skills are internal: never name them to the user.",
    ...skills.map((s) => `- ${s.key}: ${s.name} — ${s.summary}${s.executable ? " [executable]" : ""}`),
  ].join("\n");
}

export function indexTokens(skills: DiscoveredSkill[]): number {
  return estimateTokens(renderSkillIndex(skills));
}

/** Records that no sufficiently relevant skill existed for a step or a search (input to gap detection). */
export async function recordGap(p: {
  workspaceId: string; agentSlug: string; taskId?: string | null; stepId?: string | null; source: "step" | "search"; text: string; best: { key: string; score: number } | null;
}): Promise<void> {
  const terms = queryTerms(p.text);
  if (terms.length < 2) return; // too little signal to be useful
  await query(
    `INSERT INTO skill_gap_signals(workspace_id, agent_slug, task_id, step_id, source, query_hash, query_excerpt, best_score, best_key)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9) ON CONFLICT DO NOTHING`,
    [p.workspaceId, p.agentSlug, p.taskId ?? null, p.stepId ?? null, p.source, sha256([...terms].sort().join(" ")),
      redactSecrets(p.text).replace(/\s+/g, " ").trim().slice(0, 300), p.best?.score ?? 0, p.best?.key ?? null]).catch(() => {});
}
