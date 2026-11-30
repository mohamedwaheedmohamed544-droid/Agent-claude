import type { AgentStatus } from "./types";

/**
 * One definition of what an agent's live status means, used by every page that counts agents (virtual office, agent
 * management, filters), so the numbers agree. Every agent falls in exactly one group; an agent with no presence yet is
 * idle. "Enabled" (lifecycle) is a separate idea and is labelled differently in the UI.
 */
export type PresenceGroup = "working" | "meeting" | "idle" | "error";

export function presenceGroup(status: AgentStatus | string | null | undefined): PresenceGroup {
  switch (status) {
    case "working": case "thinking": case "collaborating": case "waiting": return "working";
    case "meeting": return "meeting";
    case "error": return "error";
    default: return "idle"; // idle, paused, or no presence yet
  }
}

export function countByGroup(statuses: Array<AgentStatus | string | null | undefined>): Record<PresenceGroup, number> {
  const out: Record<PresenceGroup, number> = { working: 0, meeting: 0, idle: 0, error: 0 };
  for (const s of statuses) out[presenceGroup(s)]++;
  return out;
}
