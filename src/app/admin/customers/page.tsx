import { NoAccess } from "@/components/admin/admin-shell";
import { CustomersView } from "@/components/admin/customers-view";
import { requirePlatformConsole, platformPageAccess } from "@/lib/platform/page-guard";

export const dynamic = "force-dynamic";

export default async function Page() {
  const { user, mfaRequired } = await requirePlatformConsole();
  const access = await platformPageAccess(user, "platform.customers.view", "/admin/customers");
  if (mfaRequired) return null;
  return access === "ok" ? <CustomersView /> : <NoAccess />;
}
