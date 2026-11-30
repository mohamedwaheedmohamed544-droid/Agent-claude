import { NoAccess } from "@/components/admin/admin-shell";
import { RegistryView } from "@/components/admin/registry-view";
import { requirePlatformConsole, platformPageAccess } from "@/lib/platform/page-guard";
import { canUsePlatform } from "@/lib/platform/roles";

export const dynamic = "force-dynamic";

export default async function Page() {
  const { user, mfaRequired } = await requirePlatformConsole();
  const access = await platformPageAccess(user, "platform.registry.view", "/admin/registry");
  if (mfaRequired) return null;
  return access === "ok" ? <RegistryView canManage={canUsePlatform(user, "platform.registry.manage")} /> : <NoAccess />;
}
