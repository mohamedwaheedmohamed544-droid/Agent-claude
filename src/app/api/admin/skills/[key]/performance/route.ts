import { z } from "zod";
import { adminRoute } from "@/lib/admin-panel/route";
import { SkillKey, SKILLS_READ } from "@/lib/admin-panel/skills-api";
import { skillCompatibility, skillPerformance } from "@/lib/skills/evaluation";

/** One skill's quality evidence: performance, agent and model compatibility, failure kinds, failing field names. */
export const GET = adminRoute(async ({ req, params }) => {
  const key = SkillKey.parse(params.key);
  const days = z.coerce.number().int().min(1).max(365).catch(90).parse(new URL(req.url).searchParams.get("days") ?? 90);
  const [performance] = await skillPerformance(days, key);
  return { days, performance: performance ?? null, ...(await skillCompatibility(key, days)) };
}, { rate: SKILLS_READ });
