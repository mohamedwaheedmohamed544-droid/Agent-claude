/**
 * Skills Factory: capability-gap detection (docs/NSIP_ARCHITECTURE.md §7D).
 *
 * Discovery records a gap signal whenever a step or search found no sufficiently relevant skill. This module groups
 * recent signals into topics and proposes new skills to the platform owner. Nothing is created or published
 * automatically: a recommendation becomes a draft only when the owner asks for it to be generated.
 *
 * Privacy: signals stay in their workspace. Only workspaces whose owner granted the `capability_gaps` learning scope
 * contribute. A recommendation needs signals from at least two workspaces, and carries only counts and words used in at
 * least two DIFFERENT workspaces (k-anonymity across tenants, security baseline S-4) — never excerpts. Names of agents,
 * workspaces and organizations are always removed.
 */
import { query, queryOne } from "../../db";
import { AppError, notFound } from "../../errors";
import { platformAudit } from "../../platform/audit";
import { sha256 } from "../../security/crypto";
import { queryTerms, stem } from "../discovery";
import type { Actor } from "../library";
import { generateSkill } from "./generate";

export const GAP_ANALYSIS = { windowDays: 30, minSignals: 3, minWorkspaces: 2, similarity: 0.5, maxTerms: 6, intervalHours: 20 };

type Signal = { id: string; workspace_id: string; terms: string[]; best_score: number; created_at: string; surface?: Map<string, string> };

/** Workspaces whose current learning consent includes `capability_gaps`. */
async function consentingWorkspaces(): Promise<string[]> {
  const rows = await query<{ workspace_id: string }>(
    `SELECT DISTINCT ON (workspace_id) workspace_id, action, scopes FROM learning_consents ORDER BY workspace_id, created_at DESC`);
  return (rows as Array<{ workspace_id: string; action?: string; scopes?: string[] }>).filter((r) => r.action === "granted" && r.scopes?.includes("capability_gaps")).map((r) => r.workspace_id);
}

/**
 * Groups signals into topic clusters. A signal joins the cluster whose core terms (shared by at least half of the
 * cluster's signals, and by at least two of them) it overlaps most — at least two core terms covering half of the smaller set — so one request's
 * unique words (names, places) never dilute a topic.
 */
export function clusterSignals(signals: Signal[]): Array<{ signals: Signal[]; terms: Map<string, number> }> {
  const clusters: Array<{ signals: Signal[]; terms: Map<string, number> }> = [];
  const core = (c: (typeof clusters)[number]) => {
    // One signal: all its terms. Two or more: terms shared by at least two signals and by half of them.
    const min = c.signals.length === 1 ? 1 : Math.max(2, Math.ceil(c.signals.length / 2));
    return new Set([...c.terms.entries()].filter(([, n]) => n >= min).map(([t]) => t));
  };
  for (const s of signals) {
    const set = new Set(s.terms);
    if (set.size < 2) continue;
    let best: (typeof clusters)[number] | null = null, bestSim = 0;
    for (const c of clusters) {
      const k = core(c);
      let shared = 0;
      for (const t of set) if (k.has(t)) shared++;
      const sim = shared >= 2 ? shared / Math.min(set.size, k.size) : 0;
      if (sim > bestSim) { best = c; bestSim = sim; }
    }
    if (best && bestSim >= GAP_ANALYSIS.similarity) {
      best.signals.push(s);
      for (const t of set) best.terms.set(t, (best.terms.get(t) ?? 0) + 1);
    } else {
      clusters.push({ signals: [s], terms: new Map([...set].map((t) => [t, 1])) });
    }
  }
  return clusters;
}

/**
 * Analyses recent gap signals from consenting workspaces and upserts `new` skill recommendations. Rate-limited
 * (once per ~20 h) unless forced. Dismissed recommendations keep their status; their evidence is refreshed.
 */
