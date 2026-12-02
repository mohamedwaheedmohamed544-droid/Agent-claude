/**
 * NSIP phase 9 — authentication and authorization of the owner's Skills API. Every handler of every route under
 * /api/admin/skills is called through the real route wrapper as: nobody, a customer (even a workspace owner), the owner
 * before the second factor, and the fully signed-in owner from another origin. None may read or change anything, and
 * the library, access rules, review log and settings are unchanged afterwards ("never trust frontend permissions").
 */
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { NextRequest } from "next/server";
import { randomUUID } from "node:crypto";
import { query } from "@/lib/db";
import { createSession } from "@/lib/auth/session";
import { adminLogin, enableAdminMfa, getAdminSession, startAdminMfaSetup } from "@/lib/admin-panel/auth";
import { timeStep, totpAt } from "@/lib/auth/totp";
import { makeUser } from "./helpers";

const jar = vi.hoisted(() => ({ admin: "" as string }));
vi.mock("next/headers", () => ({ cookies: async () => ({ get: () => (jar.admin ? { value: jar.admin } : undefined), set: () => {}, delete: () => {} }) }));

type Handler = (req: NextRequest, args: { params: Promise<Record<string, string>> }) => Promise<Response>;
const modules = import.meta.glob<Record<string, unknown>>("../src/app/api/admin/skills/**/route.ts", { eager: true });
const METHODS = ["GET", "POST", "PUT", "PATCH", "DELETE"] as const;
const handlers = Object.entries(modules).flatMap(([file, mod]) =>
  METHODS.filter((m) => typeof mod[m] === "function").map((m) => ({ name: `${m} ${file.replace("../src/app/api", "").replace("/route.ts", "")}`, method: m, fn: mod[m] as Handler })));
const params = { key: "web_research", id: randomUUID(), version: "1" };
const body = JSON.stringify({ reason: "attempt", action: "approve", version: 1, effect: "allow", targetKind: "workspace", key: "evil_skill",
  content: { name: "Evil", nameAr: "شر", summary: "x", instructions: "x" }, discoveryEnabled: false, brief: "x", availability: "all" });

async function callAll(headers: Record<string, string> = {}) {
  const out: Array<{ name: string; status: number; code?: string }> = [];
  for (const h of handlers) {
    const req = new NextRequest(`http://localhost/api/admin/skills/x`, {
      method: h.method, headers: { host: "localhost", "content-type": "application/json", ...headers }, body: h.method === "GET" ? undefined : body });
    const res = await h.fn(req, { params: Promise.resolve(params) });
    const text = await res.text();
    out.push({ name: h.name, status: res.status, code: text ? JSON.parse(text)?.error?.code : undefined });
  }
  return out;
}
const snapshot = async () => (await query<{ n: string }>(
  `SELECT (SELECT count(*) FROM skills)::text || '/' || (SELECT count(*) FROM skill_versions)::text || '/' || (SELECT count(*) FROM skill_access_rules)::text || '/' ||
          (SELECT count(*) FROM skill_reviews)::text || '/' || (SELECT md5(coalesce(string_agg(row_to_json(s)::text, ''), '')) FROM platform_skill_settings s) || '/' ||
          (SELECT md5(string_agg(key || lifecycle || enabled::text || availability, ',' ORDER BY key)) FROM skills WHERE workspace_id IS NULL) AS n`))[0].n;

const saved = { ...process.env };
beforeAll(() => {
  process.env.ADMIN_PANEL_USERNAME = "owner";
  process.env.ADMIN_PANEL_PASSWORD = "a-very-long-admin-password";
  process.env.ADMIN_PANEL_SETUP_CODE = "owner-only-setup-code-2026";
});
afterAll(() => {
  for (const k of ["ADMIN_PANEL_USERNAME", "ADMIN_PANEL_PASSWORD", "ADMIN_PANEL_SETUP_CODE"]) if (saved[k] === undefined) delete process.env[k]; else process.env[k] = saved[k];
  jar.admin = "";
});

describe("owner Skills API: authentication and authorization", () => {
  it("covers every route", () => {
    expect(Object.keys(modules).length).toBeGreaterThanOrEqual(25);
    expect(handlers.length).toBeGreaterThanOrEqual(36);
  });

  it("refuses everyone who is not the fully verified owner, and changes nothing", async () => {
    await query("DELETE FROM admin_panel_sessions"); await query("DELETE FROM admin_panel_mfa"); await query("DELETE FROM admin_panel_recovery_codes");
    const before = await snapshot();

    // Nobody.
    jar.admin = "";
    for (const r of await callAll()) expect(r.status, r.name).toBe(401);

    // A customer: a workspace OWNER's session, sent as a bearer token and even placed in the admin cookie.
    const u = await makeUser("Not the platform owner");
    const customer = (await createSession(u.userId)).token;
    jar.admin = customer;
    for (const r of await callAll({ authorization: `Bearer ${customer}`, "x-nexus-workspace": u.workspaceId })) expect(r.status, r.name).toBe(401);

    // The owner after the password but before the second factor.
    const { token } = await adminLogin("owner", "a-very-long-admin-password", { ip: "198.51.100.7" });
    jar.admin = token;
    for (const r of await callAll()) expect([r.status, r.code], r.name).toEqual([403, "mfa_required"]);

    // The fully verified owner, but the request comes from another site (CSRF): every write is refused.
    const { secret } = await startAdminMfaSetup((await getAdminSession(token))!, "owner-only-setup-code-2026");
    await enableAdminMfa((await getAdminSession(token))!, totpAt(secret, timeStep()));
    for (const r of await callAll({ origin: "https://evil.example" })) {
      if (!r.name.startsWith("GET ")) expect(r.status, r.name).toBe(403);
    }

    jar.admin = "";
    expect(await snapshot()).toBe(before);
  });
});
