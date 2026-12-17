/**
 * Phase 3B.1 C-01..C-04 regression coverage for the pool-owning path added to src/lib/db-identity.ts
 * (authorizedPool() / acquireVerified() / verifyFreshContext()). Additive to the pre-existing suite — every test
 * here is new; none replaces or weakens an existing assertion.
 *
 * C-01 — raw pool encapsulation: no exported getPool()/getAuthorizedPool() anywhere.
 * C-02 — authorization cache consistency: one immutable {signature, pool, auth} binding; reused on an unchanged
 *        signature (with or without a module reload); rejected, without mutating anything, on drift (with or
 *        without a module reload); an A → B-rejected → A-restored round trip; independent outcomes for concurrent
 *        acquisitions spanning a drift.
 * C-03 — connection cleanup: zero connection attempts for an unauthorized/drifted target (nothing to release);
 *        verifyFreshContext()'s own connect+verify+release cycle leaves the pool's idle count unchanged.
 * C-04 — configuration invalidation: the long-lived binding retains only {context, database, user} — never the
 *        raw URL, fingerprint, or isProduction flag — and no thrown error ever contains the connection string.
 *
 * Runs against the same local disposable Postgres every other test file in this suite uses (DATABASE_URL, set in
 * tests/setup-env.ts). This file manages its own module/env/global state explicitly (see resetAll()) rather than
 * relying on vi.resetModules() alone, because g.__nexusPoolBinding is a true global, not module state —
 * exactly the property under test.
 */
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { Pool } from "pg";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

// db-identity.ts's own PoolBinding type isn't exported (C-01: the pool-owning machinery is deliberately private);
// this test reaches g.__nexusPoolBinding structurally, through a local type, rather than redeclaring the
// same global with a conflicting shape.
interface TestVisibleBinding {
  signature: string;
  pool: { end: () => Promise<void>; totalCount: number; idleCount: number };
  auth: Record<string, unknown>;
}
const g = globalThis as unknown as { __nexusPoolBinding?: TestVisibleBinding };

const pools: Set<{ end: () => Promise<void> }> = new Set();

function resetAll() {
  if (g.__nexusPoolBinding) pools.add(g.__nexusPoolBinding.pool);
  delete g.__nexusPoolBinding;
  vi.resetModules();
}

function setEnv(key: string, value: string): void {
  (process.env as Record<string, string | undefined>)[key] = value;
}
function unsetEnv(key: string): void {
  delete (process.env as Record<string, string | undefined>)[key];
}

beforeEach(resetAll);
afterEach(resetAll);
afterAll(async () => {
  for (const p of pools) await p.end().catch(() => {});
});

describe("C-01: raw pool encapsulation", () => {
  it("db-identity.ts exports no raw pool accessor", async () => {
    const mod = (await import("../src/lib/db-identity")) as unknown as Record<string, unknown>;
    expect(mod.getPool).toBeUndefined();
    expect(mod.getAuthorizedPool).toBeUndefined();
    expect(mod.authorizedPool).toBeUndefined();
  });

  it("db.ts exports no raw pool accessor either (the old getPool() is gone, not just renamed)", async () => {
    const mod = (await import("../src/lib/db")) as unknown as Record<string, unknown>;
    expect(mod.getPool).toBeUndefined();
  });

  it("getVerifiedDbContext() no longer exists (SEC-04 removal, replaced by verifyFreshContext())", async () => {
    const mod = (await import("../src/lib/db-identity")) as unknown as Record<string, unknown>;
    expect(mod.getVerifiedDbContext).toBeUndefined();
    expect(typeof mod.verifyFreshContext).toBe("function");
    expect(typeof mod.acquireVerified).toBe("function");
  });
});

