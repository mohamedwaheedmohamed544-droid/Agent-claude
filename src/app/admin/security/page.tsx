import { NoAccess } from "@/components/admin/admin-shell";
import { SecurityView } from "@/components/admin/security-view";
import { requirePlatformConsole, platformPageAccess } from "@/lib/platform/page-guard";

export const dynamic = "force-dynamic";

export default async function Page() {
  const { user, mfaRequired } = await requirePlatformConsole();
  if (mfaRequired) { await platformPageAccess(user, "platform.encryption.view", "/admin/security"); return null; }
  return (await platformPageAccess(user, "platform.encryption.view", "/admin/security")) === "ok" ? <SecurityView /> : <NoAccess />;
}
