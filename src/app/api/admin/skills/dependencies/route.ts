import { adminRoute } from "@/lib/admin-panel/route";
import { SKILLS_READ } from "@/lib/admin-panel/skills-api";
import { dependencyGraph } from "@/lib/skills/admin";

/** Dependency Management: the prerequisite graph of the global library and any broken links. */
export const GET = adminRoute(async () => dependencyGraph(), { rate: SKILLS_READ });
