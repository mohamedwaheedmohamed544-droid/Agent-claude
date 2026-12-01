import { cookies } from "next/headers";
import { notFound, redirect } from "next/navigation";
import { AdminLogin } from "@/components/admin/admin-login";
import { getAdminSession } from "@/lib/admin-panel/auth";
import { ADMIN_COOKIE, adminPanelConfig } from "@/lib/admin-panel/config";

export const dynamic = "force-dynamic";

export default async function Page() {
  if (!adminPanelConfig().ok) notFound();
  if (await getAdminSession((await cookies()).get(ADMIN_COOKIE)?.value)) redirect("/admin-panel");
  return <AdminLogin />;
}
