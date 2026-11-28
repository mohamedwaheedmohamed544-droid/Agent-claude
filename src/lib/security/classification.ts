/**
 * Data classification (Blueprint §9.3). Levels are ordered; derived content inherits the highest level of
 * its inputs, and an agent may only receive data at or below its clearance.
 */
export const LEVELS = ["public", "internal", "confidential", "restricted"] as const;
export type Level = (typeof LEVELS)[number];
export type Clearance = Exclude<Level, "public">;

/** Agents without an explicit clearance may handle up to Confidential; Restricted needs an explicit grant. */
export const DEFAULT_CLEARANCE: Clearance = "confidential";

export const rank = (l: string | null | undefined): number => Math.max(0, LEVELS.indexOf((l ?? "internal") as Level));
export const isLevel = (v: unknown): v is Level => typeof v === "string" && (LEVELS as readonly string[]).includes(v);
export const maxLevel = (...ls: Array<string | null | undefined>): Level => LEVELS[Math.max(1, ...ls.map(rank))];
export const allowedLevels = (clearance: string | null | undefined): Level[] => LEVELS.filter((l) => rank(l) <= rank(clearance ?? DEFAULT_CLEARANCE));
export const permits = (clearance: string | null | undefined, level: string | null | undefined) => rank(level) <= rank(clearance ?? DEFAULT_CLEARANCE);
