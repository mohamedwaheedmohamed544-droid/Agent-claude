import { readJson } from "@/lib/api";
import { adminRoute } from "@/lib/admin-panel/route";
import { ADMIN_ACTOR } from "@/lib/admin-panel/auth";
import { PackageBody } from "@/lib/billing/admin-schemas";
import { createPackage, listPackages } from "@/lib/billing/catalog";

export const GET = adminRoute(async () => ({ packages: await listPackages() }));

export const POST = adminRoute(async ({ req, ip }) => {
  const b = PackageBody.parse(await readJson(req));
  return createPackage({ ...b, actorLabel: ADMIN_ACTOR, ip });
}, { rate: { limit: 60, windowSec: 600, bucket: "billing-admin" } });
