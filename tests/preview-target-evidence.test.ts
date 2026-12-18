/**
 * The operator evidence tool for P2 (scripts/test-db/preview-target-evidence.ts), run against local stand-ins.
 * Rewritten for Phase 3B.1 Task 4's hardening: --mode production|isolation, a required --expected-endpoint-id
 * (checked against both the hostname-derived id and, when exposed, the live neon.endpoint_id session value),
 * independent migration-role and runtime-role identity checks, counts-only data exposure (no aggregate of a
 * column's VALUE), and the refusal (not just a failing check) when isolation mode's target already equals the
 * supplied production host. It must never print a URL or password.
 */
import { spawn, execFile } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import { once } from "node:events";
import { tmpdir } from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { describe, expect, it } from "vitest";
import { endpointIdOf, parseEnvFile } from "../scripts/test-db/preview-target-evidence";
import { makeUser } from "./helpers";

const exec = promisify(execFile);
const TSX = path.join(process.cwd(), "node_modules", ".bin", "tsx");
const SCRIPT = path.join(process.cwd(), "scripts", "test-db", "preview-target-evidence.ts");
// The script enforces explicit TLS hostname verification (Task 4): every connection sets
// `servername: host` and `rejectUnauthorized: true`. Postgres's local snakeoil certificate is issued for
// CN/SAN "localhost", not an IP literal — so the stand-in URL below rewrites the host to "localhost"
// (same loopback address, same role/database) to get a cert the handshake can actually verify, the same
// way a real Neon hostname (never a bare IP) does hosted.
const rawLocal = process.env.DATABASE_URL!; // the guarded disposable test database (contains test users)
const LOCAL = (() => { const u = new URL(rawLocal); u.hostname = "localhost"; return u.toString(); })();
const LOCAL_ENDPOINT_ID = endpointIdOf(new URL(LOCAL).hostname); // "localhost" — deterministic stand-in

