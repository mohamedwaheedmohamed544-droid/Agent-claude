import { z } from "zod";
import { readJson } from "@/lib/api";
import { adminRoute } from "@/lib/admin-panel/route";
import { SKILLS_READ, SKILLS_WRITE } from "@/lib/admin-panel/skills-api";
import { analyzeGaps, listRecommendations } from "@/lib/skills/factory/gaps";
import { analyzePerformance } from "@/lib/skills/evaluation";

export const GET = adminRoute(async ({ req }) => {
  const s = new URL(req.url).searchParams.get("status");
  return { recommendations: await listRecommendations(s === "proposed" || s === "accepted" || s === "dismissed" ? s : undefined) };
}, { rate: SKILLS_READ });

/** Runs capability-gap analysis ("analyze") or performance analysis ("analyze_performance") now; aggregates only. */
export const POST = adminRoute(async ({ req }) => {
  const b = z.object({ action: z.enum(["analyze", "analyze_performance"]) }).strict().parse(await readJson(req));
  return b.action === "analyze" ? analyzeGaps({ force: true }) : analyzePerformance({ force: true });
}, { rate: SKILLS_WRITE });
