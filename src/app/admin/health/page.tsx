import { NoAccess } from "@/components/admin/admin-shell";
import { PlatformHealthView } from "@/components/admin/platform-health-view";
import { requirePlatformConsole, platformPageAccess } from "@/lib/platform/page-guard";

export const dynamic = "force-dynamic";

export default async function Page() {
  const { user, mfaRequired } = await requirePlatformConsole();
  const access = await platformPageAccess(user, "platform.health.view", "/admin/health");
  if (mfaRequired) return null;
  return access === "ok" ? <PlatformHealthView /> : <NoAccess />;
}
