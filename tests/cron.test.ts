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
  afterEach(() => {
    vi.restoreAllMocks(); vi.resetModules();
    vi.doUnmock("@/lib/orchestrator/engine"); vi.doUnmock("@/lib/db-identity"); vi.doUnmock("@/lib/db");
    delete process.env.VERCEL; delete process.env.VERCEL_ENV;
  });
  const call = async () => {
    process.env.CRON_SECRET = "test-cron-secret";
    const { GET } = await import("@/app/api/cron/tick/route");
    return GET(new NextRequest("http://localhost/api/cron/tick", { headers: { authorization: "Bearer test-cron-secret" } }));
  };

  it("refuses without the secret (authentication)", async () => {
    process.env.CRON_SECRET = "test-cron-secret";
    const { GET } = await import("@/app/api/cron/tick/route");
    const res = await GET(new NextRequest("http://localhost/api/cron/tick"));
    expect(res.status).toBe(401);
    expect((await res.json()).error.code).toBe("unauthorized");
  });

  it("refuses an incorrect secret (authentication)", async () => {
    process.env.CRON_SECRET = "test-cron-secret";
    const { GET } = await import("@/app/api/cron/tick/route");
    const res = await GET(new NextRequest("http://localhost/api/cron/tick", { headers: { authorization: "Bearer wrong-secret" } }));
    expect(res.status).toBe(401);
    expect((await res.json()).error.code).toBe("unauthorized");
  });

  it("zero maintenance jobs run when authentication fails — the job list is never reached", async () => {
    const engine = await import("@/lib/orchestrator/engine");
    const spy = vi.spyOn(engine, "resumeStaleTasks");
    process.env.CRON_SECRET = "test-cron-secret";
    const { GET } = await import("@/app/api/cron/tick/route");
    await GET(new NextRequest("http://localhost/api/cron/tick", { headers: { authorization: "Bearer wrong-secret" } }));
    expect(spy).not.toHaveBeenCalled();
    spy.mockRestore();
  });

  it("zero maintenance jobs run when authorization (deployment context) fails", async () => {
    const engine = await import("@/lib/orchestrator/engine");
    const spy = vi.spyOn(engine, "resumeStaleTasks");
    const q = quiet();
    await call(); // no VERCEL/VERCEL_ENV set — denied at the context check, before any job list is built
    q.restore();
    expect(spy).not.toHaveBeenCalled();
    spy.mockRestore();
  });

  it("refuses a valid secret in a Preview deployment context (authorization)", async () => {
    process.env.VERCEL = "1";
    process.env.VERCEL_ENV = "preview";
    const q = quiet();
    const res = await call();
    q.restore();
    expect(res.status).toBe(403);
    expect((await res.json()).error.code).toBe("forbidden_context");
  });

  it("refuses a valid secret in a Development deployment context (authorization)", async () => {
    process.env.VERCEL = "1";
    process.env.VERCEL_ENV = "development";
    const q = quiet();
    const res = await call();
    q.restore();
    expect(res.status).toBe(403);
    expect((await res.json()).error.code).toBe("forbidden_context");
  });

  it("refuses a valid secret run in an unauthorized local execution context (no VERCEL at all — this test process's own context)", async () => {
    // Distinct from the Preview/Development cases above: no VERCEL is set at all, as in a developer's own machine
    // or a CI job, which must be denied exactly the same way as a misconfigured hosted non-production deployment.
    expect(process.env.VERCEL).toBeUndefined();
    const q = quiet();
    const res = await call();
    q.restore();
    expect(res.status).toBe(403);
    expect((await res.json()).error.code).toBe("forbidden_context");
  });

  it("refuses a valid secret outside the production deployment context, before touching the database (authorization)", async () => {
    // No VERCEL/VERCEL_ENV set here — this process's own test context (MIGRATION_CONTEXT=local) is exactly the
    // "non-production deployment with a valid cron secret" case the design must deny.
    const q = quiet();
    const res = await call();
    q.restore();
    expect(res.status).toBe(403);
    expect((await res.json()).error.code).toBe("forbidden_context");
  });

  it("refuses a valid secret and a (simulated) production deployment context against a non-production database identity", async () => {
    // Simulates the deployment-context claim without the database identity to match: exactly the case the request
    // calls out — "a correctly configured non-production database must not permit Production maintenance execution"
    // even with the context check passing. Committed config/migration-targets.json has no verified Production
    // identity yet (by design, until DP13 evidence is recorded — see docs/DEPLOYMENT_MIGRATIONS.md), so this also
    // doubles as the real repository's current state: cron cannot run even in a genuine Production deployment today.
    process.env.VERCEL = "1";
    process.env.VERCEL_ENV = "production";
    const q = quiet();
    const res = await call();
    q.restore();
    expect(res.status).toBe(403);
    expect((await res.json()).error.code).toBe("forbidden_target");
  });

  it("identity-verification timeout is treated as a database-identity failure (forbidden_target), not a 500", async () => {
    // A verification that cannot complete in time is a DbIdentityError, same shape as a mismatch — authorizeCron's
    // catch does not need to special-case it, but this proves it explicitly rather than assuming the generic catch
    // happens to also cover a timeout.
    vi.doMock("@/lib/db-identity", async (orig) => ({ ...(await orig<typeof import("@/lib/db-identity")>()), verifyFreshContext: async () => { throw new (await orig<typeof import("@/lib/db-identity")>()).DbIdentityError("identity verification timed out before the server responded"); } }));
    process.env.VERCEL = "1";
    process.env.VERCEL_ENV = "production";
    const q = quiet();
    const res = await call();
    q.restore();
    expect(res.status).toBe(403);
    expect((await res.json()).error.code).toBe("forbidden_target");
  });

  it("a database initialization failure (e.g. connection refused) during the forced identity check is also forbidden_target, not a 500 or a leaked error", async () => {
    vi.doMock("@/lib/db-identity", async (orig) => ({ ...(await orig<typeof import("@/lib/db-identity")>()), verifyFreshContext: async () => { throw new Error("connect ECONNREFUSED 127.0.0.1:5432"); } }));
    process.env.VERCEL = "1";
    process.env.VERCEL_ENV = "production";
    const q = quiet();
    const res = await call();
    q.restore();
    expect(res.status).toBe(403);
    const body = await res.json();
    expect(body.error.code).toBe("forbidden_target");
    expect(JSON.stringify(body)).not.toContain("ECONNREFUSED"); // never echoed to the caller
  });

  it("a healthy run against a LOCALLY SIMULATED authorized Production context and verified identity → 200, every job ok", async () => {
    // "Locally simulated" is the operative word: this mocks db-identity's two verification entry points via
    // dependency injection (vi.doMock, test-process-only — nothing in src/ has a bypass), exactly as the pre-
    // existing "failing critical job" test below already does, so a genuine positive case for authorizeCron's own
    // logic can be exercised without a hosted Production fingerprint. It does NOT exercise or stand in for the
    // real hosted verification: whether a genuine Vercel Production deployment's own live-verified context actually
    // resolves to "production" against the real Neon Production branch still requires DP13 evidence recorded
    // against the real hosted target — that remains the separate, outstanding hosted-activation blocker, tracked
    // in the Phase 2/2F reports, not something any local test can close.
    //
    // Phase 3B.1 C-01..C-04: acquireVerified() is now the ONLY function db.ts's query()/transaction() go through
    // (there is no exported getPool()/ensureVerified() bypass anymore — acquireVerified() calls the private
    // authorizedPool() and verifyLiveConnection() directly). Mocking it here to connect straight to the real local
    // test database (DATABASE_URL, unchanged by this mock) is the direct replacement for the old
    // `ensureVerified: async () => {}` bypass, which served the same purpose under the old db.ts/db-identity split.
    const { Pool } = await import("pg");
    const { normalizeSslMode } = await import("@/lib/db-identity");
    const testPool = new Pool({ connectionString: normalizeSslMode(process.env.DATABASE_URL!) });
    vi.doMock("@/lib/db-identity", async (orig) => ({ ...(await orig<typeof import("@/lib/db-identity")>()), acquireVerified: async () => testPool.connect(), verifyFreshContext: async () => "production" }));
    process.env.VERCEL = "1";
    process.env.VERCEL_ENV = "production";
    const q = quiet();
    const res = await call();
    q.restore();
    const body = await res.json();
    await testPool.end();
    expect(res.status).toBe(200);
    expect(body.status).toBe("ok");
    expect(body.failedJobs).toEqual([]);
    expect(body.failedCriticalJobs).toEqual([]);
    expect(body.jobs.length).toBeGreaterThanOrEqual(10);
  }, 60_000);

  it.todo("healthy run against a REAL, hosted, verified Production deployment → 200, every job ok (requires hosted DP13 evidence — the one case no local or CI test can close; see above for the locally-simulated equivalent)");

  it("a failing critical job → 500, listed, and the other jobs still ran (job logic, unaffected by the authorization layer)", async () => {
    // Exercises runCronJobs' own semantics the same way the pure unit tests above do, but through the route, by
    // authorizing directly against the loaded module rather than re-deriving VERCEL_ENV/db-identity plumbing.
    // Only this test bypasses live identity verification (not a product bypass — vi.doMock rewrites the module
    // for the test process only) to isolate runCronJobs' own job-failure propagation from the authorization layer,
    // which is already covered on its own above and in tests/db-identity.test.ts.
    const { Pool } = await import("pg");
    const { normalizeSslMode } = await import("@/lib/db-identity");
    const testPool = new Pool({ connectionString: normalizeSslMode(process.env.DATABASE_URL!) });
    vi.doMock("@/lib/db-identity", async (orig) => ({ ...(await orig<typeof import("@/lib/db-identity")>()), acquireVerified: async () => testPool.connect(), verifyFreshContext: async () => "production" }));
    vi.doMock("@/lib/orchestrator/engine", async (orig) => ({ ...(await orig<typeof import("@/lib/orchestrator/engine")>()), resumeStaleTasks: async () => { throw new Error("simulated outage"); } }));
    process.env.VERCEL = "1";
    process.env.VERCEL_ENV = "production";
    const q = quiet();
    const res = await call();
    q.restore();
    const body = await res.json();
    await testPool.end();
    expect(res.status).toBe(500);
    expect(body).toMatchObject({ status: "failed", failedJobs: ["resume_stale_tasks"], failedCriticalJobs: ["resume_stale_tasks"] });
    expect(body.jobs.filter((j: { ok: boolean }) => j.ok).length).toBe(body.jobs.length - 1);
  }, 60_000);
});
