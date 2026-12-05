/**
 * The operator evidence tool for P2 (scripts/test-db/preview-target-evidence.ts), run against local stand-ins:
 * it must never print a URL or password, and must FAIL whenever data is present, the credential is shared, the
 * endpoints coincide or the two URLs disagree.
 */
import { execFile } from "node:child_process";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { describe, expect, it } from "vitest";
import { endpointIdOf, parseEnvFile } from "../scripts/test-db/preview-target-evidence";
import { makeUser } from "./helpers";

const exec = promisify(execFile);
const TSX = path.join(process.cwd(), "node_modules", ".bin", "tsx");
const SCRIPT = path.join(process.cwd(), "scripts", "test-db", "preview-target-evidence.ts");
const LOCAL = process.env.DATABASE_URL!; // the guarded disposable test database (contains test users)

async function run(envText: string, args: string[]) {
  const dir = mkdtempSync(path.join(tmpdir(), "evidence-"));
  const file = path.join(dir, "preview.env");
  writeFileSync(file, envText);
  try {
    const r = await exec(TSX, [SCRIPT, "--env-file", file, ...args], { timeout: 60_000 });
    return { code: 0, out: r.stdout + r.stderr };
  } catch (e) {
    const x = e as { code: number; stdout: string; stderr: string };
    return { code: x.code, out: x.stdout + x.stderr };
  }
}

describe("preview-target-evidence", () => {
  it("parses `vercel env pull` output and Neon endpoint ids", () => {
    expect(parseEnvFile('DATABASE_URL="postgres://a@h/db"\nX=1\n# c\n')).toEqual({ DATABASE_URL: "postgres://a@h/db", X: "1" });
    expect(endpointIdOf("ep-cool-name-123-pooler.eu-central-1.aws.neon.tech")).toBe("ep-cool-name-123");
    expect(endpointIdOf("ep-cool-name-123.eu-central-1.aws.neon.tech")).toBe("ep-cool-name-123");
  });

  it("FAILS for a database with data, a shared credential and identical endpoints — and prints no URL or password", async () => {
    await makeUser("Evidence data probe"); // the database now holds a customer-like record
    const u = new URL(LOCAL); u.password = "S3cretPreviewPw";
    const r = await run(`DATABASE_URL="${u}"\nDATABASE_URL_UNPOOLED="${u}"\n`, ["--git-ref", "personalization/cop-integration", "--production-direct-host", "127.0.0.1"]);
    expect(r.code).toBe(1);
    const report = JSON.parse(r.out.slice(r.out.indexOf("{")));
    expect(report.verdict).toBe("FAIL");
    const failed = report.checks.filter((c: { ok: boolean }) => !c.ok).map((c: { name: string }) => c.name);
    expect(failed).toEqual(expect.arrayContaining([
      "no customer data present (aggregate counts only)",
      "Preview endpoint differs from the production endpoint",
      "Preview credential is rejected by production",
    ]));
    expect(report.proposedEntry).toBeUndefined(); // no entry is proposed unless every check passes
    expect(r.out).not.toContain("S3cretPreviewPw");
    expect(r.out).not.toMatch(/postgres(ql)?:\/\//);
    expect(report.identity.fingerprint).toMatch(/^[0-9a-f]{64}$/);
  }, 60_000);

  it("FAILS when the runtime and migration URLs name different databases", async () => {
    const a = new URL(LOCAL), b = new URL(LOCAL);
    b.pathname = "/nexus_e2e";
    const r = await run(`DATABASE_URL="${a}"\nDATABASE_URL_UNPOOLED="${b}"\n`, ["--git-ref", "x"]);
    expect(r.code).toBe(1);
    expect(r.out).toContain("do not name the same database");
  }, 60_000);

  it("an unreachable production host is inconclusive, never a pass", async () => {
    const r = await run(`DATABASE_URL="${LOCAL}"\nDATABASE_URL_UNPOOLED="${LOCAL}"\n`, ["--git-ref", "x", "--production-direct-host", "127.0.0.1.invalid"]);
    const report = JSON.parse(r.out.slice(r.out.indexOf("{")));
    const iso = report.checks.find((c: { name: string }) => c.name === "Preview credential is rejected by production");
    expect(iso.ok).toBe(false);
    expect(iso.detail).toMatch(/inconclusive/);
  }, 60_000);
});
