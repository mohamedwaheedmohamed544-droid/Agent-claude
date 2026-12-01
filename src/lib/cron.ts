/**
 * Background job runner for the cron tick. Every job runs, in order, whatever happened to the ones before it; each
 * outcome is recorded. The summary says which jobs failed so monitoring sees it:
 *   - status "ok"      every job succeeded                         → HTTP 200
 *   - status "partial" only non-critical jobs failed (housekeeping) → HTTP 200, failures listed
 *   - status "failed"  at least one critical job failed            → HTTP 500 (Vercel marks the cron run failed)
 * One structured log line per failure (cron.job_failed) and one per run (cron.summary).
 */
import { redactSecrets } from "./security/crypto";

export interface CronJob<T = unknown> { name: string; critical: boolean; run: () => Promise<T> }
export interface CronJobOutcome { name: string; critical: boolean; ok: boolean; durationMs: number; error?: string }
export interface CronSummary {
  status: "ok" | "partial" | "failed";
  failedJobs: string[];
  failedCriticalJobs: string[];
  jobs: CronJobOutcome[];
  results: Record<string, unknown>;
}

export async function runCronJobs(jobs: CronJob[], now: () => number = Date.now): Promise<CronSummary> {
  const outcomes: CronJobOutcome[] = [];
  const results: Record<string, unknown> = {};
  for (const j of jobs) {
    const started = now();
    try {
      results[j.name] = await j.run();
      outcomes.push({ name: j.name, critical: j.critical, ok: true, durationMs: now() - started });
    } catch (e) {
      const error = redactSecrets((e instanceof Error ? e.message : String(e)) || "unknown error").slice(0, 300);
      outcomes.push({ name: j.name, critical: j.critical, ok: false, durationMs: now() - started, error });
      console.error(JSON.stringify({ level: "error", msg: "cron.job_failed", job: j.name, critical: j.critical, error }));
    }
  }
  const failed = outcomes.filter((o) => !o.ok);
  const failedCritical = failed.filter((o) => o.critical);
  const summary: CronSummary = {
    status: failedCritical.length ? "failed" : failed.length ? "partial" : "ok",
    failedJobs: failed.map((o) => o.name),
    failedCriticalJobs: failedCritical.map((o) => o.name),
    jobs: outcomes,
    results,
  };
  const line = JSON.stringify({ level: failedCritical.length ? "error" : failed.length ? "warn" : "info", msg: "cron.summary", status: summary.status, failedJobs: summary.failedJobs });
  if (failedCritical.length) console.error(line); else if (failed.length) console.warn(line); else console.info(line);
  return summary;
}

export const cronHttpStatus = (s: CronSummary) => (s.status === "failed" ? 500 : 200);
