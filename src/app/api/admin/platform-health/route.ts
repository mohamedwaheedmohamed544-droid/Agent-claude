import { userRoute } from "@/lib/api";
import { authorizePlatform } from "@/lib/platform/guard";
import { canUsePlatform } from "@/lib/platform/roles";
import { platformHealth } from "@/lib/platform/health";

export const dynamic = "force-dynamic";

/** Platform health (owner, support, read-only): infrastructure and platform-wide signals; encryption status for owners. */
export const GET = userRoute(async ({ req, user, ip }) => {
  await authorizePlatform(user, "platform.health.view", { ip, route: "GET /api/admin/platform-health" });
  const force = new URL(req.url).searchParams.get("refresh") === "1";
  return platformHealth({ force, includeEncryption: canUsePlatform(user, "platform.encryption.view") });
}, { rate: { limit: 60, windowSec: 300, bucket: "platform-health" } });
