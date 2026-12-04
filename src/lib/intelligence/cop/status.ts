/**
 * Status semantics (§5.3a, P1-D16 approved): queue state and servability are separate dimensions; conditions list
 * every active condition; refreshStatus picks one by precedence failing > degraded > pending > ok. Class OPS.
 */
export type QueueState = "none" | "pending" | "processing" | "failing";
export type Servability = "servable" | "unservable";
export type Condition = "degraded" | "failing" | "pending";
export type RefreshStatus = "ok" | "pending" | "degraded" | "failing";

export function copStatus(queue: QueueState, servability: Servability): { refreshStatus: RefreshStatus; conditions: Condition[] } {
  const c = new Set<Condition>();
  if (queue === "pending" || queue === "processing") c.add("pending");
  if (queue === "failing") c.add("failing");
  if (servability === "unservable") c.add("degraded");
  const conditions = [...c].sort();
  const refreshStatus: RefreshStatus = c.has("failing") ? "failing" : c.has("degraded") ? "degraded" : c.has("pending") ? "pending" : "ok";
  return { refreshStatus, conditions };
}
