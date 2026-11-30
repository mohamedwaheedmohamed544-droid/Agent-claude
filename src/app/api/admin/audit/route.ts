import { z } from "zod";
import { userRoute } from "@/lib/api";
import { authorizePlatform } from "@/lib/platform/guard";
import { listPlatformAudit, verifyPlatformAudit } from "@/lib/platform/audit";

export const dynamic = "force-dynamic";

const Query = z.object({
  before: z.string().regex(/^\d{1,18}$/).optional(),
  action: z.string().max(100).optional(),
  actor: z.string().uuid().optional(),
  limit: z.coerce.number().int().min(1).max(200).optional(),
  verify: z.enum(["1"]).optional(),
});

/** Platform audit log, newest first (platform owners only). `verify=1` also checks the hash chain. */
export const GET = userRoute(async ({ req, user, ip }) => {
  await authorizePlatform(user, "platform.audit.view", { ip, route: "GET /api/admin/audit" });
  const q = Query.parse(Object.fromEntries(new URL(req.url).searchParams));
  const entries = await listPlatformAudit({ before: q.before, action: q.action, actorUserId: q.actor, limit: q.limit });
  return {
    entries,
    nextBefore: entries.length ? entries[entries.length - 1].id : null,
    integrity: q.verify ? await verifyPlatformAudit() : undefined,
  };
});
