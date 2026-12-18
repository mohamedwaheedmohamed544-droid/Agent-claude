import { loginTarget } from "./lib/auth/return-path";
import { NextResponse, type NextRequest } from "next/server";
import { ADMIN_LOGIN, isAdminPage } from "./lib/admin-panel/paths";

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

/**
 * Request gate for pages (Node.js runtime).
 *
 * Admin panel (/admin-panel): its own sign-in, unrelated to customer accounts. Without the panel's session cookie every
 * panel page except its sign-in page redirects there; the panel's layout and API validate the session server-side.
 *
 * Platform pages: redirects visitors without a session cookie to /login and sets the nonce CSP. Real session
 * validation happens server-side on every API call and page data fetch.
 */
export function proxy(req: NextRequest) {
  const { pathname } = req.nextUrl;
  const nonce = btoa(crypto.randomUUID());
  const csp = contentSecurityPolicy(nonce);
  const requestHeaders = new Headers(req.headers);
  requestHeaders.set("x-nonce", nonce);
  requestHeaders.set("Content-Security-Policy", csp);
  const next = () => withCsp(NextResponse.next({ request: { headers: requestHeaders } }), csp);

  if (isAdminPage(pathname)) {
    if (pathname === ADMIN_LOGIN || req.cookies.get("nexus_admin")?.value) return next();
    return NextResponse.redirect(new URL(ADMIN_LOGIN, req.url));
  }

  const hasSession = Boolean(req.cookies.get("nexus_session")?.value);
  // Invitation links work whether or not the visitor is signed in.
  if (pathname.startsWith("/invite/")) return next();
  if (PUBLIC_PAGES.some((p) => pathname.startsWith(p))) {
    return hasSession ? NextResponse.redirect(new URL("/", req.url)) : next();
  }
  if (!hasSession) {
    const url = new URL("/login", req.url);
    if (pathname !== "/") url.searchParams.set("next", loginTarget(pathname, req.nextUrl.searchParams, process.env.NEXUS_MCP_ENABLED === "1"));
    return NextResponse.redirect(url);
  }
  return next();
}

export const config = {
  matcher: ["/((?!api|\\.well-known/oauth-|_next/static|_next/image|_vercel|favicon.ico|icon.svg|robots.txt).*)"],
};
