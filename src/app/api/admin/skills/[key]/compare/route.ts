import { z } from "zod";
import { adminRoute } from "@/lib/admin-panel/route";
import { SkillKey, SKILLS_READ } from "@/lib/admin-panel/skills-api";
import { compareVersions } from "@/lib/skills/library";

/** Field-level differences between two versions (?from=&to=). */
export const GET = adminRoute(async ({ req, params }) => {
  const key = SkillKey.parse(params.key);
  const sp = new URL(req.url).searchParams;
  const from = z.coerce.number().int().min(1).parse(sp.get("from"));
  const to = z.coerce.number().int().min(1).parse(sp.get("to"));
  return compareVersions(null, key, from, to);
}, { rate: SKILLS_READ });
