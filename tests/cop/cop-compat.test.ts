/** COP V7.5 §4.1b / §8.22 readability function (PR-1.1) and §5.3a status semantics. Paths and queue are PR-1.3. */
import { describe, expect, it } from "vitest";
import { buildCop, buildIsValid, inputsWithinContract } from "@/lib/intelligence/cop/build";
import { decideRead, isReadableByRunning, servabilityOf, type StoredRow } from "@/lib/intelligence/cop/compat";
import { copStatus } from "@/lib/intelligence/cop/status";
import type { Tuple } from "@/lib/intelligence/cop/types";
import { quickAnswers } from "../onboarding-fixtures";
import type { Json } from "./helpers";
import { PROFILES, T0, inputs } from "./fixtures";

const R: Tuple = [1, 1, 1];
const row = (t: Tuple, profile: unknown = PROFILES.organization()): StoredRow => ({ schema_version: t[0], engine_version: t[1], fingerprint_version: t[2], profile });
const decide = (r: StoredRow | null, raw: unknown = inputs()) => decideRead({ row: r, r: R, pInputs: () => inputsWithinContract(raw), buildValid: () => { try { return buildIsValid(buildCop(raw, { strict: true })); } catch { return false; } } });

describe("P_read (isReadableByRunning)", () => {
  it("NR1: newer engine, same schema, strict parse passes → readable", () => {
    expect(isReadableByRunning(row([1, 2, 1]), R)).toBe(true);
    expect(decide(row([1, 2, 1]))).toMatchObject({ serve: "stored", persisted: true, stale: null, tupleClass: "NEWER" });
  });
  it("NR2: newer schema → unreadable; an in-memory build is served", () => {
    expect(isReadableByRunning(row([2, 1, 1]), R)).toBe(false);
    expect(decide(row([2, 1, 1]))).toMatchObject({ serve: "build", persisted: false, compatibility: "newer_unreadable" });
  });
  it("NR3: an unknown field is never stripped into a readable result", () => {
    const p = PROFILES.organization() as unknown as Json;
    p.attributes.country.extra = "x";
    expect(isReadableByRunning(row([1, 2, 1], p), R)).toBe(false);
    expect(decide(row([1, 2, 1], p)).serve).toBe("build");
  });
  it("NR4: an unknown enum value → unreadable", () => {
    const p = PROFILES.organization() as unknown as Json;
    p.attributes.industry.value.key = "space_mining";
    expect(isReadableByRunning(row([1, 2, 1], p), R)).toBe(false);
  });
});

describe("P_inputs / P_build in fallback builds", () => {
  it("NR5 / NR11: an unknown Facts key under NEWER_UNREADABLE → 503", () => {
    const raw = inputs({ facts: [{ key: "seventh", state: "confirmed", value: "x", revision: 1, changedAt: T0 }] });
    expect(decide(row([2, 1, 1]), raw)).toMatchObject({ serve: "unavailable", status: 503, code: "cop_unavailable" });
  });
  it("NR12: a known key with an out-of-domain value → 503 under NEWER_UNREADABLE, normal path under EQUAL", () => {
    const raw = inputs({ facts: [{ key: "country", state: "confirmed", value: "ZZ", revision: 1, changedAt: T0 }] });
    expect(decide(row([2, 1, 1]), raw).serve).toBe("unavailable");
    expect(decide(row([1, 1, 1]), raw).serve).toBe("normal");
  });
  it("NR13: a new enum value in answers → 503 under NEWER_UNREADABLE", () => {
    expect(decide(row([2, 1, 1]), inputs({ answers: { ...quickAnswers(), email: "lotus_notes" } })).serve).toBe("unavailable");
  });
  it("NR14: a builder output that fails strict validation → 503", () => {
    expect(decideRead({ row: row([2, 1, 1]), r: R, pInputs: () => true, buildValid: () => false })).toMatchObject({ serve: "unavailable", status: 503 });
  });
  it("NR15: NEWER and readable — P_inputs is not evaluated", () => {
    let evaluated = false;
    const out = decideRead({ row: row([1, 2, 1]), r: R, pInputs: () => { evaluated = true; return false; }, buildValid: () => false });
    expect(out.serve).toBe("stored");
    expect(evaluated).toBe(false);
  });
  it("INCOMPATIBLE never serves the stored payload, even when it would parse", () => {
    expect(isReadableByRunning(row([1, 2, 0]), R)).toBe(true);
    expect(decide(row([1, 2, 0]))).toMatchObject({ serve: "build", compatibility: "incompatible", tupleClass: "INCOMPATIBLE" });
  });
  it("EQUAL, OLDER and no row take the normal path", () => {
    expect(decide(row([1, 1, 1])).serve).toBe("normal");
    expect(decide(row([0, 1, 1])).serve).toBe("normal");
    expect(decide(null).serve).toBe("normal");
  });
  it("servability: in-memory builds and 503 are unservable", () => {
    expect(servabilityOf(decide(row([2, 1, 1])))).toBe("unservable");
    expect(servabilityOf(decide(row([1, 2, 1])))).toBe("servable");
  });
});

describe("§5.3a status (P1-D16)", () => {
  it.each([
    ["none", "servable", "ok", []],
    ["processing", "servable", "pending", ["pending"]],
    ["pending", "unservable", "degraded", ["degraded", "pending"]],
    ["failing", "unservable", "failing", ["degraded", "failing"]],
    ["failing", "servable", "failing", ["failing"]],
  ] as const)("queue %s + %s → %s %o", (q, s, status, conditions) => {
    expect(copStatus(q, s)).toEqual({ refreshStatus: status, conditions });
  });
});
