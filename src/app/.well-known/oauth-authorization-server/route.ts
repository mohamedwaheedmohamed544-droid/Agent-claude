import { settings, scopes } from "@/lib/mcp/oauth";
export const dynamic = "force-dynamic";
export function GET() {
  const cfg = settings();
  if (!cfg) return new Response(null, { status: 404 });
  return Response.json({ issuer: cfg.origin, authorization_endpoint: cfg.origin + "/integrations",
    authorization_response_iss_parameter_supported: true,
    token_endpoint: cfg.origin + "/api/mcp-token", response_types_supported: ["code"],
    grant_types_supported: ["authorization_code"], token_endpoint_auth_methods_supported: ["none"],
    code_challenge_methods_supported: ["S256"], scopes_supported: scopes });
}
