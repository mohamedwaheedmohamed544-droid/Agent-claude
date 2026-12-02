import { adminRoute } from "@/lib/admin-panel/route";
import { SKILLS_READ } from "@/lib/admin-panel/skills-api";
import { query } from "@/lib/db";
import { listImports } from "@/lib/skills/factory/import";
import { listGenerations } from "@/lib/skills/factory/generate";
import { listSources } from "@/lib/skills/factory/acquire";
import { listRecommendations } from "@/lib/skills/factory/gaps";

/** Skills Factory state: recent imports and generations (global library), approved sources, recommendations, gap runs. */
export const GET = adminRoute(async () => ({
  imports: await listImports(null), generations: await listGenerations(null), sources: await listSources(),
  recommendations: await listRecommendations(), gapRuns: await query("SELECT ran_at AS \"ranAt\", workspaces, signals, clusters FROM skill_gap_runs ORDER BY id DESC LIMIT 10"),
}), { rate: SKILLS_READ });
