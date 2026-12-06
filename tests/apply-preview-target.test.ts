/**
 * The P2 apply step (scripts/test-db/apply-preview-target.ts) with a SYNTHETIC report. The values below are test
 * fixtures, not the real Preview database: the real entry is written only from the operator's report.
 */
import { execFile } from "node:child_process";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { describe, expect, it } from "vitest";
import { verifyReport } from "../scripts/test-db/apply-preview-target";
import { CONFIG_PATH, type TargetConfig, fingerprintOf, loadConfig } from "../scripts/migration-guard";

const HOST = "ep-synthetic-fixture-000000.eu-central-1.aws.neon.tech"; // fixture only
const REF = "personalization/cop-integration";
const ROLE = "preview_cop_integration";
const FP = fingerprintOf(HOST, 5432, "neondb");
const CHECKS = [
  "both variables present", "pooled and direct URLs name the same database, role and endpoint", "direct URL parses strictly",
  "migration URL is a direct (non-pooled) host", "dedicated role (not the default owner role copied from the parent)",
  "Preview endpoint differs from the production endpoint", "connected identity matches the URL",
  "no customer data present (aggregate counts only)", "Preview credential is rejected by production",
].map((name) => ({ name, ok: true, detail: "fixture" }));
const report = () => ({
  tool: "preview-target-evidence", version: 2, verdict: "PASS", run: { gitRef: REF, productionDirectHost: "ep-prod-fixture.eu-central-1.aws.neon.tech" },
  checks: structuredClone(CHECKS),
  identity: { directHost: HOST, port: 5432, endpointId: "ep-synthetic-fixture-000000", database: "neondb", role: ROLE, fingerprint: FP },
  proposedEntry: { label: `preview/${REF}`, fingerprint: FP, endpoint: "direct" as const, contexts: ["preview" as const], roles: [ROLE], gitRefs: [REF] },
});
const config = (): TargetConfig => structuredClone(loadConfig({})!);
const SCOPE = { role: ROLE, database: "neondb", gitRef: REF };

describe("apply-preview-target: verification", () => {
  it("accepts a complete PASS report, recomputes the fingerprint and simulates GD11 and the refusals", () => {
    const v = verifyReport(report(), config());
    expect(v.problems).toEqual([]);
    expect(v.ok).toBe(true);
    expect(v.simulation.map((s) => [s.case, s.rule, s.code])).toEqual([
      ["authorized Preview build: skip migrations, continue to the build", "GD11", 78],
      ["explicit migration on the authorized Preview: refused", "GD11", 1],
      ["another branch reusing the variables", "GD8", 1],
      ["recreated endpoint", "GD8", 1],
      ["another role on the same endpoint", "GD8", 1],
      ["runtime and migration URLs on different endpoints", "GD2", 1],
      ["dedicated variables missing (integration values only): fail, never fall back", "GD8", 1],
    ]);
  });

  const bad: Array<[string, (r: ReturnType<typeof report>) => void, RegExp]> = [
    ["a FAIL verdict", (r) => { r.verdict = "FAIL"; }, /not PASS/],
    ["a failed credential check", (r) => { r.checks[8].ok = false; }, /Preview credential is rejected by production/],
    ["a failed data check", (r) => { r.checks[7].ok = false; }, /no customer data/],
    ["a missing check", (r) => { r.checks.splice(2, 1); }, /check missing: direct URL parses strictly/],
    ["a missing login check", (r) => { r.checks.pop(); }, /check failed or missing: Preview credential/],
    ["a tampered fingerprint", (r) => { r.identity.fingerprint = "0".repeat(64); }, /does not match/],
    ["an entry fingerprint differing from the identity", (r) => { r.proposedEntry.fingerprint = fingerprintOf("ep-other.x", 5432, "neondb"); }, /independently computed/],
    ["a pooled direct host", (r) => { r.identity.directHost = "ep-x-pooler.eu-central-1.aws.neon.tech"; r.identity.fingerprint = fingerprintOf(r.identity.directHost, 5432, "neondb"); r.proposedEntry.fingerprint = r.identity.fingerprint; }, /pooled host/],
    ["the copied owner role", (r) => { r.identity.role = "neondb_owner"; r.proposedEntry.roles = ["neondb_owner"]; }, /dedicated role/],
    ["a wildcard branch", (r) => { r.proposedEntry.gitRefs = ["personalization/*"]; }, /gitRefs/],
    ["a branch other than the run's", (r) => { r.proposedEntry.gitRefs = ["main"]; }, /gitRefs/],
    ["more contexts than preview", (r) => { (r.proposedEntry.contexts as string[]).push("development"); }, /contexts/],
  ];
  for (const [name, mutate, msg] of bad) {
    it(`refuses ${name}`, () => {
      const r = report();
      mutate(r);
      const v = verifyReport(r, config());
      expect(v.ok).toBe(false);
      expect(v.problems.join("\n")).toMatch(msg);
    });
  }

  it("refuses a Production identity", () => {
    const c = config();
    c.production.fingerprints = [FP];
    expect(verifyReport(report(), c).problems.join()).toMatch(/Production identity/);
  });
});

