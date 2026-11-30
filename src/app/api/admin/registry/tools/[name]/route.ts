import { z } from "zod";
import { readJson, userRoute } from "@/lib/api";
import { notFound } from "@/lib/errors";
import { authorizePlatform } from "@/lib/platform/guard";
import { setToolEnabled } from "@/lib/platform/ai-policy";

const Body = z.object({ enabled: z.boolean(), reason: z.string().trim().min(3).max(1000) }).strict();

/** Turns a tool on or off for every workspace (owner). Workspaces can still turn an enabled tool off for themselves. */
export const POST = userRoute(async ({ req, user, ip, params }) => {
  await authorizePlatform(user, "platform.registry.manage", { ip, route: "POST /api/admin/registry/tools/:name" });
  const name = z.string().min(1).max(100).parse(params.name);
  const b = Body.parse(await readJson(req));
  if (!(await setToolEnabled({ name, enabled: b.enabled, actorUserId: user.id, reason: b.reason, ip }))) throw notFound("Unknown tool");
  return { ok: true };
}, { rate: { limit: 60, windowSec: 600, bucket: "platform-registry" } });
