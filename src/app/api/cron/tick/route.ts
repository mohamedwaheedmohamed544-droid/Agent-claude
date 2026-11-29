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
  const resumed = await resumeStaleTasks(10);
  const schedulesRun = await runDueSchedules(20).catch(() => []);
  // Pending decisions and approved-but-never-executed actions both lapse at expiry (an executing claim is left to
  // the executor's recovery, which knows whether repeating is safe).
  const expired = await query("UPDATE approvals SET status='expired' WHERE status IN ('pending','approved') AND expires_at < now() RETURNING id");
  const integrationsChecked = await checkIntegrationHealth(20).catch(() => []);
  const workspacesDeleted = await purgeDueWorkspaces(5).catch((e) => { console.error("[cron] workspace purge failed", e.message); return []; });
  const retention = await applyRetention().catch((e) => { console.error("[cron] retention failed", e.message); return null; });
  await pruneCache().catch(() => {});
  const reencryption = await reencryptBatch(200).catch((e) => { console.error("[cron] re-encryption failed", e.message); return null; });
  await pruneRateLimits();
  await query("DELETE FROM sessions WHERE expires_at < now()");
  await query("DELETE FROM oauth_states WHERE expires_at < now()");
  await query("DELETE FROM api_request_logs WHERE created_at < now() - interval '30 days'");
  return NextResponse.json({ resumed: resumed.length, approvalsExpired: expired.length, schedulesRun: schedulesRun.length, integrationsChecked: integrationsChecked.length, workspacesDeleted: workspacesDeleted.length, retention, reencryption });
}
