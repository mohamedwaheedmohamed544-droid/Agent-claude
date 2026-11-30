/**
 * Platform roles and permissions (Super Admin blueprint). A platform role is separate from workspace roles: it grants
 * access to operating the platform itself, never to a customer's workspace content. Checks are always server-side.
 *
 *  - owner:    everything, including the audit log, platform roles, encryption keys and the model/tool registry.
 *  - support:  overview, customers (no money figures), platform health, registry (view only).
 *  - finance:  overview, customers with usage and cost.
 *  - readonly: the same views as support, no actions.
 */
import { AppError, forbidden } from "../errors";

export const PLATFORM_ROLES = ["owner", "support", "finance", "readonly"] as const;
export type PlatformRole = (typeof PLATFORM_ROLES)[number];

export const PLATFORM_PERMISSIONS = {
  "platform.roles.manage": ["owner"],
  "platform.encryption.view": ["owner"],
  "platform.encryption.manage": ["owner"],
  "platform.health.view": ["owner", "support", "readonly"],
  "platform.customers.view": ["owner", "support", "finance", "readonly"],
  "platform.usage.view": ["owner", "finance"],
  "platform.audit.view": ["owner"],
  "platform.overview.view": ["owner", "support", "finance", "readonly"],
  "platform.registry.view": ["owner", "support", "readonly"],
  "platform.registry.manage": ["owner"],
  "platform.accounts.manage": ["owner", "finance"],
} as const satisfies Record<string, readonly PlatformRole[]>;
export type PlatformPermission = keyof typeof PLATFORM_PERMISSIONS;

export function isPlatformRole(v: unknown): v is PlatformRole {
  return typeof v === "string" && (PLATFORM_ROLES as readonly string[]).includes(v);
}

export function hasPlatformPermission(role: PlatformRole | null | undefined, permission: PlatformPermission): boolean {
  return !!role && (PLATFORM_PERMISSIONS[permission] as readonly PlatformRole[]).includes(role);
}

/** Platform permissions are only usable from a session that completed two-step verification. */
export function canUsePlatform(user: { platformRole: PlatformRole | null; mfaVerified: boolean }, permission: PlatformPermission): boolean {
  return hasPlatformPermission(user.platformRole, permission) && user.mfaVerified;
}

/** Throws 403 unless the user's platform role grants the permission and this session passed two-step verification. */
export function requirePlatformPermission(user: { platformRole: PlatformRole | null; mfaVerified: boolean }, permission: PlatformPermission): void {
  if (!hasPlatformPermission(user.platformRole, permission)) throw forbidden("Platform administrators only");
  if (!user.mfaVerified) throw new AppError(403, "mfa_required", "Turn on two-step verification and sign in with it to use platform administration.");
}
