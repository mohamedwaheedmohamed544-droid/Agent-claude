/**
 * Data classification (Blueprint §9.3). Levels are ordered; derived content inherits the highest level of
 * its inputs, and an agent may only receive data at or below its clearance.
 */
export const LEVELS = ["public", "internal", "confidential", "restricted"] as const;
export type Level = (typeof LEVELS)[number];
export type Clearance = Exclude<Level, "public">;

/** Agents without an explicit clearance may handle up to Confidential; Restricted needs an explicit grant. */
export const DEFAULT_CLEARANCE: Clearance = "confidential";

export const isLevel = (v: unknown): v is Level => typeof v === "string" && (LEVELS as readonly string[]).includes(v);

// Missing labels retain the internal default. Malformed inputs cannot lower a derived label.
export function rank(value: string | null | undefined): number {
  const label = value ?? "internal";
  return isLevel(label) ? LEVELS.indexOf(label) : LEVELS.indexOf("restricted");
}
export const maxLevel = (...ls: Array<string | null | undefined>): Level =>
  LEVELS[ls.reduce<number>((highest, value) => Math.max(highest, rank(value)), 1)];

export function permits(clearance: string | null | undefined, level: string | null | undefined): boolean {
  const ceiling = clearance ?? DEFAULT_CLEARANCE;
  const label = level ?? "internal";
  return isLevel(ceiling) && isLevel(label) && rank(label) <= rank(ceiling);
}
export const allowedLevels = (clearance: string | null | undefined): Level[] =>
  LEVELS.filter(level => permits(clearance, level));
