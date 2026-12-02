import { workspaceRoute } from "@/lib/api";
import { assertCanManageBilling, billingScopeOf, customerBillingView } from "@/lib/billing/customer";

export const dynamic = "force-dynamic";

/**
 * The account's Billing page: subscription, credit wallets, token usage this period, available plans and top-up
 * packages, credit history and requests. Owners and admins of the account only (organization owners/admins for an
 * organization's workspaces). Prices and credits only; provider costs are never included.
 */
export const GET = workspaceRoute(async ({ workspaceId, user, role }) => {
  await assertCanManageBilling(user.id, workspaceId, role);
  return customerBillingView(await billingScopeOf(workspaceId));
});
