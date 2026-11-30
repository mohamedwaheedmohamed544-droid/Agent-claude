import { NoAccess } from "@/components/admin/admin-shell";
import { CustomerDetailView } from "@/components/admin/customer-detail-view";
import { requirePlatformConsole, platformPageAccess } from "@/lib/platform/page-guard";
import { canUsePlatform } from "@/lib/platform/roles";

export const dynamic = "force-dynamic";

export default async function Page({ params }: { params: Promise<{ kind: string; id: string }> }) {
  const { user, mfaRequired } = await requirePlatformConsole();
  const access = await platformPageAccess(user, "platform.customers.view", "/admin/customers/:kind/:id");
  if (mfaRequired) return null;
  const { kind, id } = await params;
  return access === "ok" ? <CustomerDetailView kind={kind} id={id} canManageAccount={canUsePlatform(user, "platform.accounts.manage")} /> : <NoAccess />;
}
