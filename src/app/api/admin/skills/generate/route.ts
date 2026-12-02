import { z } from "zod";
import { readJson } from "@/lib/api";
import { adminRoute } from "@/lib/admin-panel/route";
import { ownerActor, Reason, SKILLS_HEAVY } from "@/lib/admin-panel/skills-api";
import { generateSkill } from "@/lib/skills/factory/generate";

export const maxDuration = 300;

/** AI generation: drafts a skill from a description (billed to the configured platform workspace). */
export const POST = adminRoute(async ({ req, ip }) => {
  const b = z.object({ brief: z.string().trim().min(20).max(4000), domainKey: z.string().max(60).optional(), allowSimilar: z.boolean().optional(), reason: Reason }).strict().parse(await readJson(req));
  return generateSkill({ scope: null, brief: b.brief, domainKey: b.domainKey, allowSimilar: b.allowSimilar }, ownerActor(ip, b.reason));
}, { rate: SKILLS_HEAVY });
