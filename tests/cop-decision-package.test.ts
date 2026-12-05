import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { LATER_PRS, OWNER_APPROVED, PACKAGE, PR11_APPROVED, V2_OVERLAY, gatesByDecision, section12Row, section7Row, SOURCES, buildPackage, isUnresolved, parseSection11, pr11Decisions, section12Blockers } from "../scripts/cop-decisions";

const s11 = readFileSync(SOURCES.s11, "utf8");
const s12 = readFileSync(SOURCES.s12, "utf8");
const s65 = readFileSync(SOURCES.s65, "utf8");
const s7 = readFileSync(SOURCES.s7, "utf8");
const pkg = readFileSync(PACKAGE, "utf8");
const rows = parseSection11(s11);
const idsIn = (text: string) => [...text.matchAll(/^\| (P1-D\d+a?) \|/gm)].map((m) => m[1]);

describe("COP decision package reconciled against COP V7.5 §11/§12/§6.5", () => {
  it("the committed package is exactly the generator output (no hand edits)", () => {
    expect(pkg).toBe(buildPackage(s11, s12, s65, s7));
  });

  it("the source register has all 36 rows (D1–D35 and D2a)", () => {
    expect(rows).toHaveLength(36);
    expect(new Set(rows.map((r) => r.id)).size).toBe(36);
  });

  it("every unresolved decision appears exactly once; approved and resolved ones never appear", () => {
    const listed = idsIn(pkg);
    const expected = rows.filter((r) => isUnresolved(r)).map((r) => r.id);
    expect([...listed].sort()).toEqual([...expected].sort());
    expect(new Set(listed).size).toBe(listed.length);
    for (const id of OWNER_APPROVED) expect(listed).not.toContain(id);
    for (const id of ["P1-D1", "P1-D7", "P1-D11", "P1-D13"]) expect(listed).not.toContain(id);
  });

  it("each listed row quotes the source row verbatim", () => {
    for (const r of rows.filter((r) => isUnresolved(r))) expect(pkg).toContain(r.line.replace(/\|/g, "\\|"));
  });

  it("PR-1.1 set is derived from the source and includes P1-D17", () => {
    expect(section12Blockers(s12, "1.1")).toEqual(["P1-D24", "P1-D16", "P1-D2", "P1-D2a", "P1-D10"]);
    expect(pr11Decisions(rows, s12, V2_OVERLAY)).toEqual(["P1-D2", "P1-D2a", "P1-D10", "P1-D17", "P1-D21", "P1-D22", "P1-D26", "P1-D28"]);
    // The owner approved exactly that set; none of it is asked again.
    expect(PR11_APPROVED).toEqual(pr11Decisions(rows, s12, V2_OVERLAY));
    const sec1 = pkg.slice(pkg.indexOf("## 1."), pkg.indexOf("## 2."));
    expect(idsIn(sec1)).toEqual([]);
  });

  it("quotes the PR-0.11 mechanism text verbatim from §6.5", () => {
    const mech = s65.split("\n").find((l) => l.startsWith("**6. Runner interaction.**"));
    expect(mech).toBeTruthy();
    expect(pkg).toContain(`> ${mech}`);
  });

  it("each later PR section carries its verbatim §7 scope and §12 readiness rows", () => {
    for (const pr of LATER_PRS) {
      expect(section12Row(s12, pr), pr).not.toBe("");
      expect(section7Row(s7, pr), pr).not.toBe("");
      const sec = pkg.slice(pkg.indexOf(`### PR-${pr}\n`), pkg.indexOf("###", pkg.indexOf(`### PR-${pr}\n`) + 5));
      expect(sec).toContain(section12Row(s12, pr).replace(/\|/g, "\\|"));
      expect(sec).toContain(section7Row(s7, pr).replace(/\|/g, "\\|"));
    }
  });

  it("gates are derived from the source: §12 note and rows place each decision under the right first PR", () => {
    const g = gatesByDecision(rows, s12);
    expect(g.get("P1-D25")![0]).toBe("1.2"); // "D25 for 1.2"
    expect(g.get("P1-D3")![0]).toBe("1.2"); // §12 row 1.2
    expect(g.get("P1-D29")).toEqual(expect.arrayContaining(["1.4a", "1.4b"])); // "D29 for hooks"
    for (const id of ["P1-D14", "P1-D18", "P1-D19", "P1-D23", "P1-D27", "P1-D31"]) expect(g.get(id)).toEqual(expect.arrayContaining(["1.3", "1.3b"])); // refresh paths
    for (const id of ["P1-D8", "P1-D9", "P1-D20"]) expect(g.get(id)).toContain("1.5"); // §12 row 1.5
    for (const id of ["P1-D15", "P1-D30"]) expect(g.get(id)).toContain("1.5"); // Facts routes and rollback
    expect(g.get("P1-D5")![0]).toBe("1.3");
  });

  it("every open decision is asked exactly once, under the first PR it gates (or as not gating)", () => {
    const open = rows.filter((r) => isUnresolved(r)).map((r) => r.id).sort();
    const sec2 = pkg.slice(pkg.indexOf("## 2."), pkg.indexOf("## 3."));
    expect(idsIn(sec2).sort()).toEqual(open);
    const g = gatesByDecision(rows, s12);
    for (const pr of LATER_PRS) {
      const start = pkg.indexOf(`### PR-${pr}\n`);
      const sec = pkg.slice(start, pkg.indexOf("###", start + 5));
      for (const id of idsIn(sec)) expect(g.get(id)![0], id).toBe(pr);
    }
  });
});