describe("C-02: authorization cache consistency", () => {
  it("reuses the same pool when configuration is unchanged (no module reload)", async () => {
    const { acquireVerified } = await import("../src/lib/db-identity");
    const c1 = await acquireVerified();
    c1.release();
    const bindingAfterFirst = g.__nexusPoolBinding;
    expect(bindingAfterFirst).toBeDefined();
    const c2 = await acquireVerified();
    c2.release();
    expect(g.__nexusPoolBinding).toBe(bindingAfterFirst); // same object: no new binding, no new pool
  });

  it("reuses the same pool after a simulated module reload when configuration is unchanged", async () => {
    const mod1 = await import("../src/lib/db-identity");
    const c1 = await mod1.acquireVerified();
    c1.release();
    const bindingAfterFirst = g.__nexusPoolBinding;
    vi.resetModules(); // fresh module instance; g.__nexusPoolBinding deliberately survives (by design)
    const mod2 = await import("../src/lib/db-identity");
    const c2 = await mod2.acquireVerified();
    c2.release();
    expect(g.__nexusPoolBinding).toBe(bindingAfterFirst); // same binding reused across the "reload"
  });

  it("rejects configuration drift without a module reload, before any connection is attempted, and leaves the existing binding untouched", async () => {
    const { acquireVerified } = await import("../src/lib/db-identity");
    const c1 = await acquireVerified();
    c1.release();
    const before = g.__nexusPoolBinding;
    expect(before).toBeDefined();

    const savedNodeEnv = process.env.NODE_ENV;
    setEnv("NODE_ENV", "phase3b1-drift-probe"); // changes configSignature() without changing the actual
    // authorization outcome (loadConfig()'s test-file override needs NODE_ENV==="test" exactly, which we've just
    // broken, so it still reads the same committed config/migration-targets.json either way) — isolates the drift
    // check from "did authorization actually change", proving the signature comparison itself, not just outcomes.
    try {
      await expect(acquireVerified()).rejects.toThrow(/drift|unauthorized|unknown target/i);
    } finally {
      setEnv("NODE_ENV", savedNodeEnv ?? "test");
    }
    expect(g.__nexusPoolBinding).toBe(before); // untouched by the rejected drift attempt
  });

  it("rejects configuration drift after a module reload too, and still leaves the existing binding untouched", async () => {
    const mod1 = await import("../src/lib/db-identity");
    const c1 = await mod1.acquireVerified();
    c1.release();
    const before = g.__nexusPoolBinding;

    vi.resetModules();
    const mod2 = await import("../src/lib/db-identity");
    const savedNodeEnv = process.env.NODE_ENV;
    setEnv("NODE_ENV", "phase3b1-drift-probe-reloaded");
    try {
      await expect(mod2.acquireVerified()).rejects.toThrow(/drift|unauthorized|unknown target/i);
    } finally {
      setEnv("NODE_ENV", savedNodeEnv ?? "test");
    }
    expect(g.__nexusPoolBinding).toBe(before);
  });

  it("A → B (rejected) → A: after a rejected drift attempt, the original configuration still works, reusing the same pool", async () => {
    const { acquireVerified } = await import("../src/lib/db-identity");
    const cA1 = await acquireVerified();
    cA1.release();
    const bindingA = g.__nexusPoolBinding;

    const savedNodeEnv = process.env.NODE_ENV;
    setEnv("NODE_ENV", "phase3b1-drift-probe-b");
    await expect(acquireVerified()).rejects.toThrow();
    setEnv("NODE_ENV", savedNodeEnv ?? "test"); // restore A

    const cA2 = await acquireVerified();
    const row = await cA2.query("SELECT 1 AS ok");
    cA2.release();
    expect(row.rows[0]).toEqual({ ok: 1 });
    expect(g.__nexusPoolBinding).toBe(bindingA); // still the very same binding/pool throughout
  });

  it("concurrent acquisitions spanning a configuration drift resolve independently: the in-flight original-config acquisition still succeeds while the drifted one is rejected", async () => {
    const { acquireVerified } = await import("../src/lib/db-identity");
    // Establish the binding first so the "original" call below is a reuse, not the one creating it.
    const seed = await acquireVerified();
    seed.release();
    const bindingBefore = g.__nexusPoolBinding;

    const p1 = acquireVerified(); // synchronously authorizes under the ORIGINAL env, then yields on connect()
    const savedNodeEnv = process.env.NODE_ENV;
    setEnv("NODE_ENV", "phase3b1-drift-probe-concurrent"); // mutate before p1's connect() resolves
    const p2 = acquireVerified(); // synchronously authorizes under the DRIFTED env against the untouched binding

    const [r1, r2] = await Promise.allSettled([p1, p2]);
    setEnv("NODE_ENV", savedNodeEnv ?? "test");

    expect(r1.status).toBe("fulfilled");
    if (r1.status === "fulfilled") r1.value.release();
    expect(r2.status).toBe("rejected");
    expect(g.__nexusPoolBinding).toBe(bindingBefore); // the drifted attempt never touched the binding
  });
});

