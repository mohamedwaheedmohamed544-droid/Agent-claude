import { cookies } from "next/headers";
import { redirect } from "next/navigation";
import { AdminGate } from "@/components/admin/admin-gate";
import { AdminShell } from "@/components/admin/admin-shell";
import { adminMfaState, getAdminSession } from "@/lib/admin-panel/auth";
import { ADMIN_COOKIE, adminPanelConfig } from "@/lib/admin-panel/config";

export const dynamic = "force-dynamic";

/**
 * The admin panel. Without a session: the sign-in page. Signed in but not through the second factor yet: only the
 * second-factor screen (set-up with a QR code the first time, a code on later sign-ins). Every API call is checked
 * again on the server.
 */
export default async function AdminPanelLayout({ children }: { children: React.ReactNode }) {
  if (!adminPanelConfig().ok) redirect("/admin-panel/login"); // the sign-in page explains what is missing
  const session = await getAdminSession((await cookies()).get(ADMIN_COOKIE)?.value);
  if (!session) redirect("/admin-panel/login");
  if (!session.mfaVerified) {
    const mfa = await adminMfaState();
    return <AdminGate mode={mfa.enabled ? "verify" : "setup"} />;
  }
  return <AdminShell>{children}</AdminShell>;
}
