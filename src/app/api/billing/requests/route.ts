import { z } from "zod";
import { readJson, workspaceRoute } from "@/lib/api";
import { assertCanManageBilling, billingScopeOf, createRequest } from "@/lib/billing/customer";

const Body = z.object({
  kind: z.enum(["subscribe", "change_plan", "topup", "cancel", "resume"]),
  planId: z.string().uuid().optional(),
  packageId: z.string().uuid().optional(),
  withTrial: z.boolean().optional(),
  note: z.string().trim().max(1000).optional(),
}).strict();

/**
 * Sends a billing request to the platform team (a plan, a plan change, a top-up, a cancellation or undoing one). Until
 * a payment provider is connected, the team completes it after arranging payment. Allowed while the account is
 * suspended, so a customer can still ask to restore service.
 */
export const POST = workspaceRoute(async ({ req, workspaceId, user, role, ip }) => {
  await assertCanManageBilling(user.id, workspaceId, role);
  const b = Body.parse(await readJson(req));
  return createRequest({ scope: await billingScopeOf(workspaceId), workspaceId, userId: user.id, requester: user.email, ip, ...b });
}, { minRole: "admin", allowWhenSuspended: true, rate: { limit: 20, windowSec: 600, bucket: "billing-request" } });