async function run(envText: string, args: string[]) {
  const dir = mkdtempSync(path.join(tmpdir(), "evidence-"));
  const file = path.join(dir, "preview.env");
  try {
    writeFileSync(file, envText, { mode: 0o600 });
    const r = await exec(TSX, [SCRIPT, "--env-file", file, ...args], { timeout: 60_000 });
    return { code: 0, out: r.stdout + r.stderr, stdout: r.stdout };
  } catch (e) {
    const x = e as { code: number; stdout: string; stderr: string };
    return { code: x.code, out: x.stdout + x.stderr, stdout: x.stdout };
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

// The script's only stdout output is the final JSON.stringify(...) line (every diagnostic/note goes to
// stderr) — parse stdout alone, never the combined stdout+stderr used for leak assertions, so a stderr
// note emitted after the JSON (e.g. the "other variable(s)" note) can never corrupt the parse.
const parsed = (stdout: string) => JSON.parse(stdout.slice(stdout.indexOf("{")));
const checkNamed = (report: { checks: { name: string; ok: boolean; detail: string }[] }, name: string) =>
  report.checks.find((c) => c.name === name);

describe("preview-target-evidence", () => {
  it("parses `vercel env pull` output and Neon endpoint ids", () => {
    expect(parseEnvFile('DATABASE_URL="postgres://a@h/db"\nX=1\n# c\n')).toEqual({ DATABASE_URL: "postgres://a@h/db", X: "1" });
    expect(endpointIdOf("ep-cool-name-123-pooler.eu-central-1.aws.neon.tech")).toBe("ep-cool-name-123");
    expect(endpointIdOf("ep-cool-name-123.eu-central-1.aws.neon.tech")).toBe("ep-cool-name-123");
  });

  it("normalizes a pooled hostname alias (mixed case, with and without -pooler) to the same endpoint id", () => {
    // Phase 3B.1 QA hardening: an operator could be handed the pooled or the direct hostname, in any case,
    // for the same Neon endpoint — all four must resolve to one identity or a real pooled/direct pair could
    // be silently treated as two different targets.
    expect(endpointIdOf("EP-Cool-Name-123.eu-central-1.aws.neon.tech")).toBe("ep-cool-name-123");
    expect(endpointIdOf("EP-Cool-Name-123-POOLER.eu-central-1.aws.neon.tech".toLowerCase())).toBe("ep-cool-name-123");
    expect(endpointIdOf("ep-cool-name-123-pooler.eu-central-1.aws.neon.tech"))
      .toBe(endpointIdOf("ep-cool-name-123.eu-central-1.aws.neon.tech"));
  });

  describe("usage errors (exit code 2, no connection attempted)", () => {
    it("refuses with no --mode", async () => {
      const r = await run(`DATABASE_URL="${LOCAL}"\n`, ["--expected-endpoint-id", LOCAL_ENDPOINT_ID]);
      expect(r.code).toBe(2);
      expect(r.out).toMatch(/--mode production\|isolation/);
    });

    it("refuses with an invalid --mode", async () => {
      const r = await run(`DATABASE_URL="${LOCAL}"\n`, ["--mode", "bogus", "--expected-endpoint-id", LOCAL_ENDPOINT_ID]);
      expect(r.code).toBe(2);
    });

    it("refuses without --expected-endpoint-id in either mode", async () => {
      const r = await run(`DATABASE_URL="${LOCAL}"\n`, ["--mode", "production"]);
      expect(r.code).toBe(2);
      expect(r.out).toMatch(/--expected-endpoint-id/);
    });

    it("refuses isolation mode without --git-ref and --production-direct-host", async () => {
      const r = await run(`DATABASE_URL="${LOCAL}"\n`, ["--mode", "isolation", "--expected-endpoint-id", LOCAL_ENDPOINT_ID]);
      expect(r.code).toBe(2);
      expect(r.out).toMatch(/--git-ref.*--production-direct-host/);
    });
  });

  it("production mode: identifies the migration role, and is fail-closed (not silently passing) when the local stand-in cannot expose neon.endpoint_id", async () => {
    const r = await run(`DATABASE_URL="${LOCAL}"\nDATABASE_URL_UNPOOLED="${LOCAL}"\n`, ["--mode", "production", "--expected-endpoint-id", LOCAL_ENDPOINT_ID]);
    const report = parsed(r.stdout);
    expect(r.code).toBe(1); // local Postgres doesn't expose neon.* session GUCs — INCONCLUSIVE fails closed, never a silent PASS
    expect(report.verdict).toBe("FAIL");
    const identityMatches = checkNamed(report, "migration role: connected identity matches the URL");
    expect(identityMatches?.ok).toBe(true);
    const hostnameMatch = checkNamed(report, "migration role: hostname-derived endpoint id matches the operator-supplied authoritative endpoint id");
    expect(hostnameMatch?.ok).toBe(true);
    const liveGuc = checkNamed(report, "migration role: server-reported neon.endpoint_id is available to cross-check");
    expect(liveGuc?.ok).toBe(false);
    expect(liveGuc?.detail).toMatch(/INCONCLUSIVE/);
    const superuser = checkNamed(report, "migration role: role is not a superuser");
    expect(superuser?.ok).toBe(true);
    expect(report.identity.migration.dataCounts).toBeTypeOf("object");
    expect(r.out).not.toMatch(/postgres(ql)?:\/\//);
  }, 60_000);

  it("reports the runtime role's identity independently, and FAILS the overall verdict (hard acceptance gate, not advisory) when DATABASE_URL and DATABASE_URL_UNPOOLED share a role", async () => {
    const r = await run(`DATABASE_URL="${LOCAL}"\nDATABASE_URL_UNPOOLED="${LOCAL}"\n`, ["--mode", "production", "--expected-endpoint-id", LOCAL_ENDPOINT_ID]);
    const report = parsed(r.stdout);
    const sameRole = checkNamed(report, "runtime role is distinct from the migration role (required for acceptance — separation of duties)");
    expect(sameRole?.ok).toBe(false);
    expect(sameRole?.detail).toMatch(/not acceptable for final acceptance/);
    expect(report.identity.runtime).not.toBeNull();
    expect(report.verdict).toBe("FAIL"); // the shared-role check alone is enough to fail acceptance
  }, 60_000);

  it("FAILS when the runtime and migration URLs name different databases", async () => {
    const a = new URL(LOCAL), b = new URL(LOCAL);
    b.pathname = "/nexus_e2e";
    const r = await run(`DATABASE_URL="${a}"\nDATABASE_URL_UNPOOLED="${b}"\n`, ["--mode", "production", "--expected-endpoint-id", LOCAL_ENDPOINT_ID]);
    expect(r.code).toBe(1);
    expect(r.out).toContain("do not name the same database and endpoint");
  }, 60_000);

  it("isolation mode refuses outright — not just a failing check — when the target's own endpoint equals --production-direct-host", async () => {
    const r = await run(`DATABASE_URL="${LOCAL}"\nDATABASE_URL_UNPOOLED="${LOCAL}"\n`,
      ["--mode", "isolation", "--expected-endpoint-id", LOCAL_ENDPOINT_ID, "--git-ref", "x", "--production-direct-host", new URL(LOCAL).hostname]);
    expect(r.code).toBe(1);
    const report = parsed(r.stdout);
    const refusal = checkNamed(report, "isolation mode is applicable (target is not itself the supplied Production host)");
    expect(refusal?.ok).toBe(false);
    expect(refusal?.detail).toMatch(/would test Production's credential against itself/);
    // Refused before any live-role identity check ran — proves this is a hard stop, not a check among others.
    expect(checkNamed(report, "migration role: connected identity matches the URL")).toBeUndefined();
    expect(report.identity).toBeNull();
  }, 60_000);

  it("isolation mode: an unreachable production host is inconclusive on the credential-isolation probe, never a pass", async () => {
    // 203.0.113.1 (TEST-NET-3, RFC 5737) rather than 127.0.0.1.invalid: endpointIdOf() keys off the
    // hostname's first dot-segment, and "127.0.0.1.invalid" and the real local target (127.0.0.1) both
    // derive to "127" — which would trip the "is this the same host as the target" refusal above instead
    // of exercising the unreachable-host path this test means to cover.
    const r = await run(`DATABASE_URL="${LOCAL}"\nDATABASE_URL_UNPOOLED="${LOCAL}"\n`,
      ["--mode", "isolation", "--expected-endpoint-id", LOCAL_ENDPOINT_ID, "--git-ref", "x", "--production-direct-host", "203.0.113.1"]);
    const report = parsed(r.stdout);
    const iso = checkNamed(report, "this target's credential is rejected by production");
    expect(iso?.ok).toBe(false);
    expect(iso?.detail).toMatch(/inconclusive/);
    expect(report.proposedEntry).toBeUndefined(); // no entry is proposed unless every check passes
  }, 60_000);

  it("isolation mode: data exposure is reported as counts only, and the presence of test data never leaks a URL or password", async () => {
    await makeUser("Evidence data probe"); // the database now holds a customer-like record
    const u = new URL(LOCAL);
    const realPassword = decodeURIComponent(u.password);
    const r = await run(`DATABASE_URL="${u}"\nDATABASE_URL_UNPOOLED="${u}"\n`,
      ["--mode", "isolation", "--expected-endpoint-id", LOCAL_ENDPOINT_ID, "--git-ref", "personalization/cop-integration", "--production-direct-host", "203.0.113.1"]);
    const report = parsed(r.stdout);
    expect(report.identity.migration.dataCounts).toBeTypeOf("object");
    expect(Object.values(report.identity.migration.dataCounts as Record<string, number>).every((n) => typeof n === "number")).toBe(true);
    // Counts only: the evidence must never contain anything resembling an actual row value (name/email/etc).
    expect(JSON.stringify(report)).not.toMatch(/Evidence data probe/);
    expect(r.out).not.toContain(realPassword);
    expect(r.out).not.toMatch(/postgres(ql)?:\/\//);
  }, 60_000);

  it("FAILS closed when DATABASE_URL_UNPOOLED is not a valid URL at all (malformed connection string)", async () => {
    const r = await run(`DATABASE_URL="${LOCAL}"\nDATABASE_URL_UNPOOLED="not a postgres url"\n`, ["--mode", "production", "--expected-endpoint-id", LOCAL_ENDPOINT_ID]);
    expect(r.code).toBe(1);
    const report = parsed(r.stdout);
    expect(report.verdict).toBe("FAIL");
    expect(r.out).toContain("DATABASE_URL and DATABASE_URL_UNPOOLED cannot both be parsed");
    // Never echoes the malformed value back, even though it isn't a real credential.
    expect(r.out).not.toContain("not a postgres url");
  }, 60_000);

  it("FAILS closed (never silently passes) when the migration role's connection cannot be established at all", async () => {
    // Both variables point at the same (unreachable) host, so the "name the same database/endpoint"
    // consistency check passes and the run proceeds to the actual connection attempt, which then fails —
    // this exercises the "no identity available" path distinctly from the INCONCLUSIVE-GUC path covered
    // above (a successful connection with missing session state) and from the malformed-URL case above it
    // (which fails before any connection is even attempted).
    const badHost = "203.0.113.1"; // RFC 5737 TEST-NET-3: guaranteed unreachable, never routed
    const unreachable = new URL(LOCAL);
    unreachable.hostname = badHost;
    const r = await run(`DATABASE_URL="${unreachable}"\nDATABASE_URL_UNPOOLED="${unreachable}"\n`,
      ["--mode", "production", "--expected-endpoint-id", endpointIdOf(badHost), "--timeout-ms", "3000"]);
    expect(r.code).toBe(1);
    const report = parsed(r.stdout);
    expect(report.verdict).toBe("FAIL");
    const session = checkNamed(report, "migration role: read-only identity session");
    expect(session?.ok).toBe(false);
    expect(report.identity).toBeNull();
  }, 20_000);

  it("the overall run deadline fails closed (not a silent pass) and still cleans up when exceeded", async () => {
    // A 1ms timeout races the deadline against the connection/check work started in body() — on a real
    // hosted target with meaningful latency this is the normal defense against a hung verification query;
    // locally it is exercised by setting the budget below what any connection can complete in.
    const r = await run(`DATABASE_URL="${LOCAL}"\nDATABASE_URL_UNPOOLED="${LOCAL}"\n`,
      ["--mode", "production", "--expected-endpoint-id", LOCAL_ENDPOINT_ID, "--timeout-ms", "1"]);
    expect(r.code).toBe(1);
    const report = parsed(r.stdout);
    expect(report.verdict).toBe("FAIL");
    const deadline = checkNamed(report, "completed within the timeout");
    expect(deadline?.ok).toBe(false);
    expect(deadline?.detail).toMatch(/exceeded 1ms/);
  }, 20_000);

  it("cleans up open connections and exits distinctly (130) on SIGINT/SIGTERM, instead of hanging or leaking sockets", async () => {
    // A bare TCP listener that accepts the socket but never sends the Postgres startup response keeps the
    // client's pg.connect() genuinely pending — this container's network returns ECONNREFUSED for an
    // unreachable IP almost instantly, too fast to reliably interrupt mid-flight, so a real hang is needed.
    const dir = mkdtempSync(path.join(tmpdir(), "evidence-sig-"));
    const stuck = createServer((socket) => { socket.on("error", () => {}); /* never responds */ });
    try {
      stuck.listen(0, "127.0.0.1");
      await once(stuck, "listening");
      const port = (stuck.address() as { port: number }).port;
      const stuckUrl = new URL(LOCAL);
      stuckUrl.port = String(port);
      const file = path.join(dir, "preview.env");
      writeFileSync(file, `DATABASE_URL="${stuckUrl}"\nDATABASE_URL_UNPOOLED="${stuckUrl}"\n`, { mode: 0o600 });
      const connected = once(stuck, "connection", { signal: AbortSignal.timeout(4_000) });
      const child = spawn(TSX, [SCRIPT, "--env-file", file, "--mode", "production", "--expected-endpoint-id", LOCAL_ENDPOINT_ID, "--timeout-ms", "55000"]);
      let stderr = "";
      child.stderr.on("data", (d) => { stderr += String(d); });
      const exited = new Promise<{ code: number | null; signal: NodeJS.Signals | null }>((resolve) =>
        child.on("exit", (code, signal) => resolve({ code, signal })));
      // Interrupt only after the local listener sees the pending connection.
      try {
        await connected;
      } finally {
        child.kill("SIGTERM");
      }
      const { code } = await Promise.race([
        exited,
        new Promise<never>((_, reject) => setTimeout(() => reject(new Error("did not exit after SIGTERM — cleanup handler may be hanging")), 10_000)),
      ]);
      expect(code).toBe(130);
      expect(stderr).toMatch(/interrupted by SIGTERM/);
      expect(stderr).not.toMatch(/postgres(ql)?:\/\//);
    } finally {
      stuck.close();
      rmSync(dir, { recursive: true, force: true });
    }
  }, 15_000);
});
