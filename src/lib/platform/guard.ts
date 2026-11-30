/**
 * Server-side gate for platform endpoints. Same rule as requirePlatformPermission, plus: when a user who holds a platform
 * role is refused (wrong role, or a session without two-step verification), the refusal is written to the platform
 * audit log. Customers (no platform role) are refused without an entry, so ordinary probing does not flood the log.
 */
import { platformAudit } from "./audit";
import { requirePlatformPermission, type PlatformPermission, type PlatformRole } from "./roles";

export async function authorizePlatform(
  user: { id: string; platformRole: PlatformRole | null; mfaVerified: boolean },
  permission: PlatformPermission,
  ctx: { ip?: string | null; route?: string } = {},
): Promise<void> {
  try {
    requirePlatformPermission(user, permission);
  } catch (e) {
    if (user.platformRole) {
      await platformAudit({ actorUserId: user.id, action: "platform.access.denied", metadata: {
        permission, role: user.platformRole, mfaVerified: user.mfaVerified, route: ctx.route ?? null,
        reason: (e as { code?: string }).code ?? "forbidden",
      }, ip: ctx.ip ?? null });
    }
    throw e;
  }
}
