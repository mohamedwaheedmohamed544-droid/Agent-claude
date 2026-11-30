import { randomUUID } from "node:crypto";
import { NextResponse, type NextRequest } from "next/server";
import { cookies } from "next/headers";
import { ZodError } from "zod";
import { query } from "./db";
import { AppError, badRequest, forbidden, unauthorized } from "./errors";
import { rateLimit } from "./security/rate-limit";
import { redactSecrets } from "./security/crypto";
import {
  ROLE_RANK, SESSION_COOKIE, WORKSPACE_COOKIE, getMembership, listMemberships, userFromToken,
  type Role, type SessionUser,
} from "./auth/session";

export interface PublicContext {
  req: NextRequest;
  ip: string;
  params: Record<string, string>;
}
export interface UserContext extends PublicContext {
  user: SessionUser;
}
export interface WorkspaceContext extends UserContext {
  workspaceId: string;
  role: Role;
}

type Handler<C> = (ctx: C) => Promise<Response | unknown>;
type RouteArgs = { params: Promise<Record<string, string>> };

interface RateOpts { limit: number; windowSec: number; bucket?: string }

export function clientIp(req: NextRequest): string {
  return (req.headers.get("x-forwarded-for") ?? "").split(",")[0].trim() || req.headers.get("x-real-ip") || "unknown";
}

/** Rejects cross-site state-changing requests (CSRF defence in addition to SameSite=Lax cookies). */
function assertSameOrigin(req: NextRequest) {
  if (["GET", "HEAD", "OPTIONS"].includes(req.method)) return;
  const origin = req.headers.get("origin");
  const host = req.headers.get("x-forwarded-host") ?? req.headers.get("host");
  if (origin) {
    let originHost = "";
    try { originHost = new URL(origin).host; } catch { /* invalid */ }
    if (!host || originHost !== host) throw forbidden("Cross-origin request rejected");
  } else if (req.headers.get("sec-fetch-site") === "cross-site") {
    throw forbidden("Cross-origin request rejected");
  }
}

/**
 * Correlation id for one API request: a well-formed inbound x-request-id (e.g. from a proxy) or a new random id.
 * Returned in the x-request-id response header, stored with the request log, and shown in 500 responses so a user's
 * report can be matched to the server log line. Carries no user or secret data.
 */
export function requestId(req: NextRequest): string {
  const inbound = req.headers.get("x-request-id");
  return inbound && /^[A-Za-z0-9._:-]{8,80}$/.test(inbound) ? inbound : randomUUID();
}

function withRequestId(res: Response, rid: string): Response {
  try { res.headers.set("x-request-id", rid); } catch { /* immutable headers (e.g. a proxied response) */ }
  return res;
}

export function errorResponse(e: unknown, rid?: string): NextResponse {
  if (e instanceof AppError) {
    return NextResponse.json({ error: { code: e.code, message: e.message, details: e.details } }, { status: e.status });
  }
  if (e instanceof ZodError) {
    return NextResponse.json(
      { error: { code: "validation_error", message: "Invalid input", details: e.issues.map((i) => ({ path: i.path.join("."), message: i.message })) } },
      { status: 400 },
    );
  }
  if (e instanceof SyntaxError) {
    return NextResponse.json({ error: { code: "bad_request", message: "Malformed JSON body" } }, { status: 400 });
  }
  const msg = e instanceof Error ? e.message : String(e);
  console.error(JSON.stringify({ level: "error", msg: "api.unhandled_error", requestId: rid ?? null, error: redactSecrets(msg).slice(0, 2000) }));
  return NextResponse.json({ error: { code: "internal_error", message: "Something went wrong. The error has been logged.", requestId: rid } }, { status: 500 });
}

function toResponse(result: unknown): Response {
  if (result instanceof Response) return result;
  return NextResponse.json(result ?? { ok: true });
}

function logRequest(req: NextRequest, rid: string, status: number, started: number, userId?: string, workspaceId?: string) {
  const route = new URL(req.url).pathname.replace(/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/gi, ":id");
  query(
    "INSERT INTO api_request_logs(workspace_id, user_id, method, route, status, duration_ms, request_id) VALUES ($1,$2,$3,$4,$5,$6,$7)",
    [workspaceId ?? null, userId ?? null, req.method, route.slice(0, 200), status, Date.now() - started, rid],
  ).catch(() => {});
}

async function resolveUser(req: NextRequest): Promise<SessionUser> {
  const jar = await cookies();
  const bearer = req.headers.get("authorization")?.replace(/^Bearer\s+/i, "");
  const user = await userFromToken(jar.get(SESSION_COOKIE)?.value ?? bearer);
  if (!user) throw unauthorized();
  return user;
}

async function resolveWorkspace(req: NextRequest, user: SessionUser): Promise<{ workspaceId: string; role: Role }> {
  const jar = await cookies();
  const requested = req.headers.get("x-nexus-workspace") ?? jar.get(WORKSPACE_COOKIE)?.value ?? user.lastWorkspaceId;
  if (requested) {
    const m = await getMembership(user.id, requested);
    if (m) return { workspaceId: m.workspaceId, role: m.role };
    if (req.headers.get("x-nexus-workspace")) throw forbidden("You are not a member of this workspace");
  }
  const all = await listMemberships(user.id);
  if (!all.length) throw forbidden("No workspace available");
  return { workspaceId: all[0].workspaceId, role: all[0].role };
}

async function applyRate(rate: RateOpts | undefined, key: string, path: string) {
  if (rate) await rateLimit(`${rate.bucket ?? path}:${key}`, rate.limit, rate.windowSec);
}

