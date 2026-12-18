import { assertAccountActive } from "@/lib/platform/accounts";
import { workspaceRoute, readJson } from "@/lib/api";
import { query } from "@/lib/db";
import { badRequest } from "@/lib/errors";
import { settings, authorization, opaque, digest } from "@/lib/mcp/oauth";

export const GET = workspaceRoute(async ({ user, workspaceId }) => {
  const cfg = settings();
  if (!cfg) return { workspaceId, clients: [] };
  const links = await query<{ client_id: string }>(
    "SELECT DISTINCT client_id FROM assistant_grants WHERE user_id=$1 AND workspace_id=$2 AND expires_at>now() AND token_hash IS NOT NULL",
    [user.id, workspaceId]);
  return { workspaceId, resource: cfg.resource, clients: cfg.clients.map(({ id, name }) =>
    ({ id, name, connected: links.some(l => l.client_id === id) })) };
});

export const POST = workspaceRoute(async ({ req, user, workspaceId, role }) => {
  const cfg = settings();
  const body = await readJson<{ workspaceId: string; action: string; request?: string; clientId?: string }>(req, 12000);
  if (!cfg || req.headers.get("origin") !== cfg.origin || body?.workspaceId !== workspaceId) throw badRequest("Invalid workspace");
  if (body.action === "revoke" && cfg.clients.some(c => c.id === body.clientId)) {
    await query("DELETE FROM assistant_grants WHERE user_id=$1 AND workspace_id=$2 AND client_id=$3",
      [user.id, workspaceId, body.clientId]);
    return { revoked: true };
  }
  const request = authorization(new URLSearchParams(body.request), cfg);
  if (!request || (role === "viewer" && request.scope.split(" ").includes("tasks:draft") && body.action === "allow") || !["allow", "deny"].includes(body.action)) throw badRequest("Invalid connection request");
  const { client, state, scope, challenge } = request;
  const redirect = new URL(client.redirect);
  redirect.searchParams.set("state", state);
  redirect.searchParams.set("iss", cfg.origin);
  if (body.action === "allow") {
    // Suspended users may still deny or revoke access. Only active accounts may issue codes.
    await assertAccountActive(workspaceId);
    await query("DELETE FROM assistant_grants WHERE user_id=$1 AND workspace_id=$2 AND expires_at<=now()", [user.id, workspaceId]);
    const code = opaque();
    await query(`INSERT INTO assistant_grants(user_id,workspace_id,client_id,redirect_uri,resource,scope,challenge,code_hash,expires_at)
      VALUES($1,$2,$3,$4,$5,$6,$7,$8,now()+interval '2 minutes')`,
      [user.id, workspaceId, client.id, client.redirect, cfg.resource, scope, challenge, digest(code)]);
    redirect.searchParams.set("code", code);
  } else redirect.searchParams.set("error", "access_denied");
  return Response.json({ redirect: redirect.href }, { headers: { "Cache-Control": "no-store" } });
}, { minRole: "viewer", allowWhenSuspended: true, rate: { bucket: "assistant-consent", limit: 20, windowSec: 60 } });
