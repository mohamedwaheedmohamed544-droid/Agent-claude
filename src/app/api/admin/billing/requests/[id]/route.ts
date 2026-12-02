import { z } from "zod";
import { readJson } from "@/lib/api";
import { adminRoute } from "@/lib/admin-panel/route";
import { ADMIN_ACTOR } from "@/lib/admin-panel/auth";
import { Reason, idParam } from "@/lib/billing/admin-schemas";
import { decideRequest } from "@/lib/billing/customer";

const Body = z.object({ decision: z.enum(["complete", "decline"]), reason: Reason, reference: z.string().trim().max(200).optional() }).strict();

/** Completes a request (applies it with the normal audited billing operation) or declines it. */
export const POST = adminRoute(async ({ req, ip, params }) => {
  const id = idParam(params);
  const b = Body.parse(await readJson(req));
  return decideRequest({ requestId: id, decision: b.decision, reason: b.reason, reference: b.reference ?? null, actorLabel: ADMIN_ACTOR, ip });
}, { rate: { limit: 60, windowSec: 600, bucket: "billing-admin" } });
