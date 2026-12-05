/**
 * Builds docs/personalization/COP_DECISION_PACKAGE.md from the verbatim COP V7.5 sources (QA: reconcile the decision
 * package against the authoritative source). Pure functions are tested in tests/cop-decision-package.test.ts.
 *
 *   npx tsx scripts/cop-decisions.ts            # rewrite the package
 */
import { readFileSync, writeFileSync } from "node:fs";
import path from "node:path";

const DIR = path.join(process.cwd(), "docs", "personalization");
export const SOURCES = {
  s11: path.join(DIR, "sources", "COP_V7_5_SECTION_11.md"),
  s12: path.join(DIR, "sources", "COP_V7_5_SECTION_12.md"),
  s65: path.join(DIR, "sources", "COP_V7_5_SECTION_6_5.md"),
  s7: path.join(DIR, "sources", "COP_V7_5_SECTION_7.md"),
};
export const PACKAGE = path.join(DIR, "COP_DECISION_PACKAGE.md");

/** Approved by the owner after V7.5 (handover V2 §7.1 overlay). */
export const V2_OVERLAY = ["P1-D6", "P1-D16", "P1-D24", "P1-D32", "P1-D33", "P1-D34", "P1-D35"];
/** Approved by the owner in "COP IMPLEMENTATION AUTHORIZATION", as originally defined in V7.5 §11. */
export const PR11_APPROVED = ["P1-D2", "P1-D2a", "P1-D10", "P1-D17", "P1-D21", "P1-D22", "P1-D26", "P1-D28"];
/** Every owner-approved decision. Never asked again. */
export const OWNER_APPROVED = [...V2_OVERLAY, ...PR11_APPROVED];

export interface DecisionRow { id: string; line: string; decision: string; status: string; recommendation: string }

export function parseSection11(text: string): DecisionRow[] {
  return text.split("\n").filter((l) => /^\| P1-D\d+a? \|/.test(l)).map((line) => {
    const cells = line.split("|").slice(1, -1).map((c) => c.trim());
    return { id: cells[0], line, decision: cells[1], status: cells[2], recommendation: cells[3] ?? "" };
  });
}

/** IDs §12 lists as unresolved for a PR row ("**No:** P1-D24, P1-D16, D2, D2a, D10"). */
export function section12Blockers(text: string, pr: string): string[] {
  const row = text.split("\n").find((l) => l.startsWith(`| **${pr}**`));
  const m = row?.match(/\*\*No:\*\*\s*([^|]+)\|/);
  return (m?.[1] ?? "").split(",").map((x) => x.trim()).filter((x) => /^(P1-)?D\d+a?$/.test(x)).map((x) => (x.startsWith("P1-") ? x : `P1-${x}`));
}

export function isUnresolved(r: DecisionRow, approved: readonly string[] = OWNER_APPROVED): boolean {
  return !approved.includes(r.id) && !/\bResolved\b/.test(r.status);
}

/** Decisions that gate PR-1.1 according to the source: its status names PR-1.1 (or "rule in 1.1"), or §12 lists it. */
export function pr11Decisions(rows: DecisionRow[], s12: string, approved: readonly string[] = V2_OVERLAY): string[] {
  const fromS12 = new Set(section12Blockers(s12, "1.1"));
  return rows.filter((r) => isUnresolved(r, approved) && (/PR-1\.1\b|rule in 1\.1/.test(r.status) || fromS12.has(r.id))).map((r) => r.id);
}

const NOTES: Record<string, [string, string]> = {
  "P1-D2": ["—", "Without it there is no rule for when context counts as confirmed; every later package depends on it."],
  "P1-D2a": ["P1-D2", "Defines unverified values and the default-equal rule; needed for provenance in the registry."],
  "P1-D10": ["P1-D24 (approved: C), P1-D16 (approved)", "The class matrix and projections are what CLASS_POLICY renders: the field-level security boundary."],
  "P1-D17": ["—", "Its rule lands in PR-1.1 (its column in 045 / PR-1.2, its guard in PR-1.3), so PR-1.1 needs it."],
  "P1-D21": ["P1-D28", "How incompatible stored profiles are handled; prevents writing or serving them."],
  "P1-D22": ["P1-D10", "The registry boundary: unknown fields fail the whole response."],
  "P1-D26": ["P1-D2a", "Meaning of `confidence`; no data-model change."],
  "P1-D28": ["P1-D21", "How newer profiles are read; 503 when a fallback build is impossible."],
  "P1-D3": ["—", "Retention of the latest 100 profile versions."],
  "P1-D25": ["PR-0.11", "Schema readiness guard; 503 until migrations are verified."],
  "P1-D5": ["—", "A feature flag, not an authorization or dependency approval."],
  "P1-D19": ["P1-D33, P1-D35 (approved)", "Queue lifecycle and lease semantics."],
  "P1-D23": ["PR-1.2", "Request-sequence coverage."],
  "P1-D27": ["P1-D19", "Incident continuation on a failing row."],
  "P1-D29": ["PR-1.3", "Hooks only after commit; every refresh through refreshCop."],
  "P1-D31": ["P1-D23", "Attempt protocol and retry budget."],
  "P1-D8": ["D-I1 (approved)", "The six confirmable keys; the industry Fact domain must match the ONB-2 taxonomy (19 industries + other)."],
  "P1-D20": ["P1-D8", "Facts validation schemas and database CHECKs."],
  "P1-D30": ["P1-D34 (approved)", "Response headers; no shared caching."],
  "P1-D14": ["—", "Read-path limits (statement and lock timeouts, refresh transactions per call, read rate limit)."],
  "P1-D18": ["P1-D14", "When the read-only fallback runs (lock timeout only) and how statement timeouts are classified."],
  "P1-D9": ["P1-D8", "Facts stay valid after their author is removed, demoted or deleted; attribution shows the status."],
  "P1-D15": ["PR-1.5", "How PR-1.5 is undone: roll forward with R=(1,3,3), never a down-migration."],
  "P1-D12": ["—", "Optional PR-0.10 narrowing class C exposure in existing routes (finding F-1); independent of COP."],
  "P1-D4": ["—", "Deferred in the source; individuals are supported as an onboarding workspace type, not as a COP Fact."],
};

