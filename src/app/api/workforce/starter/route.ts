import { workspaceRoute } from "@/lib/api";
import { applyStarterWorkforce } from "@/lib/agents/registry";

export const dynamic = "force-dynamic";

/**
 * The customer's explicit choice to start with the general-purpose starter team (WF-1, decision D-P1). Admins only;
 * audited; idempotent; never changes an existing agent or department.
 */
export const POST = workspaceRoute(async ({ workspaceId, user, ip }) => applyStarterWorkforce(workspaceId, user.id, { ip }),
  { minRole: "admin", rate: { limit: 10, windowSec: 60, bucket: "workforce-starter" } });
