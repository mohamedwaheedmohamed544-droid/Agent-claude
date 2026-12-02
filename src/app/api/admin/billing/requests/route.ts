import { z } from "zod";
import { adminRoute } from "@/lib/admin-panel/route";
import { listRequestsForAdmin } from "@/lib/billing/customer";

const Status = z.enum(["pending", "completed", "declined", "withdrawn", "all"]);

/** Customers' billing requests (pending first). */
export const GET = adminRoute(async ({ req }) => {
  const s = Status.safeParse(new URL(req.url).searchParams.get("status") ?? "pending");
  return { requests: await listRequestsForAdmin({ status: s.success ? s.data : "pending" }) };
});
