import { z } from "zod";
import { readJson } from "@/lib/api";
import { adminRoute } from "@/lib/admin-panel/route";
import { SKILLS_READ, SKILLS_WRITE } from "@/lib/admin-panel/skills-api";
import { analyzeGaps, listRecommendations } from "@/lib/skills/factory/gaps";

export const GET = adminRoute(async ({ req }) => {
  const s = new URL(req.url).searchParams.get("status");
  return { recommendations: await listRecommendations(s === "proposed" || s === "accepted" || s === "dismissed" ? s : undefined) };
}, { rate: SKILLS_READ });

/** Runs capability-gap analysis now (consenting workspaces only; aggregates only). */
export const POST = adminRoute(async ({ req }) => {
  z.object({ action: z.literal("analyze") }).strict().parse(await readJson(req));
  return analyzeGaps({ force: true });
}, { rate: SKILLS_WRITE });
