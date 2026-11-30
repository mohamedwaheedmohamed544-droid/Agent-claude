import { NoAccess } from "@/components/admin/admin-shell";
import { OverviewView } from "@/components/admin/overview-view";
import { requirePlatformConsole, platformPageAccess } from "@/lib/platform/page-guard";

export const dynamic = "force-dynamic";

export default async function Page() {
  const { user, mfaRequired } = await requirePlatformConsole();
  if (mfaRequired) { await platformPageAccess(user, "platform.overview.view", "/admin"); return null; }
  return (await platformPageAccess(user, "platform.overview.view", "/admin")) === "ok" ? <OverviewView /> : <NoAccess />;
}
