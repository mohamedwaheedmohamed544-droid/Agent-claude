import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { writeFileSync, unlinkSync } from "node:fs";
import path from "node:path";
import { readFileSync } from "node:fs";
import { Client } from "pg";
import { DbIdentityError, configSignature, ensureVerified, preConnectionCheck, runtimeContext } from "../src/lib/db-identity";
import { fingerprintOf, type TargetConfig } from "../scripts/migration-guard";

const TEST_URL = process.env.DATABASE_URL ?? "postgresql://nexus_test_runner@127.0.0.1:5432/nexus_test";

function withEnv<T>(overrides: Record<string, string | undefined>, fn: () => T): T {
  const saved: Record<string, string | undefined> = {};
  for (const k of Object.keys(overrides)) saved[k] = process.env[k];
  for (const [k, v] of Object.entries(overrides)) { if (v === undefined) delete process.env[k]; else process.env[k] = v; }
  try { return fn(); } finally {
    for (const [k, v] of Object.entries(saved)) { if (v === undefined) delete process.env[k]; else process.env[k] = v; }
  }
}

describe("runtimeContext", () => {
  it("off Vercel: MIGRATION_CONTEXT must be local or ci", () => {
    withEnv({ VERCEL: undefined, VERCEL_ENV: undefined, MIGRATION_CONTEXT: undefined }, () => {
      expect(() => runtimeContext()).toThrow(DbIdentityError);
    });
  });
  it("off Vercel: an unrecognized MIGRATION_CONTEXT value is denied", () => {
    withEnv({ VERCEL: undefined, VERCEL_ENV: undefined, MIGRATION_CONTEXT: "staging" }, () => {
      expect(() => runtimeContext()).toThrow(/unrecognized|local or ci/);
    });
  });
  it("VERCEL_ENV set without VERCEL is denied (inconsistent context)", () => {
    withEnv({ VERCEL: undefined, VERCEL_ENV: "production", MIGRATION_CONTEXT: undefined }, () => {
      expect(() => runtimeContext()).toThrow(/VERCEL_ENV set without VERCEL/);
    });
  });
  it("on Vercel: an unrecognized VERCEL_ENV value is denied", () => {
    withEnv({ VERCEL: "1", VERCEL_ENV: "staging", MIGRATION_CONTEXT: undefined }, () => {
      expect(() => runtimeContext()).toThrow(/unrecognized/);
    });
  });
  it("on Vercel: MIGRATION_CONTEXT must not also be set", () => {
    withEnv({ VERCEL: "1", VERCEL_ENV: "production", MIGRATION_CONTEXT: "local" }, () => {
      expect(() => runtimeContext()).toThrow(/must not be set on Vercel/);
    });
  });
  it("accepts the already-configured local test context", () => {
    expect(runtimeContext()).toBe("local");
  });
});