describe("apply-preview-target: command line", () => {
  it("dry run prints the verification and leaves config/migration-targets.json untouched", async () => {
    const before = readFileSync(CONFIG_PATH, "utf8");
    const f = path.join(mkdtempSync(path.join(tmpdir(), "apply-")), "report.json");
    writeFileSync(f, JSON.stringify(report()));
    const { stdout } = await promisify(execFile)(path.join(process.cwd(), "node_modules", ".bin", "tsx"), ["scripts/test-db/apply-preview-target.ts", "--report", f], { timeout: 60_000 });
    expect(JSON.parse(stdout).ok).toBe(true);
    expect(readFileSync(CONFIG_PATH, "utf8")).toBe(before);
  }, 60_000);
});

describe("apply-preview-target: owner-approved control-plane credential evidence", () => {
  const withoutLogin = () => {
    const r = report() as ReturnType<typeof report> & { controlPlaneCredentialEvidence?: object };
    r.checks[8] = { name: "Preview credential is rejected by production", ok: false, detail: "inconclusive (not executed)" };
    r.verdict = "FAIL";
    r.controlPlaneCredentialEvidence = { roleAbsentFromProduction: true, role: ROLE, productionProject: "fixture-project", productionBranch: "production", inspectedAt: "2026-12-05T00:00:00Z", method: "Neon Console roles list" };
    return r;
  };
  it("without the login test and without approval: refused", () => {
    expect(verifyReport(withoutLogin(), config()).problems.join()).toMatch(/obtain owner approval for control-plane evidence/);
  });
  it("with an approval reference and complete control-plane evidence: accepted, GD11 simulated", () => {
    const v = verifyReport(withoutLogin(), config(), { controlPlaneApproval: "owner-msg-2026-12-05", approvedScope: SCOPE });
    expect(v.problems).toEqual([]);
    expect(v.simulation[0]).toMatchObject({ rule: "GD11", code: 78, ok: true });
  });
  it("approval does not excuse incomplete evidence or any other failed check", () => {
    const a = withoutLogin(); (a.controlPlaneCredentialEvidence as Record<string, unknown>).roleAbsentFromProduction = false;
    expect(verifyReport(a, config(), { controlPlaneApproval: "x", approvedScope: SCOPE }).ok).toBe(false);
    const b = withoutLogin(); (b.controlPlaneCredentialEvidence as Record<string, unknown>).role = "another_role";
    expect(verifyReport(b, config(), { controlPlaneApproval: "x", approvedScope: SCOPE }).ok).toBe(false);
    const c = withoutLogin(); c.checks[7].ok = false; // customer data present
    expect(verifyReport(c, config(), { controlPlaneApproval: "x", approvedScope: SCOPE }).ok).toBe(false);
  });
});


