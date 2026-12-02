import { adminRoute } from "@/lib/admin-panel/route";
import { billingOverview } from "@/lib/billing/overview";

/** Subscriptions, recurring revenue and credit balances across all customers. */
export const GET = adminRoute(async () => billingOverview());
