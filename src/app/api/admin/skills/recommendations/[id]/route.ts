import { z } from "zod";
import { readJson } from "@/lib/api";
import { adminRoute } from "@/lib/admin-panel/route";
import { ownerActor, Reason, SKILLS_HEAVY } from "@/lib/admin-panel/skills-api";
import { decideRecommendation, generateFromRecommendation } from "@/lib/skills/factory/gaps";
import { draftImprovement } from "@/lib/skills/evaluation";

export const maxDuration = 300;

/** accept / dismiss a recommendation; generate a new draft skill (gap) or an improvement draft (improve / reselect). */
export const POST = adminRoute(async ({ req, ip, params }) => {
  const id = z.string().uuid().parse(params.id);
  const b = z.object({ action: z.enum(["accept", "dismiss", "generate", "draft_improvement"]), reason: Reason }).strict().parse(await readJson(req));
  const actor = ownerActor(ip, b.reason);
  if (b.action === "generate") return generateFromRecommendation(id, actor);
  if (b.action === "draft_improvement") return draftImprovement(id, actor);
  await decideRecommendation(id, b.action === "accept" ? "accepted" : "dismissed", actor);
  return { ok: true };
}, { rate: SKILLS_HEAVY });