describe("apply-preview-target: independently produced evidence (candidateEntry, control-plane fields)", () => {
  // Shaped like the owner's independent evidence file; hosts are fixtures (real hosts stay out of this public repo).
  const independent = () => {
    const r = report() as Record<string, unknown> & ReturnType<typeof report>;
    r.source = "independent connector inspection";
    r.generatedAt = "2026-12-05";
    r.verdict = "FAIL";
    r.checks[8] = { name: "Preview credential is rejected by production", ok: false, detail: "NOT EXECUTED: production role inventory lacks the dedicated role" };
    (r.identity as Record<string, unknown>).productionRoleAbsent = true;
    r.candidateEntry = r.proposedEntry;
    delete (r as Record<string, unknown>).proposedEntry;
    return r;
  };
  it("reads candidateEntry and, in simulate-only mode, runs every check and the guard simulation without authorizing", () => {
    const v = verifyReport(independent(), config(), { simulateOnly: true });
    expect(v.ok).toBe(true);
    expect(v.credentialEvidence).toBe("pending");
    expect(v.simulation[0]).toMatchObject({ rule: "GD11", code: 78 });
  });
  it("without approval it is refused (the login test was not executed)", () => {
    const v = verifyReport(independent(), config());
    expect(v.ok).toBe(false);
    expect(v.credentialEvidence).toBe("pending");
  });
  it("with an approval reference, the control-plane fields are accepted and labelled as NOT an executed test", () => {
    const v = verifyReport(independent(), config(), { controlPlaneApproval: "owner-approval-ref", approvedScope: SCOPE });
    expect(v.ok).toBe(true);
    expect(v.credentialEvidence).toBe("control-plane (owner-approved; NOT an executed authentication test)");
  });
  it("approval without the control-plane facts (role absent, Production endpoint, time) is not enough", () => {
    for (const drop of ["productionRoleAbsent", "generatedAt", "productionDirectHost"] as const) {
      const r = independent();
      if (drop === "productionRoleAbsent") (r.identity as Record<string, unknown>).productionRoleAbsent = false;
      if (drop === "generatedAt") delete (r as Record<string, unknown>).generatedAt;
      if (drop === "productionDirectHost") (r.run as Record<string, unknown>).productionDirectHost = null;
      expect(verifyReport(r, config(), { controlPlaneApproval: "x", approvedScope: SCOPE }).ok, drop).toBe(false);
    }
  });
  it("an executed rejection is labelled as such", () => {
    expect(verifyReport(report(), config()).credentialEvidence).toBe("authentication-rejection-test");
  });
  it("simulate-only never excuses a failure other than the login test", () => {
    const r = independent(); r.checks[7].ok = false;
    expect(verifyReport(r, config(), { simulateOnly: true }).ok).toBe(false);
  });
});

describe("apply-preview-target: the approval is bound to its exact scope", () => {
  const cpReport = () => {
    const r = report() as ReturnType<typeof report> & Record<string, unknown>;
    r.verdict = "FAIL";
    r.checks[8] = { name: "Preview credential is rejected by production", ok: false, detail: "NOT EXECUTED" };
    r.generatedAt = "2026-12-05";
    (r.identity as Record<string, unknown>).productionRoleAbsent = true;
    return r;
  };
  it.each([
    ["no scope", undefined],
    ["another role", { ...SCOPE, role: "other_role" }],
    ["another database", { ...SCOPE, database: "other_db" }],
    ["another branch", { ...SCOPE, gitRef: "personalization/other" }],
  ])("an approval with %s is refused", (_n, scope) => {
    const v = verifyReport(cpReport(), config(), { controlPlaneApproval: "REF", approvedScope: scope });
    expect(v.ok).toBe(false);
    expect(v.credentialEvidence).toBe("pending");
  });
  it("the exact scope is accepted and labelled as control-plane, not as an executed test", () => {
    const v = verifyReport(cpReport(), config(), { controlPlaneApproval: "REF", approvedScope: SCOPE });
    expect(v.ok).toBe(true);
    expect(v.credentialEvidence).toBe("control-plane (owner-approved; NOT an executed authentication test)");
  });
});

