import { z } from "zod";
import { readJson, workspaceRoute } from "@/lib/api";
import { audit } from "@/lib/audit";
import { AppError, notFound } from "@/lib/errors";
import { OAuthFlowError, createAuthorization } from "@/lib/integrations/oauth";
import { isOAuthProvider, requestOrigin } from "@/lib/integrations/providers";
import { ApiKeyConnectError, connectApiKey, isApiKeyProvider } from "@/lib/integrations/apikey";

const ApiKeyBody = z.object({ token: z.string().min(1).max(500) }).strict();

export const dynamic = "force-dynamic";

/**
 * Connects an integration (admins/owners only). OAuth providers: returns the consent URL for the browser to open.
 * API-key providers: verifies and stores the submitted token.
 */
export const POST = workspaceRoute(async ({ req, params, workspaceId, user, ip }) => {
  const provider = params.provider;
  if (isApiKeyProvider(provider)) {
    // API-key connector: verify the token against the provider, then store it encrypted. The token is never echoed or logged.
    const { token } = ApiKeyBody.parse(await readJson(req));
    try {
      const { accountLabel } = await connectApiKey(workspaceId, provider, token, user.id);
      await audit({ workspaceId, userId: user.id, actorType: "user", action: "integration.connected", targetType: "integration", targetId: provider, metadata: { kind: "api_key", accountLabel }, ip });
      return { connected: true, accountLabel };
    } catch (e) {
      if (e instanceof ApiKeyConnectError) throw new AppError(e.code === "invalid_token" ? 400 : 503, e.code, e.message);
      throw e;
    }
  }
  if (!isOAuthProvider(provider)) throw notFound("Unknown integration provider");
  try {
    const { authorizeUrl } = await createAuthorization({ workspaceId, userId: user.id, provider, origin: requestOrigin(req) });
    await audit({ workspaceId, userId: user.id, actorType: "user", action: "integration.connect_started", targetType: "integration", targetId: provider, ip });
    return { authorizeUrl };
  } catch (e) {
    if (e instanceof OAuthFlowError) throw new AppError(e.code === "not_configured" || e.code === "encryption_key_missing" ? 503 : 400, e.code, e.message);
    throw e;
  }
}, { minRole: "admin", rate: { limit: 20, windowSec: 60, bucket: "integration-connect" } });
