import { adminRoute } from "@/lib/admin-panel/route";
import { registryView } from "@/lib/platform/registry-view";

export const dynamic = "force-dynamic";

/** Model and tool registry. */
export const GET = adminRoute(async () => registryView());
