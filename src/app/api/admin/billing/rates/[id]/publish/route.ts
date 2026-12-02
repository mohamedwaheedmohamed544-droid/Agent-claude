import { z } from "zod";
import { readJson } from "@/lib/api";
import { adminRoute } from "@/lib/admin-panel/route";
import { ADMIN_ACTOR } from "@/lib/admin-panel/auth";
import { Reason, idParam } from "@/lib/billing/admin-schemas";
import { publishCard } from "@/lib/billing/pricing";

const Body = z.object({ effectiveFrom: z.string().datetime({ offset: true }).nullable().optional(), reason: Reason, allowZeroPrices: z.boolean().optional() }).strict();

/** Publishes a draft: it becomes immutable and prices calls from its effective date. */
export const POST = adminRoute(async ({ req, ip, params }) => {
  const b = Body.parse(await readJson(req));
  return publishCard({ id: idParam(params), effectiveFrom: b.effectiveFrom ? new Date(b.effectiveFrom) : null, reason: b.reason, allowZeroPrices: b.allowZeroPrices,
    actorLabel: ADMIN_ACTOR, ip });
}, { rate: { limit: 30, windowSec: 600, bucket: "billing-admin" } });
