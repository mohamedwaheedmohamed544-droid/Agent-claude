import { z } from "zod";
import { adminRoute } from "@/lib/admin-panel/route";
import { listPlatformAudit, verifyPlatformAudit } from "@/lib/platform/audit";

export const dynamic = "force-dynamic";

const Query = z.object({
  before: z.string().regex(/^\d{1,18}$/).optional(),
  action: z.string().max(100).optional(),
  limit: z.coerce.number().int().min(1).max(200).optional(),
  verify: z.enum(["1"]).optional(),
});

/** Platform audit log, newest first. `verify=1` also checks the hash chain. */
export const GET = adminRoute(async ({ req }) => {
  const q = Query.parse(Object.fromEntries(new URL(req.url).searchParams));
  const entries = await listPlatformAudit({ before: q.before, action: q.action, limit: q.limit });
  return {
    entries,
    nextBefore: entries.length ? entries[entries.length - 1].id : null,
    integrity: q.verify ? await verifyPlatformAudit() : undefined,
  };
});
