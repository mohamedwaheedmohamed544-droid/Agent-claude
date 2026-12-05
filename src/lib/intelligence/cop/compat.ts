/**
 * Reading stored profiles across releases (§4.1b, P1-D21, P1-D28). Pure decisions; the read path and queue are PR-1.3.
 * Kept separate from versions.ts so the version constants have no dependency on the schemas.
 *
 * - P_read (isReadableByRunning): the stored payload is served only if its schema version equals R's and R's strict
 *   CopProfileSchema parses it. Unknown fields, unknown enum values and type changes fail. No strip mode, no defaults.
 * - P_inputs and P_build: build.ts (inputsWithinContract, buildIsValid).
 */
import { CopProfileSchema } from "./schema";
import type { Tuple } from "./types";
import { RUNNING, type TupleClass, classifyTuple } from "./versions";

export interface StoredRow { schema_version: number; engine_version: number; fingerprint_version: number; profile: unknown }

export function isReadableByRunning(row: StoredRow, r: Tuple = RUNNING): boolean {
  return row.schema_version === r[0] && CopProfileSchema.safeParse(row.profile).success;
}

export type ReadOutcome =
  | { serve: "normal" }                                                     // EQUAL / OLDER / none: normal refresh path
  | { serve: "stored"; persisted: true; stale: null }                      // NEWER_READABLE
  | { serve: "build"; persisted: false; compatibility: "newer_unreadable" | "incompatible" }
  | { serve: "unavailable"; code: "cop_unavailable"; status: 503 };

/**
 * The §4.1b decision table. Predicates are evaluated lazily and only where the table needs them: P_read only for
 * NEWER (never for INCOMPATIBLE), P_inputs only when a fallback build is needed, P_build only after a build.
 */
export function decideRead(p: {
  row: StoredRow | null;
  pInputs: () => boolean;
  buildValid: () => boolean;
  r?: Tuple;
}): ReadOutcome & { tupleClass: TupleClass | "none" } {
  const r = p.r ?? RUNNING;
  if (!p.row) return { serve: "normal", tupleClass: "none" };
  const cls = classifyTuple([p.row.schema_version, p.row.engine_version, p.row.fingerprint_version], r);
  if (cls === "EQUAL" || cls === "OLDER") return { serve: "normal", tupleClass: cls };
  if (cls === "NEWER" && isReadableByRunning(p.row, r)) return { serve: "stored", persisted: true, stale: null, tupleClass: cls };
  const compatibility = cls === "NEWER" ? "newer_unreadable" : "incompatible";
  if (!p.pInputs() || !p.buildValid()) return { serve: "unavailable", code: "cop_unavailable", status: 503, tupleClass: cls };
  return { serve: "build", persisted: false, compatibility, tupleClass: cls };
}

/** Servability for the status function (§5.3a): the stored profile is INCOMPATIBLE or NEWER_UNREADABLE. */
export function servabilityOf(outcome: ReadOutcome): "servable" | "unservable" {
  return outcome.serve === "build" || outcome.serve === "unavailable" ? "unservable" : "servable";
}
