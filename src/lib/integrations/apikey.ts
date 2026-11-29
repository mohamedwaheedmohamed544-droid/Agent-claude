/**
 * API-key (private app token) connectors. A workspace admin pastes a token once; it is verified against the
 * provider, encrypted at rest (AES-256-GCM, same as OAuth tokens) and never returned by any API or written to logs.
 * Tool handlers read it through `apiKeyToken`, which refuses when the connection is missing or marked as failing.
 */
import { query, queryOne } from "../db";
import { decryptSecret, encryptSecret, hasEncryptionKey, redactSecrets } from "../security/crypto";
import { IntegrationNotConnectedError, IntegrationReconnectRequiredError } from "./errors";

export const API_KEY_PROVIDERS = ["hubspot"] as const;
export type ApiKeyProviderId = (typeof API_KEY_PROVIDERS)[number];
export const isApiKeyProvider = (p: string): p is ApiKeyProviderId => (API_KEY_PROVIDERS as readonly string[]).includes(p);

export class ApiKeyConnectError extends Error {
  constructor(public code: "invalid_token" | "provider_unavailable" | "encryption_key_missing", message: string) { super(message); }
}

interface ApiKeyProviderConfig {
  name: string;
  /** Format check before any network call (rejects obvious paste mistakes). */
  tokenPattern: RegExp;
  /** Harmless read call that proves the token works; returns an account label. */
  verify: (token: string) => Promise<string | null>;
}

export const hubspotBase = () => (process.env.HUBSPOT_API_BASE || "https://api.hubapi.com").replace(/\/+$/, "");

const CONFIG: Record<ApiKeyProviderId, ApiKeyProviderConfig> = {
  hubspot: {
    name: "HubSpot CRM",
    tokenPattern: /^[A-Za-z0-9_-]{20,200}$/,
    async verify(token) {
      let res: Response;
      try {
        res = await fetch(`${hubspotBase()}/account-info/v3/details`, { headers: { authorization: `Bearer ${token}` }, signal: AbortSignal.timeout(15_000) });
      } catch (e) {
        throw new ApiKeyConnectError("provider_unavailable", `HubSpot could not be reached: ${(e as Error).message}`);
      }
      if (res.status === 401 || res.status === 403) throw new ApiKeyConnectError("invalid_token", "HubSpot rejected this token. Use a private app access token with CRM contacts and deals scopes.");
      if (!res.ok) throw new ApiKeyConnectError("provider_unavailable", `HubSpot returned HTTP ${res.status}. Try again shortly.`);
      const j = (await res.json().catch(() => ({}))) as { portalId?: number; uiDomain?: string };
      return j.portalId ? `Portal ${j.portalId}` : null;
    },
  },
};

export const apiKeyProviderName = (p: ApiKeyProviderId) => CONFIG[p].name;

/** Verifies and stores a token (upsert). Throws ApiKeyConnectError with a user-facing message on failure. */
export async function connectApiKey(workspaceId: string, provider: ApiKeyProviderId, token: string, userId: string | null): Promise<{ accountLabel: string | null }> {
  if (!hasEncryptionKey()) throw new ApiKeyConnectError("encryption_key_missing", "NEXUS_ENCRYPTION_KEY is not configured, so credentials cannot be stored safely.");
  const t = token.trim();
  if (!CONFIG[provider].tokenPattern.test(t)) throw new ApiKeyConnectError("invalid_token", "That does not look like a valid access token.");
  const accountLabel = await CONFIG[provider].verify(t);
  await query(
    `INSERT INTO integrations(workspace_id, provider, status, account_label, scopes, encrypted_tokens, token_expires_at, connected_by, last_error, kind, last_checked_at)
     VALUES ($1,$2,'connected',$3,'{}',$4,NULL,$5,NULL,'api_key',now())
     ON CONFLICT (workspace_id, provider) DO UPDATE SET status='connected', account_label=EXCLUDED.account_label, encrypted_tokens=EXCLUDED.encrypted_tokens,
       connected_by=EXCLUDED.connected_by, last_error=NULL, kind='api_key', last_checked_at=now(), updated_at=now()`,
    [workspaceId, provider, accountLabel, encryptSecret(JSON.stringify({ access_token: t })), userId],
  );
  return { accountLabel };
}

export async function apiKeyToken(workspaceId: string, provider: ApiKeyProviderId): Promise<string> {
  const row = await queryOne<{ status: string; encrypted_tokens: string | null }>(
    "SELECT status, encrypted_tokens FROM integrations WHERE workspace_id=$1 AND provider=$2", [workspaceId, provider]);
  if (!row?.encrypted_tokens || row.status === "disconnected" || row.status === "pending") throw new IntegrationNotConnectedError(provider);
  if (row.status === "error") throw new IntegrationReconnectRequiredError(provider);
  const parsed = JSON.parse(decryptSecret(row.encrypted_tokens)) as { access_token?: string };
  if (!parsed.access_token) throw new IntegrationReconnectRequiredError(provider);
  return parsed.access_token;
}

/** Marks the connection as needing a new token (the provider rejected the stored one). */
export async function markApiKeyRejected(workspaceId: string, provider: ApiKeyProviderId, message: string): Promise<void> {
  await query("UPDATE integrations SET status='error', last_error=$3, last_checked_at=now(), updated_at=now() WHERE workspace_id=$1 AND provider=$2",
    [workspaceId, provider, redactSecrets(message).slice(0, 500)]);
}

export async function disconnectApiKey(workspaceId: string, provider: ApiKeyProviderId): Promise<{ removed: boolean }> {
  const r = await queryOne("DELETE FROM integrations WHERE workspace_id=$1 AND provider=$2 RETURNING id", [workspaceId, provider]);
  return { removed: Boolean(r) };
}

/** Re-verifies the stored token. Rejection marks the connection as failing; network errors do not. */
export async function testApiKey(workspaceId: string, provider: ApiKeyProviderId): Promise<{ ok: boolean; latencyMs: number; account: string | null; error?: string }> {
  const started = Date.now();
  try {
    const row = await queryOne<{ encrypted_tokens: string | null }>("SELECT encrypted_tokens FROM integrations WHERE workspace_id=$1 AND provider=$2", [workspaceId, provider]);
    if (!row?.encrypted_tokens) return { ok: false, latencyMs: 0, account: null, error: "Integration is not connected" };
    const token = (JSON.parse(decryptSecret(row.encrypted_tokens)) as { access_token: string }).access_token;
    const account = await CONFIG[provider].verify(token);
    await query("UPDATE integrations SET status='connected', last_error=NULL, last_checked_at=now(), account_label=COALESCE($3, account_label), updated_at=now() WHERE workspace_id=$1 AND provider=$2",
      [workspaceId, provider, account]);
    return { ok: true, latencyMs: Date.now() - started, account };
  } catch (e) {
    const msg = redactSecrets(e instanceof Error ? e.message : String(e)).slice(0, 300);
    if (e instanceof ApiKeyConnectError && e.code === "invalid_token") await markApiKeyRejected(workspaceId, provider, msg);
    else await query("UPDATE integrations SET last_error=$3, last_checked_at=now() WHERE workspace_id=$1 AND provider=$2", [workspaceId, provider, msg]);
    return { ok: false, latencyMs: Date.now() - started, account: null, error: msg };
  }
}