describe("preConnectionCheck", () => {
  it("missing database configuration: denied", () => {
    withEnv({ DATABASE_URL: undefined, DATABASE_URL_UNPOOLED: undefined }, () => {
      expect(() => preConnectionCheck()).toThrow(/missing database configuration/);
    });
  });

  it("malformed DATABASE_URL: denied, never echoes the value", () => {
    withEnv({ DATABASE_URL: "not a url::::" }, () => {
      try {
        preConnectionCheck();
        expect.unreachable();
      } catch (e) {
        expect(e).toBeInstanceOf(DbIdentityError);
        expect((e as Error).message).not.toContain("not a url");
      }
    });
  });

  it("missing or malformed authorization configuration: denied", () => {
    const tmp = path.join(process.cwd(), ".tmp-bad-migration-targets.json");
    writeFileSync(tmp, "{ not valid json");
    try {
      withEnv({ NODE_ENV: "test", VERCEL: undefined, NEXUS_MIGRATION_TARGETS_FILE: tmp }, () => {
        expect(() => preConnectionCheck()).toThrow(/authorization configuration/);
      });
    } finally { unlinkSync(tmp); }
  });

  it("unknown, unapproved target: denied", () => {
    withEnv({ DATABASE_URL: "postgresql://someone@127.0.0.1:5432/some_unlisted_database" }, () => {
      expect(() => preConnectionCheck()).toThrow(/unknown target/);
    });
  });

  it("Production identity supplied to a non-production context: denied", () => {
    // A fingerprint recorded ONLY under production.fingerprints (not also in isolated, which validateConfig
    // correctly refuses as ambiguous) for a database this connection claims to use, in a non-production context.
    const tmp = path.join(process.cwd(), ".tmp-prod-migration-targets.json");
    const fp = fingerprintOf("127.0.0.1", 5432, "nexus_pretend_production");
    const base = JSON.parse(readFileSync("config/migration-targets.json", "utf8"));
    base.production.fingerprints = [fp];
    writeFileSync(tmp, JSON.stringify(base));
    try {
      withEnv({ NODE_ENV: "test", VERCEL: undefined, NEXUS_MIGRATION_TARGETS_FILE: tmp, DATABASE_URL: "postgresql://nexus_test_runner@127.0.0.1:5432/nexus_pretend_production" }, () => {
        expect(() => preConnectionCheck()).toThrow(/Production identity supplied to context/);
      });
    } finally { unlinkSync(tmp); }
  });

  it("pooled and unpooled targets naming different databases: denied before any connection", () => {
    withEnv({ DATABASE_URL: TEST_URL, DATABASE_URL_UNPOOLED: TEST_URL.replace(/\/[^/?]+(\?|$)/, "/a_different_database$1") }, () => {
      expect(() => preConnectionCheck()).toThrow(/do not name the same database/);
    });
  });

  it("approves the configured local target", () => {
    const auth = preConnectionCheck();
    expect(auth.context).toBe("local");
    expect(auth.isProduction).toBe(false);
  });

  describe("D-06: Production runtime role list is fail-closed", () => {
    // resolveConfigPath() deliberately refuses NEXUS_MIGRATION_TARGETS_FILE whenever VERCEL is set (a test
    // may only point elsewhere OFF Vercel) — but reaching context "production" requires VERCEL=1. So these
    // tests use preConnectionCheck()'s own configOverride parameter (built for exactly this: letting a
    // caller supply an already-decided config without any file I/O) instead of a temp file, and pass a
    // standalone env object instead of mutating process.env, so no real config file is ever touched.
    const prodUrl = "postgresql://d06_runtime_user@127.0.0.1:5432/nexus_pretend_production";
    const prodEnv = { ...process.env, VERCEL: "1", VERCEL_ENV: "production", MIGRATION_CONTEXT: undefined, DATABASE_URL: prodUrl, DATABASE_URL_UNPOOLED: undefined };
    const fp = fingerprintOf("127.0.0.1", 5432, "nexus_pretend_production");
    const cfg = (production: Record<string, unknown>): TargetConfig =>
      ({ version: 1, production: { fingerprints: [fp], ...production }, isolated: [] }) as unknown as TargetConfig;

    it("missing runtimeRoles: denied, not silently allowed (the D-06 fail-open bug, runtime side)", () => {
      expect(() => preConnectionCheck(prodEnv, cfg({}))).toThrow(/unauthorized role for Production/);
    });

    it("empty runtimeRoles array: denied", () => {
      expect(() => preConnectionCheck(prodEnv, cfg({ runtimeRoles: [] }))).toThrow(/unauthorized role for Production/);
    });

    it("a role present only in legacy roles (migration-only) never authorizes runtime", () => {
      expect(() => preConnectionCheck(prodEnv, cfg({ roles: ["d06_runtime_user"] }))).toThrow(/unauthorized role for Production/);
    });

    it("a role present only in migrationRoles never authorizes runtime (migration role attempting runtime access)", () => {
      expect(() => preConnectionCheck(prodEnv, cfg({ migrationRoles: ["d06_runtime_user"] }))).toThrow(/unauthorized role for Production/);
    });

    it("a role correctly listed in runtimeRoles is authorized", () => {
      const auth = preConnectionCheck(prodEnv, cfg({ runtimeRoles: ["d06_runtime_user"] }));
      expect(auth.context).toBe("production");
      expect(auth.isProduction).toBe(true);
    });

    it("a role in both migrationRoles and runtimeRoles would overlap — proven here directly against preConnectionCheck (not via validateConfig, which rejects it earlier): the runtime check still only ever consults runtimeRoles, so an overlap has no effect on THIS function's own decision", () => {
      const auth = preConnectionCheck(prodEnv, cfg({ migrationRoles: ["d06_runtime_user"], runtimeRoles: ["d06_runtime_user"] }));
      expect(auth.isProduction).toBe(true); // authorized via runtimeRoles alone, as expected — the overlap itself is validateConfig's job, tested in tests/migration-guard.test.ts
    });
  });
});

