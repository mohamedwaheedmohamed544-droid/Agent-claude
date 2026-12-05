import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { OWNER_APPROVED, PACKAGE, PR11_APPROVED, V2_OVERLAY, SOURCES, buildPackage, isUnresolved, parseSection11, pr11Decisions, section12Blockers } from "../scripts/cop-decisions";

const s11 = readFileSync(SOURCES.s11, "utf8");
const s12 = readFileSync(SOURCES.s12, "utf8");
const s65 = readFileSync(SOURCES.s65, "utf8");
const pkg = readFileSync(PACKAGE, "utf8");
const rows = parseSection11(s11);
const idsIn = (text: string) => [...text.matchAll(/^\| (P1-D\d+a?) \|/gm)].map((m) => m[1]);

describe("COP decision package reconciled against COP V7.5 §11/§12/§6.5", () => {
  it("the committed package is exactly the generator output (no hand edits)", () => {
    expect(pkg).toBe(buildPackage(s11, s12, s65));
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
});