const MIGRATION_PR: Record<string, string> = { "045": "PR-1.2", "046": "PR-1.3", "047": "PR-1.5" };
function firstPr(status: string): string {
  const m = status.match(/PR-1\.(\d)(b?)|\b1\.(\d)(b?)\b|\b(04[5-7])\b/);
  if (!m) return "unscheduled";
  if (m[5]) return MIGRATION_PR[m[5]];
  return `PR-1.${m[1] ?? m[3]}${m[2] ?? m[4] ?? ""}`;
}

/** The COP PRs after 1.1, in merge order (§7). */
export const LATER_PRS = ["1.2", "1.3", "1.3b", "1.4a", "1.4b", "1.5"] as const;
export type LaterPr = (typeof LATER_PRS)[number];

const norm = (id: string) => (id.startsWith("P1-") ? id : `P1-${id}`);
const ids = (text: string) => [...text.matchAll(/\b(?:P1-)?D\d+a?\b/g)].map((m) => norm(m[0]));

/** The §12 row for a PR, verbatim. */
export function section12Row(s12: string, pr: string): string {
  return s12.split("\n").find((l) => l.startsWith(`| **${pr}**`)) ?? "";
}
export function section7Row(s7: string, pr: string): string {
  return s7.split("\n").find((l) => l.startsWith(`| ${pr} |`)) ?? "";
}

/**
 * The PRs that each decision gates, from the source only:
 *  - the "Product decisions resolved" cell of each §12 row;
 *  - the §12 note "D25 for 1.2; D14/… for refresh paths (1.3, 1.3b); D29 for hooks (1.4a, 1.4b); D15/D30/D34 for Facts
 *    routes and rollback (1.5)";
 *  - the PR or migration named in the decision's §11 status.
 */
export function gatesByDecision(rows: DecisionRow[], s12: string): Map<string, LaterPr[]> {
  const out = new Map<string, Set<LaterPr>>();
  const add = (id: string, pr: LaterPr) => { if (!out.has(id)) out.set(id, new Set()); out.get(id)!.add(pr); };
  for (const pr of LATER_PRS) {
    const cells = section12Row(s12, pr).split("|").map((c) => c.trim());
    for (const id of ids(cells[4] ?? "")) add(id, pr);
  }
  const note = s12.split("\n").find((l) => l.includes("All pending §11 decisions applicable")) ?? "";
  const part = (re: RegExp) => ids(note.match(re)?.[1] ?? "");
  for (const id of part(/In particular[^;]*; ([^;]*) for 1\.2/)) add(id, "1.2");
  for (const id of part(/; ([^;]*) for refresh paths/)) { add(id, "1.3"); add(id, "1.3b"); }
  for (const id of part(/; ([^;]*) for hooks/)) { add(id, "1.4a"); add(id, "1.4b"); }
  for (const id of part(/; ([^;]*) for Facts routes and rollback/)) add(id, "1.5");
  for (const r of rows) {
    const f = firstPr(r.status).replace(/^PR-/, "");
    if ((LATER_PRS as readonly string[]).includes(f)) add(r.id, f as LaterPr);
  }
  return new Map([...out].map(([k, v]) => [k, LATER_PRS.filter((p) => v.has(p))]));
}

