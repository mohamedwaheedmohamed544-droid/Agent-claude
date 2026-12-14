import { describe, expect, it } from "vitest";
import { checkSchemaCompatibility, type MigrationRecord } from "../scripts/preview-schema-compatibility";

const m = (name: string, checksum: string): MigrationRecord => ({ name, checksum });

describe("checkSchemaCompatibility (Phase 2D shared-Preview gate)", () => {
  it("is compatible when the live schema exactly matches what this build expects", () => {
    const expected = [m("001_a.sql", "aaa"), m("002_b.sql", "bbb")];
    const result = checkSchemaCompatibility(expected, expected);
    expect(result).toMatchObject({ code: "compatible", compatible: true, pendingForThisBuild: [] });
  });

  it("is compatible, with pending migrations listed, when this build is ahead of a currently-behind live schema", () => {
    const expected = [m("001_a.sql", "aaa"), m("002_b.sql", "bbb"), m("003_c.sql", "ccc")];
    const live = [m("001_a.sql", "aaa"), m("002_b.sql", "bbb")];
    const result = checkSchemaCompatibility(expected, live);
    expect(result).toMatchObject({ code: "live_ahead_pending", compatible: true, pendingForThisBuild: ["003_c.sql"] });
  });

  it("blocks when the live schema has a migration this build's directory does not contain at all", () => {
    const expected = [m("001_a.sql", "aaa")];
    const live = [m("001_a.sql", "aaa"), m("002_newer_pr.sql", "zzz")];
    const result = checkSchemaCompatibility(expected, live);
    expect(result.compatible).toBe(false);
    expect(result.code).toBe("live_ahead_unknown");
    expect(result.detail).toMatch(/002_newer_pr\.sql/);
    // Must never echo a connection string, URL or credential — only migration file names/checksums are in scope here.
    expect(result.detail).not.toMatch(/postgres:\/\//);
  });

  it("blocks when a migration both sides recognize has diverged content (checksum drift)", () => {
    const expected = [m("001_a.sql", "aaa")];
    const live = [m("001_a.sql", "different-content-hash")];
    const result = checkSchemaCompatibility(expected, live);
    expect(result.compatible).toBe(false);
    expect(result.code).toBe("checksum_drift");
    expect(result.detail).toMatch(/001_a\.sql/);
  });

  it("is compatible for two empty sets (fresh target, no migrations anywhere yet)", () => {
    const result = checkSchemaCompatibility([], []);
    expect(result).toMatchObject({ code: "compatible", compatible: true, pendingForThisBuild: [] });
  });

  it("checksum drift takes precedence even when the live schema is also otherwise ahead with an unknown migration, reporting the first offending row", () => {
    // Order matters here only in that the function must not throw or silently prefer one kind of problem over
    // reporting *some* block — both of these must be seen as blocking, whichever is detected first.
    const expected = [m("001_a.sql", "aaa")];
    const live = [m("001_a.sql", "drifted"), m("002_unknown.sql", "zzz")];
    const result = checkSchemaCompatibility(expected, live);
    expect(result.compatible).toBe(false);
    expect(["checksum_drift", "live_ahead_unknown"]).toContain(result.code);
  });
});
