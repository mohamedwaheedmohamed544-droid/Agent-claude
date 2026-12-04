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
};
export const PACKAGE = path.join(DIR, "COP_DECISION_PACKAGE.md");

/** Approved by the owner after V7.5 (handover V2 §7.1 overlay). Never asked again. */
export const OWNER_APPROVED = ["P1-D6", "P1-D16", "P1-D24", "P1-D32", "P1-D33", "P1-D34", "P1-D35"];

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

export function isUnresolved(r: DecisionRow): boolean {
  return !OWNER_APPROVED.includes(r.id) && !/\bResolved\b/.test(r.status);
}

/** Decisions that gate PR-1.1 according to the source: its status names PR-1.1 (or "rule in 1.1"), or §12 lists it. */
export function pr11Decisions(rows: DecisionRow[], s12: string): string[] {
  const fromS12 = new Set(section12Blockers(s12, "1.1"));
  return rows.filter((r) => isUnresolved(r) && (/PR-1\.1\b|rule in 1\.1/.test(r.status) || fromS12.has(r.id))).map((r) => r.id);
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
  "P1-D4": ["—", "Deferred in the source; individuals are supported as an onboarding workspace type, not as a COP Fact."],
};

function firstPr(status: string): string {
  const m = status.match(/PR-1\.(\d)b?|\b1\.(\d)b?\b|\b04[5-7]\b/);
  return m ? m[0] : "unscheduled";
}

export function buildPackage(s11: string, s12: string, s65: string): string {
  const rows = parseSection11(s11);
  const open = rows.filter(isUnresolved);
  const first = pr11Decisions(rows, s12);
  const later = open.filter((r) => !first.includes(r.id));
  const mech = s65.split("\n").find((l) => l.startsWith("**6. Runner interaction.**")) ?? "";
  const intro = s65.split("\n").find((l) => l.startsWith("This is the single authority for migration authorization.")) ?? "";
  const esc = (l: string) => l.replace(/\|/g, "\\|");
  const row = (r: DecisionRow) => { const [dep, imp] = NOTES[r.id] ?? ["—", "See the original definition."]; return `| ${r.id} | \`${esc(r.line)}\` | ${dep} | ${imp} |`; };
  return [
    "# COP V7.5 — consolidated decision package",
    "",
    "- **Generated** by `scripts/cop-decisions.ts` from the verbatim source copies in `docs/personalization/sources/` (Appendix A §11, §12, §6.5). Do not edit by hand: `tests/cop-decision-package.test.ts` fails if this file differs from the generator output.",
    `- **Owner-approved, not asked again:** ${OWNER_APPROVED.join(", ")} (handover V2 §7.1 overlay).`,
    "- **Resolved in the source:** not listed here.",
    "- **COP V7.5 remains the authoritative foundation.**",
    "",
    "## 1. Decisions required for PR-1.1",
    "",
    "Derived from the source: an unresolved decision whose status names PR-1.1 (or \"rule in 1.1\"), or that §12 lists as unresolved for PR-1.1.",
    "",
    "| ID | Original definition (verbatim §11 row) | Depends on | Implication |", "|---|---|---|---|",
    ...open.filter((r) => first.includes(r.id)).map(row),
    "",
    "§12 also lists blockers BLK-3 and BLK-11 for PR-1.1. BLK-3 (P1-D24, P1-D6) is approved. BLK-11 groups P1-D16, D2, D2a, D10, D8, D9 and D5: D16 is approved and D2, D2a, D10 are above; D8 and D9 (PR-1.5) and D5 (PR-1.3) do not gate PR-1.1 code by their own status and are in §2. They can be answered now so BLK-11 closes in one step.",
    "",
    "## 2. Other unresolved decisions",
    "",
    "Grouped by the first PR or migration the source names.",
    "",
    "| ID | Original definition (verbatim §11 row) | Depends on | Implication |", "|---|---|---|---|",
    ...later.sort((a, b) => firstPr(a.status).localeCompare(firstPr(b.status)) || a.id.localeCompare(b.id, undefined, { numeric: true })).map(row),
    "",
    "## 3. PR-0.11 mechanism approval",
    "",
    "D32 option C is approved; the mechanism is not. Source text, verbatim:",
    "",
    `> ${intro}`,
    "",
    `> ${mech}`,
    "",
    "Requested: approve the mechanism exactly as quoted. The execution plan is in `PR-0_11_EXECUTION.md`.",
    "",
    "## 4. How to answer",
    "",
    "For each ID, answer **approve** (as the source recommends), **amend** (state the change) or **defer**.",
    "",
  ].join("\n");
}

if (process.argv[1]?.endsWith("cop-decisions.ts")) {
  const out = buildPackage(readFileSync(SOURCES.s11, "utf8"), readFileSync(SOURCES.s12, "utf8"), readFileSync(SOURCES.s65, "utf8"));
  writeFileSync(PACKAGE, out);
  console.log(`wrote ${PACKAGE}`);
}
