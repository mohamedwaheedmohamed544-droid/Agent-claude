import { readJson } from "@/lib/api";
import { adminRoute } from "@/lib/admin-panel/route";
import { ADMIN_ACTOR } from "@/lib/admin-panel/auth";
import { PlanBody } from "@/lib/billing/admin-schemas";
import { createPlan, listPlans } from "@/lib/billing/catalog";

export const GET = adminRoute(async () => ({ plans: await listPlans() }));

export const POST = adminRoute(async ({ req, ip }) => {
  const b = PlanBody.parse(await readJson(req));
  return createPlan({ ...b, actorLabel: ADMIN_ACTOR, ip });
}, { rate: { limit: 60, windowSec: 600, bucket: "billing-admin" } });
