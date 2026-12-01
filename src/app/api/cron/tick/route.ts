import { NextResponse, type NextRequest } from "next/server";
import { timingSafeEqual } from "node:crypto";
import { query } from "@/lib/db";
import { resumeStaleTasks } from "@/lib/orchestrator/engine";
import { pruneRateLimits } from "@/lib/security/rate-limit";
import { runDueSchedules } from "@/lib/schedules/store";
import { checkIntegrationHealth } from "@/lib/integrations/health";
import { applyRetention, purgeDueWorkspaces } from "@/lib/data-lifecycle";
import { pruneCache } from "@/lib/optimizer/cache";
import { reencryptBatch } from "@/lib/security/key-rotation";

export const maxDuration = 300;
export const dynamic = "force-dynamic";

function authorized(req: NextRequest): boolean {
  const secret = process.env.CRON_SECRET;
  if (!secret) return false;
  const got = Buffer.from(req.headers.get("authorization") ?? "");
  const want = Buffer.from(`Bearer ${secret}`);
  return got.length === want.length && timingSafeEqual(got, want);
}

/** Vercel Cron: resumes stalled tasks, runs schedules, re-checks integration health, expires approvals, prunes old rows. */
export async function GET(req: NextRequest) {
  if (!authorized(req)) return NextResponse.json({ error: { code: "unauthorized", message: "Unauthorized" } }, { status: 401 });
  // Each job is isolated: one failing job is logged and the others still run.
  const job = async <T>(name: string, fn: () => Promise<T>, fallback: T): Promise<T> => {
    try { return await fn(); } catch (e) { console.error(JSON.stringify({ level: "error", msg: "cron.job_failed", job: name, error: (e as Error).message?.slice(0, 300) })); return fallback; }
  };
  const resumed = await job("resume_stale_tasks", () => resumeStaleTasks(10), [] as string[]);
  const schedulesRun = await job("schedules", () => runDueSchedules(20), [] as string[]);
  // Pending decisions and approved-but-never-executed actions both lapse at expiry (an executing claim is left to
  // the executor's recovery, which knows whether repeating is safe).
  const expired = await job("expire_approvals", () => query("UPDATE approvals SET status='expired' WHERE status IN ('pending','approved') AND expires_at < now() RETURNING id"), []);
  const integrationsChecked = await job("integration_health", () => checkIntegrationHealth(20), [] as unknown[]);
  const workspacesDeleted = await job("workspace_purge", () => purgeDueWorkspaces(5), [] as unknown[]);
  const retention = await job("retention", () => applyRetention(), null);
  await job("prune_cache", () => pruneCache(), undefined);
  const reencryption = await job("reencryption", () => reencryptBatch(200), null);
  await job("prune_rate_limits", () => pruneRateLimits(), undefined);
  await job("prune_sessions", () => query("DELETE FROM sessions WHERE expires_at < now()"), []);
  await job("prune_admin_sessions", () => query("DELETE FROM admin_panel_sessions WHERE expires_at < now()"), []);
  await job("prune_oauth_states", () => query("DELETE FROM oauth_states WHERE expires_at < now()"), []);
  await job("prune_request_logs", () => query("DELETE FROM api_request_logs WHERE created_at < now() - interval '30 days'"), []);
  return NextResponse.json({ resumed: resumed.length, approvalsExpired: expired.length, schedulesRun: schedulesRun.length, integrationsChecked: integrationsChecked.length, workspacesDeleted: workspacesDeleted.length, retention, reencryption });
}
