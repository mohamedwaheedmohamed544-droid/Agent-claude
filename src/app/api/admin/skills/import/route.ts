import { z } from "zod";
import { readJson } from "@/lib/api";
import { adminRoute } from "@/lib/admin-panel/route";
import { ownerActor, Reason, SkillKey, SKILLS_WRITE } from "@/lib/admin-panel/skills-api";
import { importSkill } from "@/lib/skills/factory/import";

export const maxDuration = 120;

const Body = z.object({
  filename: z.string().min(1).max(200), base64: z.string().min(1), asNewVersionOf: SkillKey.optional(), allowSimilar: z.boolean().optional(),
  domainKey: z.string().max(60).optional(), reason: Reason,
}).strict();

/** Imports SKILL.md / skill.json / .zip (≈3 MB through the API) as a draft after validation, screening and duplicate checks. */
export const POST = adminRoute(async ({ req, ip }) => {
  const b = Body.parse(await readJson(req, 4_400_000));
  return importSkill({ scope: null, filename: b.filename, data: Buffer.from(b.base64, "base64"), asNewVersionOf: b.asNewVersionOf, allowSimilar: b.allowSimilar, domainKey: b.domainKey }, ownerActor(ip, b.reason));
}, { rate: SKILLS_WRITE });
