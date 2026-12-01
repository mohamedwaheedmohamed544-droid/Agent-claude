import { z } from "zod";
import { adminRoute } from "@/lib/admin-panel/route";
import { ADMIN_ACTOR } from "@/lib/admin-panel/auth";
import { notFound } from "@/lib/errors";
import { getCustomer } from "@/lib/platform/customers";
import { platformAudit } from "@/lib/platform/audit";

export const dynamic = "force-dynamic";

const Params = z.object({ kind: z.enum(["organization", "workspace"]), id: z.string().uuid() });

/** One customer's structure, subscription state, usage and cost (no content). Each view is recorded in the audit log. */
export const GET = adminRoute(async ({ ip, params }) => {
  const p = Params.safeParse(params);
  if (!p.success) throw notFound("Customer not found");
  const customer = await getCustomer(p.data.kind, p.data.id, true);
  if (!customer) throw notFound("Customer not found");
  await platformAudit({ actorLabel: ADMIN_ACTOR, action: "platform.customer.viewed", targetType: p.data.kind, targetId: p.data.id, customerRef: p.data.id, ip });
  return customer;
});