describe("C-03: connection cleanup", () => {
  it("an unauthorized target (simulated Production context, no verified Production fingerprint) makes zero connection attempts — nothing to release", async () => {
    const { acquireVerified } = await import("../src/lib/db-identity");
    expect(g.__nexusPoolBinding).toBeUndefined(); // first call in this test: nothing exists yet to compare against

    const saved = { VERCEL: process.env.VERCEL, VERCEL_ENV: process.env.VERCEL_ENV, MIGRATION_CONTEXT: process.env.MIGRATION_CONTEXT };
    setEnv("VERCEL", "1");
    setEnv("VERCEL_ENV", "production");
    unsetEnv("MIGRATION_CONTEXT");
    const t0 = Date.now();
    try {
      await expect(acquireVerified()).rejects.toThrow(/unknown target|not the verified Production identity/i);
    } finally {
      if (saved.VERCEL === undefined) unsetEnv("VERCEL"); else setEnv("VERCEL", saved.VERCEL);
      if (saved.VERCEL_ENV === undefined) unsetEnv("VERCEL_ENV"); else setEnv("VERCEL_ENV", saved.VERCEL_ENV);
      if (saved.MIGRATION_CONTEXT !== undefined) setEnv("MIGRATION_CONTEXT", saved.MIGRATION_CONTEXT);
    }
    // preConnectionCheck() is pure/no-I/O; a rejection that actually attempted a TCP connect to a nonexistent or
    // slow target would take materially longer than this (and would show up as a different error class entirely).
    expect(Date.now() - t0).toBeLessThan(500);
    expect(g.__nexusPoolBinding).toBeUndefined(); // no binding, no pool, nothing was ever created
  });

  it("verifyFreshContext() performs its own dedicated connect + verify + release, leaving the pool's idle count unchanged afterward", async () => {
    const { acquireVerified, verifyFreshContext } = await import("../src/lib/db-identity");
    const seed = await acquireVerified(); // ensures the binding/pool exist before we measure
    seed.release();
    const pool = g.__nexusPoolBinding!.pool;
    await new Promise((r) => setTimeout(r, 20)); // let the seed release settle into the idle pool
    const idleBefore = pool.idleCount;

    const ctx = await verifyFreshContext();
    expect(ctx).toBe("local");
    await new Promise((r) => setTimeout(r, 20));
    expect(pool.idleCount).toBe(idleBefore); // connected, verified, and released back — no net change
  });
});

