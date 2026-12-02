import { z } from "zod";
import { adminRoute } from "@/lib/admin-panel/route";
import { SKILLS_READ } from "@/lib/admin-panel/skills-api";
import { skillsAnalytics } from "@/lib/skills/admin";

/** Performance analytics across workspaces (aggregates only). */
export const GET = adminRoute(async ({ req }) => skillsAnalytics(z.coerce.number().int().min(1).max(365).catch(30).parse(new URL(req.url).searchParams.get("days") ?? 30)), { rate: SKILLS_READ });
