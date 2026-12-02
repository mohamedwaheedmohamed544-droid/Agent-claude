import { adminRoute } from "@/lib/admin-panel/route";
import { customerParam } from "@/lib/billing/admin-schemas";
import { customerBilling } from "@/lib/billing/overview";
import { customerExists } from "@/lib/billing/wallets";
import { notFound } from "@/lib/errors";

/** One customer's subscription, wallets, credit lots, recent ledger and ledger integrity. */
export const GET = adminRoute(async ({ params }) => {
  const customer = customerParam(params);
  if (!(await customerExists(customer))) throw notFound("Customer not found");
  return customerBilling(customer);
});
