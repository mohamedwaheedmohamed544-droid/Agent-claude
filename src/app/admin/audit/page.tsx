import { NoAccess } from "@/components/admin/admin-shell";
import { AuditView } from "@/components/admin/audit-view";
import { requirePlatformConsole, platformPageAccess } from "@/lib/platform/page-guard";

export const dynamic = "force-dynamic";

export default async function Page() {
  const { user, mfaRequired } = await requirePlatformConsole();
  if (mfaRequired) { await platformPageAccess(user, "platform.audit.view", "/admin/audit"); return null; }
  return (await platformPageAccess(user, "platform.audit.view", "/admin/audit")) === "ok" ? <AuditView /> : <NoAccess />;
}
