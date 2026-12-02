import { readJson } from "@/lib/api";
import { adminRoute } from "@/lib/admin-panel/route";
import { ADMIN_ACTOR } from "@/lib/admin-panel/auth";
import { idParam, PackagePatch } from "@/lib/billing/admin-schemas";
import { updatePackage } from "@/lib/billing/catalog";

export const PUT = adminRoute(async ({ req, ip, params }) => {
  const id = idParam(params);
  const b = PackagePatch.parse(await readJson(req));
  return updatePackage(id, { ...b, actorLabel: ADMIN_ACTOR, ip });
}, { rate: { limit: 60, windowSec: 600, bucket: "billing-admin" } });
