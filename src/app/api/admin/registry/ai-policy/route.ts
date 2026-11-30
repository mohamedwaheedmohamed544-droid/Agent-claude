import { z } from "zod";
import { readJson, userRoute } from "@/lib/api";
import { authorizePlatform } from "@/lib/platform/guard";
import { updatePlatformAiPolicy } from "@/lib/platform/ai-policy";

const Body = z.object({
  disabledProviders: z.array(z.string().max(20)).max(10),
  blockedModels: z.array(z.string().max(100)).max(100),
  reason: z.string().trim().min(3).max(1000),
}).strict();

/** Replaces the platform AI policy (owner). At least one provider stays enabled; the change and its reason are audited. */
export const PUT = userRoute(async ({ req, user, ip }) => {
  await authorizePlatform(user, "platform.registry.manage", { ip, route: "PUT /api/admin/registry/ai-policy" });
  const b = Body.parse(await readJson(req));
  return updatePlatformAiPolicy({ ...b, actorUserId: user.id, ip });
}, { rate: { limit: 30, windowSec: 600, bucket: "platform-registry" } });
