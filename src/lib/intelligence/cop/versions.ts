/**
 * Version constants, the compatibility rule and the release contract (§4.1, §4.1a, §4.1b). P1-D17, P1-D21, P1-D28.
 *
 * `classifyTuple` and `copTupleClassSql` are the single definition of the four-way classification, in two forms. Test
 * VC10 checks they agree on every pair of tuples in {0..3}³.
 */
import type { Tuple } from "./types";

export const COP_SCHEMA_VERSION = 1;
export const COP_ENGINE_VERSION = 1;
export const COP_FINGERPRINT_VERSION = 1;
export const COP_ENGINE_LABEL = `cop-${COP_ENGINE_VERSION}` as const;
/** The running tuple R. */
export const RUNNING: Tuple = [COP_SCHEMA_VERSION, COP_ENGINE_VERSION, COP_FINGERPRINT_VERSION];

/**
 * Every released R, oldest first. Release contract (§4.1a): each released R is ≥ every earlier R in every component;
 * a change to the fingerprint SQL or the collector bumps fingerprint_version; a change to the builder rules bumps
 * engine_version. `fingerprintSqlSha256` pins the fingerprint SQL text per fingerprint_version; it is null until the
 * fingerprint SQL exists (PR-1.3). Test VC7.
 */
export const COP_VERSION_HISTORY: ReadonlyArray<{ release: string; tuple: Tuple; fingerprintSqlSha256: string | null }> = [
  { release: "PR-1.1", tuple: [1, 1, 1], fingerprintSqlSha256: null },
];

export type TupleClass = "EQUAL" | "NEWER" | "OLDER" | "INCOMPATIBLE";

/** Componentwise classification of the stored tuple S against the running tuple R (§4.1a). */
export function classifyTuple(s: Tuple, r: Tuple = RUNNING): TupleClass {
  let higher = false;
  let lower = false;
  for (let i = 0; i < 3; i++) {
    if (s[i] > r[i]) higher = true;
    else if (s[i] < r[i]) lower = true;
  }
  if (higher && lower) return "INCOMPATIBLE";
  if (higher) return "NEWER";
  if (lower) return "OLDER";
  return "EQUAL";
}

function intLiteral(n: number): string {
  if (!Number.isSafeInteger(n) || n < 0) throw new Error("tuple components must be non-negative integers");
  return String(n);
}

/**
 * The same rule as an SQL CASE expression over a profile row's tuple columns (for use inside queries, PR-1.3).
 * `alias` qualifies the columns (e.g. "p" gives p.schema_version).
 */
export function copTupleClassSql(r: Tuple = RUNNING, alias?: string): string {
  if (alias !== undefined && !/^[a-z_][a-z0-9_]*$/.test(alias)) throw new Error("invalid alias");
  const col = (c: string) => (alias ? `${alias}.${c}` : c);
  const cols = [col("schema_version"), col("engine_version"), col("fingerprint_version")];
  const rv = r.map(intLiteral);
  const higher = cols.map((c, i) => `${c} > ${rv[i]}`).join(" OR ");
  const lower = cols.map((c, i) => `${c} < ${rv[i]}`).join(" OR ");
  return `(CASE WHEN (${higher}) AND (${lower}) THEN 'INCOMPATIBLE' WHEN (${higher}) THEN 'NEWER' WHEN (${lower}) THEN 'OLDER' ELSE 'EQUAL' END)`;
}

/** Release contract check (VC7). Returns the violations; empty when the history is valid. */
export function releaseContractViolations(history = COP_VERSION_HISTORY): string[] {
  const out: string[] = [];
  history.forEach((h, i) => {
    for (const prev of history.slice(0, i)) {
      if (h.tuple.some((v, k) => v < prev.tuple[k])) out.push(`${h.release} ${h.tuple.join(".")} is lower than ${prev.release} ${prev.tuple.join(".")} in a component`);
      if (h.tuple[2] === prev.tuple[2] && h.fingerprintSqlSha256 !== prev.fingerprintSqlSha256)
        out.push(`${h.release}: fingerprint SQL changed without a fingerprint_version bump`);
    }
  });
  const last = history[history.length - 1];
  if (!last || last.tuple.join(".") !== RUNNING.join(".")) out.push("the running tuple is not the last released tuple");
  return out;
}
