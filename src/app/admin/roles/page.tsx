import { NoAccess } from "@/components/admin/admin-shell";
import { RolesView } from "@/components/admin/roles-view";
import { requirePlatformConsole, platformPageAccess } from "@/lib/platform/page-guard";

export const dynamic = "force-dynamic";

export default async function Page() {
  const { user, mfaRequired } = await requirePlatformConsole();
  if (mfaRequired) { await platformPageAccess(user, "platform.roles.manage", "/admin/roles"); return null; }
  return (await platformPageAccess(user, "platform.roles.manage", "/admin/roles")) === "ok" ? <RolesView /> : <NoAccess />;
}
