/**
 * The admin panel's own domain(s). ADMIN_PANEL_HOST holds one host or a comma-separated list (e.g.
 * "admin.example.com"); a scheme or path pasted by mistake is ignored. The panel answers only on these hosts, and the
 * customer platform never serves it. With no host configured the panel is off everywhere.
 *
 * Dependency-free so the request proxy can import it.
 */
export function normalizeHost(raw: string): string {
  return raw.trim().toLowerCase().replace(/^[a-z]+:\/\//, "").replace(/\/.*$/, "").replace(/\.$/, "");
}

export function adminPanelHosts(env: string | undefined = process.env.ADMIN_PANEL_HOST): string[] {
  return (env ?? "").split(",").map(normalizeHost).filter(Boolean);
}

/** The host a request was made to (Vercel and most proxies set x-forwarded-host). */
export function requestHost(headers: { get(name: string): string | null }): string {
  return normalizeHost(headers.get("x-forwarded-host")?.split(",")[0] ?? headers.get("host") ?? "");
}

export function isAdminHost(host: string, hosts: string[] = adminPanelHosts()): boolean {
  return hosts.length > 0 && hosts.includes(normalizeHost(host));
}

/** Paths that belong to the admin panel (pages and API). */
export function isAdminPath(pathname: string): boolean {
  return pathname === "/admin" || pathname.startsWith("/admin/") || pathname === "/api/admin" || pathname.startsWith("/api/admin/");
}
