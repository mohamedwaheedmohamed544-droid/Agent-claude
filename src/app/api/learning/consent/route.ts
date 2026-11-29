import { z } from "zod";
import { readJson, workspaceRoute } from "@/lib/api";
import { CENTRAL_SCOPES, consentState, setConsent } from "@/lib/learning";

export const dynamic = "force-dynamic";

export const GET = workspaceRoute(async ({ workspaceId }) => consentState(workspaceId));

const Body = z.object({ enabled: z.boolean(), scopes: z.array(z.enum(CENTRAL_SCOPES)).max(CENTRAL_SCOPES.length).default([]) }).strict();

/** Owner-only decision on contributing to central platform learning (recorded with history; nothing is transmitted). */
export const POST = workspaceRoute(async ({ req, workspaceId, user, role, ip }) => {
  const b = Body.parse(await readJson(req));
  return setConsent(workspaceId, user.id, role, b.enabled, b.enabled ? b.scopes : [], ip);
}, { minRole: "owner" });
