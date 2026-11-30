/**
 * Platform roles and permissions (Super Admin blueprint). A platform role is separate from workspace roles: it grants
 * access to operating the platform itself, never to a customer's workspace content. Checks are always server-side.
 *
 *  - owner:    everything, including managing platform roles and encryption keys.
 *  - support:  customer and platform-health visibility for support work.
 *  - finance:  customer, usage and billing visibility.
 *  - readonly: customer and platform-health visibility, no actions.
 */
import { forbidden } from "../errors";

export const PLATFORM_ROLES = ["owner", "support", "finance", "readonly"] as const;
export type PlatformRole = (typeof PLATFORM_ROLES)[number];

export const PLATFORM_PERMISSIONS = {
  "platform.roles.manage": ["owner"],
  "platform.encryption.view": ["owner"],
  "platform.encryption.manage": ["owner"],
  "platform.health.view": ["owner", "support", "readonly"],
  "platform.customers.view": ["owner", "support", "finance", "readonly"],
  "platform.usage.view": ["owner", "finance"],
} as const satisfies Record<string, readonly PlatformRole[]>;
export type PlatformPermission = keyof typeof PLATFORM_PERMISSIONS;

export function isPlatformRole(v: unknown): v is PlatformRole {
  return typeof v === "string" && (PLATFORM_ROLES as readonly string[]).includes(v);
}

export function hasPlatformPermission(role: PlatformRole | null | undefined, permission: PlatformPermission): boolean {
  return !!role && (PLATFORM_PERMISSIONS[permission] as readonly PlatformRole[]).includes(role);
}

/** Throws 403 unless the user's platform role grants the permission. */
export function requirePlatformPermission(user: { platformRole: PlatformRole | null }, permission: PlatformPermission): void {
  if (!hasPlatformPermission(user.platformRole, permission)) throw forbidden("Platform administrators only");
}
