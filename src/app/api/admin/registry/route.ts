import { userRoute } from "@/lib/api";
import { authorizePlatform } from "@/lib/platform/guard";
import { registryView } from "@/lib/platform/registry-view";

export const dynamic = "force-dynamic";

/** Model and tool registry (owner, support, read-only). Changes need platform.registry.manage. */
export const GET = userRoute(async ({ user, ip }) => {
  await authorizePlatform(user, "platform.registry.view", { ip, route: "GET /api/admin/registry" });
  return registryView();
});
