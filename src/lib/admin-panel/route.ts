/**
 * Route wrappers for the admin panel API (/api/admin/*). Every call checks that:
 *  - the panel is configured (otherwise 404);
 *  - state-changing calls come from the same origin;
 *  - (adminRoute) a valid admin session cookie is present (401) and that session passed the second factor (403).
 */
import { cookies } from "next/headers";
import type { NextRequest } from "next/server";
import { assertSameOrigin, clientIp, errorResponse, logRequest, requestId, toResponse, withRequestId } from "../api";
import { AppError, notFound, unauthorized } from "../errors";
import { rateLimit } from "../security/rate-limit";
import { adminPanelConfig, ADMIN_COOKIE } from "./config";
import { getAdminSession, type AdminSession } from "./auth";

export interface AdminPublicContext { req: NextRequest; ip: string; params: Record<string, string> }
export interface AdminContext extends AdminPublicContext { session: AdminSession; token: string }

type RouteArgs = { params: Promise<Record<string, string>> };
interface RateOpts { limit: number; windowSec: number; bucket: string }

function assertConfigured() {
  if (!adminPanelConfig().ok) throw notFound();
}

function wrap<C>(build: (req: NextRequest, ip: string, params: Record<string, string>) => Promise<C>, handler: (ctx: C) => Promise<unknown>, rate?: RateOpts) {
  return async (req: NextRequest, args: RouteArgs) => {
    const started = Date.now();
    const rid = requestId(req);
    let status = 200;
    try {
      assertConfigured();
      assertSameOrigin(req);
      const ip = clientIp(req);
      if (rate) await rateLimit(`${rate.bucket}:ip:${ip}`, rate.limit, rate.windowSec);
      const ctx = await build(req, ip, (await args?.params) ?? {});
      const res = toResponse(await handler(ctx));
      status = res.status;
      return withRequestId(res, rid);
    } catch (e) {
      const res = errorResponse(e, rid);
      status = res.status;
      return withRequestId(res, rid);
    } finally {
      logRequest(req, rid, status, started);
    }
  };
}

/** Sign-in and similar calls made before there is a session. */
export function adminPublicRoute(handler: (ctx: AdminPublicContext) => Promise<unknown>, opts: { rate?: RateOpts } = {}) {
  return wrap(async (req, ip, params) => ({ req, ip, params }), handler, opts.rate);
}

/**
 * Panel API call. `allowUnverified` lets a session that has not passed the second factor yet reach the call (only the
 * second-factor set-up and verification endpoints use it).
 */
export function adminRoute(handler: (ctx: AdminContext) => Promise<unknown>, opts: { rate?: RateOpts; allowUnverified?: boolean } = {}) {
  return wrap(async (req, ip, params) => {
    const token = (await cookies()).get(ADMIN_COOKIE)?.value ?? "";
    const session = await getAdminSession(token);
    if (!session) throw unauthorized("Please sign in to the admin panel.");
    if (!session.mfaVerified && !opts.allowUnverified) {
      throw new AppError(403, "mfa_required", "Complete two-step verification to use the admin panel.");
    }
    return { req, ip, params, session, token };
  }, handler, opts.rate ?? { limit: 600, windowSec: 60, bucket: "admin-default" });
}
