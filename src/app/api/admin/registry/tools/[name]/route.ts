import { z } from "zod";
import { readJson } from "@/lib/api";
import { adminRoute } from "@/lib/admin-panel/route";
import { ADMIN_ACTOR } from "@/lib/admin-panel/auth";
import { notFound } from "@/lib/errors";
import { setToolEnabled } from "@/lib/platform/ai-policy";

const Body = z.object({ enabled: z.boolean(), reason: z.string().trim().min(3).max(1000) }).strict();

/** Turns a tool on or off for every workspace. Workspaces can still turn an enabled tool off for themselves. */
export const POST = adminRoute(async ({ req, ip, params }) => {
  const name = z.string().min(1).max(100).parse(params.name);
  const b = Body.parse(await readJson(req));
  if (!(await setToolEnabled({ name, enabled: b.enabled, actorLabel: ADMIN_ACTOR, reason: b.reason, ip }))) throw notFound("Unknown tool");
  return { ok: true };
}, { rate: { limit: 60, windowSec: 600, bucket: "platform-registry" } });