/** Unauthenticated route (login, signup, health). */
export function publicRoute(handler: Handler<PublicContext>, opts: { rate?: RateOpts; csrf?: boolean } = {}) {
  return async (req: NextRequest, args: RouteArgs) => {
    const started = Date.now();
    const rid = requestId(req);
    let status = 200;
    try {
      if (opts.csrf !== false) assertSameOrigin(req);
      const ip = clientIp(req);
      await applyRate(opts.rate, `ip:${ip}`, new URL(req.url).pathname);
      const res = toResponse(await handler({ req, ip, params: (await args?.params) ?? {} }));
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

/** Authenticated route that is not tied to a workspace (profile, workspace list). */
export function userRoute(handler: Handler<UserContext>, opts: { rate?: RateOpts } = {}) {
  return async (req: NextRequest, args: RouteArgs) => {
    const started = Date.now();
    const rid = requestId(req);
    let status = 200;
    let userId: string | undefined;
    try {
      assertSameOrigin(req);
      const user = await resolveUser(req);
      userId = user.id;
      await applyRate(opts.rate, `u:${user.id}`, new URL(req.url).pathname);
      const res = toResponse(await handler({ req, ip: clientIp(req), user, params: (await args?.params) ?? {} }));
      status = res.status;
      return withRequestId(res, rid);
    } catch (e) {
      const res = errorResponse(e, rid);
      status = res.status;
      return withRequestId(res, rid);
    } finally {
      logRequest(req, rid, status, started, userId);
    }
  };
}

/**
 * Authenticated, workspace-scoped route. Every query in the handler MUST filter on ctx.workspaceId.
 * minRole defaults to 'viewer' for GET and 'member' for mutations.
 */
export function workspaceRoute(handler: Handler<WorkspaceContext>, opts: { minRole?: Role; rate?: RateOpts } = {}) {
  return async (req: NextRequest, args: RouteArgs) => {
    const started = Date.now();
    const rid = requestId(req);
    let status = 200;
    let userId: string | undefined;
    let wsId: string | undefined;
    try {
      assertSameOrigin(req);
      const user = await resolveUser(req);
      userId = user.id;
      const { workspaceId, role } = await resolveWorkspace(req, user);
      wsId = workspaceId;
      const min = opts.minRole ?? (req.method === "GET" ? "viewer" : "member");
      if (ROLE_RANK[role] < ROLE_RANK[min]) throw forbidden();
      await applyRate(opts.rate ?? { limit: 240, windowSec: 60, bucket: "ws-default" }, `u:${user.id}`, new URL(req.url).pathname);
      const res = toResponse(await handler({ req, ip: clientIp(req), user, workspaceId, role, params: (await args?.params) ?? {} }));
      status = res.status;
      return withRequestId(res, rid);
    } catch (e) {
      const res = errorResponse(e, rid);
      status = res.status;
      return withRequestId(res, rid);
    } finally {
      logRequest(req, rid, status, started, userId, wsId);
    }
  };
}

export function hasRole(role: Role, min: Role) {
  return ROLE_RANK[role] >= ROLE_RANK[min];
}

const payloadTooLarge = () => new AppError(413, "payload_too_large", "Request body too large");

/**
 * Reads a request body as UTF-8 text, refusing bodies larger than `maxBytes` bytes.
 *
 * - A declared Content-Length above the limit is refused before any byte is read. A malformed one is a 400.
 * - The declared length is not trusted: bytes are counted while streaming (bytes, not JavaScript characters), and the
 *   stream is cancelled as soon as the count passes the limit, so a missing or understated Content-Length (e.g. chunked
 *   transfer) cannot push an oversized body into memory.
 * - A client that disconnects or a body that cannot be read is a 400, not a 500.
 *
 * Memory: each chunk is decoded as it arrives and then released, so raw request bytes are never accumulated. At most
 * one chunk is held at a time; its size is set by the runtime (typically 16–64 KB), and the chunk that crosses the limit
 * is discarded without being decoded. The decoded text never exceeds `maxBytes` UTF-8 bytes of input; as a JavaScript
 * string it occupies up to 2 × `maxBytes` bytes (UTF-16), which is inherent to returning a string.
 * Invalid UTF-8 sequences are replaced (U+FFFD), as Request.text() does; a character split across chunks is decoded
 * correctly.
 */
export async function readBodyText(req: Request, maxBytes: number): Promise<string> {
  const declared = req.headers.get("content-length");
  if (declared !== null) {
    const v = declared.trim();
    if (!/^\d{1,15}$/.test(v)) throw badRequest("Invalid Content-Length header");
    if (Number(v) > maxBytes) throw payloadTooLarge();
  }
  if (!req.body) return "";
  const reader = req.body.getReader();
  const decoder = new TextDecoder("utf-8");
  const parts: string[] = [];
  let total = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      if (!value?.byteLength) continue;
      total += value.byteLength;
      if (total > maxBytes) {
        await reader.cancel().catch(() => {});
        throw payloadTooLarge();
      }
      parts.push(decoder.decode(value, { stream: true }));
    }
  } catch (e) {
    if (e instanceof AppError) throw e;
    await reader.cancel().catch(() => {});
    throw badRequest("The request body could not be read");
  } finally {
    try { reader.releaseLock(); } catch { /* already released */ }
  }
  parts.push(decoder.decode()); // flush a trailing incomplete sequence (→ U+FFFD)
  return parts.join("");
}

/** Reads and parses a JSON body (empty body → {}). Malformed JSON surfaces as SyntaxError (→ 400 "Malformed JSON body"). */
export async function readJson<T = unknown>(req: NextRequest, maxBytes = 256 * 1024): Promise<T> {
  const text = await readBodyText(req, maxBytes);
  return (text ? JSON.parse(text) : {}) as T;
}
