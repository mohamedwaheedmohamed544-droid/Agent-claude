import { z } from "zod";
import { readJson } from "@/lib/api";
import { adminRoute } from "@/lib/admin-panel/route";
import { ownerActor, Reason, SkillKey, SKILLS_WRITE } from "@/lib/admin-panel/skills-api";
import { acquireFromUrl } from "@/lib/skills/factory/acquire";

export const maxDuration = 120;

/** Fetches a skill from an approved source and imports it as a draft. */
export const POST = adminRoute(async ({ req, ip }) => {
  const b = z.object({ url: z.string().url().max(500), asNewVersionOf: SkillKey.optional(), allowSimilar: z.boolean().optional(), domainKey: z.string().max(60).optional(), reason: Reason }).strict().parse(await readJson(req));
  return acquireFromUrl({ scope: null, url: b.url, asNewVersionOf: b.asNewVersionOf, allowSimilar: b.allowSimilar, domainKey: b.domainKey }, ownerActor(ip, b.reason));
}, { rate: SKILLS_WRITE });
