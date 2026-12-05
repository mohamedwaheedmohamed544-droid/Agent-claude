/**
 * COP V7.5 (handover V2, Appendix A) — types and origins (§1, §2). PR-1.1: pure code, no database access.
 */
export const ORIGINS = ["confirmed", "provided", "unverified", "inferred", "system", "default"] as const;
export type Origin = (typeof ORIGINS)[number];

/** Confidence by origin (§2). `inferred` is at most 0.6; the builder uses exactly 0.6. */
export const ORIGIN_CONFIDENCE: Record<Origin, number> = { confirmed: 1, provided: 0.9, unverified: 0.5, inferred: 0.6, system: 1, default: 0 };

/** Where a value came from. Public as `source` (class E). */
export const SOURCES = ["facts", "answers", "settings", "platform", "derived", "none"] as const;
export type Source = (typeof SOURCES)[number];

export const WORKSPACE_CONTEXTS = ["individual", "team", "company"] as const;
export type WorkspaceContextValue = (typeof WORKSPACE_CONTEXTS)[number] | "unspecified";

/** Attribute classes (§5.2) plus the metadata classes (§5.7.3). */
export const CLASSES = ["A", "B", "BT", "C", "D", "E", "F", "OPS"] as const;
export type CopClass = (typeof CLASSES)[number];

/** Access kinds (§5.7.2). */
export const KINDS = ["viewer", "member", "ws_admin", "ws_owner", "org_admin"] as const;
export type Kind = (typeof KINDS)[number];

/** A version tuple (schema, engine, fingerprint) — §4.1. */
export type Tuple = readonly [number, number, number];
