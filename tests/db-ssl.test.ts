/** Connection-string SSL normalization (no pg SECURITY WARNING on Neon URLs, no future downgrade). Pure function. */
import { describe, expect, it } from "vitest";
import { normalizeSslMode } from "@/lib/db";

describe("normalizeSslMode", () => {
  it("spells out verify-full for the modes pg already treats as verify-full", () => {
    for (const m of ["require", "prefer", "verify-ca", "REQUIRE"]) {
      expect(normalizeSslMode(`postgres://u:p@h.neon.tech/db?sslmode=${m}`)).toBe("postgres://u:p@h.neon.tech/db?sslmode=verify-full");
    }
    expect(normalizeSslMode("postgres://u:p@h/db?channel_binding=require&sslmode=require")).toBe("postgres://u:p@h/db?channel_binding=require&sslmode=verify-full");
    expect(normalizeSslMode("postgres://u:p@h/db?sslmode=require&connect_timeout=5")).toBe("postgres://u:p@h/db?sslmode=verify-full&connect_timeout=5");
  });

  it("leaves other modes, libpq-compat URLs and URLs without sslmode unchanged", () => {
    for (const u of ["postgres://u@127.0.0.1:5432/db", "postgres://u@h/db?sslmode=disable", "postgres://u@h/db?sslmode=verify-full",
      "postgres://u@h/db?sslmode=require&uselibpqcompat=true", "postgres://u@h/db?channel_binding=require"]) {
      expect(normalizeSslMode(u)).toBe(u);
    }
  });

  it("produces a string pg parses without the SSL warning", async () => {
    const { parse } = await import("pg-connection-string");
    const warnings: string[] = [];
    const onWarn = (w: Error) => warnings.push(w.message);
    process.on("warning", onWarn);
    try {
      parse(normalizeSslMode("postgres://u:p@h/db?sslmode=require"));
      await new Promise((r) => setTimeout(r, 20));
    } finally { process.off("warning", onWarn); }
    expect(warnings.filter((w) => w.includes("SECURITY WARNING"))).toEqual([]);
  });
});
