/** The admin panel lives at /admin-panel on the platform's domain; its API under /api/admin. Dependency-free (used by the proxy). */
export const ADMIN_BASE = "/admin-panel";
export const ADMIN_LOGIN = `${ADMIN_BASE}/login`;

export function isAdminPage(pathname: string): boolean {
  return pathname === ADMIN_BASE || pathname.startsWith(`${ADMIN_BASE}/`);
}
