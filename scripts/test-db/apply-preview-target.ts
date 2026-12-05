/**
 * Verifies an operator evidence report (scripts/test-db/preview-target-evidence.ts) and, only if everything holds and
 * --write is given, adds its entry to config/migration-targets.json (P2, owner-approved). It never connects to a
 * database and never reads secrets: the report contains none.
 *
 *   npx tsx scripts/test-db/apply-preview-target.ts --report report.json            # verify only (dry run)
 *   npx tsx scripts/test-db/apply-preview-target.ts --report report.json --write    # verify, then write the entry
 *
 * Refuses unless:
 *  - verdict PASS and every check ok, including credential isolation and the no-customer-data check;
 *  - the fingerprint recomputes independently from the report's directHost, port and database;
 *  - the proposed entry is exactly the P2 shape: direct endpoint, contexts ["preview"], the reported role (not
 *    neondb_owner), gitRefs exactly [the run's --git-ref], no wildcard;
 *  - the target is not a Production identity and not already present;
 *  - the resulting configuration validates, and the guard simulation gives: authorized Preview build → GD11 (78, no
 *    migration), explicit migration → refused, other branch → GD8, recreated endpoint → GD8, other role → GD8.
 */
import { readFileSync, writeFileSync } from "node:fs";
import { CONFIG_PATH, type IsolatedTarget, type TargetConfig, evaluateGuard, fingerprintOf, validateConfig } from "../migration-guard";

type Report = {
  tool?: string;
  verdict?: string;
  run?: { gitRef?: string; productionDirectHost?: string | null };
  checks?: Array<{ name: string; ok: boolean; detail: string }>;
  identity?: { directHost?: string; port?: number; database?: string; role?: string; fingerprint?: string };
  proposedEntry?: IsolatedTarget;
  /** Alternative to the login test (owner-approved only): the dedicated role is absent from Production's roles. */
  controlPlaneCredentialEvidence?: { roleAbsentFromProduction?: boolean; role?: string; productionProject?: string; productionBranch?: string; inspectedAt?: string; method?: string };
};

export interface VerifyOptions {
  /**
   * Owner approval reference for accepting control-plane evidence INSTEAD of the direct login test. Without it, the
   * login test ("Preview credential is rejected by production") is required.
   */
  controlPlaneApproval?: string;
}

export interface Verification { ok: boolean; problems: string[]; entry?: IsolatedTarget; simulation: Array<{ case: string; code: number; rule: string; ok: boolean }> }

const REQUIRED_CHECKS = [
  "both variables present",
  "pooled and direct URLs name the same database, role and endpoint",
  "direct URL parses strictly",
  "migration URL is a direct (non-pooled) host",
  "dedicated role (not the default owner role copied from the parent)",
  "Preview endpoint differs from the production endpoint",
  "connected identity matches the URL",
  "no customer data present (aggregate counts only)",
  "Preview credential is rejected by production",
];

