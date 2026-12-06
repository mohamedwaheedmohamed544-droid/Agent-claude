/** COP V7.5 §4.1a and §8.4 VC7, VC10 (PR-1.1). VC10 evaluates the SQL form on the local test database (read-only). */
import { describe, expect, it } from "vitest";
import { query } from "@/lib/db";
import { COP_VERSION_HISTORY, RUNNING, classifyTuple, copTupleClassSql, releaseContractViolations } from "@/lib/intelligence/cop/versions";
import type { Tuple } from "@/lib/intelligence/cop/types";

describe("classifyTuple (§4.1a worked examples, R = (1,2,2))", () => {
  it.each([
    [[1, 2, 2], "EQUAL"], [[1, 2, 3], "NEWER"], [[1, 3, 2], "NEWER"], [[2, 2, 2], "NEWER"],
    [[1, 1, 1], "OLDER"], [[1, 2, 1], "OLDER"], [[1, 3, 1], "INCOMPATIBLE"], [[2, 1, 2], "INCOMPATIBLE"],
  ] as Array<[Tuple, string]>)("%o → %s", (s, cls) => {
    expect(classifyTuple(s, [1, 2, 2])).toBe(cls);
  });
});

describe("VC7 release contract", () => {
  it("the history is componentwise non-decreasing and ends at the running tuple", () => {
    expect(releaseContractViolations()).toEqual([]);
    expect(COP_VERSION_HISTORY.at(-1)!.tuple).toEqual(RUNNING);
  });
  it("detects a lower component, a fingerprint SQL change without a bump, and a running tuple that is not released", () => {
    const h = [{ release: "x", tuple: [1, 2, 2] as Tuple, fingerprintSqlSha256: "a" }];
    expect(releaseContractViolations([...h, { release: "y", tuple: [1, 3, 1], fingerprintSqlSha256: "b" }]).join()).toContain("lower");
    expect(releaseContractViolations([...h, { release: "y", tuple: [1, 3, 2], fingerprintSqlSha256: "b" }]).join()).toContain("without a fingerprint_version bump");
    expect(releaseContractViolations(h).join()).toContain("running tuple");
  });
});

describe("VC10 TypeScript/SQL parity over {0..3}³ × {0..3}³", () => {
  const all: Tuple[] = [];
  for (let a = 0; a < 4; a++) for (let b = 0; b < 4; b++) for (let c = 0; c < 4; c++) all.push([a, b, c]);
  it("classifyTuple and copTupleClassSql agree on all 4,096 pairs", async () => {
    const values = all.map(([a, b, c]) => `(${a},${b},${c})`).join(",");
    let checked = 0;
    for (const r of all) {
      const rows = await query<{ s: number; e: number; f: number; cls: string }>(
        `SELECT schema_version AS s, engine_version AS e, fingerprint_version AS f, ${copTupleClassSql(r, "t")} AS cls
           FROM (VALUES ${values}) AS t(schema_version, engine_version, fingerprint_version)`);
      for (const row of rows) {
        expect(row.cls, `S=${row.s}${row.e}${row.f} R=${r.join("")}`).toBe(classifyTuple([row.s, row.e, row.f], r));
        checked++;
      }
    }
    expect(checked).toBe(4096);
  });
  it("refuses unsafe aliases and non-integer components", () => {
    expect(() => copTupleClassSql(RUNNING, "t; DROP TABLE x")).toThrow();
    expect(() => copTupleClassSql([1, 1.5, 1] as Tuple)).toThrow();
  });
});
