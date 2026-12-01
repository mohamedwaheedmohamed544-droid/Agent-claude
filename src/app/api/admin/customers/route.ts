import { z } from "zod";
import { adminRoute } from "@/lib/admin-panel/route";
import { listCustomers } from "@/lib/platform/customers";

export const dynamic = "force-dynamic";

const Query = z.object({
  q: z.string().max(200).optional(),
  page: z.coerce.number().int().min(1).max(10_000).optional(),
});

/** Customers (organizations and unattached workspaces): metadata, counts, subscription state, usage and cost. */
export const GET = adminRoute(async ({ req }) => {
  const q = Query.parse(Object.fromEntries(new URL(req.url).searchParams));
  return listCustomers({ q: q.q, page: q.page, includeUsage: true });
});
