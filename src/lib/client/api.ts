"use client";

export class ApiError extends Error {
  constructor(public status: number, public code: string, message: string, public details?: unknown) {
    super(message);
  }
}

/** Typed JSON fetch helper for the Nexus API. Throws ApiError with the server's safe message. */
export async function api<T = unknown>(path: string, init: { method?: string; body?: unknown; signal?: AbortSignal } = {}): Promise<T> {
  const isForm = typeof FormData !== "undefined" && init.body instanceof FormData;
  const res = await fetch(path, {
    method: init.method ?? (init.body !== undefined ? "POST" : "GET"),
    headers: init.body !== undefined && !isForm ? { "content-type": "application/json" } : undefined,
    body: init.body === undefined ? undefined : isForm ? (init.body as FormData) : JSON.stringify(init.body),
    credentials: "same-origin",
    signal: init.signal,
    cache: "no-store",
  });
  if (res.status === 401 && typeof window !== "undefined" && !path.startsWith("/api/auth/") && !path.startsWith("/api/admin/auth/")) {
    // The admin panel (/admin-panel) has its own sign-in page.
    window.location.href = path.startsWith("/api/admin/") ? "/admin-panel/login" : `/login?next=${encodeURIComponent(window.location.pathname)}`;
  }
  const text = await res.text();
  let data: unknown = null;
  try { data = text ? JSON.parse(text) : null; } catch { data = null; }
  if (!res.ok) {
    const e = (data as { error?: { code?: string; message?: string; details?: unknown } } | null)?.error;
    throw new ApiError(res.status, e?.code ?? "http_error", e?.message ?? `Request failed (${res.status})`, e?.details);
  }
  const method = (init.method ?? (init.body !== undefined ? "POST" : "GET")).toUpperCase();
  if (method !== "GET" && WORKFORCE_PATHS.test(path) && typeof window !== "undefined") window.dispatchEvent(new Event(WORKFORCE_CHANGED));
  return data as T;
}

/** Fired after any successful change that can alter a workspace's active agents or the current workspace. */
export const WORKFORCE_CHANGED = "nexus:workforce-changed";
const WORKFORCE_PATHS = /^\/api\/(agents|onboarding|workspaces|organizations|agent-templates)(\/|\?|$)/;
