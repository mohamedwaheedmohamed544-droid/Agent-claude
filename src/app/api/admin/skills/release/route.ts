import { z } from "zod";
import { readJson } from "@/lib/api";
import { adminRoute } from "@/lib/admin-panel/route";
import { ownerActor, Reason, SkillKey, SKILLS_HEAVY } from "@/lib/admin-panel/skills-api";
import { RELEASE_LIMIT, releaseSkills } from "@/lib/skills/governance";

export const maxDuration = 300;

const Body = z.object({
  keys: z.array(SkillKey).min(1).max(RELEASE_LIMIT), acknowledgeFindings: z.boolean().optional(), makeAvailable: z.boolean().optional(), reason: Reason,
}).strict();

/** Bulk release: submit → approve → activate (and optionally make available) for up to 50 global skills, recorded per skill. */
export const POST = adminRoute(async ({ req, ip }) => {
  const b = Body.parse(await readJson(req));
  return releaseSkills({ keys: b.keys, acknowledgeFindings: b.acknowledgeFindings, makeAvailable: b.makeAvailable }, ownerActor(ip, b.reason));
}, { rate: SKILLS_HEAVY });
