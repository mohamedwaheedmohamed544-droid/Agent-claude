import { NextResponse, type NextRequest } from "next/server";
import { timingSafeEqual } from "node:crypto";
import { query } from "@/lib/db";
import { DbIdentityError, getVerifiedDbContext } from "@/lib/db-identity";
import { resumeStaleTasks } from "@/lib/orchestrator/engine";
import { pruneRateLimits } from "@/lib/security/rate-limit";
import { runDueSchedules } from "@/lib/schedules/store";
import { checkIntegrationHealth } from "@/lib/integrations/health";
import { applyRetention, purgeDueWorkspaces } from "@/lib/data-lifecycle";
import { pruneCache } from "@/lib/optimizer/cache";
import { reencryptBatch } from "@/lib/security/key-rotation";
import { cronHttpStatus, runCronJobs } from "@/lib/cron";
import { analyzeGaps } from "@/lib/skills/factory/gaps";
import { analyzePerformance } from "@/lib/skills/evaluation";
import { processRenewals } from "@/lib/billing/subscriptions";
import { expireDueLots } from "@/lib/billing/wallets";

export const maxDuration = 300;
export const dynamic = "force-dynamic";

type CronAuthResult =
  | { ok: true }
  | { ok: false; status: 401; code: "unauthorized"; message: "Unauthorized" }
  | { ok: false; status: 403; code: "forbidden_context"; message: "Cron is not authorized in this deployment context" }
  | { ok: false; status: 403; code: "forbidden_target"; message: "Cron is not authorized against this database target" };

function authenticated(req: NextRequest): boolean {
  const secret = process.env.CRON_SECRET;
  if (!secret) return false;
  const got = Buffer.from(req.headers.get("authorization") ?? "");
  const want = Buffer.from(`Bearer ${secret}`);
  return got.length === want.length && timingSafeEqual(got, want);
}

/**
 * Three independent checks, each able to fail on its own, none substituting for another:
 *  1. Authentication — the timing-safe CRON_SECRET comparison (unchanged).
 *  2. Authorization — this deployment must be the authorized Production context (VERCEL_ENV), not merely "has a
 *     cron secret". A Preview/Development deployment with a correctly configured CRON_SECRET must still be denied.
 *  3. Database identity — not read from a value cached at cold start (which could be stale, or never actually set
 *     if no query has run yet in this instance): a real query is forced through query() first, so
 *     getVerifiedDbContext() reflects a connection this request itself just verified live, via
 *     src/lib/db-identity.ts's server-side check — never derived from VERCEL_ENV's own name string a second time.
 *     A correctly configured non-production database must fail here even if steps 1 and 2 both passed.
 * Never exposes which specific check failed in detail to the caller (all three return the same shape of response
 * below); the distinction is for operators via server logs only, and never includes a URL, secret, or row data.
 */
async function authorizeCron(req: NextRequest): Promise<CronAuthResult> {
  if (!authenticated(req)) return { ok: false, status: 401, code: "unauthorized", message: "Unauthorized" };
  if (process.env.VERCEL_ENV !== "production") {
    console.error("[cron] forbidden: deployment context is not production");
    return { ok: false, status: 403, code: "forbidden_context", message: "Cron is not authorized in this deployment context" };
  }
  try {
    await query("SELECT 1"); // forces a live, request-fresh identity verification (src/lib/db-identity.ts) before any job runs
  } catch (e) {
    console.error("[cron] forbidden: database identity verification failed —", e instanceof DbIdentityError ? e.message : "unexpected error");
    return { ok: false, status: 403, code: "forbidden_target", message: "Cron is not authorized against this database target" };
  }
  if (getVerifiedDbContext() !== "production") {
    console.error("[cron] forbidden: verified database context is not production");
    return { ok: false, status: 403, code: "forbidden_target", message: "Cron is not authorized against this database target" };
  }
  return { ok: true };
}

const count = (v: unknown) => (Array.isArray(v) ? v.length : 0);

/**
 * Vercel Cron: resumes stalled tasks, runs schedules, expires approvals, purges workspaces due for deletion, applies
 * retention, re-encrypts, re-checks integration health and prunes old rows. Every job runs even if an earlier one
 * fails; the response lists each job's outcome and is HTTP 500 when a critical job failed (see src/lib/cron.ts).
 */
export async function GET(req: NextRequest) {
  const auth = await authorizeCron(req);
  if (!auth.ok) return NextResponse.json({ error: { code: auth.code, message: auth.message } }, { status: auth.status });
  const summary = await runCronJobs([
    { name: "resume_stale_tasks", critical: true, run: () => resumeStaleTasks(10) },
    { name: "schedules", critical: true, run: () => runDueSchedules(20) },
    // Pending decisions and approved-but-never-executed actions both lapse at expiry (an executing claim is left to
    // the executor's recovery, which knows whether repeating is safe).
    { name: "expire_approvals", critical: true, run: () => query("UPDATE approvals SET status='expired' WHERE status IN ('pending','approved') AND expires_at < now() RETURNING id") },
    // Billing: renew subscriptions whose period ended, then write off expired credits (spending already ignores expired
    // credits, so a late or missed run never lets them be used).
    { name: "billing_renewals", critical: true, run: () => processRenewals(200) },
    { name: "billing_expiry", critical: true, run: () => expireDueLots(500) },
    { name: "workspace_purge", critical: true, run: () => purgeDueWorkspaces(5) },
    { name: "retention", critical: true, run: () => applyRetention() },
    { name: "integration_health", critical: false, run: () => checkIntegrationHealth(20) },
    { name: "reencryption", critical: false, run: () => reencryptBatch(200) },
    { name: "prune_cache", critical: false, run: () => pruneCache() },
    // Skills Factory: capability-gap recommendations (self rate-limited to about once a day; consenting workspaces only).
    { name: "skill_gaps", critical: false, run: () => analyzeGaps() },
    // Skills intelligence: performance-based recommendations (self rate-limited to about once a day; never applied automatically).
    { name: "skill_performance", critical: false, run: () => analyzePerformance() },
    { name: "prune_rate_limits", critical: false, run: () => pruneRateLimits() },
    { name: "prune_sessions", critical: false, run: () => query("DELETE FROM sessions WHERE expires_at < now()") },
    { name: "prune_admin_sessions", critical: false, run: () => query("DELETE FROM admin_panel_sessions WHERE expires_at < now()") },
    { name: "prune_oauth_states", critical: false, run: () => query("DELETE FROM oauth_states WHERE expires_at < now()") },
    { name: "prune_request_logs", critical: false, run: () => query("DELETE FROM api_request_logs WHERE created_at < now() - interval '30 days'") },
  ]);
  const r = summary.results;
  return NextResponse.json({
    status: summary.status,
    failedJobs: summary.failedJobs,
    failedCriticalJobs: summary.failedCriticalJobs,
    jobs: summary.jobs,
    // Counts kept from the previous response shape.
    resumed: count(r.resume_stale_tasks), approvalsExpired: count(r.expire_approvals), schedulesRun: count(r.schedules),
    integrationsChecked: count(r.integration_health), workspacesDeleted: count(r.workspace_purge),
    retention: r.retention ?? null, reencryption: r.reencryption ?? null,
  }, { status: cronHttpStatus(summary) });
}