describe("C-04: configuration invalidation and credential minimization", () => {
  it("the long-lived binding retains only {context, database, user} — never the raw URL, fingerprint, or isProduction flag", async () => {
    const { acquireVerified } = await import("../src/lib/db-identity");
    const c = await acquireVerified();
    c.release();
    const auth = g.__nexusPoolBinding!.auth;
    expect(Object.keys(auth).sort()).toEqual(["context", "database", "user"]);
    expect(auth).not.toHaveProperty("url");
    expect(auth).not.toHaveProperty("fingerprint");
    expect(auth).not.toHaveProperty("isProduction");
  });

  it("no thrown error, from a drift rejection or an unauthorized target, ever contains the connection string or a credential", async () => {
    const { acquireVerified } = await import("../src/lib/db-identity");
    const seed = await acquireVerified();
    seed.release();

    const savedNodeEnv = process.env.NODE_ENV;
    setEnv("NODE_ENV", "phase3b1-drift-probe-leak-check");
    let driftMessage = "";
    try {
      await acquireVerified();
    } catch (e) {
      driftMessage = e instanceof Error ? e.message : String(e);
    } finally {
      setEnv("NODE_ENV", savedNodeEnv ?? "test");
    }
    const rawUrl = process.env.DATABASE_URL ?? "";
    expect(driftMessage.length).toBeGreaterThan(0);
    expect(driftMessage).not.toContain(rawUrl);
    expect(driftMessage.toLowerCase()).not.toContain("password");
    expect(driftMessage).not.toMatch(/postgres(ql)?:\/\//);
  });

  it("NODE_ENV and NEXUS_MIGRATION_TARGETS_FILE are both part of the authorization-relevant signature (not just DATABASE_URL/VERCEL*/MIGRATION_CONTEXT)", async () => {
    // Direct regression for the concrete finding in scripts/migration-guard.ts's loadConfig(): these two variables
    // can change which config file is read, independent of every other input preConnectionCheck() consults.
    const { acquireVerified } = await import("../src/lib/db-identity");
    const seed = await acquireVerified();
    seed.release();
    const before = g.__nexusPoolBinding;

    const savedFile = process.env.NEXUS_MIGRATION_TARGETS_FILE;
    setEnv("NEXUS_MIGRATION_TARGETS_FILE", "/nonexistent/phase3b1-probe-targets.json");
    try {
      await expect(acquireVerified()).rejects.toThrow();
    } finally {
      if (savedFile === undefined) unsetEnv("NEXUS_MIGRATION_TARGETS_FILE"); else setEnv("NEXUS_MIGRATION_TARGETS_FILE", savedFile);
    }
    expect(g.__nexusPoolBinding).toBe(before); // drift from this input alone is caught too, untouched binding
  });
});

describe("F-01: configSignature() is a process-private keyed digest, never plaintext credentials", () => {
  it("never contains the raw DATABASE_URL/DATABASE_URL_UNPOOLED substring, a synthetic password, or the URL scheme, and is a fixed-length hex digest", async () => {
    const { configSignature } = await import("../src/lib/db-identity");
    const url = "postgresql://nexus_test_runner:f01-synthetic-password-do-not-use@127.0.0.1:5432/nexus_test";
    const unpooledUrl = "postgresql://nexus_test_runner:f01-synthetic-password-do-not-use@127.0.0.1:5432/nexus_test?sslmode=disable";
    const sig = configSignature({ ...process.env, DATABASE_URL: url, DATABASE_URL_UNPOOLED: unpooledUrl });
    expect(sig).toMatch(/^[0-9a-f]{64}$/); // HMAC-SHA256 hex digest: fixed length, hex only — not a JSON encoding
    expect(sig).not.toContain("f01-synthetic-password-do-not-use");
    expect(sig).not.toMatch(/postgres(ql)?:\/\//);
    expect(sig).not.toContain("nexus_test_runner");
  });

  it("is stable for identical inputs within the same process (needed for reuse-after-reload)", async () => {
    const { configSignature } = await import("../src/lib/db-identity");
    const env = { ...process.env, DATABASE_URL: "postgresql://u:p@h/db" };
    expect(configSignature(env)).toBe(configSignature(env));
  });

  it("changes when DATABASE_URL changes (sensitivity — not a constant placeholder)", async () => {
    const { configSignature } = await import("../src/lib/db-identity");
    const a = configSignature({ ...process.env, DATABASE_URL: "postgresql://u:p@h/db-a" });
    const b = configSignature({ ...process.env, DATABASE_URL: "postgresql://u:p@h/db-b" });
    expect(a).not.toBe(b);
  });

  it("is stable across a simulated module reload for unchanged input (the process-private key survives on globalThis, the same lifetime as the pool binding)", async () => {
    const mod1 = await import("../src/lib/db-identity");
    const env = { ...process.env, DATABASE_URL: "postgresql://u:p@h/db-reload-probe" };
    const sigBefore = mod1.configSignature(env);
    vi.resetModules();
    const mod2 = await import("../src/lib/db-identity");
    const sigAfter = mod2.configSignature(env);
    expect(sigAfter).toBe(sigBefore);
  });

  it("the REAL binding.signature produced by acquireVerified() is itself a hex digest and contains no fragment of the real DATABASE_URL (extends the C-04 auth-object check to the signature field)", async () => {
    const { acquireVerified } = await import("../src/lib/db-identity");
    const c = await acquireVerified();
    c.release();
    const sig = g.__nexusPoolBinding!.signature;
    expect(sig).toMatch(/^[0-9a-f]{64}$/);
    const rawUrl = process.env.DATABASE_URL ?? "";
    expect(sig).not.toContain(rawUrl);
    if (rawUrl.includes("@")) expect(sig).not.toContain(rawUrl.split("@")[0]); // credentials portion, if any
  });
});

describe("F-02: verifyFreshContext() releases its client exactly once on every path", () => {
  function spyOnNextRelease(options: { delayIdentityQueryMs?: number } = {}): { calls: () => number; restore: () => void } {
    const origConnect = Pool.prototype.connect;
    let calls = 0;
    (Pool.prototype as unknown as { connect: typeof origConnect }).connect = async function (this: Pool, ...args: unknown[]) {
      const client = await (origConnect as (...a: unknown[]) => unknown).apply(this, args);
      const c = client as { release: (err?: Error | boolean) => void; query: (...a: unknown[]) => unknown };
      const origRelease = c.release.bind(c);
      c.release = (err?: Error | boolean) => { calls++; return origRelease(err); };
      if (options.delayIdentityQueryMs) {
        // Deterministic timeout trigger (never flaky, unlike racing a tiny real timeout against loopback latency):
        // delays ONLY the identity-verification SELECT past NEXUS_DB_IDENTITY_VERIFY_TIMEOUT_MS, so the timeout
        // branch of verifyLiveConnection()'s Promise.race always wins, every run, on any machine.
        const origQuery = c.query.bind(c);
        const delayMs = options.delayIdentityQueryMs;
        c.query = (...a: unknown[]) => {
          const text = typeof a[0] === "string" ? a[0] : "";
          if (text.includes("current_database")) return new Promise((resolve) => setTimeout(() => resolve(origQuery(...a)), delayMs));
          return origQuery(...a);
        };
      }
      return client;
    } as typeof origConnect;
    return { calls: () => calls, restore: () => { Pool.prototype.connect = origConnect; } };
  }

  it("releases exactly once on a successful verification", async () => {
    const { verifyFreshContext } = await import("../src/lib/db-identity");
    const spy = spyOnNextRelease();
    try {
      const ctx = await verifyFreshContext();
      expect(ctx).toBe("local");
    } finally {
      spy.restore();
    }
    expect(spy.calls()).toBe(1);
  });

  it("releases exactly once when live verification times out (a real timeout against the real query path, deterministically triggered)", async () => {
    const { verifyFreshContext } = await import("../src/lib/db-identity");
    const spy = spyOnNextRelease({ delayIdentityQueryMs: 200 });
    const saved = process.env.NEXUS_DB_IDENTITY_VERIFY_TIMEOUT_MS;
    setEnv("NEXUS_DB_IDENTITY_VERIFY_TIMEOUT_MS", "20"); // 20ms timeout vs. a 200ms delayed query: deterministic
    try {
      await expect(verifyFreshContext()).rejects.toThrow(/timed out/i);
    } finally {
      spy.restore();
      if (saved === undefined) unsetEnv("NEXUS_DB_IDENTITY_VERIFY_TIMEOUT_MS"); else setEnv("NEXUS_DB_IDENTITY_VERIFY_TIMEOUT_MS", saved);
    }
    expect(spy.calls()).toBe(1);
  });

  it("calls release exactly once — never a second time — when the success-path release() call itself throws", async () => {
    // This is the exact F-02 bug: before the fix, the success-path release() sat inside the same try block the
    // catch re-released from, so a release() that itself threw would be caught and released again.
    const { verifyFreshContext } = await import("../src/lib/db-identity");
    const origConnect = Pool.prototype.connect;
    let calls = 0;
    let realRelease: ((err?: Error | boolean) => void) | undefined;
    (Pool.prototype as unknown as { connect: typeof origConnect }).connect = async function (this: Pool, ...args: unknown[]) {
      const client = await (origConnect as (...a: unknown[]) => unknown).apply(this, args);
      const c = client as { release: (err?: Error | boolean) => void };
      realRelease = c.release.bind(c); // kept only so this test can return the client to the pool afterward —
      // verifyFreshContext()/db-identity.ts never sees or uses this reference, so it has no bearing on what's
      // under test: the synthetic override below is the only release() the code under test ever calls.
      c.release = () => { calls++; throw new Error("synthetic release failure"); };
      return client;
    } as typeof origConnect;
    try {
      await expect(verifyFreshContext()).rejects.toThrow("synthetic release failure");
    } finally {
      Pool.prototype.connect = origConnect;
      realRelease?.(); // avoid leaking this client as permanently "checked out" from pg's own pool bookkeeping
    }
    expect(calls).toBe(1); // not 2 — the catch block never gets a second chance to call release on this client
  });

  it("acquireVerified() also releases exactly once on a (real) verification failure", async () => {
    const { acquireVerified } = await import("../src/lib/db-identity");
    const spy = spyOnNextRelease({ delayIdentityQueryMs: 200 });
    const saved = process.env.NEXUS_DB_IDENTITY_VERIFY_TIMEOUT_MS;
    setEnv("NEXUS_DB_IDENTITY_VERIFY_TIMEOUT_MS", "20");
    try {
      await expect(acquireVerified()).rejects.toThrow(/timed out/i);
    } finally {
      spy.restore();
      if (saved === undefined) unsetEnv("NEXUS_DB_IDENTITY_VERIFY_TIMEOUT_MS"); else setEnv("NEXUS_DB_IDENTITY_VERIFY_TIMEOUT_MS", saved);
    }
    expect(spy.calls()).toBe(1);
  });
});

describe("F-03: an in-place edit to the authorization config file, at an unchanged path, is configuration drift", () => {
  function writeMinimalLocalConfig(dir: string, extra: Record<string, unknown> = {}): string {
    const file = path.join(dir, "targets.json");
    writeFileSync(file, JSON.stringify({
      version: 1,
      production: { fingerprints: [] },
      isolated: [{
        label: "f03-probe local nexus_test",
        // Matches config/migration-targets.json's own committed "local nexus_test (127.0.0.1)" entry — the real
        // fingerprint of postgres://nexus_test_runner@127.0.0.1:5432/nexus_test, not a placeholder.
        fingerprint: "fbb30830b270b264ef3ef4932b6677c7094220f64e2e658113ecb913f2b8befb",
        endpoint: "direct",
        contexts: ["local", "ci"],
        runtimeRoles: ["nexus_test_runner"],
        ...extra,
      }],
    }));
    return file;
  }

  it("the same file, unchanged, is reused (no false-positive drift from merely re-reading it)", async () => {
    const dir = mkdtempSync(path.join(tmpdir(), "nexus-f03-"));
    const file = writeMinimalLocalConfig(dir);
    const saved = process.env.NEXUS_MIGRATION_TARGETS_FILE;
    setEnv("NEXUS_MIGRATION_TARGETS_FILE", file);
    try {
      const { acquireVerified } = await import("../src/lib/db-identity");
      const c1 = await acquireVerified();
      c1.release();
      const binding = g.__nexusPoolBinding;
      const c2 = await acquireVerified(); // file unchanged — must reuse, not drift
      c2.release();
      expect(g.__nexusPoolBinding).toBe(binding);
    } finally {
      if (saved === undefined) unsetEnv("NEXUS_MIGRATION_TARGETS_FILE"); else setEnv("NEXUS_MIGRATION_TARGETS_FILE", saved);
    }
  });

  it("editing the config file's CONTENT in place, at the SAME path, is detected as drift and leaves the existing binding untouched", async () => {
    const dir = mkdtempSync(path.join(tmpdir(), "nexus-f03-"));
    const file = writeMinimalLocalConfig(dir);
    const saved = process.env.NEXUS_MIGRATION_TARGETS_FILE;
    setEnv("NEXUS_MIGRATION_TARGETS_FILE", file);
    try {
      const { acquireVerified } = await import("../src/lib/db-identity");
      const c1 = await acquireVerified();
      c1.release();
      const before = g.__nexusPoolBinding;
      expect(before).toBeDefined();

      // Same path, different content — a harmless-looking additive field, not touching any env var.
      writeMinimalLocalConfig(dir, { $comment: "revised after the pool was already authorized" });

      await expect(acquireVerified()).rejects.toThrow(); // drift: environment-relevant file content changed
      expect(g.__nexusPoolBinding).toBe(before); // never mutated by the rejected drift attempt (C-02, still holds)
    } finally {
      if (saved === undefined) unsetEnv("NEXUS_MIGRATION_TARGETS_FILE"); else setEnv("NEXUS_MIGRATION_TARGETS_FILE", saved);
    }
  });

  it("the config file becoming unreadable at an unchanged path is also treated as drift (never silently kept authorizing against stale, now-inaccessible, config)", async () => {
    const dir = mkdtempSync(path.join(tmpdir(), "nexus-f03-"));
    const file = writeMinimalLocalConfig(dir);
    const saved = process.env.NEXUS_MIGRATION_TARGETS_FILE;
    setEnv("NEXUS_MIGRATION_TARGETS_FILE", file);
    try {
      const { acquireVerified } = await import("../src/lib/db-identity");
      const c1 = await acquireVerified();
      c1.release();
      const before = g.__nexusPoolBinding;

      const { unlinkSync } = await import("node:fs");
      unlinkSync(file); // same path, now unreadable

      await expect(acquireVerified()).rejects.toThrow();
      expect(g.__nexusPoolBinding).toBe(before);
    } finally {
      if (saved === undefined) unsetEnv("NEXUS_MIGRATION_TARGETS_FILE"); else setEnv("NEXUS_MIGRATION_TARGETS_FILE", saved);
    }
  });
});

describe("F-03A: authorization and signature generation use exactly one immutable configuration snapshot", () => {
  it("authorizedPool() reads the config file via loadConfigSnapshot() exactly once per call, and never calls loadConfig() at all (no second, independent read for the same decision)", async () => {
    const mg = (await import("../scripts/migration-guard")) as unknown as Record<string, (...a: unknown[]) => unknown>;
    const snapshotSpy = vi.spyOn(mg, "loadConfigSnapshot");
    const loadSpy = vi.spyOn(mg, "loadConfig");
    try {
      const { acquireVerified } = await import("../src/lib/db-identity");
      const c = await acquireVerified();
      c.release();
      expect(snapshotSpy).toHaveBeenCalledTimes(1); // exactly one read for this authorization decision
      expect(loadSpy).not.toHaveBeenCalled(); // never the second, independent read the old two-read design used
    } finally {
      snapshotSpy.mockRestore();
      loadSpy.mockRestore();
    }
  });

  it("a missing config file fails closed (throws, creates no binding); once the same path becomes readable, authorization succeeds from that point on", async () => {
    const dir = mkdtempSync(path.join(tmpdir(), "nexus-f03a-"));
    const file = path.join(dir, "targets.json"); // does not exist yet
    const saved = process.env.NEXUS_MIGRATION_TARGETS_FILE;
    setEnv("NEXUS_MIGRATION_TARGETS_FILE", file);
    try {
      const { acquireVerified } = await import("../src/lib/db-identity");
      await expect(acquireVerified()).rejects.toThrow(/missing or malformed authorization configuration/i);
      expect(g.__nexusPoolBinding).toBeUndefined(); // fail-closed: nothing was ever constructed

      writeFileSync(file, JSON.stringify({
        version: 1,
        production: { fingerprints: [] },
        isolated: [{
          label: "f03a-probe local nexus_test",
          fingerprint: "fbb30830b270b264ef3ef4932b6677c7094220f64e2e658113ecb913f2b8befb",
          endpoint: "direct",
          contexts: ["local", "ci"],
          runtimeRoles: ["nexus_test_runner"],
        }],
      }));

      const c = await acquireVerified(); // same path, now readable — must succeed
      c.release();
      expect(g.__nexusPoolBinding).toBeDefined();
    } finally {
      if (saved === undefined) unsetEnv("NEXUS_MIGRATION_TARGETS_FILE"); else setEnv("NEXUS_MIGRATION_TARGETS_FILE", saved);
    }
  });

  it("a malformed (invalid JSON) config file at the configured path fails closed, creating no binding, rather than silently falling back to a partial or stale decision", async () => {
    const dir = mkdtempSync(path.join(tmpdir(), "nexus-f03a-"));
    const file = path.join(dir, "targets.json");
    writeFileSync(file, "{ not valid json at all");
    const saved = process.env.NEXUS_MIGRATION_TARGETS_FILE;
    setEnv("NEXUS_MIGRATION_TARGETS_FILE", file);
    try {
      const { acquireVerified } = await import("../src/lib/db-identity");
      await expect(acquireVerified()).rejects.toThrow(/missing or malformed authorization configuration/i);
      expect(g.__nexusPoolBinding).toBeUndefined();
    } finally {
      if (saved === undefined) unsetEnv("NEXUS_MIGRATION_TARGETS_FILE"); else setEnv("NEXUS_MIGRATION_TARGETS_FILE", saved);
    }
  });

  it("a well-formed config file that validateConfig() itself rejects (e.g. a destructive role leaking into a shared Preview target) also fails closed, creating no binding", async () => {
    const dir = mkdtempSync(path.join(tmpdir(), "nexus-f03a-"));
    const file = path.join(dir, "targets.json");
    writeFileSync(file, JSON.stringify({
      version: 1,
      production: { fingerprints: [] },
      isolated: [{
        label: "f03a-invalid shared-preview-with-destructive-role",
        fingerprint: "fbb30830b270b264ef3ef4932b6677c7094220f64e2e658113ecb913f2b8befb",
        endpoint: "direct",
        contexts: ["preview"],
        roles: ["nexus_test_runner"],
        gitRefs: ["main"],
        runtimeRoles: ["nexus_test_runner"],
        destructiveRoles: ["nexus_test_runner"], // the ONLY violation: validateConfig() must reject on this alone — a shared Preview target may never be destructive-authorized
      }],
    }));
    const saved = process.env.NEXUS_MIGRATION_TARGETS_FILE;
    setEnv("NEXUS_MIGRATION_TARGETS_FILE", file);
    try {
      const { acquireVerified } = await import("../src/lib/db-identity");
      await expect(acquireVerified()).rejects.toThrow(/missing or malformed authorization configuration/i);
      expect(g.__nexusPoolBinding).toBeUndefined();
    } finally {
      if (saved === undefined) unsetEnv("NEXUS_MIGRATION_TARGETS_FILE"); else setEnv("NEXUS_MIGRATION_TARGETS_FILE", saved);
    }
  });

  it("the binding's signature always reflects the config content that was actually just authorized against, never an earlier probe of the same file taken before it changed", async () => {
    const dir = mkdtempSync(path.join(tmpdir(), "nexus-f03a-"));
    const file = path.join(dir, "targets.json");
    const contentA = JSON.stringify({
      version: 1,
      production: { fingerprints: [] },
      isolated: [{
        label: "f03a-content-a",
        fingerprint: "fbb30830b270b264ef3ef4932b6677c7094220f64e2e658113ecb913f2b8befb",
        endpoint: "direct",
        contexts: ["local", "ci"],
        runtimeRoles: ["nexus_test_runner"],
      }],
    });
    writeFileSync(file, contentA);
    const saved = process.env.NEXUS_MIGRATION_TARGETS_FILE;
    setEnv("NEXUS_MIGRATION_TARGETS_FILE", file);
    try {
      const { configSignature } = await import("../src/lib/db-identity");
      // Simulates a caller probing the signature once, independent of any authorization decision — representative
      // of what the OLD two-read design effectively treated as its "first" read.
      const probeSignatureForContentA = configSignature({ ...process.env });

      // The file changes (same path) before anything is actually authorized against it.
      const contentB = contentA.replace("f03a-content-a", "f03a-content-b-changed-before-authorization");
      writeFileSync(file, contentB);

      const { acquireVerified } = await import("../src/lib/db-identity");
      const c = await acquireVerified(); // the ONE snapshot read this call performs sees content B
      c.release();

      const bindingSignature = g.__nexusPoolBinding!.signature;
      const confirmSignatureForContentB = configSignature({ ...process.env }); // content B is still on disk, unchanged since authorization
      expect(bindingSignature).toBe(confirmSignatureForContentB); // consistent with what was actually just authorized
      expect(bindingSignature).not.toBe(probeSignatureForContentA); // never a stale signature from the earlier, since-changed read
    } finally {
      if (saved === undefined) unsetEnv("NEXUS_MIGRATION_TARGETS_FILE"); else setEnv("NEXUS_MIGRATION_TARGETS_FILE", saved);
    }
  });
});
