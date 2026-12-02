import { readJson } from "@/lib/api";
import { adminRoute } from "@/lib/admin-panel/route";
import { ADMIN_ACTOR } from "@/lib/admin-panel/auth";
import { idParam, PlanPatch } from "@/lib/billing/admin-schemas";
import { updatePlan } from "@/lib/billing/catalog";

/** Edits a plan. Running cycles keep their terms; changes apply to subscribers from their next renewal. */
export const PUT = adminRoute(async ({ req, ip, params }) => {
  const id = idParam(params);
  const b = PlanPatch.parse(await readJson(req));
  return updatePlan(id, { ...b, actorLabel: ADMIN_ACTOR, ip });
}, { rate: { limit: 60, windowSec: 600, bucket: "billing-admin" } });
