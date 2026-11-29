/**
 * Connection health monitoring: re-verifies connected integrations with a harmless read call. A rejected credential
 * marks the connection as needing reconnection (so agents stop trying and admins see it); transient failures only
 * record the error and check time.
 */
import { query } from "../db";
import { testConnection } from "./oauth";
import { isApiKeyProvider, testApiKey } from "./apikey";
import { isOAuthProvider } from "./providers";

export const HEALTH_INTERVAL_HOURS = 6;

export async function checkIntegrationHealth(limit = 20, workspaceId?: string): Promise<Array<{ workspaceId: string; provider: string; ok: boolean }>> {
  const rows = await query<{ workspace_id: string; provider: string }>(
    `SELECT workspace_id, provider FROM integrations
      WHERE encrypted_tokens IS NOT NULL AND status IN ('connected','error') AND ($2::uuid IS NULL OR workspace_id=$2)
        AND (last_checked_at IS NULL OR last_checked_at < now() - make_interval(hours => $3))
      ORDER BY last_checked_at NULLS FIRST LIMIT $1`, [limit, workspaceId ?? null, workspaceId ? 0 : HEALTH_INTERVAL_HOURS]);
  const out: Array<{ workspaceId: string; provider: string; ok: boolean }> = [];
  for (const r of rows) {
    let ok = false;
    if (isApiKeyProvider(r.provider)) {
      ok = (await testApiKey(r.workspace_id, r.provider)).ok; // records status, error and check time itself
    } else if (isOAuthProvider(r.provider)) {
      const res = await testConnection(r.workspace_id, r.provider); // a dead grant is marked 'error' by the token layer
      ok = res.ok;
      await query(
        `UPDATE integrations SET last_checked_at=now(), last_error=CASE WHEN $3 THEN NULL ELSE $4 END,
           status=CASE WHEN $3 AND status='error' THEN 'connected' ELSE status END, updated_at=now()
          WHERE workspace_id=$1 AND provider=$2`, [r.workspace_id, r.provider, ok, res.error ?? null]);
    }
    out.push({ workspaceId: r.workspace_id, provider: r.provider, ok });
  }
  return out;
}
