import { cookies } from "next/headers";
import { redirect } from "next/navigation";
import { AdminLogin } from "@/components/admin/admin-login";
import { AdminNotConfigured } from "@/components/admin/admin-not-configured";
import { getAdminSession } from "@/lib/admin-panel/auth";
import { ADMIN_COOKIE, adminPanelConfig } from "@/lib/admin-panel/config";

export const dynamic = "force-dynamic";

export default async function Page() {
  const cfg = adminPanelConfig();
  if (!cfg.ok) return <AdminNotConfigured problem={cfg.problem} />; // tells the owner what to set in Vercel
  if (await getAdminSession((await cookies()).get(ADMIN_COOKIE)?.value)) redirect("/admin-panel");
  return <AdminLogin />;
}
