/**
 * apply-preview-target.ts is DISABLED (2026-12-07, F03): it and its companion evidence gatherer
 * (preview-target-evidence.ts) assume one identity per Preview target, the model from before the
 * migrationRoles/runtimeRoles role-separation correction. These tests confirm the tool refuses to run at all —
 * for any input, including a report shaped exactly like the one that would have passed before this correction —
 * rather than silently validating or writing against a schema it was never updated to understand.
 *
 * The previous, extensive test suite exercising verifyReport's actual verification logic (PASS reports, the
 * control-plane credential-evidence path, scope binding, CLI dry-run/--write) is retired along with the
 * function it tested; it has no replacement until the tool itself is rewritten for two identities.
 */
import { execFile } from "node:child_process";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { describe, expect, it } from "vitest";
import { verifyReport } from "../scripts/test-db/apply-preview-target";
import { CONFIG_PATH, fingerprintOf, loadConfig } from "../scripts/migration-guard";

const HOST = "ep-synthetic-fixture-000000.eu-central-1.aws.neon.tech"; // fixture only
const REF = "preview";
const ROLE = "preview_fixture_role";
const FP = fingerprintOf(HOST, 5432, "neondb");
const CHECKS = [
  "both variables present", "pooled and direct URLs name the same database, role and endpoint", "direct URL parses strictly",
  "migration URL is a direct (non-pooled) host", "dedicated role (not the default owner role copied from the parent)",
  "Preview endpoint differs from the production endpoint", "connected identity matches the URL",
  "no customer data present (aggregate counts only)", "Preview credential is rejected by production",
].map((name) => ({ name, ok: true, detail: "fixture" }));
/** Shaped exactly like a report that would have PASSED under the pre-2026-12-07 single-role schema. */
const wouldHavePassedReport = () => ({
  tool: "preview-target-evidence", version: 2, verdict: "PASS", run: { gitRef: REF, productionDirectHost: "ep-prod-fixture.eu-central-1.aws.neon.tech" },
  checks: structuredClone(CHECKS),
  identity: { directHost: HOST, port: 5432, endpointId: "ep-synthetic-fixture-000000", database: "neondb", role: ROLE, fingerprint: FP },
  proposedEntry: { label: `preview/${REF}`, fingerprint: FP, endpoint: "direct" as const, contexts: ["preview" as const], roles: [ROLE], gitRefs: [REF] },
});
const config = () => structuredClone(loadConfig({})!);

describe("apply-preview-target: disabled pending the two-identity rewrite (F03)", () => {
  it("refuses a report that would have PASSED under the old single-role schema", () => {
    const v = verifyReport(wouldHavePassedReport(), config());
    expect(v.ok).toBe(false);
    expect(v.problems.join()).toMatch(/disabled/i);
    expect(v.problems.join()).toMatch(/migrationRoles\/runtimeRoles/);
  });
  it("refuses an empty/garbage report the same way (no input shape makes it run)", () => {
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const v = verifyReport({} as any, config());
    expect(v.ok).toBe(false);
    expect(v.problems.join()).toMatch(/disabled/i);
  });
  it("refuses even with simulateOnly or a control-plane approval set", () => {
    const v = verifyReport(wouldHavePassedReport(), config(), { simulateOnly: true, controlPlaneApproval: "x", approvedScope: { role: ROLE, database: "neondb", gitRef: REF } });
    expect(v.ok).toBe(false);
  });
  it("never produces a usable entry or simulation to act on", () => {
    const v = verifyReport(wouldHavePassedReport(), config());
    expect(v.entry).toBeUndefined();
    expect(v.simulation).toEqual([]);
  });

  it("the CLI exits non-zero, prints the disabled reason, and leaves config/migration-targets.json untouched even with --write", async () => {
    const before = readFileSync(CONFIG_PATH, "utf8");
    const f = path.join(mkdtempSync(path.join(tmpdir(), "apply-")), "report.json");
    writeFileSync(f, JSON.stringify(wouldHavePassedReport()));
    const bin = path.join(process.cwd(), "node_modules", ".bin", "tsx");
    await expect(promisify(execFile)(bin, ["scripts/test-db/apply-preview-target.ts", "--report", f, "--write"], { timeout: 60_000 }))
      .rejects.toMatchObject({ code: 1 });
    expect(readFileSync(CONFIG_PATH, "utf8")).toBe(before);
  }, 60_000);

  it("the CLI's stderr names the disabled reason before any argument parsing", async () => {
    const bin = path.join(process.cwd(), "node_modules", ".bin", "tsx");
    try {
      await promisify(execFile)(bin, ["scripts/test-db/apply-preview-target.ts"], { timeout: 60_000 });
      throw new Error("expected a non-zero exit");
    } catch (e) {
      expect((e as { stderr: string }).stderr).toMatch(/DISABLED/);
    }
  }, 60_000);
});
