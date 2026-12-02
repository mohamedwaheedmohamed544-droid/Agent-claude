import { z } from "zod";
import { readJson } from "@/lib/api";
import { adminRoute } from "@/lib/admin-panel/route";
import { ADMIN_ACTOR } from "@/lib/admin-panel/auth";
import { Reason } from "@/lib/billing/admin-schemas";
import { setFx } from "@/lib/billing/pricing";

const Body = z.object({ sarPerUsd: z.number().positive().max(1000), reason: Reason }).strict();

/** Records a new USD→SAR exchange rate version (applies to calls priced from now on). */
export const PUT = adminRoute(async ({ req, ip }) => {
  const b = Body.parse(await readJson(req));
  return setFx({ ...b, actorLabel: ADMIN_ACTOR, ip });
}, { rate: { limit: 30, windowSec: 600, bucket: "billing-admin" } });
