/**
 * buildAdminResponse (§5.6.1): assembles the admin-shape response from the sources listed in PUBLIC_PATH_MAP only.
 * Its input types contain no queue rows: refresh status arrives as the enum the status function computed.
 * Projection for the caller happens afterwards in projectCop (PR-1.5's copRoute).
 */
import { computeNeedsConfirmation, type FactRow, currentFacts } from "./build";
import { type FactKey, isFactKey, parseFactValue } from "./facts-schema";
import { PUBLIC_PATH_MAP } from "./fields";
import { ATTRIBUTE_KEYS, type CopProfile, type CopResponse } from "./schema";
import { type QueueState, type Servability, copStatus } from "./status";

/** A Facts row as stored (047) plus the attribution computed at read (§3.3). */
export interface FactWithAttribution extends FactRow {
  changedBy: string | null;
  changedByRole: "owner" | "admin";
  changedVia: "workspace" | "organization";
  actorStatus: "current_member" | "current_org_admin" | "former_member" | "former_org_admin" | "deleted_user";
  actorName: string | null;
  currentRole?: "owner" | "admin" | "member" | "viewer";
}

export interface AdminExtras {
  /** workspace_operating_profiles.version, or null for an in-memory build. */
  version: number | null;
  persisted: boolean;
  stale: boolean | null;
  compatibility?: "newer_unreadable" | "incompatible";
  queue: QueueState;
  servability: Servability;
  facts: readonly FactWithAttribution[];
}

const profileAttrSources = new Set(
  Object.entries(PUBLIC_PATH_MAP).filter(([p]) => p.startsWith("profile.")).map(([, s]) => s.split(".")[1]),
);

export function buildAdminResponse(cop: CopProfile, extras: AdminExtras): CopResponse {
  const profile: Record<string, unknown> = {};
  for (const k of ATTRIBUTE_KEYS) {
    if (!profileAttrSources.has(k)) throw new Error(`no public source for attribute ${k}`);
    profile[k] = cop.attributes[k];
  }
  const valid = currentFacts(extras.facts);
  const facts = extras.facts.filter((f) => isFactKey(f.key)).map((f) => {
    const el: Record<string, unknown> = {
      key: f.key, state: f.state, revision: f.revision, changedAt: f.changedAt,
      changedByRole: f.changedByRole, changedVia: f.changedVia, actorStatus: f.actorStatus,
    };
    if (f.changedBy) el.changedBy = { id: f.changedBy, name: f.actorName };
    if (f.currentRole) el.currentRole = f.currentRole;
    // The value goes in the field named after the key; an invalid stored value is not shown (it is in needsConfirmation).
    if (f.state === "confirmed" && valid.has(f.key as FactKey)) el[f.key] = parseFactValue(f.key, f.value);
    return el;
  });
  const status = copStatus(extras.queue, extras.servability);
  const meta: Record<string, unknown> = {
    version: extras.version, engine: cop.engine, schemaVersion: cop.schemaVersion, computedAt: cop.computedAt,
    persisted: extras.persisted, stale: extras.stale, refreshStatus: status.refreshStatus, conditions: status.conditions,
  };
  if (extras.compatibility) meta.compatibility = extras.compatibility;
  return { profile, needsConfirmation: computeNeedsConfirmation(cop, extras.facts), facts, meta } as CopResponse;
}
