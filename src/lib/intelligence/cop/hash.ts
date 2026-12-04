/**
 * Content hash and diff of stored profiles (§4.1). `hash` covers the profile content only: computedAt is excluded, so
 * an unchanged rebuild has the same hash (in-place update, no new version).
 */
import { createHash } from "node:crypto";
import { ATTRIBUTE_KEYS, type AttributeKey, type CopProfile } from "./schema";

/** Deterministic JSON: object keys sorted, arrays in order, no undefined. */
export function canonicalJson(v: unknown): string {
  if (Array.isArray(v)) return `[${v.map(canonicalJson).join(",")}]`;
  if (v !== null && typeof v === "object") {
    return `{${Object.keys(v).filter((k) => (v as Record<string, unknown>)[k] !== undefined).sort()
      .map((k) => `${JSON.stringify(k)}:${canonicalJson((v as Record<string, unknown>)[k])}`).join(",")}}`;
  }
  return JSON.stringify(v);
}

export function hashCop(profile: CopProfile): string {
  const content: Partial<CopProfile> = { ...profile };
  delete content.computedAt;
  return createHash("sha256").update(canonicalJson(content)).digest("hex");
}

export type CopDiff = { before: Partial<CopProfile["attributes"]>; after: Partial<CopProfile["attributes"]> };

/** The attributes whose envelope changed, before and after. Same shape as the profile, so every leaf has a class. */
export function diffCop(before: CopProfile, after: CopProfile): CopDiff {
  const out: CopDiff = { before: {}, after: {} };
  for (const k of ATTRIBUTE_KEYS as readonly AttributeKey[]) {
    if (canonicalJson(before.attributes[k]) !== canonicalJson(after.attributes[k])) {
      (out.before as Record<string, unknown>)[k] = before.attributes[k];
      (out.after as Record<string, unknown>)[k] = after.attributes[k];
    }
  }
  return out;
}