export async function analyzeGaps(opts: { force?: boolean } = {}): Promise<{ ran: boolean; workspaces: number; signals: number; recommendations: number }> {
  if (!opts.force) {
    const last = await queryOne<{ ran_at: Date }>("SELECT ran_at FROM skill_gap_runs ORDER BY id DESC LIMIT 1");
    if (last && Date.now() - new Date(last.ran_at).getTime() < GAP_ANALYSIS.intervalHours * 3600_000) return { ran: false, workspaces: 0, signals: 0, recommendations: 0 };
  }
  const ws = await consentingWorkspaces();
  const rows = ws.length ? await query<{ id: string; workspace_id: string; query_excerpt: string; best_score: number; created_at: string }>(
    `SELECT id, workspace_id, query_excerpt, best_score, created_at FROM skill_gap_signals
      WHERE workspace_id = ANY($1) AND created_at > now() - ($2 || ' days')::interval ORDER BY created_at`, [ws, String(GAP_ANALYSIS.windowDays)]) : [];
  const signals: Signal[] = rows.map((r) => {
    // Stems drive clustering; the reviewer sees real words (the most common surface form of each stem).
    const surface = new Map<string, string>();
    for (const w of r.query_excerpt.normalize("NFKC").match(/[\p{L}\p{N}]+/gu) ?? []) { const st = stem(w.toLowerCase()); if (!surface.has(st)) surface.set(st, w.toLowerCase()); }
    return { id: r.id, workspace_id: r.workspace_id, terms: queryTerms(r.query_excerpt).slice(0, 20), best_score: Number(r.best_score), created_at: r.created_at, surface };
  });
  // Tenant vocabulary (agent, workspace and organization names) never surfaces.
  const vocabulary = new Set<string>();
  if (ws.length) {
    const names = await query<{ n: string }>(
      `SELECT name AS n FROM workspaces WHERE id = ANY($1)
       UNION ALL SELECT o.name FROM organizations o JOIN workspaces w ON w.organization_id = o.id WHERE w.id = ANY($1)
       UNION ALL SELECT name FROM agents WHERE workspace_id = ANY($1) UNION ALL SELECT name_ar FROM agents WHERE workspace_id = ANY($1)`, [ws]);
    for (const r of names) for (const t of queryTerms(r.n ?? "")) vocabulary.add(t);
  }
  let recommendations = 0;
  for (const c of clusterSignals(signals)) {
    if (c.signals.length < GAP_ANALYSIS.minSignals) continue;
    if (new Set(c.signals.map((s) => s.workspace_id)).size < GAP_ANALYSIS.minWorkspaces) continue;
    // A term surfaces only if requests from at least two different workspaces used it (no single tenant's wording).
    const tenantsPerTerm = new Map<string, Set<string>>();
    for (const sg of c.signals) for (const t of sg.terms) tenantsPerTerm.set(t, (tenantsPerTerm.get(t) ?? new Set()).add(sg.workspace_id));
    const stems = [...c.terms.entries()].filter(([t]) => (tenantsPerTerm.get(t)?.size ?? 0) >= GAP_ANALYSIS.minWorkspaces && !vocabulary.has(t)).sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0])).slice(0, GAP_ANALYSIS.maxTerms).map(([t]) => t);
    const terms = stems.map((st) => {
      const forms = new Map<string, number>();
      for (const s of c.signals) { const f = s.surface?.get(st); if (f) forms.set(f, (forms.get(f) ?? 0) + 1); }
      return [...forms.entries()].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))[0]?.[0] ?? st;
    });
    if (terms.length < 2) continue;
    const signature = sha256(`gap:${[...stems].slice(0, 4).sort().join(" ")}`);
    const evidence = {
      terms, signals: c.signals.length, workspaces: new Set(c.signals.map((s) => s.workspace_id)).size,
      avgBestScore: Math.round((c.signals.reduce((s, x) => s + x.best_score, 0) / c.signals.length) * 1000) / 1000,
      firstSeen: c.signals[0].created_at, lastSeen: c.signals[c.signals.length - 1].created_at, windowDays: GAP_ANALYSIS.windowDays,
    };
    await query(
      `INSERT INTO skill_recommendations(kind, signature, title, evidence) VALUES ('new',$1,$2,$3)
       ON CONFLICT (signature) DO UPDATE SET evidence=EXCLUDED.evidence, title=EXCLUDED.title, updated_at=now()`,
      [signature, `Missing skill: ${terms.slice(0, 4).join(", ")}`, evidence]);
    recommendations++;
  }
  await query("INSERT INTO skill_gap_runs(workspaces, signals, clusters) VALUES ($1,$2,$3)", [ws.length, signals.length, recommendations]);
  return { ran: true, workspaces: ws.length, signals: signals.length, recommendations };
}

export async function listRecommendations(status?: "proposed" | "accepted" | "dismissed") {
  return query<{ id: string; kind: string; skillKey: string | null; title: string; evidence: Record<string, unknown>; status: string; updatedAt: string }>(
    `SELECT id, kind, skill_key AS "skillKey", title, evidence, status, updated_at AS "updatedAt" FROM skill_recommendations
      WHERE ($1::text IS NULL OR status=$1) ORDER BY (evidence->>'signals')::int DESC NULLS LAST, updated_at DESC LIMIT 200`, [status ?? null]);
}

export async function decideRecommendation(id: string, decision: "accepted" | "dismissed", actor: Actor): Promise<void> {
  if (!actor.reason || actor.reason.trim().length < 3) throw new AppError(400, "bad_request", "A reason is required");
  const r = await queryOne("UPDATE skill_recommendations SET status=$2, decided_by=$3, decided_at=now(), updated_at=now() WHERE id=$1 RETURNING id", [id, decision, actor.label]);
  if (!r) throw notFound("Recommendation not found");
  await platformAudit({ actorUserId: actor.userId ?? null, actorLabel: actor.label, action: `platform.skills.recommendation_${decision}`, targetType: "skill_recommendation", targetId: id, reason: actor.reason, ip: actor.ip ?? null });
}

/** Turns a `new` recommendation into an AI-generated draft for the global library and marks it accepted. */
export async function generateFromRecommendation(id: string, actor: Actor) {
  const rec = await queryOne<{ kind: string; title: string; evidence: { terms?: string[]; signals?: number }; status: string }>(
    "SELECT kind, title, evidence, status FROM skill_recommendations WHERE id=$1", [id]);
  if (!rec) throw notFound("Recommendation not found");
  if (rec.kind !== "new") throw new AppError(400, "bad_request", "Only 'new skill' recommendations can be generated");
  const brief = `Create a professional skill for requests about: ${(rec.evidence.terms ?? []).join(", ")}. ` +
    `Agents received ${rec.evidence.signals ?? "several"} such requests without a suitable skill. Define the method an expert would follow.`;
  const out = await generateSkill({ scope: null, brief, recommendationId: id }, actor);
  if (out.status === "drafted") await decideRecommendation(id, "accepted", { ...actor, reason: actor.reason ?? "generated a draft" });
  return out;
}
