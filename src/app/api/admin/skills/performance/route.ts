import { z } from "zod";
import { adminRoute } from "@/lib/admin-panel/route";
import { SKILLS_READ } from "@/lib/admin-panel/skills-api";
import { skillPerformance } from "@/lib/skills/evaluation";

/** Skills Intelligence: quality, feedback, selection and cost per skill (aggregated across workspaces). */
export const GET = adminRoute(async ({ req }) => {
  const days = z.coerce.number().int().min(1).max(365).catch(30).parse(new URL(req.url).searchParams.get("days") ?? 30);
  return { days, skills: await skillPerformance(days) };
}, { rate: SKILLS_READ });