export function buildPackage(s11: string, s12: string, s65: string, s7: string): string {
  const rows = parseSection11(s11);
  const open = rows.filter((r) => isUnresolved(r));
  const pr11 = pr11Decisions(rows, s12);
  const gates = gatesByDecision(rows, s12);
  const mech = s65.split("\n").find((l) => l.startsWith("**6. Runner interaction.**")) ?? "";
  const esc = (l: string) => l.replace(/\|/g, "\\|");
  const row = (r: DecisionRow) => { const [dep, imp] = NOTES[r.id] ?? ["—", "See the original definition."]; return `| ${r.id} | \`${esc(r.line)}\` | ${dep} | ${imp} | ${(gates.get(r.id) ?? []).map((p) => `PR-${p}`).join(", ") || "—"} |`; };
  const firstNeeded = (r: DecisionRow) => gates.get(r.id)?.[0];
  const unscheduled = open.filter((r) => !firstNeeded(r));
  const byId = (a: DecisionRow, b: DecisionRow) => a.id.localeCompare(b.id, undefined, { numeric: true });
  const approvedIn = (pr: LaterPr) => [...gates].filter(([id, prs]) => prs.includes(pr) && OWNER_APPROVED.includes(id)).map(([id]) => id).sort((a, b) => a.localeCompare(b, undefined, { numeric: true }));
  return [
    "# COP V7.5 — consolidated decision request for PR-1.2 to PR-1.5",
    "",
    "- **Generated** by `scripts/cop-decisions.ts` from the verbatim source copies in `docs/personalization/sources/` (Appendix A §6.5, §7, §11, §12). Do not edit by hand: `tests/cop-decision-package.test.ts` fails if this file differs from the generator output.",
    `- **Approved, not asked again:** ${OWNER_APPROVED.join(", ")}.`,
    "- **Resolved in the source:** not listed here.",
    "- **COP V7.5 remains the authoritative foundation.** Each PR still needs its own scope approval, and the §12 environment gates (BLK items) apply regardless of these answers (§12: \"A planning correction does not authorize implementation\").",
    "",
    "## 1. Approved for PR-1.1 (implemented)",
    "",
    `Derived from the source: ${pr11.join(", ")}. All approved as originally defined.`,
    "",
    "## 2. Decisions to answer, by the first PR that needs them",
    "",
    "A decision is listed once, under the first PR it gates; the last column names every PR it gates. Gates come from the §12 rows, the §12 note and the §11 status. Rows quote the original definition verbatim.",
    "",
    ...LATER_PRS.flatMap((pr) => {
      const first = open.filter((r) => firstNeeded(r) === pr).sort(byId);
      const carried = open.filter((r) => (gates.get(r.id) ?? []).includes(pr) && firstNeeded(r) !== pr).map((r) => r.id);
      const approved = approvedIn(pr);
      return [
        `### PR-${pr}`,
        "",
        `- **Scope (§7, verbatim):** \`${esc(section7Row(s7, pr))}\``,
        `- **Readiness (§12, verbatim):** \`${esc(section12Row(s12, pr))}\``,
        `- **Already approved and applying here:** ${approved.join(", ") || "none"}. **Also needed here (asked under an earlier PR):** ${carried.join(", ") || "none"}.`,
        "",
        ...(first.length ? ["| ID | Original definition (verbatim §11 row) | Depends on | Implication | Gates |", "|---|---|---|---|---|", ...first.map(row)] : ["No new decision first needed here."]),
        "",
      ];
    }),
    "### Not gating any COP PR in the source",
    "",
    "| ID | Original definition (verbatim §11 row) | Depends on | Implication | Gates |", "|---|---|---|---|---|",
    ...unscheduled.sort(byId).map(row),
    "",
    "§12 also lists BLK-11 (P1-D16, D2, D2a, D10, D8, D9, D5). D8 and D9 (PR-1.5) and D5 (PR-1.3) remain; answering them closes BLK-11.",
    "",
    "## 3. Release gates that no decision can lift",
    "",
    "- **Migration-bearing branches (1.2 adds 045, 1.3 adds 046, 1.5 adds 047)** may not be pushed before BLK-16 and the §6.5 evidence (DP6, DP7, DP13, DP15) are verified (§12, P-3). See `docs/personalization/OPERATOR_ISOLATION_CHECKLIST.md`.",
    "- **The migration runner needs the verified direct endpoint** (its session advisory lock does not serialize through a transaction pooler). Alternative: MIG-D1 in `DECISION_REGISTER.md`.",
    "- BLK-8 (PostgreSQL version), BLK-9 (cron window), BLK-12, BLK-13, BLK-15 per the §12 rows above.",
    "",
    "## 4. PR-0.11 mechanism",
    "",
    "Approved for implementation and isolated testing only (no production migration or deployment; the environment evidence DP6, DP7, DP13, DP15 is still required). Source text, verbatim:",
    "",
    `> ${mech}`,
    "",
    "## 5. How to answer",
    "",
    "For each ID, answer **approve** (as the source recommends), **amend** (state the change) or **defer**. Answering a whole PR group at once is enough to start that PR's scope approval.",
    "",
  ].join("\n");
}

if (process.argv[1]?.endsWith("cop-decisions.ts")) {
  const out = buildPackage(readFileSync(SOURCES.s11, "utf8"), readFileSync(SOURCES.s12, "utf8"), readFileSync(SOURCES.s65, "utf8"), readFileSync(SOURCES.s7, "utf8"));
  writeFileSync(PACKAGE, out);
  console.log(`wrote ${PACKAGE}`);
}
