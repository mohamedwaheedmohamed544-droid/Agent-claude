import { z } from "zod";
import { readJson } from "@/lib/api";
import { adminRoute } from "@/lib/admin-panel/route";
import { ADMIN_ACTOR } from "@/lib/admin-panel/auth";
import { updatePlatformAiPolicy } from "@/lib/platform/ai-policy";

const Body = z.object({
  disabledProviders: z.array(z.string().max(20)).max(10),
  blockedModels: z.array(z.string().max(100)).max(100),
  reason: z.string().trim().min(3).max(1000),
}).strict();

/** Replaces the platform AI policy. At least one provider stays enabled; the change and its reason are audited. */
export const PUT = adminRoute(async ({ req, ip }) => {
  const b = Body.parse(await readJson(req));
  return updatePlatformAiPolicy({ ...b, actorLabel: ADMIN_ACTOR, ip });
}, { rate: { limit: 30, windowSec: 600, bucket: "platform-registry" } });
