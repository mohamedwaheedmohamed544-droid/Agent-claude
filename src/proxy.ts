import { NextResponse, type NextRequest } from "next/server";
import { adminPanelHosts, isAdminHost, isAdminPath, requestHost } from "./lib/admin-panel/hosts";

const PUBLIC_PAGES = ["/login", "/signup"];

/**
 * Content-Security-Policy with a per-request nonce (no 'unsafe-inline' for scripts in production). Next.js reads the
 * nonce from the request's CSP header and applies it to its own scripts; the root layout applies it to the theme
 * script; 'strict-dynamic' lets those trusted scripts load the app's chunks. Styles keep 'unsafe-inline' (React style
 * attributes and the 3D office rely on inline styles; style injection is far less dangerous than script injection).
 */
export function contentSecurityPolicy(nonce: string, dev = process.env.NODE_ENV === "development"): string {
  return [
    "default-src 'self'",
    `script-src 'self' 'nonce-${nonce}' 'strict-dynamic'${dev ? " 'unsafe-eval'" : ""}`,
    "style-src 'self' 'unsafe-inline' https://fonts.googleapis.com",
    "font-src 'self' https://fonts.gstatic.com data:",
    "img-src 'self' data: blob:",
    "connect-src 'self'",
    "worker-src 'self' blob:",
    "object-src 'none'",
    "frame-ancestors 'none'",
    "base-uri 'self'",
    "form-action 'self'",
  ].join("; ");
}

function withCsp(res: NextResponse, csp: string): NextResponse {
  res.headers.set("Content-Security-Policy", csp);
  return res;
}

const notFoundResponse = (api: boolean) => api
  ? NextResponse.json({ error: { code: "not_found", message: "Not found" } }, { status: 404 })
  : new NextResponse("Not found", { status: 404, headers: { "content-type": "text/plain; charset=utf-8" } });

/**
 * Request gate (Node.js runtime).
 *
 * Domains: the admin panel lives only on ADMIN_PANEL_HOST. On that host everything except the panel's pages and API is
 * 404 and "/" opens the panel; on every other host the panel's pages and API are 404. The admin panel's API routes check
 * the host again themselves.
 *
 * Pages: redirects visitors without a session cookie to the right sign-in page and sets the nonce CSP. Real session
 * validation happens server-side on every API call and page data fetch.
 */
export function proxy(req: NextRequest) {
  const { pathname } = req.nextUrl;
  const api = pathname === "/api" || pathname.startsWith("/api/");
  const onAdminHost = isAdminHost(requestHost(req.headers), adminPanelHosts());
  if (onAdminHost !== isAdminPath(pathname)) {
    if (onAdminHost && pathname === "/") return NextResponse.redirect(new URL("/admin", req.url));
    return notFoundResponse(api);
  }
  if (api) return NextResponse.next(); // API responses get their CSP from next.config.ts

  const nonce = btoa(crypto.randomUUID());
  const csp = contentSecurityPolicy(nonce);
  const requestHeaders = new Headers(req.headers);
  requestHeaders.set("x-nonce", nonce);
  requestHeaders.set("Content-Security-Policy", csp);
  const next = () => withCsp(NextResponse.next({ request: { headers: requestHeaders } }), csp);

  if (onAdminHost) {
    const hasAdminSession = Boolean(req.cookies.get("nexus_admin")?.value);
    if (pathname === "/admin/login" || hasAdminSession) return next();
    return NextResponse.redirect(new URL("/admin/login", req.url));
  }

  const hasSession = Boolean(req.cookies.get("nexus_session")?.value);
  // Invitation links work whether or not the visitor is signed in.
  if (pathname.startsWith("/invite/")) return next();
  if (PUBLIC_PAGES.some((p) => pathname.startsWith(p))) {
    return hasSession ? NextResponse.redirect(new URL("/", req.url)) : next();
  }
  if (!hasSession) {
    const url = new URL("/login", req.url);
    if (pathname !== "/") url.searchParams.set("next", pathname);
    return NextResponse.redirect(url);
  }
  return next();
}

export const config = {
  // API paths are included so the admin panel's API is unreachable on the platform domain (and vice versa).
  matcher: ["/((?!_next/static|_next/image|favicon.ico|icon.svg|robots.txt).*)"],
};