export function verifyReport(report: Report, config: TargetConfig, opts: VerifyOptions = {}): Verification {
  const problems: string[] = [];
  const simulation: Verification["simulation"] = [];
  if (report.tool !== "preview-target-evidence") problems.push("not a preview-target-evidence report");
  // A report whose only failed item is the login test may be completed by approved control-plane evidence.
  const onlyLoginFailed = (report.checks ?? []).every((c) => c.ok || c.name === "Preview credential is rejected by production");
  if (report.verdict !== "PASS" && !(opts.controlPlaneApproval && onlyLoginFailed)) problems.push(`verdict is ${report.verdict ?? "missing"}, not PASS`);
  const checks = new Map((report.checks ?? []).map((c) => [c.name, c]));
  const LOGIN = "Preview credential is rejected by production";
  const cp = report.controlPlaneCredentialEvidence;
  const loginOk = checks.get(LOGIN)?.ok === true;
  const cpOk = !!opts.controlPlaneApproval && cp?.roleAbsentFromProduction === true && cp.role === report.identity?.role
    && !!cp.productionProject && !!cp.productionBranch && !!cp.inspectedAt;
  for (const name of REQUIRED_CHECKS) {
    if (name === LOGIN && !loginOk) {
      if (cpOk) continue; // owner-approved substitute, recorded with its approval reference
      problems.push(opts.controlPlaneApproval
        ? `check failed: ${LOGIN}, and the control-plane evidence is incomplete (role absent from Production, same role, project, branch, time)`
        : `check failed or missing: ${LOGIN} (run scripts/test-db/credential-isolation-check.ts, or obtain owner approval for control-plane evidence)`);
      continue;
    }
    const c = checks.get(name);
    if (!c) problems.push(`check missing: ${name}`);
    else if (!c.ok) problems.push(`check failed: ${name} (${c.detail})`);
  }
  const id = report.identity ?? {};
  const e = report.proposedEntry;
  const gitRef = report.run?.gitRef;
  if (!id.directHost || !id.database || !id.role || !id.fingerprint) problems.push("identity incomplete (directHost, database, role, fingerprint)");
  if (!e) problems.push("no proposedEntry");
  if (!gitRef) problems.push("run.gitRef missing");
  if (problems.length) return { ok: false, problems, simulation };

  const port = id.port ?? 5432;
  const recomputed = fingerprintOf(id.directHost!, port, id.database!);
  if (recomputed !== id.fingerprint) problems.push("the reported fingerprint does not match directHost:port/database");
  if (e!.fingerprint !== recomputed) problems.push("proposedEntry.fingerprint differs from the independently computed fingerprint");
  if (/-pooler/i.test(id.directHost!)) problems.push("directHost is a pooled host");
  if (e!.endpoint !== "direct") problems.push("endpoint must be direct");
  if (JSON.stringify(e!.contexts) !== JSON.stringify(["preview"])) problems.push('contexts must be exactly ["preview"]');
  if (JSON.stringify(e!.roles) !== JSON.stringify([id.role]) || id.role === "neondb_owner") problems.push("roles must be exactly the reported dedicated role");
  if (JSON.stringify(e!.gitRefs) !== JSON.stringify([gitRef]) || gitRef!.includes("*")) problems.push("gitRefs must be exactly the run's git ref");
  if (e!.label !== `preview/${gitRef}`) problems.push("label must be preview/<git ref>");
  const prod = [...config.production.fingerprints, ...(config.production.pooledFingerprints ?? [])];
  if (prod.includes(recomputed)) problems.push("the target is a Production identity");
  if (config.isolated.some((t) => t.fingerprint === recomputed)) problems.push("the target is already present");
  if (problems.length) return { ok: false, problems, simulation };

  const next: TargetConfig = { ...config, isolated: [...config.isolated, e!] };
  if (!validateConfig(next)) return { ok: false, problems: ["the resulting configuration does not validate"], simulation };

  // Guard simulation with placeholder credentials (the guard never needs the password).
  const host = id.directHost!;
  const pooledHost = host.replace(/^(ep-[^.]+)/, "$1-pooler");
  const url = (h: string, role = id.role!) => `postgresql://${role}:placeholder@${h}:${port}/${id.database}?sslmode=require`;
  const env = (over: Record<string, string | undefined> = {}) => ({
    VERCEL: "1", VERCEL_ENV: "preview", VERCEL_GIT_COMMIT_REF: gitRef, VERCEL_GIT_COMMIT_SHA: "simulated", VERCEL_GIT_PROVIDER: "github",
    DATABASE_URL: url(pooledHost), DATABASE_URL_UNPOOLED: url(host), ...over,
  });
  const recreated = host.replace(/^ep-([^.]+)/, "ep-$1-recreated");
  const cases: Array<[string, Record<string, string | undefined>, "build" | "direct", number, string]> = [
    ["authorized Preview build: skip migrations, continue to the build", env(), "build", 78, "GD11"],
    ["explicit migration on the authorized Preview: refused", env(), "direct", 1, "GD11"],
    ["another branch reusing the variables", env({ VERCEL_GIT_COMMIT_REF: `${gitRef}-other` }), "build", 1, "GD8"],
    ["recreated endpoint", env({ DATABASE_URL: url(recreated.replace(/^(ep-[^.]+)/, "$1-pooler")), DATABASE_URL_UNPOOLED: url(recreated) }), "build", 1, "GD8"],
    ["another role on the same endpoint", env({ DATABASE_URL: url(pooledHost, "neondb_owner"), DATABASE_URL_UNPOOLED: url(host, "neondb_owner") }), "build", 1, "GD8"],
    ["runtime and migration URLs on different endpoints", env({ DATABASE_URL: url(recreated) }), "build", 1, "GD2"],
  ];
  for (const [name, en, inv, code, rule] of cases) {
    const d = evaluateGuard(en, next, inv);
    simulation.push({ case: name, code: d.code, rule: d.rule, ok: d.code === code && d.rule === rule });
    if (d.code !== code || d.rule !== rule) problems.push(`simulation "${name}": got ${d.rule}/${d.code}, expected ${rule}/${code}`);
  }
  return { ok: problems.length === 0, problems, entry: e, simulation };
}

if (process.argv[1]?.endsWith("apply-preview-target.ts")) {
  const i = process.argv.indexOf("--report");
  if (i < 0) { console.error("usage: --report <report.json> [--write] [--control-plane-approval <owner approval reference>]"); process.exit(2); }
  const a = process.argv.indexOf("--control-plane-approval");
  const controlPlaneApproval = a > 0 ? process.argv[a + 1] : undefined;
  const raw = readFileSync(process.argv[i + 1], "utf8");
  const report = JSON.parse(raw.slice(raw.indexOf("{"))) as Report;
  const config = validateConfig(JSON.parse(readFileSync(CONFIG_PATH, "utf8")));
  if (!config) { console.error("the current configuration does not validate"); process.exit(1); }
  const v = verifyReport(report, config, { controlPlaneApproval });
  console.log(JSON.stringify({ ok: v.ok, credentialEvidence: controlPlaneApproval ? `control-plane (owner approval: ${controlPlaneApproval})` : "login test", problems: v.problems, entry: v.entry, simulation: v.simulation }, null, 2));
  if (!v.ok) process.exit(1);
  if (process.argv.includes("--write")) {
    const file = JSON.parse(readFileSync(CONFIG_PATH, "utf8"));
    file.isolated.push(v.entry);
    writeFileSync(CONFIG_PATH, `${JSON.stringify(file, null, 2)}\n`);
    console.log(`entry written to ${CONFIG_PATH}`);
  }
}
