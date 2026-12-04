import { workspaceRoute } from "@/lib/api";
import { activeCapabilities } from "@/lib/capabilities/workspace";

export const dynamic = "force-dynamic";

/**
 * The capabilities this workspace's active agents provide (relevance only: suggested prompts, template order).
 * Any member may read it; it exposes agent names the member can already see on the dashboard and nothing else.
 */
export const GET = workspaceRoute(async ({ workspaceId }) => activeCapabilities(workspaceId));
