import { z } from "zod";
import { readJson } from "@/lib/api";
import { adminRoute } from "@/lib/admin-panel/route";
import { ownerActor, SkillKey, SKILLS_HEAVY } from "@/lib/admin-panel/skills-api";
import { runVersionTests } from "@/lib/skills/governance";

export const maxDuration = 300;

/** Testing Center: runs every test case of a version's executable contract (billed to the platform workspace). */
export const POST = adminRoute(async ({ req, ip, params }) => {
  const key = SkillKey.parse(params.key);
  const b = z.object({ version: z.number().int().min(1) }).strict().parse(await readJson(req));
  return runVersionTests(null, key, b.version, ownerActor(ip, "test run"));
}, { rate: SKILLS_HEAVY });
