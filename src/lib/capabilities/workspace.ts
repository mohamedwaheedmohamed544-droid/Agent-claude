/**
 * Which capabilities a workspace ACTUALLY has: derived from its active agents, never from industry or answers.
 *
 * - Agents created or reconfigured by an approved blueprint map to their blueprint role (generation report).
 * - Other active agents (e.g. starter agents) map to the catalogue role that reuses their slug, if any.
 * - Roles map to capabilities through the registry (src/lib/capabilities/registry.ts).
 *
 * Read-only: it does not seed or change the workspace. The result is for relevance (suggested prompts, template
 * order); it is never used to authorize anything.
 */
import { query } from "../db";
import { ROLES } from "../onboarding/catalog";
import { CAPABILITIES } from "./registry";

export interface ActiveAgent { slug: string; name: string; nameAr: string; roles: string[]; capabilities: string[] }
export interface ActiveCapabilities { capabilities: string[]; agents: ActiveAgent[] }

const ROLE_BY_REUSE = new Map(ROLES.filter((r) => r.reuse).map((r) => [r.reuse!, r.key]));

/** Pure: roles of each active agent. Blueprint roles win over the reuse mapping. */
export function rolesOfAgents(activeSlugs: readonly string[], blueprintAgents: ReadonlyArray<{ slug: string; roleKey: string }>): Map<string, string[]> {
  const out = new Map<string, string[]>();
  const active = new Set(activeSlugs);
  for (const a of blueprintAgents) {
    if (!active.has(a.slug)) continue;
    out.set(a.slug, [...new Set([...(out.get(a.slug) ?? []), a.roleKey])]);
  }
  for (const s of activeSlugs) if (!out.has(s) && ROLE_BY_REUSE.has(s)) out.set(s, [ROLE_BY_REUSE.get(s)!]);
  return out;
}

/** Pure: capabilities served by a set of roles, in registry order. */
export function capabilitiesForRoles(roles: Iterable<string>): string[] {
  const set = new Set(roles);
  return CAPABILITIES.filter((c) => c.roles.some((r) => set.has(r))).map((c) => c.key);
}

export async function activeCapabilities(workspaceId: string): Promise<ActiveCapabilities> {
  const agents = await query<{ slug: string; name: string; name_ar: string }>(
    `SELECT slug, name, name_ar FROM agents
      WHERE workspace_id=$1 AND deleted_at IS NULL AND lifecycle='active' AND NOT is_orchestrator ORDER BY slug`, [workspaceId]);
  const mapped = await query<{ slug: string; role_key: string }>(
    `SELECT DISTINCT r->>'slug' AS slug, a->>'roleKey' AS role_key
       FROM workforce_blueprints b,
            jsonb_array_elements(COALESCE(b.generation_report->'agents', '[]'::jsonb)) r,
            jsonb_array_elements(COALESCE(b.blueprint->'agents', '[]'::jsonb)) a
      WHERE b.workspace_id=$1 AND b.status IN ('applied','superseded') AND a->>'key' = r->>'key'`, [workspaceId]);
  const roles = rolesOfAgents(agents.map((a) => a.slug), mapped.map((m) => ({ slug: m.slug, roleKey: m.role_key })));
  const out: ActiveAgent[] = agents.map((a) => {
    const r = roles.get(a.slug) ?? [];
    return { slug: a.slug, name: a.name, nameAr: a.name_ar, roles: r, capabilities: capabilitiesForRoles(r) };
  });
  return { capabilities: capabilitiesForRoles([...roles.values()].flat()), agents: out };
}
