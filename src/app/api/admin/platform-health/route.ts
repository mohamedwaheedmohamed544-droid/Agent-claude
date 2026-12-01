import { adminRoute } from "@/lib/admin-panel/route";
import { platformHealth } from "@/lib/platform/health";

export const dynamic = "force-dynamic";

/** Platform health: infrastructure, platform-wide signals and encryption status. */
export const GET = adminRoute(async ({ req }) => {
  const force = new URL(req.url).searchParams.get("refresh") === "1";
  return platformHealth({ force, includeEncryption: true });
}, { rate: { limit: 60, windowSec: 300, bucket: "platform-health" } });