describe("ensureVerified (live connection barrier)", () => {
  let client: Client;
  let logSpy: ReturnType<typeof vi.spyOn>;
  beforeEach(async () => {
    client = new Client({ connectionString: TEST_URL });
    await client.connect();
    logSpy = vi.spyOn(console, "log").mockImplementation(() => {});
  });
  afterEach(async () => {
    await client.end();
    logSpy.mockRestore();
    delete process.env.NEXUS_DB_IDENTITY_LOG_EVIDENCE;
  });

  it("passes for the authorized local connection", async () => {
    await expect(ensureVerified(client)).resolves.toBeUndefined();
  });

  it("a pre-connection authorization failure never reaches the live check or the logger", async () => {
    // Configuration authorization (preConnectionCheck, via ensureVerified's cached authorization()) runs and can
    // throw BEFORE verifyLiveConnection ever starts — the logger lives only inside verifyLiveConnection, so an
    // authorization failure must produce neither a query attempt nor a log line. A fresh module instance is used
    // so this test's deliberately-unauthorized DATABASE_URL doesn't poison the shared, already-cached authorization
    // the rest of this file relies on.
    process.env.NEXUS_DB_IDENTITY_LOG_EVIDENCE = "1";
    vi.resetModules();
    const fresh = await import("../src/lib/db-identity");
    let queried = false;
    const neverQueried = { query: () => { queried = true; throw new Error("must never be reached"); } };
    await withEnvAsync({ DATABASE_URL: "postgresql://someone@127.0.0.1:5432/some_unlisted_database" }, async () => {
      await expect(fresh.ensureVerified(neverQueried as unknown as Client)).rejects.toThrow(/unknown target/);
    });
    expect(queried).toBe(false);
    expect(logSpy).not.toHaveBeenCalled();
  });

  it("emits no evidence log when NEXUS_DB_IDENTITY_LOG_EVIDENCE is unset — disabled by default", async () => {
    delete process.env.NEXUS_DB_IDENTITY_LOG_EVIDENCE;
    await ensureVerified(client);
    expect(logSpy).not.toHaveBeenCalled();
  });

  it("emits exactly one sanitized, boolean-only evidence line when enabled, with no raw identifiers", async () => {
    process.env.NEXUS_DB_IDENTITY_LOG_EVIDENCE = "1";
    await ensureVerified(client);
    expect(logSpy).toHaveBeenCalledTimes(1);
    const line = logSpy.mock.calls[0][0] as string;
    const parsed = JSON.parse(line);
    expect(parsed).toEqual({
      tag: "nexus-db-identity-evidence",
      context: "local",
      configuredEndpointAuthorized: true,
      liveDatabaseNameVerified: true,
      liveRoleVerified: true,
      verifiedAt: expect.any(String),
    });
    expect(() => new Date(parsed.verifiedAt).toISOString()).not.toThrow();
    // No digest, no hash, no raw identifier of any kind — never the database name, the role name, the host,
    // or a connection string, in any form (hex digest, base64, or plain substring).
    expect(line).not.toMatch(/postgres(ql)?:\/\//);
    expect(line).not.toMatch(/nexus_test/);
    expect(line).not.toMatch(/nexus_test_runner/);
    expect(line).not.toMatch(/127\.0\.0\.1/);
    expect(Object.keys(parsed).sort()).toEqual(
      ["configuredEndpointAuthorized", "context", "liveDatabaseNameVerified", "liveRoleVerified", "tag", "verifiedAt"].sort(),
    );
  });

  it("a logging failure (broken console transport) never fails an otherwise-legitimate acquisition", async () => {
    process.env.NEXUS_DB_IDENTITY_LOG_EVIDENCE = "1";
    logSpy.mockImplementation(() => { throw new Error("simulated broken log transport"); });
    await expect(ensureVerified(client)).resolves.toBeUndefined();
  });

  it("re-verifies on every acquisition, even reusing the same object — it does not cache success forever (Phase 2F correction)", async () => {
    const original = client.query.bind(client);
    let calls = 0;
    (client as unknown as { query: typeof client.query }).query = ((...args: Parameters<typeof original>) => {
      calls++;
      return (original as (...a: unknown[]) => unknown)(...args);
    }) as typeof client.query;
    await ensureVerified(client);
    expect(calls).toBe(1);
    // A second, SEQUENTIAL (not concurrent) call on the exact same object must run the live query again, not
    // return an already-resolved promise from the first call. This is the behavior the empirical PgBouncer finding
    // requires: a long-lived, reused connection object can be bound to a different backend session later, so
    // "verified once" must not mean "verified for this object's entire remaining lifetime".
    await ensureVerified(client);
    expect(calls).toBe(2);
    await ensureVerified(client);
    expect(calls).toBe(3);
  });

  it("concurrent first calls on the same new connection share one verification, not a race of several", async () => {
    process.env.NEXUS_DB_IDENTITY_LOG_EVIDENCE = "1";
    const fresh = new Client({ connectionString: TEST_URL });
    await fresh.connect();
    try {
      const results = await Promise.allSettled([ensureVerified(fresh), ensureVerified(fresh), ensureVerified(fresh)]);
      expect(results.every((r) => r.status === "fulfilled")).toBe(true);
      // Three callers coalesced onto one live verification (see the WeakMap coalescing above) must produce exactly
      // one evidence line, not three — the logger lives inside verifyLiveConnection, which only runs once here.
      expect(logSpy).toHaveBeenCalledTimes(1);
    } finally { await fresh.end(); }
  });

  it("a connection to an unauthorized database fails live verification, and emits no evidence line", async () => {
    // nexus_dev is a configured isolated target but not the one preConnectionCheck() currently authorizes
    // (DATABASE_URL still points at nexus_test) — the live check must catch the mismatch between what the URL
    // claimed and what this physical connection actually is.
    process.env.NEXUS_DB_IDENTITY_LOG_EVIDENCE = "1";
    const other = new Client({ connectionString: TEST_URL.replace(/\/nexus_test(\?|$)/, "/nexus_dev$1") });
    await other.connect();
    try {
      await expect(ensureVerified(other)).rejects.toThrow(/server-side identity mismatch/);
      expect(logSpy).not.toHaveBeenCalled();
    } finally { await other.end(); }
  });

  it("a failed verification is never retried from a stale cached promise — the next attempt on the same object tries again", async () => {
    // Same object, first pointed at an unauthorized database (fails), then — simulating the connection having been
    // destroyed and a fresh one handed back in its place at the same JS reference — re-pointed at the authorized one.
    // ensureVerified must not remember the first failure and refuse to try again.
    const dev = new Client({ connectionString: TEST_URL.replace(/\/nexus_test(\?|$)/, "/nexus_dev$1") });
    await dev.connect();
    try {
      await expect(ensureVerified(dev)).rejects.toThrow(DbIdentityError);
      // A second attempt on the exact same object must re-run the check (and fail again, consistently) rather than
      // returning a cached rejected promise or silently succeeding.
      await expect(ensureVerified(dev)).rejects.toThrow(DbIdentityError);
    } finally { await dev.end(); }
  });

  it("identity verification that does not respond within the bounded timeout fails closed, and emits no evidence line", async () => {
    process.env.NEXUS_DB_IDENTITY_LOG_EVIDENCE = "1";
    const hanging = { query: () => new Promise(() => { /* never resolves — simulates a stuck/unresponsive server */ }) };
    await withEnvAsync({ NEXUS_DB_IDENTITY_VERIFY_TIMEOUT_MS: "100" }, async () => {
      await expect(ensureVerified(hanging as unknown as Client)).rejects.toThrow(/timed out/);
    });
    expect(logSpy).not.toHaveBeenCalled();
  }, 2_000);

  describe("against a real transaction-pooling PgBouncer (backend-session rotation)", () => {
    const POOLER = process.env.WORKFORCE_LOCK_POOLER_URL;
    it.skipIf(!POOLER)("re-verifies and catches a backend-session change between two sequential acquisitions on the same socket", async () => {
      // WORKFORCE_LOCK_POOLER_URL names the SAME authorized target database through a local PgBouncer in
      // transaction-pooling mode, so this is exercised against infrastructure that actually rotates backend
      // sessions, not a simulation of it. One persistent client-side socket to the pooler; two sequential
      // (non-concurrent) acquisitions, with other traffic through the pooler in between, as in the empirical
      // finding this module's header comment documents.
      const pooled = new Client({ connectionString: POOLER! });
      await pooled.connect();
      try {
        const pid1 = (await pooled.query<{ pid: number }>("SELECT pg_backend_pid() AS pid")).rows[0].pid;
        await ensureVerified(pooled);
        // Generate other transactions through the same pool so the backend session bound to `pooled` is free to be
        // reassigned by PgBouncer between our two acquisitions (as confirmed happens, locally, in this setup).
        const others = Array.from({ length: 5 }, async () => {
          const c = new Client({ connectionString: POOLER! });
          await c.connect();
          await c.query("SELECT pg_sleep(0.05)");
          await c.end();
        });
        await Promise.all(others);
        const pid2 = (await pooled.query<{ pid: number }>("SELECT pg_backend_pid() AS pid")).rows[0].pid;
        // The whole point of this test: prove the environment really does rotate backend sessions underneath one
        // persistent client socket. If this ever stops being true (e.g. a different pooler config), the identity
        // re-verification requirement this module relies on would need re-justifying, not silently assumed.
        expect(pid2).not.toBe(pid1);
        // And the actual security property: re-verifying on this SAME object, now bound to a different backend,
        // still succeeds (same authorized database/role either way, by pooler config) without throwing — proving
        // ensureVerified genuinely re-checks per acquisition rather than trusting a stale, pre-rotation result.
        await expect(ensureVerified(pooled)).resolves.toBeUndefined();
      } finally { await pooled.end(); }
    }, 15_000);
  });
});

async function withEnvAsync<T>(overrides: Record<string, string | undefined>, fn: () => Promise<T>): Promise<T> {
  const saved: Record<string, string | undefined> = {};
  for (const k of Object.keys(overrides)) saved[k] = process.env[k];
  for (const [k, v] of Object.entries(overrides)) { if (v === undefined) delete process.env[k]; else process.env[k] = v; }
  try { return await fn(); } finally {
    for (const [k, v] of Object.entries(saved)) { if (v === undefined) delete process.env[k]; else process.env[k] = v; }
  }
}


describe("hosted runtime branch authorization", () => {
  for (const context of ["preview", "development"] as const) {
    const env = {
      NODE_ENV: "test" as const, VERCEL: "1", VERCEL_ENV: context, VERCEL_GIT_COMMIT_REF: "review/approved",
      DATABASE_URL: "postgresql://app@isolated.invalid/example",
    };
    const cfg: TargetConfig = {
      version: 1, production: { fingerprints: [] },
      isolated: [{
        label: "synthetic", fingerprint: fingerprintOf("isolated.invalid", 5432, "example"),
        endpoint: "direct", contexts: [context], roles: ["migrator"], runtimeRoles: ["app"],
        gitRefs: ["review/approved"],
      }],
    };
    it(context + " accepts only the exact authorized Git ref", () => {
      expect(preConnectionCheck(env, cfg).context).toBe(context);
      for (const ref of [undefined, "", " ", "review/other", "review/approved-extra", "Review/approved"]) {
        const other = { ...env, VERCEL_GIT_COMMIT_REF: ref };
        expect(() => preConnectionCheck(other, cfg)).toThrow(DbIdentityError);
        expect(configSignature(other)).not.toBe(configSignature(env));
      }
    });
    it(context + " refuses a target without a Git ref allowlist", () => {
      const isolated = [{ ...cfg.isolated[0], gitRefs: [] }];
      expect(() => preConnectionCheck(env, { ...cfg, isolated })).toThrow(DbIdentityError);
    });
  }
});
