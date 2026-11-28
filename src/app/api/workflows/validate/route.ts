import { readJson, workspaceRoute } from "@/lib/api";
import { validateDefinition } from "@/lib/workflows/store";

/** Live validation for the Workflow Studio (no changes are saved). */
export const POST = workspaceRoute(async ({ req, workspaceId }) => {
  const { issues } = await validateDefinition(workspaceId, ((await readJson(req, 128_000)) as { definition?: unknown }).definition);
  return { valid: issues.length === 0, issues };
}, { minRole: "admin", rate: { limit: 120, windowSec: 60, bucket: "workflows-validate" } });
