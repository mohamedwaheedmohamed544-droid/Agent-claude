/**
 * Cron tick: jobs run independently, every failure is recorded and visible, and a failed critical job makes the run
 * fail (HTTP 500) instead of reporting success. Runner tests are pure; the route test uses the real database.
 */
import { afterEach, describe, expect, it, vi } from "vitest";
import { NextRequest } from "next/server";
import { cronHttpStatus, runCronJobs } from "@/lib/cron";

const quiet = () => {
  const spies = [vi.spyOn(console, "error").mockImplementation(() => {}), vi.spyOn(console, "warn").mockImplementation(() => {}), vi.spyOn(console, "info").mockImplementation(() => {})];
  return { error: spies[0], restore: () => spies.forEach((s) => s.mockRestore()) };
};

describe("runCronJobs", () => {
  it("all jobs succeed → ok / 200, results kept", async () => {
    const q = quiet();
    const s = await runCronJobs([{ name: "a", critical: true, run: async () => [1, 2] }, { name: "b", critical: false, run: async () => "x" }]);
    q.restore();
    expect(s).toMatchObject({ status: "ok", failedJobs: [], failedCriticalJobs: [], results: { a: [1, 2], b: "x" } });
    expect(cronHttpStatus(s)).toBe(200);
  });

  it("a failing job does not stop later jobs; non-critical failure → partial / 200", async () => {
    const q = quiet();
    const ran: string[] = [];
    const s = await runCronJobs([
      { name: "prune", critical: false, run: async () => { ran.push("prune"); throw new Error("disk full"); } },
      { name: "later", critical: true, run: async () => { ran.push("later"); return 1; } },
    ]);
    q.restore();
    expect(ran).toEqual(["prune", "later"]);
    expect(s).toMatchObject({ status: "partial", failedJobs: ["prune"], failedCriticalJobs: [] });
    expect(s.jobs[0]).toMatchObject({ name: "prune", ok: false, error: "disk full" });
    expect(cronHttpStatus(s)).toBe(200);
  });

  it("a failing critical job → failed / 500, logged with the job name; secrets in errors are redacted", async () => {
    const q = quiet();
    const s = await runCronJobs([
      { name: "schedules", critical: true, run: async () => { throw new Error("connection to postgres://user:hunter2@db failed, key sk-ant-api03-abcdefghijklmnopqrstuvwxyz0123456789"); } },
      { name: "after", critical: false, run: async () => 1 },
    ]);
    const logged = q.error.mock.calls.map((c) => String(c[0]));
    q.restore();
    expect(s).toMatchObject({ status: "failed", failedJobs: ["schedules"], failedCriticalJobs: ["schedules"], results: { after: 1 } });
    expect(cronHttpStatus(s)).toBe(500);
    expect(s.jobs[0].error).not.toContain("abcdefghijklmnopqrstuvwxyz0123456789");
    expect(logged.some((l) => l.includes('"msg":"cron.job_failed"') && l.includes('"job":"schedules"'))).toBe(true);
    expect(logged.some((l) => l.includes('"msg":"cron.summary"') && l.includes('"status":"failed"'))).toBe(true);
  });
});

describe("GET /api/cron/tick", () => {
  afterEach(() => { vi.restoreAllMocks(); vi.resetModules(); vi.doUnmock("@/lib/orchestrator/engine"); });
  const call = async () => {
    process.env.CRON_SECRET = "test-cron-secret";
    const { GET } = await import("@/app/api/cron/tick/route");
    return GET(new NextRequest("http://localhost/api/cron/tick", { headers: { authorization: "Bearer test-cron-secret" } }));
  };

  it("refuses without the secret", async () => {
    process.env.CRON_SECRET = "test-cron-secret";
    const { GET } = await import("@/app/api/cron/tick/route");
    expect((await GET(new NextRequest("http://localhost/api/cron/tick"))).status).toBe(401);
  });

  it("healthy run → 200 with every job listed as ok", async () => {
    const q = quiet();
    const res = await call();
    q.restore();
    const body = await res.json();
    expect(res.status).toBe(200);
    expect(body.status).toBe("ok");
    expect(body.jobs.map((j: { name: string }) => j.name)).toEqual(expect.arrayContaining(["resume_stale_tasks", "schedules", "expire_approvals", "workspace_purge", "retention", "prune_admin_sessions"]));
    expect(body.jobs.every((j: { ok: boolean }) => j.ok)).toBe(true);
  }, 60_000);

  it("a failing critical job → 500, listed, and the other jobs still ran", async () => {
    vi.doMock("@/lib/orchestrator/engine", async (orig) => ({ ...(await orig<typeof import("@/lib/orchestrator/engine")>()), resumeStaleTasks: async () => { throw new Error("simulated outage"); } }));
    const q = quiet();
    const res = await call();
    q.restore();
    const body = await res.json();
    expect(res.status).toBe(500);
    expect(body).toMatchObject({ status: "failed", failedJobs: ["resume_stale_tasks"], failedCriticalJobs: ["resume_stale_tasks"] });
    expect(body.jobs.filter((j: { ok: boolean }) => j.ok).length).toBe(body.jobs.length - 1);
  }, 60_000);
});
