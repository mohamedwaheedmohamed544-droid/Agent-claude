import { z } from "zod";
import { userRoute } from "@/lib/api";
import { notFound } from "@/lib/errors";
import { authorizePlatform } from "@/lib/platform/guard";
import { canUsePlatform } from "@/lib/platform/roles";
import { getCustomer } from "@/lib/platform/customers";
import { platformAudit } from "@/lib/platform/audit";

export const dynamic = "force-dynamic";

const Params = z.object({ kind: z.enum(["organization", "workspace"]), id: z.string().uuid() });

/** One customer's structure and counts (no content). Each view is recorded in the platform audit log. */
export const GET = userRoute(async ({ user, ip, params }) => {
  await authorizePlatform(user, "platform.customers.view", { ip, route: "GET /api/admin/customers/:kind/:id" });
  const p = Params.safeParse(params);
  if (!p.success) throw notFound("Customer not found");
  const customer = await getCustomer(p.data.kind, p.data.id, canUsePlatform(user, "platform.usage.view"));
  if (!customer) throw notFound("Customer not found");
  await platformAudit({ actorUserId: user.id, action: "platform.customer.viewed", targetType: p.data.kind, targetId: p.data.id, customerRef: p.data.id, ip });
  return customer;
});
