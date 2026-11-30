/**
 * Server-side gate for /admin pages (the API routes enforce the same rules independently).
 *
 * - No session → sign-in page.
 * - No platform role → 404, so customers cannot even tell the console exists.
 * - Platform role but no two-step verification in this session → the console shows only an "MFA required" notice.
 * - Each page then checks its own permission with platformPageAccess.
 * Refusals of users who hold a platform role are written to the platform audit log.
 */
import { notFound, redirect } from "next/navigation";
import { getSessionUser, type SessionUser } from "../auth/session";
import { platformAudit } from "./audit";
import { canUsePlatform, hasPlatformPermission, type PlatformPermission } from "./roles";

export async function requirePlatformConsole(): Promise<{ user: SessionUser; mfaRequired: boolean }> {
  const user = await getSessionUser();
  if (!user) redirect("/login?next=/admin");
  if (!user.platformRole) notFound();
  return { user, mfaRequired: !user.mfaVerified };
}

/** "ok", or why the page is refused ("mfa_required" | "forbidden"). Logs refusals. */
export async function platformPageAccess(user: SessionUser, permission: PlatformPermission, page: string): Promise<"ok" | "mfa_required" | "forbidden"> {
  if (canUsePlatform(user, permission)) return "ok";
  const reason = hasPlatformPermission(user.platformRole, permission) ? "mfa_required" : "forbidden";
  await platformAudit({ actorUserId: user.id, action: "platform.access.denied", metadata: {
    permission, role: user.platformRole, mfaVerified: user.mfaVerified, route: `page ${page}`, reason,
  } });
  return reason;
}
