import { publicRoute, readJson } from "@/lib/api";
import { fireTrigger } from "@/lib/workflows/triggers";

export const dynamic = "force-dynamic";

/**
 * Inbound webhook: starts a published workflow. Authenticate with
 *   Authorization: Bearer <secret>   (or X-Nexus-Secret: <secret>)
 * Body: {"inputs": {"key": "value"}} or a flat JSON object of input values.
 * Called by external systems, so it is exempt from the browser same-origin check; the secret is the credential.
 */
export const POST = publicRoute(async ({ req, params, ip }) => {
  const secret = req.headers.get("authorization")?.replace(/^Bearer\s+/i, "").trim() || req.headers.get("x-nexus-secret")?.trim() || null;
  const body = await readJson(req, 32_000).catch(() => ({}));
  const r = await fireTrigger({ triggerId: params.triggerId, secret, body, ip });
  return Response.json({ accepted: true, taskId: r.taskId }, { status: 202 });
}, { csrf: false, rate: { limit: 30, windowSec: 60, bucket: "workflow-hook" } });
