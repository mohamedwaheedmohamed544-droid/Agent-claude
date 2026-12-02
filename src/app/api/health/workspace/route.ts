import { workspaceRoute } from "@/lib/api";
import { query, queryOne } from "@/lib/db";
import { isMockMode, verifyModelAccess } from "@/lib/ai/llm";
import { resolveModels } from "@/lib/ai/models";
import { getWorkspaceSettings } from "@/lib/settings";
import { providerHealth } from "@/lib/ai/provider-health";
import { reliabilityMetrics } from "@/lib/observability";

export const dynamic = "force-dynamic";

/**
 * Workspace health for workspace admins: whether the platform answers, this workspace's AI models and providers under
 * its policy, its task queue, its server errors and its reliability. Infrastructure details (database server,
 * deployment configuration, runtime, encryption keys) are platform matters and live in the platform console
 * (the admin panel).
 */
export const GET = workspaceRoute(async ({ req, workspaceId }) => {
  const force = new URL(req.url).searchParams.get("refresh") === "1";
  const started = Date.now();
  await queryOne("SELECT 1");
  const dbLatency = Date.now() - started;
  const settings = await getWorkspaceSettings(workspaceId);
  const [models, providers] = await Promise.all([verifyModelAccess(force, resolveModels(settings)), providerHealth(settings, force)]);
  const queue = await queryOne(
    `SELECT count(*) FILTER (WHERE status='running')::int AS running, count(*) FILTER (WHERE status='planned')::int AS planned,
            count(*) FILTER (WHERE status='waiting_approval')::int AS "waitingApproval", count(*) FILTER (WHERE status='paused')::int AS paused,
            count(*) FILTER (WHERE status IN ('planned','running') AND (locked_until IS NULL OR locked_until < now()) AND updated_at < now() - interval '2 minutes')::int AS stalled
       FROM tasks WHERE workspace_id=$1`, [workspaceId],
  );
  const errors = await query(
    `SELECT route, status, count(*)::int AS n FROM api_request_logs WHERE created_at > now() - interval '24 hours' AND status >= 500
      AND workspace_id=$1 GROUP BY route, status ORDER BY n DESC LIMIT 10`, [workspaceId],
  );
  const reliability = await reliabilityMetrics(workspaceId);
  return {
    database: { ok: true, latencyMs: dbLatency },
    ai: { mode: isMockMode() ? "mock" : "live", ...models, providers, policy: settings.ai },
    queue,
    recentServerErrors: errors,
    // AI call counts, tokens and provider prices are platform-internal (admin panel); customers see outcomes only.
    reliability: { windowHours: reliability.windowHours, approvals: reliability.approvals, executions: reliability.executions, steps: reliability.steps, workerRecoveries: reliability.workerRecoveries },
  };
}, { minRole: "admin" });
