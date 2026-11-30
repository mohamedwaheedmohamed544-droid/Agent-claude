import { z } from "zod";
import { userRoute } from "@/lib/api";
import { authorizePlatform } from "@/lib/platform/guard";
import { canUsePlatform } from "@/lib/platform/roles";
import { listCustomers } from "@/lib/platform/customers";

export const dynamic = "force-dynamic";

const Query = z.object({
  q: z.string().max(200).optional(),
  page: z.coerce.number().int().min(1).max(10_000).optional(),
});

/** Customers (organizations and unattached workspaces), metadata and counts only. Usage figures need platform.usage.view. */
export const GET = userRoute(async ({ req, user, ip }) => {
  await authorizePlatform(user, "platform.customers.view", { ip, route: "GET /api/admin/customers" });
  const q = Query.parse(Object.fromEntries(new URL(req.url).searchParams));
  return listCustomers({ q: q.q, page: q.page, includeUsage: canUsePlatform(user, "platform.usage.view") });
});
