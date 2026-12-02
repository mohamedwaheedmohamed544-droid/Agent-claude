import { adminRoute } from "@/lib/admin-panel/route";
import { pricingPreview } from "@/lib/billing/preview";

/** What customers would have been charged in credits for their AI work (nobody is charged yet). */
export const GET = adminRoute(async ({ req }) => {
  const days = Number(new URL(req.url).searchParams.get("days") ?? 7) || 7;
  return pricingPreview(days);
});
