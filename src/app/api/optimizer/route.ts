import { workspaceRoute } from "@/lib/api";
import { optimizerReport } from "@/lib/optimizer/report";

export const dynamic = "force-dynamic";

/** Self-optimizing runtime report: savings, learned policy per agent, recent decisions. */
export const GET = workspaceRoute(async ({ workspaceId }) => optimizerReport(workspaceId));
