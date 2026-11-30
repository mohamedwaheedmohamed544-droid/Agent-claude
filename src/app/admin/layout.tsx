import { AppProvider } from "@/components/providers";
import { AdminShell } from "@/components/admin/admin-shell";
import { requirePageSession } from "@/lib/auth/server-session";
import { requirePlatformConsole } from "@/lib/platform/page-guard";

export const dynamic = "force-dynamic";

/** Platform console. Customers get a 404; platform staff without two-step verification see only the MFA notice. */
export default async function AdminLayout({ children }: { children: React.ReactNode }) {
  const { user, mfaRequired } = await requirePlatformConsole();
  const session = await requirePageSession();
  return (
    <AppProvider initial={session}>
      <AdminShell role={user.platformRole!} mfaRequired={mfaRequired}>{children}</AdminShell>
    </AppProvider>
  );
}
