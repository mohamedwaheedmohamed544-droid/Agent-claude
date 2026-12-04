import { workspaceRoute } from "@/lib/api";
import { activeCapabilities } from "@/lib/capabilities/workspace";
import { AppError } from "@/lib/errors";

export const dynamic = "force-dynamic";

/**
 * The capabilities this workspace's active agents provide (relevance only: suggested prompts, template order).
 * Any member may read it; it exposes agent names the member can already see on the dashboard and nothing else.
 *
 * Refresh contract (review QA-16): the client passes the workspace it believes is current (`?ws=`). If the session
 * resolves to a different workspace (a switch in another tab, a stale page), the request is refused with 409 so a
 * response for one workspace can never be shown in another. The `revision` field changes whenever the workforce or a
 * blueprint changes.
 */
export const GET = workspaceRoute(async ({ req, workspaceId }) => {
  const expected = new URL(req.url).searchParams.get("ws");
  if (expected && expected !== workspaceId) throw new AppError(409, "workspace_changed", "The current workspace changed; reload the page.");
  return activeCapabilities(workspaceId);
});
