import { readJson, workspaceRoute } from "@/lib/api";
import { saveDraft } from "@/lib/skills/store";

/** Saves the executable definition as the current draft version. */
export const PUT = workspaceRoute(async ({ req, user, role, workspaceId, params, ip }) => {
  const body = (await readJson<{ definition?: unknown }>(req, 128_000)) ?? {};
  return { version: await saveDraft({ workspaceId, userId: user.id, role, key: params.key, definition: body.definition, ip }) };
}, { minRole: "admin", rate: { limit: 60, windowSec: 60, bucket: "skill-draft" } });
