/**
 * Which capabilities a workspace ACTUALLY has: derived from its active agents, never from industry or answers.
 *
 * Each active agent resolves to roles/capabilities from exactly ONE source, in this order (review QA-13, QA-14):
 *   1. "declared"  — validated `workforce` metadata on the agent's CURRENT version (set when an approved blueprint
 *                    creates or reconfigures it; may be declared for manual or imported agents)
 *   2. "template"  — the catalogue role whose templateKey equals the agent's template_key
 *   3. "blueprint" — the mapping for this slug in the MOST RECENT blueprint that mentions it (never a union of
 *                    history; agents created before `workforce` metadata existed)
 *   4. "seed"      — a starter agent created by workspace seeding (created_by IS NULL), by its seed slug
 *   5. "none"      — anything else contributes nothing; free-text labels are never interpreted
 * Slugs are never reused within a workspace (unique index over all rows, including deleted), so a historical
 * mapping can never attach to a different agent.
 *
 * Read-only: it does not seed or change the workspace. The result is for relevance (suggested prompts, template
 * order); it is never used to authorize anything.
 */
import { createHash } from "node:crypto";
import { query } from "../db";
import { ROLES, ROLE_BY_KEY } from "../onboarding/catalog";
import { CAPABILITIES, CAPABILITY_BY_KEY } from "./registry";

export type CapabilitySource = "declared" | "template" | "blueprint" | "seed" | "none";
export interface ActiveAgent { slug: string; name: string; nameAr: string; source: CapabilitySource; roles: string[]; capabilities: string[] }
export interface ActiveCapabilities {
  workspaceId: string;
  /** Changes whenever the active workforce, an agent version or a blueprint changes (refresh contract, QA-16). */
  revision: string;
  capabilities: string[];
  agents: ActiveAgent[];
}

const SEED_ROLE = new Map(ROLES.filter((r) => r.reuse).map((r) => [r.reuse!, r.key]));
const TEMPLATE_ROLE = new Map(ROLES.filter((r) => r.templateKey).map((r) => [r.templateKey!, r.key]));

export interface AgentFacts {
  slug: string;
  seeded: boolean;
  templateKey: string | null;
  declared: { role: string | null; capabilities: string[] } | null;
}

/** Pure: the single source and roles/capabilities for one agent. `latestMapping` = slug → role from the newest blueprint. */
export function resolveAgent(a: AgentFacts, latestMapping: ReadonlyMap<string, string>): { source: CapabilitySource; roles: string[]; capabilities: string[] } {
  const validRole = (r: string | null | undefined) => (r && ROLE_BY_KEY.has(r) ? r : null);
  if (a.declared && (validRole(a.declared.role) || a.declared.capabilities.some((k) => CAPABILITY_BY_KEY.has(k)))) {
    const role = validRole(a.declared.role);
    const roles = role ? [role] : [];
    const caps = [...new Set([...capabilitiesForRoles(roles), ...a.declared.capabilities.filter((k) => CAPABILITY_BY_KEY.has(k))])];
    return { source: "declared", roles, capabilities: order(caps) };
  }
  const fromTemplate = a.templateKey ? TEMPLATE_ROLE.get(a.templateKey) : undefined;
  if (fromTemplate) return { source: "template", roles: [fromTemplate], capabilities: capabilitiesForRoles([fromTemplate]) };
  const fromBlueprint = validRole(latestMapping.get(a.slug));
  if (fromBlueprint) return { source: "blueprint", roles: [fromBlueprint], capabilities: capabilitiesForRoles([fromBlueprint]) };
  const fromSeed = a.seeded ? SEED_ROLE.get(a.slug) : undefined;
  if (fromSeed) return { source: "seed", roles: [fromSeed], capabilities: capabilitiesForRoles([fromSeed]) };
  return { source: "none", roles: [], capabilities: [] };
}

/** Pure: newest mapping per slug from blueprints listed newest first (applied or superseded). */
export function latestRoleBySlug(blueprintsNewestFirst: ReadonlyArray<ReadonlyArray<{ slug: string; roleKey: string }>>): Map<string, string> {
  const out = new Map<string, string>();
  for (const bp of blueprintsNewestFirst) for (const m of bp) if (!out.has(m.slug)) out.set(m.slug, m.roleKey);
  return out;
}

const order = (caps: string[]) => CAPABILITIES.map((c) => c.key).filter((k) => caps.includes(k));

/** Pure: capabilities served by a set of roles, in registry order. */
export function capabilitiesForRoles(roles: Iterable<string>): string[] {
  const set = new Set(roles);
  return CAPABILITIES.filter((c) => c.roles.some((r) => set.has(r))).map((c) => c.key);
}

export async function activeCapabilities(workspaceId: string): Promise<ActiveCapabilities> {
  // Every non-deleted agent counts towards the revision (so deactivating back to an earlier state still changes it);
  // only active, non-orchestrator agents count towards capabilities.
  const all = await query<{ slug: string; name: string; name_ar: string; seeded: boolean; template_key: string | null; workforce: AgentFacts["declared"]; active: boolean; v: string }>(
    `SELECT a.slug, a.name, a.name_ar, (a.created_by IS NULL) AS seeded, a.template_key, v.config->'workforce' AS workforce,
            (a.lifecycle='active' AND NOT a.is_orchestrator) AS active,
            a.slug || ':' || a.lifecycle || ':' || COALESCE(a.current_version_id::text, '') || ':' || a.updated_at::text AS v
       FROM agents a LEFT JOIN agent_versions v ON v.id = a.current_version_id
      WHERE a.workspace_id=$1 AND a.deleted_at IS NULL ORDER BY a.slug`, [workspaceId]);
  const agents = all.filter((a) => a.active);
  const bps = await query<{ id: string; version: number; status: string; updated_at: string; mapping: Array<{ slug: string; roleKey: string }> | null }>(
    `SELECT b.id, b.version, b.status, b.updated_at::text AS updated_at,
            (SELECT jsonb_agg(jsonb_build_object('slug', r->>'slug', 'roleKey', a->>'roleKey'))
               FROM jsonb_array_elements(COALESCE(b.generation_report->'agents', '[]'::jsonb)) r
               JOIN jsonb_array_elements(COALESCE(b.blueprint->'agents', '[]'::jsonb)) a ON a->>'key' = r->>'key') AS mapping
       FROM workforce_blueprints b
      WHERE b.workspace_id=$1 AND b.status IN ('applied','superseded')
      ORDER BY b.version DESC, b.updated_at DESC`, [workspaceId]);
  const latest = latestRoleBySlug(bps.map((b) => b.mapping ?? []));
  const out: ActiveAgent[] = agents.map((a) => {
    const r = resolveAgent({ slug: a.slug, seeded: a.seeded, templateKey: a.template_key, declared: a.workforce ?? null }, latest);
    return { slug: a.slug, name: a.name, nameAr: a.name_ar, ...r };
  });
  const revision = createHash("sha256")
    .update([workspaceId, ...all.map((a) => a.v), ...bps.map((b) => `${b.id}:${b.status}:${b.updated_at}`)].join("|"))
    .digest("hex").slice(0, 16);
  return { workspaceId, revision, capabilities: order(out.flatMap((a) => a.capabilities)), agents: out };
}
