import { z } from "zod";
import { readJson } from "@/lib/api";
import { adminRoute } from "@/lib/admin-panel/route";
import { ownerActor, Reason, SkillKey, SKILLS_HEAVY } from "@/lib/admin-panel/skills-api";
import { judgeVersion } from "@/lib/skills/evaluation";

export const maxDuration = 300;

/** Testing Center: runs a version's tests and evaluates their outputs against its evaluation criteria (platform-billed). */
export const POST = adminRoute(async ({ req, ip, params }) => {
  const b = z.object({ version: z.number().int().min(1), reason: Reason }).strict().parse(await readJson(req));
  return judgeVersion(SkillKey.parse(params.key), b.version, ownerActor(ip, b.reason));
}, { rate: SKILLS_HEAVY });
