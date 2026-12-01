import { z } from "zod";
import { readJson } from "@/lib/api";
import { adminRoute } from "@/lib/admin-panel/route";
import { ADMIN_ACTOR } from "@/lib/admin-panel/auth";
import { notFound } from "@/lib/errors";
import { ACCOUNT_STATUSES, setCustomerAccountStatus } from "@/lib/platform/accounts";

const Params = z.object({ kind: z.enum(["organization", "workspace"]), id: z.string().uuid() });
const Body = z.object({
  status: z.enum(ACCOUNT_STATUSES),
  reason: z.string().trim().min(3).max(1000),
  trialEndsAt: z.string().datetime({ offset: true }).nullable().optional(),
}).strict();

/**
 * Changes a customer's subscription state. Suspending or cancelling pauses running work and blocks new work for every
 * workspace of the customer; the change and its reason are audited.
 */
export const PUT = adminRoute(async ({ req, ip, params }) => {
  const p = Params.safeParse(params);
  if (!p.success) throw notFound("Customer not found");
  const b = Body.parse(await readJson(req));
  return setCustomerAccountStatus({ kind: p.data.kind, id: p.data.id, status: b.status, reason: b.reason,
    trialEndsAt: b.trialEndsAt ? new Date(b.trialEndsAt) : null, actorLabel: ADMIN_ACTOR, ip });
}, { rate: { limit: 30, windowSec: 600, bucket: "account-status" } });
