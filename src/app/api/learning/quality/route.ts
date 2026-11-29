import { workspaceRoute } from "@/lib/api";
import { agentQuality, learningInsights } from "@/lib/learning";

export const dynamic = "force-dynamic";

/** Agent quality over the last 30 days and detected patterns that need a person's attention. */
export const GET = workspaceRoute(async ({ workspaceId }) => {
  const agents = await agentQuality(workspaceId, 30);
  return { days: 30, agents, insights: await learningInsights(workspaceId, agents) };
});
