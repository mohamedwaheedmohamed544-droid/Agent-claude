/**
 * Platform health (Super Admin blueprint, Phase 1 step 6): infrastructure and platform-wide signals, moved out of the
 * customer's workspace health. Shows which settings are present, never their values.
 *
 * Customers keep a workspace view (their queue, their errors, their AI providers' availability); the database server,
 * deployment configuration, runtime and encryption keys are the platform's business and only appear here.
 */
import { query, queryOne } from "../db";
import { isMockMode, verifyModelAccess } from "../ai/llm";
import { providerHealth } from "../ai/provider-health";
import { parseSettings } from "../settings";
import { hasEncryptionKey } from "../security/crypto";
import { keyStatus } from "../security/key-rotation";

/** Deployment settings whose presence (never value) is reported. */
const CONFIG_KEYS = [
  "DATABASE_URL", "NEXUS_ENCRYPTION_KEY", "NEXUS_ENCRYPTION_KEYS_PREVIOUS", "CRON_SECRET",
  "ANTHROPIC_API_KEY", "ANTHROPIC_MODEL", "ANTHROPIC_FALLBACK_MODEL", "OPENAI_API_KEY", "GEMINI_API_KEY", "VOYAGE_API_KEY",
  "GOOGLE_CLIENT_ID", "MICROSOFT_CLIENT_ID", "ADMIN_PANEL_USERNAME", "ADMIN_PANEL_PASSWORD", "ADMIN_PANEL_SETUP_CODE",
] as const;

export function configurationPresence(env: Record<string, string | undefined> = process.env): Record<string, boolean> {
  return Object.fromEntries(CONFIG_KEYS.map((k) => [k, k === "NEXUS_ENCRYPTION_KEY" ? hasEncryptionKey() : Boolean(env[k])]));
}

export async function platformHealth(opts: { force?: boolean; includeEncryption: boolean }) {
  const started = Date.now();
  const db = await queryOne<{ version: string; vector: string | null; migrations: number; size: string; connections: number }>(
    `SELECT split_part(version(), ' ', 2) AS version, (SELECT extversion FROM pg_extension WHERE extname='vector') AS vector,
            (SELECT count(*)::int FROM schema_migrations) AS migrations, pg_size_pretty(pg_database_size(current_database())) AS size,
            (SELECT count(*)::int FROM pg_stat_activity WHERE datname = current_database()) AS connections`);
  const latencyMs = Date.now() - started;
  const defaults = parseSettings({}); // the platform's default model registry, not any workspace's policy
  const [models, providers] = await Promise.all([verifyModelAccess(Boolean(opts.force)), providerHealth(defaults, Boolean(opts.force))]);

  const queue = await queryOne<{ running: number; planned: number; waitingApproval: number; paused: number; stalled: number; stalledWorkspaces: number }>(
    `SELECT count(*) FILTER (WHERE status='running')::int AS running, count(*) FILTER (WHERE status='planned')::int AS planned,
            count(*) FILTER (WHERE status='waiting_approval')::int AS "waitingApproval", count(*) FILTER (WHERE status='paused')::int AS paused,
            count(*) FILTER (WHERE ${STALLED})::int AS stalled,
            count(DISTINCT workspace_id) FILTER (WHERE ${STALLED})::int AS "stalledWorkspaces"
       FROM tasks`);
  const activity24h = await queryOne<{ completed: number; failed: number; aiCalls: number; aiFailures: number; costUsd: number }>(
    `SELECT (SELECT count(*)::int FROM tasks WHERE status='completed' AND completed_at > now() - interval '24 hours') AS completed,
            (SELECT count(*)::int FROM tasks WHERE status='failed' AND updated_at > now() - interval '24 hours') AS failed,
            count(*)::int AS "aiCalls", count(*) FILTER (WHERE NOT success)::int AS "aiFailures", coalesce(sum(cost_usd), 0)::float8 AS "costUsd"
       FROM usage_records WHERE created_at > now() - interval '24 hours'`);
  const serverErrors = await query<{ route: string; status: number; n: number; workspaces: number }>(
    `SELECT route, status, count(*)::int AS n, count(DISTINCT workspace_id)::int AS workspaces FROM api_request_logs
      WHERE created_at > now() - interval '24 hours' AND status >= 500 GROUP BY route, status ORDER BY n DESC LIMIT 15`);

  return {
    database: { ok: true, latencyMs, ...db },
    ai: { mode: isMockMode() ? "mock" as const : "live" as const, ...models, providers: providers.map(({ provider, label, configured, reachable, error, models: m }) => ({ provider, label, configured, reachable, error, models: m })) },
    queue,
    activity24h: activity24h && { ...activity24h, costUsd: Number(activity24h.costUsd) },
    serverErrors24h: serverErrors,
    configuration: configurationPresence(),
    runtime: { node: process.version, region: process.env.VERCEL_REGION ?? null, env: process.env.VERCEL_ENV ?? process.env.NODE_ENV ?? null },
    // Key ids are one-way fingerprints, never key material.
    encryption: !opts.includeEncryption ? null : await keyStatus().then((k) => ({ configured: k.configured, currentKeyId: k.currentKeyId, previousKeys: k.previousKeyIds.length, pendingReencryption: k.pending, unknownKey: k.unknownKey })).catch(() => null),
  };
}

/** A running/planned task whose lease has lapsed and that has not moved for 2 minutes. */
const STALLED = "status IN ('planned','running') AND (locked_until IS NULL OR locked_until < now()) AND updated_at < now() - interval '2 minutes'";
