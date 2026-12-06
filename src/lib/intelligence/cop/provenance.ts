/**
 * The single test for user confirmation (§2, P1-D26). `confidence` is the reliability of the source for this value; it is
 * never a confirmation signal. Consumers must call this function and must not compare confidence (test G2).
 */
import type { Origin } from "./types";

export function isUserConfirmed(attr: { origin: Origin }): boolean {
  return attr.origin === "confirmed";
}
