import { z } from "zod";
import { adminRoute } from "@/lib/admin-panel/route";
import { SkillKey, SKILLS_READ } from "@/lib/admin-panel/skills-api";
import { getSkillVersion } from "@/lib/skills/library";
import { queryOne } from "@/lib/db";

/** One version's full definition (L2), its resources list and its validation/screening/test report. */
export const GET = adminRoute(async ({ params }) => {
  const key = SkillKey.parse(params.key);
  const version = z.coerce.number().int().min(0).parse(params.version);
  const v = await getSkillVersion(null, key, version);
  const report = await queryOne<{ validation: unknown }>("SELECT validation FROM skill_versions WHERE workspace_id IS NULL AND skill_key=$1 AND version=$2", [key, version]);
  return { ...v, report: report?.validation ?? {} };
}, { rate: SKILLS_READ });
