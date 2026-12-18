import { queryOne } from "@/lib/db";
import { settings, redemption, digest, opaque } from "@/lib/mcp/oauth";
export async function POST(req: Request) {
  const cfg = settings();
  if (!cfg) return new Response(null, { status: 404 });
  const headers = { "Cache-Control": "no-store", Pragma: "no-cache" };
  const invalid = () => Response.json({ error: "invalid_grant" }, { status: 400, headers });
  if (req.headers.get("content-type")?.split(";")[0] !== "application/x-www-form-urlencoded" ||
      Number(req.headers.get("content-length") ?? Infinity) > 8192) return invalid();
  const args = redemption(new URLSearchParams(await req.text()), cfg);
  if (!args) return invalid();
  const token = opaque();
  const row = await queryOne<{ scope: string }>(
    `UPDATE assistant_grants SET code_hash=NULL, token_hash=$6, expires_at=now()+interval '1 hour'
     WHERE code_hash=$1 AND challenge=$2 AND client_id=$3 AND redirect_uri=$4 AND resource=$5
       AND expires_at>now() AND token_hash IS NULL RETURNING scope`, [...args, digest(token)]);
  return row ? Response.json({ access_token: token, token_type: "Bearer", expires_in: 3600, scope: row.scope }, { headers }) : invalid();
}
